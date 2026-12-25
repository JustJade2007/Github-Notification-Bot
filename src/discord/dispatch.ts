import type { BotDatabase } from '../db/database.js';
import type { GuildConfig, NotificationRule } from '../db/types.js';
import type { WorkerEnv } from '../env.js';
import { SubrequestBudget, SubrequestBudgetExceededError } from '../github/client.js';
import type { GitHubUpdate } from '../github/types.js';
import { evaluateSnoozesForUpdate } from '../rules/snooze.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import {
  DiscordDmError,
  DiscordWebhookError,
  appendBetaWipToPayload,
  createDmChannel,
  ensureChannelWebhook,
  isBotInGuild,
  sendDirectMessage,
  sendWebhookNotification,
  type WebhookNotificationPayload
} from './api.js';
import { buildUpdateEmbeds, renderMessageContent, shouldPingRoles } from './embeds.js';
import { notifyGuildAdminOfError } from './errorNotifier.js';
import { getDmUserId, isDmScope } from './scope.js';

const MAX_EMBEDS_PER_MESSAGE = 10;

async function ensureAndSaveWebhook(
  db: BotDatabase,
  env: Pick<WorkerEnv, 'DISCORD_TOKEN' | 'DISCORD_CLIENT_ID'>,
  rule: NotificationRule,
  guildConfig: GuildConfig,
  targetChannelId: string,
  encryptionKey: CryptoKey,
  budget: SubrequestBudget,
  forceRefresh = false
): Promise<{ webhookId: string; webhookTokenEnc: string }> {
  const existingId = forceRefresh
    ? null
    : rule.channelId
      ? rule.webhookId
      : guildConfig.defaultWebhookId;
  const existingTokenEnc = forceRefresh
    ? null
    : rule.channelId
      ? rule.webhookTokenEnc
      : guildConfig.defaultWebhookTokenEnc;

  const ensured = await ensureChannelWebhook(
    env.DISCORD_TOKEN,
    env.DISCORD_CLIENT_ID,
    rule.guildId,
    targetChannelId,
    encryptionKey,
    existingId,
    existingTokenEnc,
    rule.webhookName ?? 'GitHub Updates',
    () => budget.consume(1)
  );

  if (rule.channelId) {
    if (ensured.webhookId !== rule.webhookId || ensured.webhookTokenEnc !== rule.webhookTokenEnc) {
      await db.updateRule(rule.id, {
        webhookId: ensured.webhookId,
        webhookTokenEnc: ensured.webhookTokenEnc
      });
    }
  } else if (
    ensured.webhookId !== guildConfig.defaultWebhookId ||
    ensured.webhookTokenEnc !== guildConfig.defaultWebhookTokenEnc
  ) {
    await db.setDefaultChannelWebhook(
      rule.guildId,
      targetChannelId,
      ensured.webhookId,
      ensured.webhookTokenEnc
    );
    guildConfig.defaultWebhookId = ensured.webhookId;
    guildConfig.defaultWebhookTokenEnc = ensured.webhookTokenEnc;
  }

  return ensured;
}

export interface DispatchRuleBatchParams {
  db: BotDatabase;
  env: Pick<WorkerEnv, 'DISCORD_TOKEN' | 'DISCORD_CLIENT_ID'>;
  updates: GitHubUpdate[];
  rule: NotificationRule;
  guildConfig: GuildConfig;
  encryptionKey: CryptoKey;
  budget: SubrequestBudget;
  errors: string[];
  bypassSnooze?: boolean;
}

/**
 * Shared Discord webhook dispatcher used by both the round-robin poller and
 * instant GitHub App webhooks. Uses cached webhooks directly, self-heals on 404,
 * retries 429/5xx inline, and queues transient failures to D1 pending_notifications.
 */
