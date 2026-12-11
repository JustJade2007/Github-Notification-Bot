import type { BotDatabase } from '../db/database.js';
import type { GuildConfig, NotificationRule, TrackedAccount } from '../db/types.js';
import { ensureChannelWebhook, sendWebhookNotification } from '../discord/api.js';
import { buildUpdateEmbed, renderMessageContent } from '../discord/embeds.js';
import { getDefaultPollInterval, getEncryptionKey, type WorkerEnv } from '../env.js';
import { matchRules } from '../rules/matcher.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import { GitHubClient } from './client.js';
import { parseGitHubEvent, parseWorkflowRun } from './events.js';
import type { GitHubUpdate } from './types.js';

export class GitHubPoller {
  constructor(
    private readonly db: BotDatabase,
    private readonly github: GitHubClient,
    private readonly env: WorkerEnv
  ) {}

  async runPollCycle(): Promise<void> {
    try {
      const encryptionKey = await getEncryptionKey(this.env);
      const accounts = await this.db.listTrackedAccounts();
      const defaultPollInterval = getDefaultPollInterval(this.env);
      const now = Date.now();

      for (const account of accounts) {
        const guildConfig = await this.db.getGuildConfig(account.guildId);
        if (!guildConfig) continue;

        const intervalMs = (guildConfig.pollIntervalSeconds || defaultPollInterval) * 1000;
        const lastPolledMs = account.lastPolledAt ? Date.parse(account.lastPolledAt) : 0;
        if (lastPolledMs && now - lastPolledMs < intervalMs - 10_000) {
          continue;
        }

        await this.pollAccount(account, guildConfig, encryptionKey);
      }

      const nowIso = new Date().toISOString();
      await this.db.setMeta('last_poll_cycle_at', nowIso);
      await this.db.setMeta('last_poll_status', 'OK');
      const rate = this.github.getRateLimitStatus();
      await this.db.setMeta('github_rate_limit', JSON.stringify(rate));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await this.db.setMeta('last_poll_status', `Error: ${msg.slice(0, 120)}`).catch(() => undefined);
      logger.error('Unexpected error during scheduled poll cycle:', error);
    }
  }

  private async resolveToken(
    guildConfig: GuildConfig,
    encryptionKey: CryptoKey
  ): Promise<string | undefined> {
    if (guildConfig.githubTokenEnc) {
      try {
        return await decryptSecret(guildConfig.githubTokenEnc, encryptionKey);
      } catch (error) {
        logger.warn(`Failed to decrypt guild GitHub token for ${guildConfig.guildId}:`, error);
      }
    }
    return this.env.GITHUB_TOKEN?.trim() || undefined;
  }

  private async pollAccount(
    account: TrackedAccount,
    guildConfig: GuildConfig,
    encryptionKey: CryptoKey
  ): Promise<void> {
    const token = await this.resolveToken(guildConfig, encryptionKey);
    const rules = await this.db.listRulesForAccount(account.id);

    try {
      const eventsResult = await this.github.fetchAccountEvents(
        account.githubLogin,
        account.accountType,
        account.etag,
        token
      );

      const updates: GitHubUpdate[] = [];
      if (!eventsResult.notModified) {
        const chronological = [...eventsResult.events].reverse();
        for (const rawEvent of chronological) {
          const parsed = parseGitHubEvent(rawEvent, account.githubLogin);
          if (parsed) updates.push(parsed);
        }
      }

      const tracksWorkflows = rules.some((r) => r.enabled && r.events.includes('workflows'));
      if (tracksWorkflows) {
        const repos = await this.github.fetchAccountRepos(
          account.githubLogin,
          account.accountType,
          token
        );
        for (const repoFullName of repos.slice(0, 10)) {
          const runs = await this.github.fetchRepoWorkflowRuns(repoFullName, token);
          for (const run of runs.reverse()) {
            updates.push(parseWorkflowRun(run, account.githubLogin, repoFullName));
          }
        }
      }

      const newestEventId = eventsResult.events[0]?.id ?? account.lastEventId;

      if (!account.baselineInitialized) {
        for (const update of updates) {
          await this.db.markItemSeen(account.guildId, account.id, update.itemKey);
        }
        await this.db.updateAccountPollState(account.id, {
          etag: eventsResult.etag,
          lastEventId: newestEventId,
          lastPolledAt: new Date().toISOString(),
          baselineInitialized: true
        });
        logger.info(
          `Initialized baseline for ${account.githubLogin} in guild ${account.guildId} (${updates.length} items recorded silently)`
        );
        return;
      }

      for (const update of updates) {
        if (await this.db.isItemSeen(account.guildId, account.id, update.itemKey)) {
          continue;
        }
        await this.db.markItemSeen(account.guildId, account.id, update.itemKey);

        const matched = matchRules(update, rules);
        if (matched.length > 0) {
          if (
            update.eventType === 'commits' &&
            (!update.commits || update.commits.length === 0) &&
            update.headSha
          ) {
            const hydrated = await this.github.fetchPushCommits(
              update.repoFullName,
              update.beforeSha,
              update.headSha,
              token
            );
            if (hydrated && hydrated.commits.length > 0) {
              update.commits = hydrated.commits;
              update.totalCommits = hydrated.totalCommits;
              update.compareUrl = hydrated.compareUrl;
              update.url = hydrated.compareUrl;
              update.title = `${hydrated.totalCommits} new commit${hydrated.totalCommits === 1 ? '' : 's'} pushed to ${update.repoShortName}:${update.branch ?? 'unknown'}`;
            }
          }

          for (const rule of matched) {
            await this.dispatchNotification(update, rule, guildConfig, encryptionKey);
          }
        }
      }

      await this.db.updateAccountPollState(account.id, {
        etag: eventsResult.etag,
        lastEventId: newestEventId,
        lastPolledAt: new Date().toISOString()
      });
    } catch (error) {
      logger.warn(`Failed polling ${account.githubLogin} for guild ${account.guildId}:`, error);
      await this.db.updateAccountPollState(account.id, {
        lastPolledAt: new Date().toISOString()
      });
    }
  }

