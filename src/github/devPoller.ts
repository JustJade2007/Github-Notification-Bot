import type { BotDatabase } from '../db/database.js';
import { DevDatabase } from '../db/devDatabase.js';
import type {
  DevDashboardSnapshot,
  DevDashboardWorkItem,
  DevNotificationCategory,
  DevProfile,
  DevReminder,
  DevServerSettings,
  DueReminderOffset
} from '../db/types.js';
import {
  DiscordDmError,
  createDmChannel,
  sendChannelMessage,
  sendDirectMessage
} from '../discord/api.js';
import { DM_POLL_INTERVAL_SECONDS } from '../discord/scope.js';
import { ButtonStyle, ComponentType, type APIEmbed } from '../discord/types.js';
import { getEncryptionKey, type WorkerEnv } from '../env.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import { SubrequestBudget, SubrequestBudgetExceededError } from './client.js';
import {
  fetchDependabotAlerts,
  fetchDeveloperDashboard,
  fetchDeveloperNotifications,
  fetchFailedWorkflowRuns,
  fetchOwnedRepoExternalEvents,
  fetchSecretScanningAlerts
} from './devClient.js';

export interface DevPollCycleSummary {
  profilesPolled: number;
  devNotificationsSent: number;
  remindersSent: number;
  errors: string[];
}

interface PendingDevAlert {
  dedupeKey: string;
  category: DevNotificationCategory;
  title: string;
  description: string;
  url: string;
  color: number;
  timestamp: string;
  components?: unknown[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const BACKGROUND_GRAPHQL_REFRESH_MS = 30 * 60 * 1000;

const DUE_OFFSET_MS: Record<DueReminderOffset, number> = {
  '0m': 0,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '3d': 3 * 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000
};

const DUE_OFFSET_LABELS: Record<DueReminderOffset, string> = {
  '0m': 'Due now',
  '15m': 'Due in 15 minutes',
  '1h': 'Due in 1 hour',
  '24h': 'Due in 24 hours',
  '3d': 'Due in 3 days',
  '7d': 'Due in 7 days'
};

function getIsoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function getLocalDateAndHour(now: Date, timeZone: string): { dateStr: string; hour: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit'
    }).formatToParts(now);
    const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00';
    const rawHour = Number.parseInt(get('hour'), 10);
    return {
      dateStr: `${get('year')}-${get('month')}-${get('day')}`,
      hour: rawHour === 24 ? 0 : rawHour
    };
  } catch {
    return {
      dateStr: now.toISOString().slice(0, 10),
      hour: now.getUTCHours()
    };
  }
}