export async function dispatchRuleBatch(params: DispatchRuleBatchParams): Promise<number> {
  const { db, env, rule, guildConfig, encryptionKey, budget, errors } = params;
  let updates = params.updates;
  if (updates.length === 0) return 0;

  if (!params.bypassSnooze && typeof db.listActiveSnoozes === 'function') {
    const activeSnoozes = await db.listActiveSnoozes(rule.guildId);
    if (activeSnoozes.length > 0) {
      const deliverableUpdates: GitHubUpdate[] = [];
      for (const update of updates) {
        const decision = evaluateSnoozesForUpdate(activeSnoozes, rule, update);
        if (decision.action === 'ignore') {
          continue;
        }
        if (decision.action === 'queue') {
          await db.enqueueSnoozedUpdate({
            guildId: rule.guildId,
            ruleId: rule.id,
            accountLogin: update.accountLogin,
            repoFullName: update.repoFullName,
            authorLogin: update.authorLogin,
            updateJson: JSON.stringify(update),
            deliverAfter: decision.deliverAfter
          });
          continue;
        }
        deliverableUpdates.push(update);
      }
      if (deliverableUpdates.length === 0) {
        return 0;
      }
      updates = deliverableUpdates;
    }
  }

  if (isDmScope(rule.guildId)) {
    return dispatchDmRuleBatch({ ...params, updates });
  }

  const targetChannelId = rule.channelId ?? guildConfig.defaultChannelId;
  if (!targetChannelId) {
    const msg = `Rule "${rule.name}": no channel configured.`;
    errors.push(msg);
    logger.warn(`Skipping notification for ${msg}`);
    await notifyGuildAdminOfError(db, env, {
      guildId: rule.guildId,
      context: `Rule "${rule.name}" notification delivery`,
      errorMessage: msg,
      dedupeKey: `rule:${rule.id}`
    });
    return 0;
  }

  try {
    let webhookId = rule.channelId ? rule.webhookId : guildConfig.defaultWebhookId;
    let webhookTokenEnc = rule.channelId
      ? rule.webhookTokenEnc
      : guildConfig.defaultWebhookTokenEnc;

    if (!webhookId || !webhookTokenEnc) {
      const ensured = await ensureAndSaveWebhook(
        db,
        env,
        rule,
        guildConfig,
        targetChannelId,
        encryptionKey,
        budget
      );
      webhookId = ensured.webhookId;
      webhookTokenEnc = ensured.webhookTokenEnc;
    }

    let webhookToken = await decryptSecret(webhookTokenEnc, encryptionKey);
    const embeds = updates.flatMap((u) => buildUpdateEmbeds(u, rule));
    const pingRoles = shouldPingRoles(rule);
    const content = renderMessageContent(updates[0]!, rule, !pingRoles);

    let messagesSent = 0;
    let queuedCount = 0;
    for (let i = 0; i < embeds.length; i += MAX_EMBEDS_PER_MESSAGE) {
      const chunk = embeds.slice(i, i + MAX_EMBEDS_PER_MESSAGE);
      const payload: WebhookNotificationPayload = {
        content: i === 0 ? content || undefined : undefined,
        embeds: chunk,
        username: rule.webhookName ?? undefined,
        roleIds: i === 0 && pingRoles ? rule.roleIds : [],
        userIds: i === 0 && pingRoles ? (rule.userIds ?? []) : []
      };
      if (i === 0 && guildConfig.deployBranch && guildConfig.deployBranch !== 'release') {
        appendBetaWipToPayload(payload, guildConfig.deployBranch);
      }

      try {
        await sendWebhookNotification(webhookId, webhookToken, payload, {
          onSubrequest: () => budget.consume(1)
        });
        messagesSent += 1;
      } catch (sendErr) {
        if (sendErr instanceof SubrequestBudgetExceededError) {
          throw sendErr;
        }

        if (sendErr instanceof DiscordWebhookError && sendErr.status === 404) {
          const refreshed = await ensureAndSaveWebhook(
            db,
            env,
            rule,
            guildConfig,
            targetChannelId,
            encryptionKey,
            budget,
            true
          );
          webhookId = refreshed.webhookId;
          webhookTokenEnc = refreshed.webhookTokenEnc;
          webhookToken = await decryptSecret(webhookTokenEnc, encryptionKey);

          await sendWebhookNotification(webhookId, webhookToken, payload, {
            onSubrequest: () => budget.consume(1)
          });
          messagesSent += 1;
          continue;
        }

        const isTransient =
          !(sendErr instanceof DiscordWebhookError) ||
          sendErr.status === 429 ||
          sendErr.status >= 500;
        if (isTransient) {
          const errMsg = redactSecrets(
            sendErr instanceof Error ? sendErr.message : String(sendErr)
          );
          await db.enqueuePendingNotification({
            guildId: rule.guildId,
            ruleId: rule.id,
            channelId: targetChannelId,
            webhookId,
            webhookTokenEnc,
            payloadJson: JSON.stringify(payload),
            nextRetryAt: new Date(Date.now() + 2 * 60_000).toISOString(),
            lastError: errMsg
          });
          queuedCount += 1;
          logger.warn(
            `Queued failed webhook delivery for rule "${rule.name}" in guild ${rule.guildId}: ${errMsg}`
          );
          continue;
        }

        throw sendErr;
      }
    }

    if (messagesSent > 0 && pingRoles) {
      await db.recordRulePing(rule.id);
    }

    if (messagesSent > 0 || queuedCount > 0) {
      for (const update of updates) {
        await db.recordNotification({
          guildId: rule.guildId,
          ruleId: rule.id,
          accountLogin: update.accountLogin,
          repoName: update.repoFullName,
          eventType: update.eventType,
          summary: update.title,
          url: update.url,
          channelId: targetChannelId
        });
      }
    }

    return messagesSent;
  } catch (error) {
    if (error instanceof SubrequestBudgetExceededError) {
      throw error;
    }
    if (budget.hasRemaining(1)) {
      const inGuild = await isBotInGuild(env.DISCORD_TOKEN, rule.guildId, () =>
        budget.consume(1)
      );
      if (inGuild === false) {
        await db.disableAllRulesForGuild(rule.guildId);
        await db.deletePendingNotificationsForGuild(rule.guildId);
        logger.info(
          `Bot is no longer in guild ${rule.guildId}; disabled all rules and cleared pending notifications.`
        );
        return 0;
      }
    }
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    errors.push(`Rule "${rule.name}" webhook error: ${msg}`);
    logger.error(
      `Failed dispatching notification for rule "${rule.name}" in guild ${rule.guildId}:`,
      error
    );
    await notifyGuildAdminOfError(db, env, {
      guildId: rule.guildId,
      context: `Rule "${rule.name}" notification delivery`,
      errorMessage: msg,
      dedupeKey: `rule:${rule.id}`
    });
    return 0;
  }
}