  private async dispatchNotification(
    update: GitHubUpdate,
    rule: NotificationRule,
    guildConfig: GuildConfig,
    encryptionKey: CryptoKey
  ): Promise<void> {
    const targetChannelId = rule.channelId ?? guildConfig.defaultChannelId;
    if (!targetChannelId) {
      logger.warn(
        `Skipping notification for rule "${rule.name}" (${rule.guildId}): no channel configured.`
      );
      return;
    }

    try {
      let webhookId: string;
      let webhookTokenEnc: string;

      if (rule.channelId) {
        const ensured = await ensureChannelWebhook(
          this.env.DISCORD_TOKEN,
          this.env.DISCORD_CLIENT_ID,
          rule.guildId,
          rule.channelId,
          encryptionKey,
          rule.webhookId,
          rule.webhookTokenEnc,
          rule.webhookName ?? 'GitHub Updates'
        );
        webhookId = ensured.webhookId;
        webhookTokenEnc = ensured.webhookTokenEnc;
        if (webhookId !== rule.webhookId || webhookTokenEnc !== rule.webhookTokenEnc) {
          await this.db.updateRule(rule.id, { webhookId, webhookTokenEnc });
        }
      } else {
        const ensured = await ensureChannelWebhook(
          this.env.DISCORD_TOKEN,
          this.env.DISCORD_CLIENT_ID,
          rule.guildId,
          targetChannelId,
          encryptionKey,
          guildConfig.defaultWebhookId,
          guildConfig.defaultWebhookTokenEnc,
          rule.webhookName ?? 'GitHub Updates'
        );
        webhookId = ensured.webhookId;
        webhookTokenEnc = ensured.webhookTokenEnc;
        if (
          webhookId !== guildConfig.defaultWebhookId ||
          webhookTokenEnc !== guildConfig.defaultWebhookTokenEnc
        ) {
          await this.db.setDefaultChannelWebhook(
            rule.guildId,
            targetChannelId,
            webhookId,
            webhookTokenEnc
          );
        }
      }

      const webhookToken = await decryptSecret(webhookTokenEnc, encryptionKey);
      const embed = buildUpdateEmbed(update, rule);
      const content = renderMessageContent(update, rule);

      await sendWebhookNotification(webhookId, webhookToken, {
        content: content || undefined,
        embeds: [embed],
        username: rule.webhookName ?? undefined,
        roleIds: rule.roleIds
      });

      await this.db.recordNotification({
        guildId: rule.guildId,
        ruleId: rule.id,
        accountLogin: update.accountLogin,
        repoName: update.repoFullName,
        eventType: update.eventType,
        summary: update.title,
        url: update.url,
        channelId: targetChannelId
      });
    } catch (error) {
      logger.error(
        `Failed dispatching notification for rule "${rule.name}" in guild ${rule.guildId}:`,
        error
      );
    }
  }
}
