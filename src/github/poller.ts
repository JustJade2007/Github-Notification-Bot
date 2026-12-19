import type { BotDatabase } from '../db/database.js';
import {
  ALL_EVENT_TYPES,
  ruleMatchesEventType,
  type AccountScope,
  type EventType,
  type GuildConfig,
  type NotificationRule,
  type TrackedAccount
} from '../db/types.js';
import {
  DiscordWebhookError,
  ensureChannelWebhook,
  sendWebhookNotification,
  type WebhookNotificationPayload
} from '../discord/api.js';
import {
  buildUpdateEmbeds,
  extractFirstImageUrl,
  renderMessageContent,
  shouldPingRoles
} from '../discord/embeds.js';
import {
  getDefaultPollInterval,
  getEncryptionKey,
  getPollSubrequestBudget,
  type WorkerEnv
} from '../env.js';
import { matchRules } from '../rules/matcher.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import {
  GitHubClient,
  SubrequestBudget,
  SubrequestBudgetExceededError
} from './client.js';
import { parseGitHubEvent, parseWorkflowRun } from './events.js';
import type { CommitSummary, ContributorInfo, GitHubUpdate } from './types.js';

const DIRECT_COMMIT_MAX_AGE_MS = 15 * 60 * 1000;
const EVENT_UPDATE_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_EMBEDS_PER_MESSAGE = 10;
const MAX_PENDING_ATTEMPTS = 5;
const PENDING_DRAIN_LIMIT = 5;
const DAILY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface RepoSnapshotEntry {
  id: number;
  fullName: string;
  name: string;
  htmlUrl: string;
  isPrivate: boolean;
}

interface IssueSnapshotEntry {
  number: number;
  title: string;
  state: string;
  bodyHash: string;
  labels: string[];
  htmlUrl: string;
  updatedAt: string;
}

