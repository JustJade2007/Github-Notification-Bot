import type { Client } from 'discord.js';
import type { AppConfig } from '../config.js';
import type { BotDatabase } from '../db/database.js';
import type { GuildConfig, NotificationRule, TrackedAccount } from '../db/types.js';
import { buildUpdateEmbed, renderMessageContent } from '../discord/embeds.js';
import { ensureChannelWebhook, sendWebhookNotification } from '../discord/webhooks.js';
import { matchRules } from '../rules/matcher.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import { GitHubClient } from './client.js';
import { parseGitHubEvent, parseWorkflowRun } from './events.js';
import type { GitHubUpdate } from './types.js';

export class GitHubPoller {
  private timer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private lastCycleAt: string | null = null;

  constructor(
    private readonly client: Client,
    private readonly db: BotDatabase,
    private readonly github: GitHubClient,
    private readonly config: AppConfig
  ) {}

  getLastCycleAt(): string | null {
    return this.lastCycleAt;
  }

  start(): void {
    if (this.timer) return;
    logger.info('Starting GitHub poller loop (checking every 30s against per-guild intervals)');
    // Run an initial check shortly after startup, then every 30 seconds.
    setTimeout(() => {
      void this.pollCycle();
    }, 5000);
    this.timer = setInterval(() => {
      void this.pollCycle();
    }, 30_000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('Stopped GitHub poller loop');
    }
  }

  async pollCycle(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      const accounts = this.db.listTrackedAccounts();
      const now = Date.now();

      for (const account of accounts) {
        const guildConfig = this.db.getGuildConfig(account.guildId);
        if (!guildConfig) continue;

        const intervalMs = (guildConfig.pollIntervalSeconds || this.config.pollIntervalSeconds) * 1000;
        const lastPolledMs = account.lastPolledAt ? Date.parse(account.lastPolledAt) : 0;
        if (lastPolledMs && now - lastPolledMs < intervalMs) {
          continue;
        }

        await this.pollAccount(account, guildConfig);
      }

      this.lastCycleAt = new Date().toISOString();
    } catch (error) {
      logger.error('Unexpected error during poll cycle:', error);
    } finally {
      this.isPolling = false;
    }
  }

  private resolveToken(guildConfig: GuildConfig): string | undefined {
    if (guildConfig.githubTokenEnc) {
      try {
        return decryptSecret(guildConfig.githubTokenEnc, this.config.encryptionKey);
      } catch (error) {
        logger.warn(`Failed to decrypt guild GitHub token for ${guildConfig.guildId}:`, error);
      }
    }
    return this.config.githubToken;
  }

  private async pollAccount(account: TrackedAccount, guildConfig: GuildConfig): Promise<void> {
    const token = this.resolveToken(guildConfig);
    const rules = this.db.listRulesForAccount(account.id);

    try {
      const eventsResult = await this.github.fetchAccountEvents(
        account.githubLogin,
        account.accountType,
        account.etag,
        token
      );

      const updates: GitHubUpdate[] = [];
      if (!eventsResult.notModified) {
        // Process oldest first so notifications arrive in chronological order
        const chronological = [...eventsResult.events].reverse();
        for (const rawEvent of chronological) {
          const parsed = parseGitHubEvent(rawEvent, account.githubLogin);
          if (parsed) updates.push(parsed);
        }
      }

      // Only poll workflow runs if at least one enabled rule tracks 'workflows'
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
          this.db.markItemSeen(account.guildId, account.id, update.itemKey);
        }
        this.db.updateAccountPollState(account.id, {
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
        if (this.db.isItemSeen(account.guildId, account.id, update.itemKey)) {
          continue;
        }
        this.db.markItemSeen(account.guildId, account.id, update.itemKey);

        const matched = matchRules(update, rules);
        for (const rule of matched) {
          await this.dispatchNotification(update, rule, guildConfig);
        }
      }

      this.db.updateAccountPollState(account.id, {
        etag: eventsResult.etag,
        lastEventId: newestEventId,
        lastPolledAt: new Date().toISOString()
      });
    } catch (error) {
      logger.warn(`Failed polling ${account.githubLogin} for guild ${account.guildId}:`, error);
      this.db.updateAccountPollState(account.id, {
        lastPolledAt: new Date().toISOString()
      });
    }
  }

  private async dispatchNotification(
    update: GitHubUpdate,
    rule: NotificationRule,
    guildConfig: GuildConfig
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
          this.client,
          rule.guildId,
          rule.channelId,
          this.config.encryptionKey,
          rule.webhookId,
          rule.webhookTokenEnc,
          rule.webhookName ?? 'GitHub Updates'
        );
        webhookId = ensured.webhookId;
        webhookTokenEnc = ensured.webhookTokenEnc;
        if (webhookId !== rule.webhookId || webhookTokenEnc !== rule.webhookTokenEnc) {
          this.db.updateRule(rule.id, { webhookId, webhookTokenEnc });
        }
      } else {
        const ensured = await ensureChannelWebhook(
          this.client,
          rule.guildId,
          targetChannelId,
          this.config.encryptionKey,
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
          this.db.setDefaultChannelWebhook(
            rule.guildId,
            targetChannelId,
            webhookId,
            webhookTokenEnc
          );
        }
      }

      const webhookToken = decryptSecret(webhookTokenEnc, this.config.encryptionKey);
      const embed = buildUpdateEmbed(update, rule);
      const content = renderMessageContent(update, rule);

      await sendWebhookNotification(webhookId, webhookToken, {
        content: content || undefined,
        embeds: [embed],
        username: rule.webhookName ?? undefined,
        roleIds: rule.roleIds
      });

      this.db.recordNotification({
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