function dedupeWorkItems(items: DevDashboardWorkItem[]): DevDashboardWorkItem[] {
  const seen = new Set<string>();
  const out: DevDashboardWorkItem[] = [];
  for (const item of items) {
    const key = `${item.kind}:${item.repoFullName}#${item.number}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function advanceRecurrence(iso: string, mode: 'daily' | 'weekly'): string {
  const base = Date.parse(iso);
  const start = Number.isNaN(base) ? Date.now() : base;
  const step = mode === 'weekly' ? 7 * DAY_MS : DAY_MS;
  let next = start + step;
  const now = Date.now();
  while (next <= now) {
    next += step;
  }
  return new Date(next).toISOString();
}

function buildPingLine(
  userId: string,
  serverSettings?: DevServerSettings | null
): {
  content: string;
  allowedMentions: { users: string[]; roles: string[] };
} {
  const users = [userId, ...(serverSettings?.extraPingUserIds ?? [])];
  const uniqueUsers = [...new Set(users.filter((id) => /^\d{17,22}$/.test(id)))];
  const uniqueRoles = [
    ...new Set((serverSettings?.extraPingRoleIds ?? []).filter((id) => /^\d{17,22}$/.test(id)))
  ];
  const parts = [
    ...uniqueUsers.map((id) => `<@${id}>`),
    ...uniqueRoles.map((id) => `<@&${id}>`)
  ];
  return {
    content: parts.join(' '),
    allowedMentions: { users: uniqueUsers, roles: uniqueRoles }
  };
}

function buildReminderButtons(reminderId: number): unknown[] {
  return [
    {
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          custom_id: `dev:rem:snooze:${reminderId}:15`,
          label: 'Snooze 15m'
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          custom_id: `dev:rem:snooze:${reminderId}:60`,
          label: 'Snooze 1h'
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          custom_id: `dev:rem:snooze:${reminderId}:1440`,
          label: 'Snooze 1d'
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SUCCESS,
          custom_id: `dev:rem:dismiss:${reminderId}`,
          label: 'Dismiss'
        }
      ]
    }
  ];
}

export class DeveloperPoller {
  constructor(
    private readonly db: BotDatabase,
    private readonly devDb: DevDatabase,
    private readonly env: WorkerEnv
  ) {}

  async runDevPollCycle(
    budget: SubrequestBudget,
    options: { force?: boolean; guildId?: string; userId?: string } = {}
  ): Promise<DevPollCycleSummary> {
    let profilesPolled = 0;
    let devNotificationsSent = 0;
    let remindersSent = 0;
    const errors: string[] = [];

    if (!this.env.DISCORD_TOKEN?.trim()) {
      return { profilesPolled, devNotificationsSent, remindersSent, errors };
    }

    const nowIso = new Date().toISOString();

    // 1. Deliver due reminders first
    try {
      const dueReminders = await this.devDb.listDueReminders(nowIso, 15, {
        userId: options.userId,
        guildId: options.guildId
      });
      for (const rem of dueReminders) {
        if (!budget.hasRemaining(2)) break;
        try {
          const delivered = await this.deliverReminder(rem, budget);
          if (delivered) {
            remindersSent += 1;
          }
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) break;
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          errors.push(`Reminder #${rem.id}: ${msg}`);
        }
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      errors.push(`Reminders query failed: ${msg}`);
    }

    // 1b. Automatic default due-date notifications (todos, milestones, assigned issues/PRs)
    try {
      const allProfiles = await this.devDb.listAllEnabledProfiles();
      for (const profile of allProfiles) {
        if (options.userId && profile.userId !== options.userId) continue;
        if (profile.defaultDueOffsets.length === 0) continue;
        if (!profile.autoRemindTodos && !profile.autoRemindMilestones && !profile.autoRemindIssues) {
          continue;
        }
        if (!budget.hasRemaining(2)) break;

        try {
          const autoSent = await this.processAutoDueNotifications(
            profile,
            budget,
            options.guildId
          );
          remindersSent += autoSent;
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) break;
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          errors.push(`Auto due alerts (${profile.userId}): ${msg}`);
        }
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      errors.push(`Auto due alerts query failed: ${msg}`);
    }

    // 2. Poll enabled developer profiles
    try {
      const encryptionKey = await getEncryptionKey(this.env);
      const profiles = await this.devDb.listEnabledProfiles();
      const nowMs = Date.now();
      const pollIntervalMs = DM_POLL_INTERVAL_SECONDS * 1000;

      for (const profile of profiles) {
        if (options.userId && profile.userId !== options.userId) continue;
        if (!profile.githubTokenEnc) continue;

        const lastPolledMs = profile.lastPolledAt ? Date.parse(profile.lastPolledAt) : 0;
        if (!options.force && lastPolledMs && nowMs - lastPolledMs < pollIntervalMs - 10_000) {
          continue;
        }
        if (!budget.hasRemaining(4)) break;

        try {
          const sent = await this.pollDeveloperProfile(
            profile,
            encryptionKey,
            budget,
            options.guildId,
            Boolean(options.force)
          );
          profilesPolled += 1;
          devNotificationsSent += sent;
        } catch (err) {
          if (err instanceof SubrequestBudgetExceededError) break;
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          errors.push(`Dev profile ${profile.userId}: ${msg}`);
          logger.warn(`Dev poll error for ${profile.userId}:`, msg);
        }
      }

      // Daily prune of seen notifications (>30 days)
      const lastPrune = await this.db.getMeta('dev_seen_prune_at');
      const lastPruneMs = lastPrune ? Date.parse(lastPrune) : 0;
      if (!lastPruneMs || nowMs - lastPruneMs > DAY_MS) {
        const cutoff = new Date(nowMs - 30 * DAY_MS).toISOString();
        await this.devDb.pruneOldSeenNotifications(cutoff);
        await this.db.setMeta('dev_seen_prune_at', new Date(nowMs).toISOString());
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      errors.push(`Dev profile poll failed: ${msg}`);
    }

    return { profilesPolled, devNotificationsSent, remindersSent, errors };
  }

  private async deliverReminder(rem: DevReminder, budget: SubrequestBudget): Promise<boolean> {
    const profile = await this.devDb.getProfile(rem.userId);
    const serverSettings = rem.guildId
      ? await this.devDb.getServerSettings(rem.guildId, rem.userId)
      : null;

    const targetChannelId =
      rem.channelId ??
      (serverSettings?.enabled ? serverSettings.defaultChannelId : null);

    const repeatLabel =
      rem.repeatMode === 'once' ? 'One-time' : rem.repeatMode === 'daily' ? 'Daily' : 'Weekly';
    const embed: APIEmbed = {
      color: 0x5865f2,
      title: `⏰ Developer Reminder: ${rem.title}`,
      description: rem.message || 'Your scheduled developer reminder is due.',
      fields: [
        { name: 'Repeat', value: repeatLabel, inline: true },
        {
          name: 'Scheduled',
          value: `<t:${Math.floor(Date.parse(rem.remindAt) / 1000)}:F>`,
          inline: true
        }
      ],
      timestamp: new Date().toISOString(),
      footer: { text: 'Developer Mode Reminder' }
    };
    const components = buildReminderButtons(rem.id);

    if (targetChannelId) {
      const ping = buildPingLine(rem.userId, serverSettings);
      await sendChannelMessage(
        this.env.DISCORD_TOKEN,
        targetChannelId,
        {
          content: ping.content,
          embeds: [embed],
          components,
          allowed_mentions: ping.allowedMentions
        },
        { maxRetries: 1, onSubrequest: () => budget.consume(1) }
      );
    } else {
      let dmChannelId = profile?.dmChannelId ?? null;
      if (!dmChannelId) {
        dmChannelId = await createDmChannel(this.env.DISCORD_TOKEN, rem.userId, () =>
          budget.consume(1)
        );
        await this.devDb.upsertProfile(rem.userId, { dmChannelId });
      }
      try {
        await sendDirectMessage(
          this.env.DISCORD_TOKEN,
          dmChannelId,
          { embeds: [embed], components },
          { maxRetries: 1, onSubrequest: () => budget.consume(1) }
        );
      } catch (err) {
        if (err instanceof DiscordDmError && err.status === 404) {
          dmChannelId = await createDmChannel(this.env.DISCORD_TOKEN, rem.userId, () =>
            budget.consume(1)
          );
          await this.devDb.upsertProfile(rem.userId, { dmChannelId });
          await sendDirectMessage(
            this.env.DISCORD_TOKEN,
            dmChannelId,
            { embeds: [embed], components },
            { maxRetries: 1, onSubrequest: () => budget.consume(1) }
          );
        } else {
          throw err;
        }
      }
    }

    const nowIso = new Date().toISOString();
    if (rem.repeatMode === 'daily' || rem.repeatMode === 'weekly') {
      await this.devDb.updateReminder(rem.id, {
        status: 'pending',
        remindAt: advanceRecurrence(rem.remindAt, rem.repeatMode),
        lastSentAt: nowIso
      });
    } else {
      await this.devDb.updateReminder(rem.id, {
        status: 'sent',
        lastSentAt: nowIso
      });
    }
    return true;
  }

  private async pollDeveloperProfile(
    profile: DevProfile,
    encryptionKey: CryptoKey,
    budget: SubrequestBudget,
    scopedGuildId?: string,
    force = false
  ): Promise<number> {
    const token = await decryptSecret(profile.githubTokenEnc!, encryptionKey);
    const alerts: PendingDevAlert[] = [];
    const isSilentBaseline = !profile.lastPolledAt && !force;
    const now = new Date();
    const nowMs = now.getTime();

    // 1. ETag-cached GitHub /notifications
    let notifEtag = profile.notificationsEtag;
    let notifLastModified = profile.notificationsLastModified;
    let newestNotifAt = profile.lastNotificationAt;

    if (profile.notifyReviewMentions || profile.notifyIssuePrUpdates) {
      const notifRes = await fetchDeveloperNotifications(
        token,
        notifEtag,
        notifLastModified,
        budget
      );
      notifEtag = notifRes.etag;
      notifLastModified = notifRes.lastModified;

      if (!notifRes.notModified) {
        for (const item of notifRes.notifications) {
          if (
            profile.lastNotificationAt &&
            Date.parse(item.updated_at) <= Date.parse(profile.lastNotificationAt)
          ) {
            continue;
          }
          if (!newestNotifAt || Date.parse(item.updated_at) > Date.parse(newestNotifAt)) {
            newestNotifAt = item.updated_at;
          }

          const isReviewOrMention =
            item.reason === 'review_requested' ||
            item.reason === 'mention' ||
            item.reason === 'team_mention' ||
            item.reason === 'assign';
          const category: DevNotificationCategory = isReviewOrMention
            ? 'review_mentions'
            : 'issue_pr_updates';

          if (category === 'review_mentions' && !profile.notifyReviewMentions) continue;
          if (category === 'issue_pr_updates' && !profile.notifyIssuePrUpdates) continue;

          const dedupeKey = `ghnotif:${item.id}:${item.updated_at}`;
          if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

          const webUrl = item.repository.html_url || `https://github.com/${item.repository.full_name}`;
          alerts.push({
            dedupeKey,
            category,
            title: `${isReviewOrMention ? '🔔 Review / Mention' : '💬 Issue / PR Update'}: ${item.repository.full_name}`,
            description: `**[${item.subject.title}](${webUrl})**\nReason: \`${item.reason}\` • Type: \`${item.subject.type}\``,
            url: webUrl,
            color: isReviewOrMention ? 0xeb459e : 0x5865f2,
            timestamp: item.updated_at
          });
        }
      }
    }

    // 2. Load or background-refresh GraphQL dashboard snapshot (30-min cadence, 1 API call)
    let snapshot: DevDashboardSnapshot | null = null;
    if (profile.dashboardCacheJson) {
      try {
        snapshot = JSON.parse(profile.dashboardCacheJson) as DevDashboardSnapshot;
      } catch {
        snapshot = null;
      }
    }
    const needsGraphQl =
      profile.notifyOwnedRepoChanges ||
      profile.notifyRepoCommunity ||
      profile.notifyCiFailures ||
      profile.notifySecurityAlerts ||
      profile.notifyPrLifecycle ||
      profile.notifyStaleHygiene ||
      profile.notifyDailyDigest;
    const cacheAgeMs = profile.dashboardCachedAt ? nowMs - Date.parse(profile.dashboardCachedAt) : Infinity;

    if (
      needsGraphQl &&
      (!snapshot || Number.isNaN(cacheAgeMs) || cacheAgeMs >= BACKGROUND_GRAPHQL_REFRESH_MS) &&
      budget.hasRemaining(4)
    ) {
      snapshot = await fetchDeveloperDashboard(token, budget);
      await this.devDb.updateDashboardCache(profile.userId, snapshot);
      if (!profile.githubLogin && snapshot.login) {
        await this.devDb.upsertProfile(profile.userId, { githubLogin: snapshot.login });
      }
    }

    const ownedRepos = snapshot ? snapshot.repos.map((r) => r.nameWithOwner) : [];

    // 3. Owned repo external changes & community events (excluding self, round-robin)
    let updatedRepoEtags = profile.repoEventsEtags;
    let nextRepoCursor = profile.repoPollCursor;
    if (
      (profile.notifyOwnedRepoChanges || profile.notifyRepoCommunity) &&
      ownedRepos.length > 0 &&
      profile.githubLogin
    ) {
      const extRes = await fetchOwnedRepoExternalEvents(
        token,
        profile.githubLogin,
        ownedRepos,
        profile.repoEventsEtags,
        budget,
        profile.repoPollCursor
      );
      updatedRepoEtags = extRes.updatedEtags;
      nextRepoCursor = extRes.nextCursor;

      for (const ev of extRes.events) {
        if (ev.closedKind && ev.closedNumber) {
          await this.devDb.autoCompleteTodosByLink(
            profile.userId,
            ev.repoFullName,
            ev.closedNumber,
            ev.closedKind
          );
        }

        if (ev.category === 'owned_repo_changes' && !profile.notifyOwnedRepoChanges) continue;
        if (ev.category === 'repo_community' && !profile.notifyRepoCommunity) continue;

        const dedupeKey = `repoev:${ev.id}`;
        if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

        alerts.push({
          dedupeKey,
          category: ev.category,
          title:
            ev.category === 'repo_community'
              ? `🌟 Repo Community: ${ev.repoFullName}`
              : `📦 Repo Activity: ${ev.repoFullName}`,
          description: `${ev.summary}\n[View on GitHub](${ev.url})`,
          url: ev.url,
          color: ev.category === 'repo_community' ? 0x9b59b6 : 0x2ecc71,
          timestamp: ev.createdAt
        });
      }
    }

    // 4. Failed CI runs on owned repos
    if (profile.notifyCiFailures && ownedRepos.length > 0 && budget.hasRemaining(2)) {
      const failedRuns = await fetchFailedWorkflowRuns(
        token,
        ownedRepos,
        profile.lastPolledAt,
        budget
      );
      for (const run of failedRuns) {
        const dedupeKey = `ci:${run.id}`;
        if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

        alerts.push({
          dedupeKey,
          category: 'ci_failures',
          title: `❌ CI Failed: ${run.repoFullName}`,
          description: `Workflow **${run.name}** failed on \`${run.branch}\`.\n[View Workflow Run](${run.url})`,
          url: run.url,
          color: 0xe74c3c,
          timestamp: run.createdAt
        });
      }
    }

    // 5. Dependabot & Secret Scanning alerts (graceful 403/404 skip)
    let securityScopeMissing = profile.securityScopeMissing;
    if (profile.notifySecurityAlerts && ownedRepos.length > 0 && budget.hasRemaining(2)) {
      const sec = await fetchDependabotAlerts(token, ownedRepos, budget);
      securityScopeMissing = sec.scopeMissing;
      for (const alert of sec.alerts) {
        const dedupeKey = `sec:${alert.id}`;
        if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

        alerts.push({
          dedupeKey,
          category: 'security_alerts',
          title: `🛡️ Dependabot Alert: ${alert.repoFullName}`,
          description: `Package \`${alert.packageName}\` (${alert.severity} severity)\n[View Alert](${alert.url})`,
          url: alert.url,
          color: 0xf39c12,
          timestamp: alert.createdAt
        });
      }

      if (budget.hasRemaining(2)) {
        const secretAlerts = await fetchSecretScanningAlerts(
          token,
          ownedRepos,
          budget,
          profile.repoPollCursor
        );
        for (const alert of secretAlerts) {
          const dedupeKey = `secret:${alert.id}`;
          if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

          alerts.push({
            dedupeKey,
            category: 'security_alerts',
            title: `🚨 Secret Scanning Alert: ${alert.repoFullName}`,
            description: `Exposed secret detected: **${alert.secretType}**\n[View Secret Alert](${alert.url})`,
            url: alert.url,
            color: 0xe74c3c,
            timestamp: alert.createdAt
          });
        }
      }
    }

    // 6. PR Lifecycle alerts (0 extra API calls from GraphQL snapshot)
    if (profile.notifyPrLifecycle && snapshot) {
      const myPrs = dedupeWorkItems([...(snapshot.authoredPrs ?? []), ...snapshot.assignedPrs]);
      for (const pr of myPrs) {
        if (
          !pr.isDraft &&
          pr.reviewDecision === 'APPROVED' &&
          pr.ciState === 'SUCCESS' &&
          pr.mergeable !== 'CONFLICTING'
        ) {
          const dedupeKey = `prlife:ready:${pr.repoFullName}#${pr.number}`;
          if (!(await this.devDb.hasSeenNotification(profile.userId, dedupeKey))) {
            alerts.push({
              dedupeKey,
              category: 'pr_lifecycle',
              title: `✅ PR Ready to Merge: ${pr.repoFullName}#${pr.number}`,
              description: `**[${pr.title}](${pr.url})**\nApproved with passing CI checks and no merge conflicts.`,
              url: pr.url,
              color: 0x2ecc71,
              timestamp: pr.updatedAt
            });
          }
        }

        if (pr.mergeable === 'CONFLICTING') {
          const dedupeKey = `prlife:conflict:${pr.repoFullName}#${pr.number}`;
          if (!(await this.devDb.hasSeenNotification(profile.userId, dedupeKey))) {
            alerts.push({
              dedupeKey,
              category: 'pr_lifecycle',
              title: `⚠️ Merge Conflict: ${pr.repoFullName}#${pr.number}`,
              description: `**[${pr.title}](${pr.url})** has merge conflicts that need resolving.`,
              url: pr.url,
              color: 0xe74c3c,
              timestamp: pr.updatedAt
            });
          }
        }

        if (pr.reviewDecision === 'CHANGES_REQUESTED') {
          const dedupeKey = `prlife:changes:${pr.repoFullName}#${pr.number}:${pr.updatedAt}`;
          if (!(await this.devDb.hasSeenNotification(profile.userId, dedupeKey))) {
            alerts.push({
              dedupeKey,
              category: 'pr_lifecycle',
              title: `📝 Changes Requested: ${pr.repoFullName}#${pr.number}`,
              description: `A reviewer requested changes on **[${pr.title}](${pr.url})**.`,
              url: pr.url,
              color: 0xf39c12,
              timestamp: pr.updatedAt
            });
          }
        }
      }
    }

    // 7. Stale & Overdue Hygiene alerts (0 extra API calls, deduplicated weekly)
    if (profile.notifyStaleHygiene && snapshot) {
      const weekKey = getIsoWeekKey(now);
      const stalePrMs = Math.max(1, profile.staleDaysThreshold) * DAY_MS;

      for (const rev of snapshot.reviewRequestedPrs) {
        const updatedMs = Date.parse(rev.updatedAt);
        if (!Number.isNaN(updatedMs) && nowMs - updatedMs >= 48 * HOUR_MS) {
          const dedupeKey = `stale:review:${rev.repoFullName}#${rev.number}:${weekKey}`;
          if (!(await this.devDb.hasSeenNotification(profile.userId, dedupeKey))) {
            const hrs = Math.floor((nowMs - updatedMs) / HOUR_MS);
            alerts.push({
              dedupeKey,
              category: 'stale_hygiene',
              title: `⏳ Pending Review (${hrs}h): ${rev.repoFullName}#${rev.number}`,
              description: `**[${rev.title}](${rev.url})** has been awaiting your review since <t:${Math.floor(updatedMs / 1000)}:R>.`,
              url: rev.url,
              color: 0xf39c12,
              timestamp: rev.updatedAt
            });
          }
        }
      }

      const myPrs = dedupeWorkItems([...(snapshot.authoredPrs ?? []), ...snapshot.assignedPrs]);
      for (const pr of myPrs) {
        const updatedMs = Date.parse(pr.updatedAt);
        if (!Number.isNaN(updatedMs) && nowMs - updatedMs >= stalePrMs) {
          const dedupeKey = `stale:pr:${pr.repoFullName}#${pr.number}:${weekKey}`;
          if (!(await this.devDb.hasSeenNotification(profile.userId, dedupeKey))) {
            const days = Math.floor((nowMs - updatedMs) / DAY_MS);
            alerts.push({
              dedupeKey,
              category: 'stale_hygiene',
              title: `🕸️ Stale Open PR (${days}d): ${pr.repoFullName}#${pr.number}`,
              description: `**[${pr.title}](${pr.url})** has had no activity for ${days} days.`,
              url: pr.url,
              color: 0x95a5a6,
              timestamp: pr.updatedAt
            });
          }
        }
      }
    }

    // 8. Daily Maintainer Digest (0 extra API calls, once per local day)
    let updatedDigestDate = profile.lastDigestDate;
    if (profile.notifyDailyDigest && !isSilentBaseline) {
      const { dateStr, hour } = getLocalDateAndHour(now, profile.timezone);
      if (hour >= profile.dailyDigestHour && profile.lastDigestDate !== dateStr) {
        updatedDigestDate = dateStr;
        const myPrs = snapshot
          ? dedupeWorkItems([...(snapshot.authoredPrs ?? []), ...snapshot.assignedPrs])
          : [];
        const readyCount = myPrs.filter(
          (p) =>
            !p.isDraft &&
            p.reviewDecision === 'APPROVED' &&
            p.ciState === 'SUCCESS' &&
            p.mergeable !== 'CONFLICTING'
        ).length;
        const conflictCount = myPrs.filter((p) => p.mergeable === 'CONFLICTING').length;
        const reviewCount = snapshot?.reviewRequestedPrs.length ?? 0;
        const inProgressCount = snapshot
          ? dedupeWorkItems([...snapshot.assignedIssues, ...(snapshot.activeIssues ?? [])]).filter(
              (i) => i.isInProgress
            ).length
          : 0;
        const pendingTodos = await this.devDb.listPendingTodosForUser(
          profile.userId,
          scopedGuildId ?? null
        );
        const overdueTodos = pendingTodos.filter(
          (t) => t.dueAt && !Number.isNaN(Date.parse(t.dueAt)) && Date.parse(t.dueAt) < nowMs
        ).length;

        const actionableTotal =
          readyCount + conflictCount + reviewCount + inProgressCount + pendingTodos.length;

        if (actionableTotal > 0) {
          const summaryLines = [
            readyCount > 0 ? `• ✅ **${readyCount}** PR(s) ready to merge` : null,
            conflictCount > 0 ? `• ⚠️ **${conflictCount}** PR(s) with merge conflicts` : null,
            reviewCount > 0 ? `• 👀 **${reviewCount}** PR(s) awaiting your review` : null,
            inProgressCount > 0 ? `• 🚧 **${inProgressCount}** in-progress issue(s)` : null,
            pendingTodos.length > 0
              ? `• 📝 **${pendingTodos.length}** pending todo(s)${overdueTodos > 0 ? ` (**${overdueTodos}** overdue)` : ''}`
              : null
          ].filter(Boolean);

          alerts.push({
            dedupeKey: `digest:${dateStr}`,
            category: 'daily_digest',
            title: `☀️ Daily Maintainer Briefing (${dateStr})`,
            description: summaryLines.join('\n'),
            url: 'https://github.com/notifications',
            color: 0x5865f2,
            timestamp: now.toISOString(),
            components: [
              {
                type: ComponentType.ACTION_ROW,
                components: [
                  {
                    type: ComponentType.BUTTON,
                    style: ButtonStyle.PRIMARY,
                    custom_id: 'dev:nav:dash:tasks',
                    label: 'Open Dashboard'
                  },
                  {
                    type: ComponentType.BUTTON,
                    style: ButtonStyle.SECONDARY,
                    custom_id: 'dev:nav:todo',
                    label: 'Open Todo Lists'
                  }
                ]
              }
            ]
          });
        }
      }
    }

    let sentCount = 0;
    if (isSilentBaseline) {
      // Quiet first run: record baseline without flooding historical alerts
      for (const alert of alerts) {
        await this.devDb.markSeenNotification(profile.userId, alert.dedupeKey);
      }
    } else if (alerts.length > 0) {
      const serverTargets = (await this.devDb.listServerSettingsForUser(profile.userId)).filter(
        (s) => !scopedGuildId || s.guildId === scopedGuildId
      );
      const activeServerTargets = serverTargets.filter(
        (s) => s.enabled && (s.defaultChannelId || Object.keys(s.categoryChannels).length > 0)
      );

      for (const alert of alerts.slice(0, 10)) {
        if (!budget.hasRemaining(1)) break;

        const embed: APIEmbed = {
          color: alert.color,
          title: alert.title,
          description: alert.description,
          url: alert.url,
          timestamp: alert.timestamp,
          footer: { text: 'Developer Mode • Automated Maintainer Alert' }
        };

        let delivered = false;
        if (activeServerTargets.length > 0) {
          for (const target of activeServerTargets) {
            const channelId = target.categoryChannels[alert.category] ?? target.defaultChannelId;
            if (!channelId) continue;
            const ping = buildPingLine(profile.userId, target);
            await sendChannelMessage(
              this.env.DISCORD_TOKEN,
              channelId,
              {
                content: ping.content,
                embeds: [embed],
                components: alert.components,
                allowed_mentions: ping.allowedMentions
              },
              { maxRetries: 1, onSubrequest: () => budget.consume(1) }
            );
            delivered = true;
          }
        }

        if (!delivered && !scopedGuildId) {
          let dmChannelId = profile.dmChannelId;
          if (!dmChannelId) {
            dmChannelId = await createDmChannel(this.env.DISCORD_TOKEN, profile.userId, () =>
              budget.consume(1)
            );
            await this.devDb.upsertProfile(profile.userId, { dmChannelId });
          }
          await sendDirectMessage(
            this.env.DISCORD_TOKEN,
            dmChannelId,
            { embeds: [embed], components: alert.components },
            { maxRetries: 1, onSubrequest: () => budget.consume(1) }
          );
          delivered = true;
        }

        if (delivered) {
          await this.devDb.markSeenNotification(profile.userId, alert.dedupeKey);
          sentCount += 1;
        }
      }
    }

    await this.devDb.updatePollState(profile.userId, {
      notificationsEtag: notifEtag,
      notificationsLastModified: notifLastModified,
      repoEventsEtags: updatedRepoEtags,
      lastNotificationAt: newestNotifAt,
      lastPolledAt: now.toISOString(),
      securityScopeMissing,
      lastDigestDate: updatedDigestDate,
      repoPollCursor: nextRepoCursor
    });

    return sentCount;
  }

  private async processAutoDueNotifications(
    profile: DevProfile,
    budget: SubrequestBudget,
    scopedGuildId?: string
  ): Promise<number> {
    const nowMs = Date.now();
    const candidates: Array<{
      kind: 'todo' | 'milestone' | 'issue';
      id: string;
      title: string;
      dueAt: string;
      url?: string;
      subtitle?: string;
    }> = [];

    if (profile.autoRemindTodos) {
      const todos = await this.devDb.listPendingTodosForUser(profile.userId, scopedGuildId ?? null);
      for (const t of todos) {
        if (t.dueAt) {
          candidates.push({
            kind: 'todo',
            id: String(t.id),
            title: t.title,
            dueAt: t.dueAt,
            subtitle: t.linkedRepo ? `Todo #${t.id} • ${t.linkedRepo}` : `Todo #${t.id}`
          });
        }
      }
    }

    let snapshot: DevDashboardSnapshot | null = null;
    if (profile.dashboardCacheJson) {
      try {
        snapshot = JSON.parse(profile.dashboardCacheJson) as DevDashboardSnapshot;
      } catch {
        snapshot = null;
      }
    }

    if (profile.autoRemindMilestones) {
      const milestones = await this.devDb.listAccessibleMilestones(
        profile.userId,
        scopedGuildId ?? null
      );
      for (const m of milestones) {
        if (m.state === 'open' && m.dueAt) {
          candidates.push({
            kind: 'milestone',
            id: `local:${m.id}`,
            title: m.title,
            dueAt: m.dueAt,
            subtitle: m.repoFullName ? `Milestone • ${m.repoFullName}` : 'Bot Milestone'
          });
        }
      }
      for (const gm of snapshot?.githubMilestones ?? []) {
        if (gm.dueOn) {
          candidates.push({
            kind: 'milestone',
            id: `gh:${gm.repoFullName}:${gm.number}`,
            title: gm.title,
            dueAt: gm.dueOn,
            url: gm.url,
            subtitle: `GitHub Milestone • ${gm.repoFullName}`
          });
        }
      }
    }

    if (profile.autoRemindIssues && snapshot) {
      for (const item of [...snapshot.assignedIssues, ...snapshot.assignedPrs]) {
        if (item.milestoneDueOn) {
          candidates.push({
            kind: 'issue',
            id: `${item.repoFullName}#${item.number}`,
            title: `${item.repoFullName}#${item.number}: ${item.title}`,
            dueAt: item.milestoneDueOn,
            url: item.url,
            subtitle: `Milestone: ${item.milestoneTitle ?? 'Due'}`
          });
        }
      }
    }

    if (candidates.length === 0) return 0;

    const serverTargets = (await this.devDb.listServerSettingsForUser(profile.userId)).filter(
      (s) => (!scopedGuildId || s.guildId === scopedGuildId) && s.enabled && s.defaultChannelId
    );

    let sent = 0;
    for (const item of candidates) {
      const dueMs = Date.parse(item.dueAt);
      if (Number.isNaN(dueMs) || dueMs + DAY_MS < nowMs) continue;

      for (const offset of profile.defaultDueOffsets) {
        if (!budget.hasRemaining(1)) return sent;
        const triggerMs = dueMs - (DUE_OFFSET_MS[offset] ?? 0);
        if (triggerMs > nowMs) continue;

        const dedupeKey = `autodue:${item.kind}:${item.id}:${offset}:${item.dueAt}`;
        if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

        const embed: APIEmbed = {
          color: offset === '0m' || offset === '15m' ? 0xe74c3c : 0xf39c12,
          title: `📅 ${DUE_OFFSET_LABELS[offset] ?? 'Due Soon'}: ${item.title}`.slice(0, 256),
          description: [
            item.subtitle ? `**Source:** ${item.subtitle}` : null,
            `**Due:** <t:${Math.floor(dueMs / 1000)}:F> (<t:${Math.floor(dueMs / 1000)}:R>)`,
            item.url ? `[Open on GitHub](${item.url})` : null
          ]
            .filter(Boolean)
            .join('\n'),
          url: item.url,
          timestamp: new Date().toISOString(),
          footer: { text: 'Developer Mode • Default Due-Date Alert' }
        };

        let delivered = false;
        if (serverTargets.length > 0) {
          for (const target of serverTargets) {
            if (!target.defaultChannelId) continue;
            const ping = buildPingLine(profile.userId, target);
            await sendChannelMessage(
              this.env.DISCORD_TOKEN,
              target.defaultChannelId,
              {
                content: ping.content,
                embeds: [embed],
                allowed_mentions: ping.allowedMentions
              },
              { maxRetries: 1, onSubrequest: () => budget.consume(1) }
            );
            delivered = true;
          }
        } else if (!scopedGuildId) {
          let dmChannelId = profile.dmChannelId;
          if (!dmChannelId) {
            dmChannelId = await createDmChannel(this.env.DISCORD_TOKEN, profile.userId, () =>
              budget.consume(1)
            );
            await this.devDb.upsertProfile(profile.userId, { dmChannelId });
          }
          await sendDirectMessage(
            this.env.DISCORD_TOKEN,
            dmChannelId,
            { embeds: [embed] },
            { maxRetries: 1, onSubrequest: () => budget.consume(1) }
          );
          delivered = true;
        }

        if (delivered) {
          await this.devDb.markSeenNotification(profile.userId, dedupeKey);
          sent += 1;
        }
      }
    }

    return sent;
  }
}
