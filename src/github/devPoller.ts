import type { BotDatabase } from '../db/database.js';
import { DevDatabase } from '../db/devDatabase.js';
import type {
  DevDashboardSnapshot,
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
  fetchOwnedRepoExternalEvents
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
}

const DAY_MS = 24 * 60 * 60 * 1000;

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
          const sent = await this.pollDeveloperProfile(profile, encryptionKey, budget, options.guildId);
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
    scopedGuildId?: string
  ): Promise<number> {
    const token = await decryptSecret(profile.githubTokenEnc!, encryptionKey);
    const alerts: PendingDevAlert[] = [];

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

    // Determine owned repos from cached dashboard (or fetch once if absent)
    let ownedRepos: string[] = [];
    if (profile.dashboardCacheJson) {
      try {
        const snap = JSON.parse(profile.dashboardCacheJson) as DevDashboardSnapshot;
        ownedRepos = snap.repos.map((r) => r.nameWithOwner);
      } catch {
        ownedRepos = [];
      }
    } else if (
      (profile.notifyOwnedRepoChanges || profile.notifyCiFailures || profile.notifySecurityAlerts) &&
      budget.hasRemaining(4)
    ) {
      const snap = await fetchDeveloperDashboard(token, budget);
      await this.devDb.updateDashboardCache(profile.userId, snap);
      ownedRepos = snap.repos.map((r) => r.nameWithOwner);
      if (!profile.githubLogin && snap.login) {
        await this.devDb.upsertProfile(profile.userId, { githubLogin: snap.login });
      }
    }

    // 2. Owned repo external changes (excluding self)
    let updatedRepoEtags = profile.repoEventsEtags;
    if (profile.notifyOwnedRepoChanges && ownedRepos.length > 0 && profile.githubLogin) {
      const extRes = await fetchOwnedRepoExternalEvents(
        token,
        profile.githubLogin,
        ownedRepos,
        profile.repoEventsEtags,
        budget
      );
      updatedRepoEtags = extRes.updatedEtags;

      for (const ev of extRes.events) {
        if (ev.closedKind && ev.closedNumber) {
          await this.devDb.autoCompleteTodosByLink(
            profile.userId,
            ev.repoFullName,
            ev.closedNumber,
            ev.closedKind
          );
        }

        const dedupeKey = `repoev:${ev.id}`;
        if (await this.devDb.hasSeenNotification(profile.userId, dedupeKey)) continue;

        alerts.push({
          dedupeKey,
          category: 'owned_repo_changes',
          title: `📦 Repo Activity: ${ev.repoFullName}`,
          description: `${ev.summary}\n[View on GitHub](${ev.url})`,
          url: ev.url,
          color: 0x2ecc71,
          timestamp: ev.createdAt
        });
      }
    }

    // 3. Failed CI runs on owned repos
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

    // 4. Dependabot / security alerts (graceful 403 skip)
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
    }

    let sentCount = 0;
    if (alerts.length > 0) {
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
          footer: { text: 'Developer Mode • Personal Account Alert' }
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
            { embeds: [embed] },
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
      lastPolledAt: new Date().toISOString(),
      securityScopeMissing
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