async function dispatchDmRuleBatch(params: DispatchRuleBatchParams): Promise<number> {
  const { db, env, updates, rule, guildConfig, budget, errors } = params;
  const userId = getDmUserId(rule.guildId);
  if (!userId) {
    errors.push(`Rule "${rule.name}": invalid DM user scope.`);
    return 0;
  }

  try {
    let dmChannelId = guildConfig.defaultChannelId;
    if (!dmChannelId) {
      dmChannelId = await createDmChannel(env.DISCORD_TOKEN, userId, () => budget.consume(1));
      await db.setDefaultDmChannel(rule.guildId, dmChannelId);
      guildConfig.defaultChannelId = dmChannelId;
    }

    const embeds = updates.flatMap((u) => buildUpdateEmbeds(u, rule));
    const content = renderMessageContent(updates[0]!, rule, true);

    let messagesSent = 0;
    let queuedCount = 0;

    for (let i = 0; i < embeds.length; i += MAX_EMBEDS_PER_MESSAGE) {
      const chunk = embeds.slice(i, i + MAX_EMBEDS_PER_MESSAGE);
      const payload: { content?: string; embeds: typeof chunk } = {
        content: i === 0 ? content || undefined : undefined,
        embeds: chunk
      };
      if (i === 0 && guildConfig.deployBranch && guildConfig.deployBranch !== 'release') {
        appendBetaWipToPayload(payload, guildConfig.deployBranch);
      }

      try {
        await sendDirectMessage(env.DISCORD_TOKEN, dmChannelId, payload, {
          onSubrequest: () => budget.consume(1)
        });
        messagesSent += 1;
      } catch (sendErr) {
        if (sendErr instanceof SubrequestBudgetExceededError) {
          throw sendErr;
        }

        if (sendErr instanceof DiscordDmError && sendErr.status === 403) {
          await db.disableAllRulesForGuild(rule.guildId);
          logger.warn(`Auto-disabled DM rules for ${rule.guildId} due to Discord 403 (DMs closed or bot blocked).`);
          return messagesSent;
        }

        if (sendErr instanceof DiscordDmError && sendErr.status === 404) {
          dmChannelId = await createDmChannel(env.DISCORD_TOKEN, userId, () => budget.consume(1));
          await db.setDefaultDmChannel(rule.guildId, dmChannelId);
          guildConfig.defaultChannelId = dmChannelId;

          await sendDirectMessage(env.DISCORD_TOKEN, dmChannelId, payload, {
            onSubrequest: () => budget.consume(1)
          });
          messagesSent += 1;
          continue;
        }

        const isTransient =
          !(sendErr instanceof DiscordDmError) ||
          sendErr.status === 429 ||
          sendErr.status >= 500;
        if (isTransient) {
          const errMsg = redactSecrets(
            sendErr instanceof Error ? sendErr.message : String(sendErr)
          );
          await db.enqueuePendingNotification({
            guildId: rule.guildId,
            ruleId: rule.id,
            channelId: dmChannelId,
            webhookId: '__dm__',
            webhookTokenEnc: '',
            payloadJson: JSON.stringify(payload),
            nextRetryAt: new Date(Date.now() + 2 * 60_000).toISOString(),
            lastError: errMsg
          });
          queuedCount += 1;
          logger.warn(
            `Queued failed DM delivery for rule "${rule.name}" in ${rule.guildId}: ${errMsg}`
          );
          continue;
        }

        throw sendErr;
      }
    }

    if (messagesSent > 0 || queuedCount > 0) {
      for (const update of updates) {
        await db.recordNotification({
          guildId: rule.guildId,
          ruleId: rule.id,
          accountLogin: update.accountLogin,
          repoName: update.repoFullName,
          eventType: update.eventType,
          summary: update.title,
          url: update.url,
          channelId: dmChannelId
        });
      }
    }

    return messagesSent;
  } catch (error) {
    if (error instanceof SubrequestBudgetExceededError) {
      throw error;
    }
    if (budget.hasRemaining(1)) {
      const inGuild = await isBotInGuild(env.DISCORD_TOKEN, rule.guildId, () =>
        budget.consume(1)
      );
      if (inGuild === false) {
        await db.disableAllRulesForGuild(rule.guildId);
        await db.deletePendingNotificationsForGuild(rule.guildId);
        logger.info(
          `Bot is no longer in guild ${rule.guildId}; disabled all rules and cleared pending notifications.`
        );
        return 0;
      }
    }
    const msg = redactSecrets(error instanceof Error ? error.message : String(error));
    errors.push(`Rule "${rule.name}" DM error: ${msg}`);
    logger.error(`Failed dispatching DM for rule "${rule.name}" in ${rule.guildId}:`, error);
    return 0;
  }
}