function hashSnapshotText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function truncateSummary(text: string, maxLen: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export interface PollCycleSummary {
  accountsPolled: number;
  notificationsSent: number;
  details: string[];
  errors: string[];
}

/**
 * Merges multiple `commits` updates for the same repository (and branch) into a single
 * combined commit update, while preserving non-commit updates in chronological order.
 */
function mergeContributorLists(
  existing: ContributorInfo[] | undefined,
  incoming: ContributorInfo[] | undefined
): ContributorInfo[] {
  const map = new Map<string, ContributorInfo>();
  for (const c of existing ?? []) {
    map.set(c.login.toLowerCase(), c);
  }
  for (const c of incoming ?? []) {
    const key = c.login.toLowerCase();
    if (!map.has(key)) {
      map.set(key, c);
    }
  }
  return [...map.values()];
}

export function mergeRuleUpdates(updates: GitHubUpdate[]): GitHubUpdate[] {
  const result: GitHubUpdate[] = [];
  const commitGroups = new Map<string, GitHubUpdate>();

  for (const update of updates) {
    if (update.eventType !== 'commits') {
      result.push(update);
      continue;
    }

    const key = `${update.repoFullName.toLowerCase()}::${update.branch ?? ''}`;
    const existing = commitGroups.get(key);
    if (!existing) {
      const cloned: GitHubUpdate = {
        ...update,
        commits: update.commits ? [...update.commits] : []
      };
      commitGroups.set(key, cloned);
      result.push(cloned);
      continue;
    }

    const seenShas = new Set((existing.commits ?? []).map((c) => c.sha));
    const mergedCommits: CommitSummary[] = [...(existing.commits ?? [])];
    let addedCount = 0;

    for (const c of update.commits ?? []) {
      if (!seenShas.has(c.sha)) {
        seenShas.add(c.sha);
        mergedCommits.push(c);
        addedCount += 1;
      }
    }

    const total =
      mergedCommits.length > 0
        ? Math.max(mergedCommits.length, (existing.totalCommits ?? 0) + addedCount)
        : (existing.totalCommits ?? 0) + (update.totalCommits ?? 0);

    existing.commits = mergedCommits;
    existing.totalCommits = total;
    existing.contributors = mergeContributorLists(existing.contributors, update.contributors);
    existing.timestamp =
      Date.parse(update.timestamp) > Date.parse(existing.timestamp)
        ? update.timestamp
        : existing.timestamp;
    if (update.compareUrl) {
      existing.compareUrl = update.compareUrl;
      existing.url = update.compareUrl;
    }
    const branchSuffix = existing.branch ? `:${existing.branch}` : '';
    existing.title =
      total > 0
        ? `${total} new commit${total === 1 ? '' : 's'} pushed to ${existing.repoShortName}${branchSuffix}`
        : `New push to ${existing.repoShortName}${branchSuffix}`;
  }

  return result;
}

export interface PollCycleOptions {
  force?: boolean;
  guildId?: string;
}

export class GitHubPoller {
  constructor(
    private readonly db: BotDatabase,
    private readonly github: GitHubClient,
    private readonly env: WorkerEnv
  ) {}

  async runPollCycle(options: boolean | PollCycleOptions = false): Promise<PollCycleSummary> {
    const force = typeof options === 'boolean' ? options : (options.force ?? false);
    const guildId = typeof options === 'object' ? options.guildId : undefined;

    let accountsPolled = 0;
    let notificationsSent = 0;
    const details: string[] = [];
    const errors: string[] = [];
    const budget = new SubrequestBudget(getPollSubrequestBudget(this.env));

    this.github.beginCycle?.(budget);
    try {
      const encryptionKey = await getEncryptionKey(this.env);
      const now = Date.now();

      if (!guildId) {
        const drained = await this.drainPendingNotifications(encryptionKey, budget, errors);
        notificationsSent += drained;

        const lastPruneRaw = await this.db.getMeta('last_seen_prune_at');
        const lastPruneMs = lastPruneRaw ? Date.parse(lastPruneRaw) : Number.NaN;
        if (Number.isNaN(lastPruneMs) || now - lastPruneMs >= DAILY_PRUNE_INTERVAL_MS) {
          await this.db.pruneSeenItems(30);
          await this.db.pruneExhaustedPendingNotifications(MAX_PENDING_ATTEMPTS);
          await this.db.setMeta('last_seen_prune_at', new Date(now).toISOString());
        }
      }

      const accounts = guildId
        ? await this.db.listTrackedAccounts(guildId)
        : await this.db.listTrackedAccounts();
      const defaultPollInterval = getDefaultPollInterval(this.env);

      const guildCache = new Map<string, GuildConfig | null>();
      const dueAccounts: Array<{ account: TrackedAccount; guildConfig: GuildConfig }> = [];

      for (const account of accounts) {
        let guildConfig = guildCache.get(account.guildId);
        if (guildConfig === undefined) {
          guildConfig = await this.db.getGuildConfig(account.guildId);
          guildCache.set(account.guildId, guildConfig);
        }
        if (!guildConfig) continue;

        const intervalMs = (guildConfig.pollIntervalSeconds || defaultPollInterval) * 1000;
        const lastPolledMs = account.lastPolledAt ? Date.parse(account.lastPolledAt) : 0;
        if (!force && lastPolledMs && now - lastPolledMs < intervalMs - 10_000) {
          continue;
        }
        dueAccounts.push({ account, guildConfig });
      }

      // Round-robin: oldest lastPolledAt (or never polled) goes first
      dueAccounts.sort((a, b) => {
        const aMs = a.account.lastPolledAt ? Date.parse(a.account.lastPolledAt) : 0;
        const bMs = b.account.lastPolledAt ? Date.parse(b.account.lastPolledAt) : 0;
        return aMs - bMs;
      });

      for (const { account, guildConfig } of dueAccounts) {
        if (!budget.hasRemaining(3)) {
          logger.info(
            `Subrequest budget reached (${budget.used}/${budget.limit}); deferring remaining due accounts to next cycle.`
          );
          break;
        }

        try {
          const res = await this.pollAccount(account, guildConfig, encryptionKey, budget);
          accountsPolled += 1;
          notificationsSent += res.sent;
          details.push(res.detail);
          errors.push(...res.errors);
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) {
            logger.info(
              `Stopped mid-cycle at subrequest budget (${budget.used}/${budget.limit}); remaining accounts deferred.`
            );
            break;
          }
          throw err;
        }
      }

      if (!guildId) {
        const nowIso = new Date().toISOString();
        await this.db.setMeta('last_poll_cycle_at', nowIso);
        await this.db.setMeta(
          'last_poll_status',
          errors.length === 0 ? 'OK' : redactSecrets(errors[0]!).slice(0, 120)
        );
      }
      const rate = this.github.getRateLimitStatus();
      await this.db.setMeta('github_rate_limit', JSON.stringify(rate));
    } catch (error) {
      const msg = redactSecrets(error instanceof Error ? error.message : String(error));
      errors.push(msg);
      if (!guildId) {
        await this.db
          .setMeta('last_poll_status', `Error: ${msg.slice(0, 110)}`)
          .catch(() => undefined);
      }
      logger.error('Unexpected error during scheduled poll cycle:', error);
    } finally {
      this.github.endCycle?.();
    }

    return { accountsPolled, notificationsSent, details, errors };
  }

  private async drainPendingNotifications(
    encryptionKey: CryptoKey,
    budget: SubrequestBudget,
    errors: string[]
  ): Promise<number> {
    const nowIso = new Date().toISOString();
    const due = await this.db.listDuePendingNotifications(
      nowIso,
      MAX_PENDING_ATTEMPTS,
      PENDING_DRAIN_LIMIT
    );
    let sent = 0;

    for (const item of due) {
      if (!budget.hasRemaining(1)) break;

      try {
        const token = await decryptSecret(item.webhookTokenEnc, encryptionKey);
        const payload = JSON.parse(item.payloadJson) as WebhookNotificationPayload;
        await sendWebhookNotification(item.webhookId, token, payload, {
          maxRetries: 1,
          onSubrequest: () => budget.consume(1)
        });
        await this.db.deletePendingNotification(item.id);
        sent += 1;
      } catch (error) {
        if (error instanceof SubrequestBudgetExceededError) {
          break;
        }
        if (
          error instanceof DiscordWebhookError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          // Permanent 4xx (e.g. 404 Unknown Webhook) — drop from queue
          await this.db.deletePendingNotification(item.id);
          continue;
        }

        const nextAttempts = item.attempts + 1;
        const msg = redactSecrets(error instanceof Error ? error.message : String(error));
        if (nextAttempts >= MAX_PENDING_ATTEMPTS) {
          await this.db.deletePendingNotification(item.id);
          errors.push(`Pending notification #${item.id} discarded after ${nextAttempts} attempts.`);
        } else {
          const delayMs = Math.pow(2, nextAttempts - 1) * 2 * 60_000;
          const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
          await this.db.markPendingNotificationRetry(item.id, nextAttempts, nextRetryAt, msg);
        }
      }
    }

    return sent;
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

  private async resolveTargetReposForEvents(
    account: TrackedAccount,
    rules: NotificationRule[],
    targetEvents: readonly EventType[],
    token?: string,
    scopeFilter?: AccountScope
  ): Promise<string[]> {
    const matchingRules = rules.filter(
      (r) =>
        r.enabled &&
        (!scopeFilter || r.accountScope === scopeFilter) &&
        targetEvents.some((ev) => ruleMatchesEventType(r.events, ev))
    );
    if (matchingRules.length === 0) return [];

    const targets = new Set<string>();
    let needsAccountRepos = false;

    for (const rule of matchingRules) {
      if (rule.repoMode === 'include') {
        for (const entry of rule.repoList) {
          const clean = entry.trim();
          if (!clean || clean.includes('*')) {
            needsAccountRepos = true;
            continue;
          }
          targets.add(clean.includes('/') ? clean : `${account.githubLogin}/${clean}`);
        }
      } else {
        needsAccountRepos = true;
      }
    }

    if (needsAccountRepos) {
      try {
        const repos = await this.github.fetchAccountRepos(
          account.githubLogin,
          account.accountType,
          token
        );
        const limit = token ? 10 : 5;
        for (const fullName of repos.slice(0, limit)) {
          targets.add(fullName);
        }
      } catch (error) {
        if (error instanceof SubrequestBudgetExceededError) throw error;
        logger.warn(`Failed fetching repo list for ${account.githubLogin}:`, error);
      }
    }

    return [...targets];
  }

  private async pollAccount(
    account: TrackedAccount,
    guildConfig: GuildConfig,
    encryptionKey: CryptoKey,
    budget: SubrequestBudget
  ): Promise<{ sent: number; detail: string; errors: string[] }> {
    const token = await this.resolveToken(guildConfig, encryptionKey);
    const rules = await this.db.listRulesForAccount(account.id);
    const errors: string[] = [];
    let sentCount = 0;
    let matchedCount = 0;

    try {
      const eventsResult = await this.github.fetchAccountEvents(
        account.githubLogin,
        account.accountType,
        account.etag,
        token
      );

      const updates: GitHubUpdate[] = [];
      const seenEventIdsInCycle = new Set<string>();
      if (!eventsResult.notModified) {
        const chronological = [...eventsResult.events].reverse();
        for (const rawEvent of chronological) {
          seenEventIdsInCycle.add(rawEvent.id);
          const parsed = parseGitHubEvent(rawEvent, account.githubLogin);
          if (parsed) updates.push(parsed);
        }
      }

      const repoScopedTargetRepos = await this.resolveTargetReposForEvents(
        account,
        rules,
        ALL_EVENT_TYPES,
        token,
        'repos'
      );
      const repoLimit = token ? 10 : 5;
      for (const repoFullName of repoScopedTargetRepos.slice(0, repoLimit)) {
        try {
          const repoEvents = await this.github.fetchRepoEvents(repoFullName, token);
          for (const rawEvent of [...repoEvents].reverse()) {
            if (seenEventIdsInCycle.has(rawEvent.id)) continue;
            seenEventIdsInCycle.add(rawEvent.id);
            const parsed = parseGitHubEvent(rawEvent, account.githubLogin);
            if (parsed) updates.push(parsed);
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) throw err;
          logger.warn(`Repo events poll failed for ${repoFullName}:`, err);
        }
      }

      const releaseTargetRepos = await this.resolveTargetReposForEvents(
        account,
        rules,
        ['releases'],
        token,
        'repos'
      );
      for (const repoFullName of releaseTargetRepos.slice(0, repoLimit)) {
        try {
          const releases = await this.github.fetchRepoReleases(repoFullName, token);
          const repoShort = repoFullName.split('/').pop() ?? repoFullName;
          const repoUrl = `https://github.com/${repoFullName}`;
          for (const release of [...releases].reverse()) {
            const releaseTitle = release.name || release.tagName;
            updates.push({
              itemKey: `release:${repoFullName.toLowerCase()}:${release.id}`,
              eventType: 'releases',
              accountLogin: account.githubLogin,
              repoFullName,
              repoShortName: repoShort,
              repoUrl,
              title: `${release.prerelease ? 'Pre-release' : 'Release'} published: ${repoShort} ${releaseTitle}`,
              description: truncateSummary(release.body, 550),
              url: release.htmlUrl,
              authorLogin: release.authorLogin,
              authorAvatarUrl: release.authorAvatarUrl,
              authorUrl: release.authorUrl,
              branch: null,
              tag: release.tagName,
              isPrerelease: release.prerelease,
              previewImageUrl: extractFirstImageUrl(release.body) ?? release.assetImageUrl ?? null,
              metadataFields: [
                { name: 'Tag', value: `\`${release.tagName}\``, inline: true },
                { name: 'Type', value: release.prerelease ? 'Pre-release' : 'Stable', inline: true }
              ],
              timestamp: release.publishedAt
            });
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) throw err;
          logger.warn(`Direct release poll failed for ${repoFullName}:`, err);
        }
      }

      const tracksWorkflows = rules.some((r) => r.enabled && ruleMatchesEventType(r.events, 'workflows'));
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

      const tracksRepoLifecycle = rules.some(
        (r) =>
          r.enabled &&
          (ruleMatchesEventType(r.events, 'repo_created') ||
            ruleMatchesEventType(r.events, 'repo_deleted'))
      );
      if (tracksRepoLifecycle) {
        try {
          const currentRepos = await this.github.fetchAccountRepoDetails(
            account.githubLogin,
            account.accountType,
            token
          );
          const snapshotKey = `repo_snapshot:${account.guildId}:${account.id}`;
          const prevRaw = await this.db.getMeta(snapshotKey);
          const currEntries: RepoSnapshotEntry[] = currentRepos.map((r) => ({
            id: r.id,
            fullName: r.fullName,
            name: r.name,
            htmlUrl: r.htmlUrl,
            isPrivate: r.isPrivate
          }));

          if (prevRaw && account.baselineInitialized) {
            let prevEntries: RepoSnapshotEntry[] = [];
            try {
              const parsed = JSON.parse(prevRaw);
              if (Array.isArray(parsed)) prevEntries = parsed as RepoSnapshotEntry[];
            } catch {
              prevEntries = [];
            }

            if (prevEntries.length > 0) {
              const prevById = new Map(prevEntries.map((r) => [r.id, r]));
              const currById = new Map(currEntries.map((r) => [r.id, r]));
              const existingCreatedRepos = new Set(
                updates
                  .filter((u) => u.eventType === 'repo_created')
                  .map((u) => u.repoFullName.toLowerCase())
              );

              for (const repo of currentRepos) {
                if (!prevById.has(repo.id) && !existingCreatedRepos.has(repo.fullName.toLowerCase())) {
                  updates.push({
                    itemKey: `repo_created:${repo.id}`,
                    eventType: 'repo_created',
                    accountLogin: account.githubLogin,
                    repoFullName: repo.fullName,
                    repoShortName: repo.name,
                    repoUrl: repo.htmlUrl,
                    title: `New repository created: ${repo.fullName}`,
                    description: truncateSummary(repo.description, 350),
                    url: repo.htmlUrl,
                    authorLogin: account.githubLogin,
                    authorAvatarUrl: `https://github.com/${account.githubLogin}.png`,
                    authorUrl: `https://github.com/${account.githubLogin}`,
                    branch: null,
                    tag: null,
                    isPrerelease: false,
                    isPrivate: repo.isPrivate,
                    metadataFields: [
                      { name: 'Action', value: 'CREATED', inline: true },
                      { name: 'Account', value: `\`${account.githubLogin}\``, inline: true }
                    ],
                    timestamp: repo.createdAt
                  });
                }
              }

              if (currentRepos.length < 100) {
                const existingDeletedRepos = new Set(
                  updates
                    .filter((u) => u.eventType === 'repo_deleted')
                    .map((u) => u.repoFullName.toLowerCase())
                );
                for (const prev of prevEntries) {
                  if (!currById.has(prev.id) && !existingDeletedRepos.has(prev.fullName.toLowerCase())) {
                    updates.push({
                      itemKey: `repo_deleted:${prev.id}`,
                      eventType: 'repo_deleted',
                      accountLogin: account.githubLogin,
                      repoFullName: prev.fullName,
                      repoShortName: prev.name,
                      repoUrl: prev.htmlUrl,
                      title: `Repository deleted: ${prev.fullName}`,
                      description: '',
                      url: `https://github.com/${account.githubLogin}`,
                      authorLogin: account.githubLogin,
                      authorAvatarUrl: `https://github.com/${account.githubLogin}.png`,
                      authorUrl: `https://github.com/${account.githubLogin}`,
                      branch: null,
                      tag: null,
                      isPrerelease: false,
                      isPrivate: prev.isPrivate,
                      metadataFields: [
                        { name: 'Action', value: 'DELETED', inline: true },
                        { name: 'Account', value: `\`${account.githubLogin}\``, inline: true }
                      ],
                      timestamp: new Date().toISOString()
                    });
                  }
                }
              }
            }
          }

          const nextRaw = JSON.stringify(currEntries);
          if (nextRaw !== prevRaw) {
            await this.db.setMeta(snapshotKey, nextRaw);
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) throw err;
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          errors.push(msg);
          logger.warn(`Repo snapshot poll failed for ${account.githubLogin}:`, err);
        }
      }

      const issueTargetRepos = await this.resolveTargetReposForEvents(
        account,
        rules,
        ['issue_deleted', 'issue_modified'],
        token
      );
      for (const repoFullName of issueTargetRepos.slice(0, 5)) {
        try {
          const currentIssues = await this.github.fetchRepoIssues(repoFullName, token);
          const repoShort = repoFullName.split('/').pop() ?? repoFullName;
          const repoUrl = `https://github.com/${repoFullName}`;
          const snapshotKey = `issue_snapshot:${account.guildId}:${account.id}:${repoFullName.toLowerCase()}`;
          const prevRaw = await this.db.getMeta(snapshotKey);
          const currEntries: IssueSnapshotEntry[] = currentIssues.map((issue) => ({
            number: issue.number,
            title: issue.title,
            state: issue.state,
            bodyHash: hashSnapshotText(issue.body),
            labels: issue.labels,
            htmlUrl: issue.htmlUrl,
            updatedAt: issue.updatedAt
          }));

          if (prevRaw && account.baselineInitialized) {
            let prevEntries: IssueSnapshotEntry[] = [];
            try {
              const parsed = JSON.parse(prevRaw);
              if (Array.isArray(parsed)) prevEntries = parsed as IssueSnapshotEntry[];
            } catch {
              prevEntries = [];
            }

            if (prevEntries.length > 0) {
              const prevByNum = new Map(prevEntries.map((i) => [i.number, i]));
              const currByNum = new Map(currEntries.map((i) => [i.number, i]));

              if (currentIssues.length < 30) {
                for (const prev of prevEntries) {
                  if (!currByNum.has(prev.number)) {
                    const alreadyInEvents = updates.some(
                      (u) =>
                        u.eventType === 'issue_deleted' &&
                        u.repoFullName.toLowerCase() === repoFullName.toLowerCase() &&
                        u.issueNumber === prev.number
                    );
                    if (!alreadyInEvents) {
                      updates.push({
                        itemKey: `issue_deleted:${repoFullName.toLowerCase()}:${prev.number}`,
                        eventType: 'issue_deleted',
                        accountLogin: account.githubLogin,
                        repoFullName,
                        repoShortName: repoShort,
                        repoUrl,
                        title: `Issue #${prev.number} deleted: ${truncateSummary(prev.title, 120)}`,
                        description: '',
                        url: `${repoUrl}/issues`,
                        authorLogin: account.githubLogin,
                        authorAvatarUrl: `https://github.com/${account.githubLogin}.png`,
                        authorUrl: `https://github.com/${account.githubLogin}`,
                        branch: null,
                        tag: null,
                        isPrerelease: false,
                        issueNumber: prev.number,
                        metadataFields: [{ name: 'Action', value: 'DELETED', inline: true }],
                        timestamp: new Date().toISOString()
                      });
                    }
                  }
                }
              }

              for (const issue of currentIssues) {
                const prev = prevByNum.get(issue.number);
                if (!prev) continue;

                const changedFields: string[] = [];
                if (prev.title !== issue.title) changedFields.push('Title');
                if (prev.bodyHash !== hashSnapshotText(issue.body)) changedFields.push('Description');
                if (prev.state !== issue.state) changedFields.push('State');
                if (prev.labels.join(',') !== issue.labels.join(',')) changedFields.push('Labels');

                if (changedFields.length === 0) continue;

                const alreadyInEvents = updates.some(
                  (u) =>
                    u.eventType === 'issue_modified' &&
                    u.repoFullName.toLowerCase() === repoFullName.toLowerCase() &&
                    u.issueNumber === issue.number
                );
                if (alreadyInEvents) continue;

                const actionLabel =
                  prev.state !== issue.state
                    ? issue.state === 'closed'
                      ? 'closed'
                      : 'reopened'
                    : 'modified';

                updates.push({
                  itemKey: `issue_modified:${repoFullName.toLowerCase()}:${issue.number}:${issue.updatedAt}`,
                  eventType: 'issue_modified',
                  accountLogin: account.githubLogin,
                  repoFullName,
                  repoShortName: repoShort,
                  repoUrl,
                  title: `Issue #${issue.number} ${actionLabel}: ${truncateSummary(issue.title, 120)}`,
                  description: truncateSummary(issue.body, 400),
                  url: issue.htmlUrl,
                  authorLogin: issue.userLogin,
                  authorAvatarUrl: issue.userAvatarUrl,
                  authorUrl: issue.userUrl,
                  branch: null,
                  tag: null,
                  isPrerelease: false,
                  issueNumber: issue.number,
                  previewImageUrl: extractFirstImageUrl(issue.body),
                  metadataFields: [
                    { name: 'Action', value: actionLabel.toUpperCase(), inline: true },
                    { name: 'Changed', value: changedFields.join(', '), inline: true }
                  ],
                  timestamp: issue.updatedAt
                });
              }
            }
          }

          const nextRaw = JSON.stringify(currEntries);
          if (nextRaw !== prevRaw) {
            await this.db.setMeta(snapshotKey, nextRaw);
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) throw err;
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          errors.push(msg);
          logger.warn(`Issue snapshot poll failed for ${repoFullName}:`, err);
        }
      }

      const defaultBranchCache = new Map<string, string | null>();
      const getDefaultBranch = async (repoFullName: string): Promise<string | null> => {
        const key = repoFullName.toLowerCase();
        if (defaultBranchCache.has(key)) {
          return defaultBranchCache.get(key) ?? null;
        }
        const fetched = await this.github.fetchRepoDefaultBranch(repoFullName, token);
        defaultBranchCache.set(key, fetched);
        return fetched;
      };

      const commitTargetRepos = await this.resolveTargetReposForEvents(
        account,
        rules,
        ['commits'],
        token
      );
      const directCommitUpdates: GitHubUpdate[] = [];
      const nowMs = Date.now();
      for (const repoFullName of commitTargetRepos) {
        try {
          const repoShort = repoFullName.split('/').pop() ?? repoFullName;
          const defaultBranch = await getDefaultBranch(repoFullName);
          const needsAllBranches = rules.some(
            (r) => r.enabled && r.events.includes('commits') && r.branchMode !== 'default'
          );

          const branchesToPoll: Array<{ name: string | null; headSha?: string }> = needsAllBranches
            ? await this.github.fetchRepoBranches(repoFullName, token)
            : [{ name: defaultBranch }];

          for (const branchInfo of branchesToPoll) {
            if (branchInfo.headSha) {
              const headKey = `commit:${repoFullName.toLowerCase()}:${branchInfo.headSha}`;
              if (await this.db.isItemSeen(account.guildId, account.id, headKey)) {
                continue;
              }
            }

            const recentCommits = await this.github.fetchRecentRepoCommits(
              repoFullName,
              token,
              branchInfo.name
            );
            const branchSuffix = branchInfo.name ? `:${branchInfo.name}` : '';
            for (const commit of recentCommits.reverse()) {
              const itemKey = `commit:${repoFullName.toLowerCase()}:${commit.sha}`;
              const commitAgeMs = nowMs - Date.parse(commit.timestamp);
              if (!account.baselineInitialized || commitAgeMs > DIRECT_COMMIT_MAX_AGE_MS) {
                await this.db.markItemSeen(account.guildId, account.id, itemKey);
                continue;
              }

              directCommitUpdates.push({
                itemKey,
                eventType: 'commits',
                accountLogin: account.githubLogin,
                repoFullName,
                repoShortName: repoShort,
                repoUrl: `https://github.com/${repoFullName}`,
                title: `1 new commit pushed to ${repoShort}${branchSuffix}`,
                description: '',
                url: commit.url,
                authorLogin: commit.authorLogin,
                authorAvatarUrl: commit.authorAvatarUrl,
                authorUrl: commit.authorUrl,
                branch: branchInfo.name,
                defaultBranch,
                tag: null,
                isPrerelease: false,
                commits: [
                  {
                    sha: commit.shortSha,
                    message: commit.message,
                    authorName: commit.authorName,
                    authorLogin: commit.authorLogin,
                    authorAvatarUrl: commit.authorAvatarUrl,
                    url: commit.url
                  }
                ],
                contributors: [
                  {
                    login: commit.authorLogin,
                    name: commit.authorName,
                    avatarUrl: commit.authorAvatarUrl ?? `https://github.com/${commit.authorLogin}.png`,
                    profileUrl: commit.authorUrl ?? `https://github.com/${commit.authorLogin}`
                  }
                ],
                totalCommits: 1,
                compareUrl: commit.url,
                timestamp: commit.timestamp
              });
            }
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) throw err;
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          errors.push(msg);
          logger.warn(`Direct commit poll failed for ${repoFullName}:`, err);
        }
      }

      const newestEventId = eventsResult.events[0]?.id ?? account.lastEventId;

      if (!account.baselineInitialized) {
        for (const update of updates) {
          await this.db.markItemSeen(account.guildId, account.id, update.itemKey);
          if (update.eventType === 'releases' && update.tag) {
            await this.db.markItemSeen(
              account.guildId,
              account.id,
              `release_tag:${update.repoFullName.toLowerCase()}:${update.tag.toLowerCase()}`
            );
          }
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
        return {
          sent: 0,
          detail: `${account.githubLogin}: baseline initialized (${updates.length} items)`,
          errors
        };
      }

      const batchedByRule = new Map<
        number,
        { rule: NotificationRule; updates: GitHubUpdate[] }
      >();

      const enqueueForRule = (rule: NotificationRule, update: GitHubUpdate) => {
        const entry = batchedByRule.get(rule.id);
        if (entry) {
          entry.updates.push(update);
        } else {
          batchedByRule.set(rule.id, { rule, updates: [update] });
        }
      };

      const hasDefaultBranchRule = rules.some((r) => r.enabled && r.branchMode === 'default');
      for (const update of updates) {
        if (await this.db.isItemSeen(account.guildId, account.id, update.itemKey)) {
          continue;
        }
        await this.db.markItemSeen(account.guildId, account.id, update.itemKey);

        if (
          update.itemKey.startsWith('event:') ||
          update.itemKey.startsWith('workflow:') ||
          update.itemKey.startsWith('release:')
        ) {
          const updateAgeMs = nowMs - Date.parse(update.timestamp);
          if (!Number.isNaN(updateAgeMs) && updateAgeMs > EVENT_UPDATE_MAX_AGE_MS) {
            continue;
          }
        }

        if (update.eventType === 'releases' && update.tag) {
          const releaseTagKey = `release_tag:${update.repoFullName.toLowerCase()}:${update.tag.toLowerCase()}`;
          if (await this.db.isItemSeen(account.guildId, account.id, releaseTagKey)) {
            continue;
          }
          await this.db.markItemSeen(account.guildId, account.id, releaseTagKey);
        }

        if (update.eventType === 'commits' && update.headSha) {
          const headKey = `commit:${update.repoFullName.toLowerCase()}:${update.headSha}`;
          if (await this.db.isItemSeen(account.guildId, account.id, headKey)) {
            continue;
          }
        }

        if (hasDefaultBranchRule && update.branch && !update.defaultBranch) {
          update.defaultBranch = await getDefaultBranch(update.repoFullName);
        }

        const matched = matchRules(update, rules);
        matchedCount += matched.length;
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
              update.contributors = hydrated.contributors;
              update.title = `${hydrated.totalCommits} new commit${hydrated.totalCommits === 1 ? '' : 's'} pushed to ${update.repoShortName}:${update.branch ?? 'unknown'}`;
            }
          }

          if (
            (update.eventType === 'prs' ||
              update.eventType === 'pr_created' ||
              update.eventType === 'pr_merged') &&
            update.prNumber
          ) {
            const prContributors = await this.github.fetchPullRequestContributors(
              update.repoFullName,
              update.prNumber,
              token
            );
            if (prContributors.length > 0) {
              update.contributors = mergeContributorLists(update.contributors, prContributors);
            }
          }

          if (update.eventType === 'commits') {
            if (update.headSha) {
              await this.db.markItemSeen(
                account.guildId,
                account.id,
                `commit:${update.repoFullName.toLowerCase()}:${update.headSha}`
              );
            }
            for (const c of update.commits ?? []) {
              const fullSha = c.url.split('/commit/').pop();
              if (fullSha && fullSha.length >= 7) {
                await this.db.markItemSeen(
                  account.guildId,
                  account.id,
                  `commit:${update.repoFullName.toLowerCase()}:${fullSha}`
                );
              }
            }
          }

          for (const rule of matched) {
            enqueueForRule(rule, update);
          }
        }
      }

      for (const update of directCommitUpdates) {
        if (await this.db.isItemSeen(account.guildId, account.id, update.itemKey)) {
          continue;
        }
        await this.db.markItemSeen(account.guildId, account.id, update.itemKey);

        const matched = matchRules(update, rules);
        matchedCount += matched.length;
        for (const rule of matched) {
          enqueueForRule(rule, update);
        }
      }

      for (const { rule, updates: ruleUpdates } of batchedByRule.values()) {
        const merged = mergeRuleUpdates(ruleUpdates);
        const dispatched = await this.dispatchRuleBatch(
          merged,
          rule,
          guildConfig,
          encryptionKey,
          budget,
          errors
        );
        sentCount += dispatched;
      }

      await this.db.updateAccountPollState(account.id, {
        etag: eventsResult.etag,
        lastEventId: newestEventId,
        lastPolledAt: new Date().toISOString()
      });

      return {
        sent: sentCount,
        detail: `${account.githubLogin}: events=${eventsResult.notModified ? '304' : updates.length}, commitRepos=${commitTargetRepos.length}, newCommits=${directCommitUpdates.length}, matched=${matchedCount}, sent=${sentCount}`,
        errors
      };
    } catch (error) {
      if (error instanceof SubrequestBudgetExceededError) {
        throw error;
      }
      const msg = redactSecrets(error instanceof Error ? error.message : String(error));
      errors.push(`${account.githubLogin}: ${msg}`);
      logger.warn(`Failed polling ${account.githubLogin} for guild ${account.guildId}:`, error);
      await this.db.updateAccountPollState(account.id, {
        lastPolledAt: new Date().toISOString()
      });
      return {
        sent: sentCount,
        detail: `${account.githubLogin}: failed`,
        errors
      };
    }
  }

  private async ensureAndSaveWebhook(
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
      this.env.DISCORD_TOKEN,
      this.env.DISCORD_CLIENT_ID,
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
        await this.db.updateRule(rule.id, {
          webhookId: ensured.webhookId,
          webhookTokenEnc: ensured.webhookTokenEnc
        });
      }
    } else if (
      ensured.webhookId !== guildConfig.defaultWebhookId ||
      ensured.webhookTokenEnc !== guildConfig.defaultWebhookTokenEnc
    ) {
      await this.db.setDefaultChannelWebhook(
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

  private async dispatchRuleBatch(
    updates: GitHubUpdate[],
    rule: NotificationRule,
    guildConfig: GuildConfig,
    encryptionKey: CryptoKey,
    budget: SubrequestBudget,
    errors: string[]
  ): Promise<number> {
    if (updates.length === 0) return 0;

    const targetChannelId = rule.channelId ?? guildConfig.defaultChannelId;
    if (!targetChannelId) {
      const msg = `Rule "${rule.name}": no channel configured.`;
      errors.push(msg);
      logger.warn(`Skipping notification for ${msg}`);
      return 0;
    }

    try {
      let webhookId = rule.channelId ? rule.webhookId : guildConfig.defaultWebhookId;
      let webhookTokenEnc = rule.channelId
        ? rule.webhookTokenEnc
        : guildConfig.defaultWebhookTokenEnc;

      if (!webhookId || !webhookTokenEnc) {
        const ensured = await this.ensureAndSaveWebhook(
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
          roleIds: i === 0 && pingRoles ? rule.roleIds : []
        };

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
            const refreshed = await this.ensureAndSaveWebhook(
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
            await this.db.enqueuePendingNotification({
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
        await this.db.recordRulePing(rule.id);
      }

      if (messagesSent > 0 || queuedCount > 0) {
        for (const update of updates) {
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
        }
      }

      return messagesSent;
    } catch (error) {
      if (error instanceof SubrequestBudgetExceededError) {
        throw error;
      }
      const msg = redactSecrets(error instanceof Error ? error.message : String(error));
      errors.push(`Rule "${rule.name}" webhook error: ${msg}`);
      logger.error(
        `Failed dispatching notification for rule "${rule.name}" in guild ${rule.guildId}:`,
        error
      );
      return 0;
    }
  }
}
