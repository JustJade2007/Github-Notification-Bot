import { DevDatabase } from '../db/devDatabase.js';
import {
  ALL_DEV_NOTIFICATION_CATEGORIES,
  ALL_DUE_REMINDER_OFFSETS,
  ALL_TODO_STAGES,
  type DevDashboardSnapshot,
  type DevNotificationCategory,
  type DevProfile,
  type DevServerSettings,
  type DevTodo,
  type DevVisibility,
  type DueReminderOffset,
  type GuildConfig,
  type ReminderRepeatMode,
  type TodoPriority,
  type TodoStage
} from '../db/types.js';
import { editInteractionResponse, verifyUserCanChatInChannel } from '../discord/api.js';
import { isBotAdmin } from '../discord/permissions.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeDeveloperPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import {
  ButtonStyle,
  ChannelType,
  ComponentType,
  type APIEmbed,
  type APIInteraction
} from '../discord/types.js';
import { getDefaultPollInterval, getEncryptionKey } from '../env.js';
import { fetchAuthenticatedUser, fetchDeveloperDashboard } from '../github/devClient.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import {
  deferredEphemeral,
  ephemeralMessage,
  ephemeralText,
  getActorIdentity,
  modalResponse,
  updateMessage,
  type CommandContext
} from './types.js';

export type DevDashboardTab = 'tasks' | 'prs_issues' | 'repos' | 'milestones';
export type DevWorkFilterType =
  | 'all'
  | 'active_prs'
  | 'prs'
  | 'review_requested'
  | 'in_progress_issues'
  | 'issues';

const DASHBOARD_CACHE_TTL_MS = 10 * 60 * 1000;

const STAGE_LABELS: Record<TodoStage, string> = {
  backlog: 'Backlog',
  todo: 'Todo',
  in_progress: 'In Progress',
  in_review: 'In Review',
  blocked: 'Blocked',
  completed: 'Completed'
};

const STAGE_EMOJI: Record<TodoStage, string> = {
  backlog: '📥',
  todo: '📝',
  in_progress: '🚧',
  in_review: '👀',
  blocked: '⛔',
  completed: '✅'
};

const CATEGORY_LABELS: Record<DevNotificationCategory, string> = {
  owned_repo_changes: 'Owned Repo Changes (pushes, PRs, reviews)',
  issue_pr_updates: 'Issue & PR Updates (inbox)',
  review_mentions: 'Review Requests & @Mentions',
  ci_failures: 'Failed CI / Workflows',
  security_alerts: 'Security & Secret Alerts',
  pr_lifecycle: 'PR Lifecycle (Ready, Conflicts, Changes)',
  repo_community: 'Repo Community (Releases, Forks, Tags)',
  stale_hygiene: 'Stale PRs, Reviews & Overdue Hygiene',
  daily_digest: 'Daily Maintainer Digest'
};

const DIGEST_HOUR_OPTIONS = [7, 8, 9, 10, 12, 18] as const;

function isCategoryEnabled(profile: DevProfile, cat: DevNotificationCategory): boolean {
  switch (cat) {
    case 'owned_repo_changes':
      return profile.notifyOwnedRepoChanges;
    case 'issue_pr_updates':
      return profile.notifyIssuePrUpdates;
    case 'review_mentions':
      return profile.notifyReviewMentions;
    case 'ci_failures':
      return profile.notifyCiFailures;
    case 'security_alerts':
      return profile.notifySecurityAlerts;
    case 'pr_lifecycle':
      return profile.notifyPrLifecycle;
    case 'repo_community':
      return profile.notifyRepoCommunity;
    case 'stale_hygiene':
      return profile.notifyStaleHygiene;
    case 'daily_digest':
      return profile.notifyDailyDigest;
  }
}

function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

const DUE_OFFSET_OPTIONS: Array<{ value: DueReminderOffset; label: string }> = [
  { value: '0m', label: 'At due time' },
  { value: '15m', label: '15 minutes before due' },
  { value: '1h', label: '1 hour before due' },
  { value: '24h', label: '24 hours before due' },
  { value: '3d', label: '3 days before due' },
  { value: '7d', label: '7 days before due' }
];

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).formatToParts(date);
    const get = (t: string): number =>
      Number.parseInt(parts.find((p) => p.type === t)?.value ?? '0', 10);
    const utcFromTz = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') === 24 ? 0 : get('hour'),
      get('minute'),
      get('second')
    );
    return utcFromTz - date.getTime();
  } catch {
    return 0;
  }
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function parseReminderTime(
  rawInput: string,
  timezone = 'UTC',
  dueAt?: string | null
): string | null {
  const input = rawInput.trim();
  if (!input) return null;

  // Relative to now: +15m, +2h, +1d, +1w
  const relMatch = /^\+(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)$/i.exec(input);
  if (relMatch) {
    const amount = Number.parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]![0]!.toLowerCase();
    const mult =
      unit === 'm'
        ? 60_000
        : unit === 'h'
          ? 3_600_000
          : unit === 'd'
            ? 86_400_000
            : 7 * 86_400_000;
    return new Date(Date.now() + amount * mult).toISOString();
  }

  // Relative to due date: "24h before due", "1d before due", "30m before due"
  const beforeMatch =
    /^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days)\s*before(?:\s+due)?$/i.exec(input);
  if (beforeMatch && dueAt) {
    const dueMs = Date.parse(dueAt);
    if (!Number.isNaN(dueMs)) {
      const amount = Number.parseInt(beforeMatch[1]!, 10);
      const unit = beforeMatch[2]![0]!.toLowerCase();
      const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
      return new Date(dueMs - amount * mult).toISOString();
    }
  }

  // YYYY-MM-DD [HH:MM]
  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2}))?$/.exec(input);
  if (dtMatch) {
    const year = Number.parseInt(dtMatch[1]!, 10);
    const month = Number.parseInt(dtMatch[2]!, 10);
    const day = Number.parseInt(dtMatch[3]!, 10);
    const hour = dtMatch[4] ? Number.parseInt(dtMatch[4], 10) : 9;
    const minute = dtMatch[5] ? Number.parseInt(dtMatch[5], 10) : 0;
    const naiveUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
    const offset = getTimeZoneOffsetMs(naiveUtc, timezone);
    return new Date(naiveUtc.getTime() - offset).toISOString();
  }

  const parsed = Date.parse(input);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }

  return null;
}

function formatDueUnix(iso: string | null): string {
  if (!iso) return 'None';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return `<t:${Math.floor(ms / 1000)}:R>`;
}

function progressBar(done: number, total: number): string {
  if (total <= 0) return '[░░░░░] 0/0';
  const filled = Math.round((done / total) * 5);
  return `[${'█'.repeat(filled)}${'░'.repeat(5 - filled)}] ${done}/${total}`;
}

export async function getOrRefreshDashboardSnapshot(
  ctx: CommandContext,
  devDb: DevDatabase,
  profile: DevProfile,
  forceRefresh = false
): Promise<{ snapshot: DevDashboardSnapshot | null; error?: string }> {
  if (!profile.githubTokenEnc) {
    return { snapshot: null };
  }

  if (!forceRefresh && profile.dashboardCacheJson && profile.dashboardCachedAt) {
    const ageMs = Date.now() - Date.parse(profile.dashboardCachedAt);
    if (!Number.isNaN(ageMs) && ageMs < DASHBOARD_CACHE_TTL_MS) {
      try {
        return { snapshot: JSON.parse(profile.dashboardCacheJson) as DevDashboardSnapshot };
      } catch {
        // Fall through to refresh
      }
    }
  }

  try {
    const encryptionKey = await getEncryptionKey(ctx.env);
    const token = await decryptSecret(profile.githubTokenEnc, encryptionKey);
    const snapshot = await fetchDeveloperDashboard(token);
    await devDb.updateDashboardCache(profile.userId, snapshot);
    if (snapshot.login && snapshot.login !== profile.githubLogin) {
      await devDb.upsertProfile(profile.userId, { githubLogin: snapshot.login });
    }
    return { snapshot };
  } catch (err) {
    return {
      snapshot: null,
      error: err instanceof Error ? err.message : 'Failed to fetch GitHub dashboard.'
    };
  }
}

function buildNavRow(active: 'dash' | 'todo' | 'rem' | 'cfg'): unknown {
  return {
    type: ComponentType.ACTION_ROW,
    components: [
      {
        type: ComponentType.BUTTON,
        style: active === 'dash' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:nav:dash:tasks',
        label: 'Dashboard'
      },
      {
        type: ComponentType.BUTTON,
        style: active === 'todo' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:nav:todo',
        label: 'Todo Lists'
      },
      {
        type: ComponentType.BUTTON,
        style: active === 'rem' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:nav:rem',
        label: 'Reminders'
      },
      {
        type: ComponentType.BUTTON,
        style: active === 'cfg' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:nav:cfg',
        label: 'Dev Settings'
      }
    ]
  };
}

export function buildDevSetupPanel(params: {
  profile: DevProfile;
  guildConfig: GuildConfig;
  serverSettings: DevServerSettings | null;
  isDm: boolean;
  hasImportableDmPat: boolean;
  notice?: string;
}) {
  const { profile, serverSettings, isDm, hasImportableDmPat, notice } = params;
  const fields = [
    {
      name: 'Developer Mode',
      value: profile.enabled ? 'Enabled' : 'Disabled',
      inline: true
    },
    {
      name: 'GitHub Account',
      value: profile.githubLogin ? `\`${profile.githubLogin}\`` : 'Not linked',
      inline: true
    },
    {
      name: 'Personal PAT',
      value: profile.githubTokenEnc ? 'Configured (encrypted)' : 'Not set',
      inline: true
    },
    {
      name: 'Timezone',
      value: `\`${profile.timezone}\``,
      inline: true
    }
  ];

  if (!isDm) {
    fields.push({
      name: 'Server Alert Channel',
      value: serverSettings?.defaultChannelId
        ? `<#${serverSettings.defaultChannelId}> (auto-pings you)`
        : 'DM fallback (no server channel selected)',
      inline: true
    });
  } else {
    fields.push({
      name: 'Delivery',
      value: 'Direct Messages (DM)',
      inline: true
    });
  }

  const embed: APIEmbed = {
    color: profile.enabled ? 0x2ecc71 : 0x5865f2,
    title: 'Developer Mode Setup',
    description: notice
      ? `${notice}\n\nConfigure your personal GitHub PAT, timezone, and delivery channel for Developer Mode.`
      : 'Developer Mode gives you a personal GitHub Dashboard, Todo Lists, Milestones, Reminders, and Account Alerts.',
    fields,
    footer: { text: 'Developer Mode • Separate from server notification rules' }
  };

  const actionButtons: unknown[] = [
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: 'dev:setup:pat_btn',
      label: profile.githubTokenEnc ? 'Update GitHub PAT' : 'Set GitHub PAT'
    }
  ];
  if (!profile.githubTokenEnc && hasImportableDmPat) {
    actionButtons.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.SUCCESS,
      custom_id: 'dev:setup:import_dm_pat',
      label: 'Import DM PAT'
    });
  }
  actionButtons.push(
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: 'dev:setup:tz_btn',
      label: 'Set Timezone'
    },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: 'dev:wiz:step:1',
      label: 'Setup Walkthrough'
    }
  );

  const components: unknown[] = [
    { type: ComponentType.ACTION_ROW, components: actionButtons }
  ];

  if (!isDm) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.CHANNEL_SELECT,
          custom_id: 'dev:setup:channel',
          placeholder: 'Select a server channel you can chat in (optional)',
          channel_types: [ChannelType.GUILD_TEXT, 5]
        }
      ]
    });
  }

  components.push(buildNavRow('cfg'));

  return { embeds: [embed], components };
}

export function buildDevSetupWizard(params: {
  step: 1 | 2 | 3;
  profile: DevProfile;
  guildConfig: GuildConfig;
  serverSettings: DevServerSettings | null;
  isDm: boolean;
  hasImportableDmPat: boolean;
  notice?: string;
}) {
  const { step, profile, serverSettings, isDm, hasImportableDmPat, notice } = params;

  if (step === 1) {
    const lines: string[] = [];
    if (notice) lines.push(notice, '');
    lines.push(
      'Welcome to **Developer Mode**! Everything starts **OFF** by default so you only enable what you want.',
      '',
      `**Step 1 of 3 — Connect GitHub & Delivery**`,
      `• **GitHub Account:** ${profile.githubLogin ? `\`${profile.githubLogin}\`` : 'Not linked'}`,
      `• **Personal PAT:** ${profile.githubTokenEnc ? 'Configured (encrypted)' : 'Not set'}`,
      `• **Timezone:** \`${profile.timezone}\``,
      isDm
        ? '• **Delivery:** Direct Messages (DM)'
        : `• **Server Channel:** ${serverSettings?.defaultChannelId ? `<#${serverSettings.defaultChannelId}>` : 'DM fallback (optional)'}`
    );

    const row1: unknown[] = [
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.PRIMARY,
        custom_id: 'dev:setup:pat_btn',
        label: profile.githubTokenEnc ? 'Update GitHub PAT' : 'Set GitHub PAT'
      }
    ];
    if (!profile.githubTokenEnc && hasImportableDmPat) {
      row1.push({
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: 'dev:setup:import_dm_pat',
        label: 'Import DM PAT'
      });
    }
    row1.push(
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: 'dev:setup:tz_btn',
        label: 'Set Timezone'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: 'dev:wiz:step:2',
        label: 'Next: Notifications →'
      }
    );

    const components: unknown[] = [{ type: ComponentType.ACTION_ROW, components: row1 }];
    if (!isDm) {
      components.push({
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.CHANNEL_SELECT,
            custom_id: 'dev:setup:channel',
            placeholder: 'Select a server channel you can chat in (optional)',
            channel_types: [ChannelType.GUILD_TEXT, 5]
          }
        ]
      });
    }

    return {
      embeds: [
        {
          color: 0x5865f2,
          title: 'Developer Mode Setup — Step 1/3',
          description: lines.join('\n').slice(0, 4000),
          footer: { text: 'Step 1/3 • All automated notifications start OFF until you enable them' }
        } satisfies APIEmbed
      ],
      components
    };
  }

  if (step === 2) {
    const lines: string[] = [];
    if (notice) lines.push(notice, '');
    lines.push(
      '**Step 2 of 3 — Choose Automated Maintainer Notifications**',
      'Select any categories below (all start **OFF** by default), or click **Enable All Recommended**.',
      ''
    );
    for (const cat of ALL_DEV_NOTIFICATION_CATEGORIES) {
      const on = isCategoryEnabled(profile, cat);
      lines.push(`• ${on ? '✅' : '⬜'} **${CATEGORY_LABELS[cat]}**: ${on ? 'ON' : 'OFF'}`);
    }

    return {
      embeds: [
        {
          color: 0x5865f2,
          title: 'Developer Mode Setup — Step 2/3',
          description: lines.join('\n').slice(0, 4000),
          footer: { text: 'Step 2/3 • Automated alerts silently baseline on first poll (no spam)' }
        } satisfies APIEmbed
      ],
      components: [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.STRING_SELECT,
              custom_id: 'dev:wiz:cats',
              placeholder: 'Select automated notifications to enable (multi-select)',
              min_values: 0,
              max_values: ALL_DEV_NOTIFICATION_CATEGORIES.length,
              options: ALL_DEV_NOTIFICATION_CATEGORIES.map((cat) => ({
                label: CATEGORY_LABELS[cat].slice(0, 100),
                value: cat,
                default: isCategoryEnabled(profile, cat)
              }))
            }
          ]
        },
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.BUTTON,
              style: ButtonStyle.PRIMARY,
              custom_id: 'dev:wiz:enable_all',
              label: 'Enable All Recommended'
            },
            {
              type: ComponentType.BUTTON,
              style: ButtonStyle.SECONDARY,
              custom_id: 'dev:wiz:clear_all',
              label: 'Turn All Off'
            },
            {
              type: ComponentType.BUTTON,
              style: ButtonStyle.SECONDARY,
              custom_id: 'dev:wiz:step:1',
              label: '← Back'
            },
            {
              type: ComponentType.BUTTON,
              style: ButtonStyle.SUCCESS,
              custom_id: 'dev:wiz:step:3',
              label: 'Next: Schedule →'
            }
          ]
        }
      ]
    };
  }

  // Step 3: Due-date reminders, digest schedule & finish
  const autoTargets: string[] = [];
  if (profile.autoRemindTodos) autoTargets.push('Todos');
  if (profile.autoRemindMilestones) autoTargets.push('Milestones');
  if (profile.autoRemindIssues) autoTargets.push('Assigned Issues/PRs');

  const lines: string[] = [];
  if (notice) lines.push(notice, '');
  lines.push(
    '**Step 3 of 3 — Due-Date Alerts & Daily Digest Schedule**',
    `• **Default Due Alerts:** ${
      profile.defaultDueOffsets.length > 0
        ? profile.defaultDueOffsets.map((o) => `\`${o}\``).join(', ')
        : 'OFF'
    }`,
    `• **Auto-Remind Targets:** ${autoTargets.length > 0 ? autoTargets.join(', ') : 'None (OFF)'}`,
    `• **Daily Digest Time:** \`${formatHourLabel(profile.dailyDigestHour)}\` (${profile.timezone})`,
    '',
    'Click **Finish Setup** when ready — you can change any setting anytime in `/dev settings`.'
  );

  return {
    embeds: [
      {
        color: 0x2ecc71,
        title: 'Developer Mode Setup — Step 3/3',
        description: lines.join('\n').slice(0, 4000),
        footer: { text: 'Step 3/3 • Click Finish Setup to complete walkthrough' }
      } satisfies APIEmbed
    ],
    components: [
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: 'dev:wiz:due_offsets',
            placeholder: 'Default due-date alert times (optional, multi-select)',
            min_values: 0,
            max_values: DUE_OFFSET_OPTIONS.length,
            options: DUE_OFFSET_OPTIONS.map((opt) => ({
              label: opt.label,
              value: opt.value,
              default: profile.defaultDueOffsets.includes(opt.value)
            }))
          }
        ]
      },
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: 'dev:wiz:auto_targets',
            placeholder: 'Auto-remind on due dates for... (optional)',
            min_values: 0,
            max_values: 3,
            options: [
              { label: 'Todos with due dates', value: 'todos', default: profile.autoRemindTodos },
              {
                label: 'Milestones with due dates',
                value: 'milestones',
                default: profile.autoRemindMilestones
              },
              {
                label: 'Assigned GitHub Issues & PRs',
                value: 'issues',
                default: profile.autoRemindIssues
              }
            ]
          }
        ]
      },
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: 'dev:wiz:digest_hour',
            placeholder: 'Daily Maintainer Digest hour',
            options: DIGEST_HOUR_OPTIONS.map((hr) => ({
              label: `Daily Digest at ${formatHourLabel(hr)}`,
              value: String(hr),
              default: profile.dailyDigestHour === hr
            }))
          }
        ]
      },
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.SUCCESS,
            custom_id: 'dev:wiz:finish',
            label: 'Finish Setup'
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.SECONDARY,
            custom_id: 'dev:wiz:step:2',
            label: '← Back'
          }
        ]
      }
    ]
  };
}

function formatCiBadge(ciState?: string | null): string {
  if (!ciState) return '';
  const s = ciState.toUpperCase();
  if (s === 'SUCCESS') return ' ✅';
  if (s === 'FAILURE' || s === 'ERROR') return ' ❌';
  if (s === 'PENDING' || s === 'EXPECTED') return ' ⏳';
  return '';
}

function formatReviewBadge(decision?: string | null): string {
  if (!decision) return '';
  if (decision === 'APPROVED') return ' • Approved';
  if (decision === 'CHANGES_REQUESTED') return ' • Changes Requested';
  if (decision === 'REVIEW_REQUIRED') return ' • Needs Review';
  return '';
}

function dedupeWorkItems(items: Array<DevDashboardSnapshot['assignedPrs'][number]>): Array<DevDashboardSnapshot['assignedPrs'][number]> {
  const seen = new Set<string>();
  const out: Array<DevDashboardSnapshot['assignedPrs'][number]> = [];
  for (const item of items) {
    const key = `${item.kind}:${item.repoFullName}#${item.number}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export async function buildDevDashboard(params: {
  ctx: CommandContext;
  devDb: DevDatabase;
  profile: DevProfile;
  guildId: string | null;
  tab: DevDashboardTab;
  filterType?: DevWorkFilterType;
  filterRepo?: string;
  forceRefresh?: boolean;
  notice?: string;
}) {
  const {
    ctx,
    devDb,
    profile,
    guildId,
    tab,
    filterType = 'all',
    filterRepo = 'all',
    forceRefresh = false,
    notice
  } = params;

  const { snapshot, error } = await getOrRefreshDashboardSnapshot(
    ctx,
    devDb,
    profile,
    forceRefresh
  );
  const pendingTodos = await devDb.listPendingTodosForUser(profile.userId, guildId);
  const milestones = await devDb.listAccessibleMilestones(profile.userId, guildId);
  const reminders = await devDb.listRemindersForUser(profile.userId, guildId);
  const activeReminders = reminders.filter((r) => r.status === 'pending' || r.status === 'snoozed');

  const activePrs = snapshot
    ? dedupeWorkItems([...(snapshot.authoredPrs ?? []), ...snapshot.assignedPrs])
    : [];
  const allOpenIssues = snapshot
    ? dedupeWorkItems([...snapshot.assignedIssues, ...(snapshot.activeIssues ?? [])])
    : [];
  const inProgressIssues = allOpenIssues.filter((i) => i.isInProgress);
  const reviewPrs = snapshot?.reviewRequestedPrs ?? [];

  const lines: string[] = [];
  if (notice) lines.push(notice, '');
  if (error) lines.push(`⚠️ ${error}`, '');
  if (!profile.githubTokenEnc) {
    lines.push(
      'No personal GitHub PAT configured yet. Click **Dev Settings** or run `/dev setup` to link your GitHub account.',
      ''
    );
  }

  let title = 'Developer Dashboard';
  const overviewFields: APIEmbed['fields'] = [];

  if (tab === 'tasks') {
    title = 'Developer Dashboard — Overview & Tasks';
    const inProgTodos = pendingTodos.filter((t) => t.stage === 'in_progress').length;
    const inReviewTodos = pendingTodos.filter((t) => t.stage === 'in_review').length;
    const blockedTodos = pendingTodos.filter((t) => t.stage === 'blocked').length;

    overviewFields.push(
      {
        name: 'Pending Tasks',
        value: `**${pendingTodos.length}** total (${inProgTodos} in progress, ${inReviewTodos} in review, ${blockedTodos} blocked)`,
        inline: true
      },
      {
        name: 'Active PRs',
        value: snapshot
          ? `**${activePrs.length}** open (${reviewPrs.length} awaiting your review)`
          : 'Link PAT to load',
        inline: true
      },
      {
        name: 'Issues & Reminders',
        value: snapshot
          ? `**${allOpenIssues.length}** open issues (${inProgressIssues.length} in progress) • **${activeReminders.length}** reminders`
          : `**${activeReminders.length}** active reminders`,
        inline: true
      }
    );

    if (pendingTodos.length === 0) {
      lines.push('No pending tasks right now! Open **Todo Lists** to create a list and add tasks.');
    } else {
      lines.push('**Pending Tasks**');
      for (const t of pendingTodos.slice(0, 8)) {
        const linkPart = t.linkedRepo
          ? t.linkedPrNumber
            ? ` (${t.linkedRepo}#${t.linkedPrNumber})`
            : t.linkedIssueNumber
              ? ` (${t.linkedRepo}#${t.linkedIssueNumber})`
              : ` (${t.linkedRepo})`
          : '';
        lines.push(
          `${STAGE_EMOJI[t.stage]} **${t.title}** — \`${STAGE_LABELS[t.stage]}\` • \`${t.priority}\` • Due: ${formatDueUnix(t.dueAt)}${linkPart}`
        );
      }
      if (pendingTodos.length > 8) {
        lines.push(`*...and ${pendingTodos.length - 8} more pending tasks.*`);
      }
    }

    if (activePrs.length > 0) {
      lines.push('', '**Active Pull Requests**');
      for (const pr of activePrs.slice(0, 3)) {
        const badge = pr.isDraft ? '📝 Draft' : '🔀 PR';
        lines.push(
          `• ${badge}${formatCiBadge(pr.ciState)} **[${pr.repoFullName}#${pr.number}](${pr.url})** — ${pr.title}${formatReviewBadge(pr.reviewDecision)}`
        );
      }
    }

    const previewIssues = inProgressIssues.length > 0 ? inProgressIssues : allOpenIssues;
    if (previewIssues.length > 0) {
      lines.push(
        '',
        inProgressIssues.length > 0 ? '**In-Progress Issues**' : '**Active Issues**'
      );
      for (const iss of previewIssues.slice(0, 3)) {
        lines.push(
          `• 🐛 **[${iss.repoFullName}#${iss.number}](${iss.url})** — ${iss.title} • ${formatDueUnix(iss.updatedAt)}`
        );
      }
    }
  } else if (tab === 'prs_issues') {
    title = 'Developer Dashboard — Active PRs & Issues';
    if (!snapshot) {
      lines.push('Link your GitHub PAT to load active PRs, in-progress issues, and review requests.');
    } else {
      let combined: typeof activePrs = [];
      if (filterType === 'all') {
        combined = dedupeWorkItems([
          ...activePrs,
          ...reviewPrs.map((p) => ({ ...p, title: `[Review] ${p.title}` })),
          ...allOpenIssues
        ]);
      } else if (filterType === 'active_prs') {
        combined = activePrs;
      } else if (filterType === 'prs') {
        combined = snapshot.assignedPrs;
      } else if (filterType === 'review_requested') {
        combined = reviewPrs.map((p) => ({ ...p, title: `[Review] ${p.title}` }));
      } else if (filterType === 'in_progress_issues') {
        combined = inProgressIssues;
      } else if (filterType === 'issues') {
        combined = allOpenIssues;
      }

      combined = combined.filter((item) => filterRepo === 'all' || item.repoFullName === filterRepo);

      lines.push(`Filter: \`${filterType}\` • Repo: \`${filterRepo}\` (${combined.length} shown)`);
      if (combined.length === 0) {
        lines.push('No matching open PRs or issues.');
      } else {
        for (const item of combined.slice(0, 12)) {
          const badge =
            item.kind === 'pr'
              ? `${item.isDraft ? '📝 Draft' : '🔀 PR'}${formatCiBadge(item.ciState)}`
              : item.isInProgress
                ? '🚧 Issue (In Progress)'
                : '🐛 Issue';
          const comments = item.commentCount ? ` • 💬 ${item.commentCount}` : '';
          const labelsPart =
            item.labels.length > 0 ? ` • \`${item.labels.slice(0, 2).join('`, `')}\`` : '';
          lines.push(
            `• ${badge} **[${item.repoFullName}#${item.number}](${item.url})** — ${item.title}${formatReviewBadge(item.reviewDecision)}${comments}${labelsPart} • ${formatDueUnix(item.updatedAt)}`
          );
        }
      }
    }
  } else if (tab === 'repos') {
    title = 'Developer Dashboard — Repositories';
    if (!snapshot) {
      lines.push('Link your GitHub PAT to view your repositories.');
    } else if (snapshot.repos.length === 0) {
      lines.push('No repositories found.');
    } else {
      for (const r of snapshot.repos.slice(0, 15)) {
        const vis = r.isPrivate ? '🔒' : '🌐';
        const lang = r.primaryLanguage ? ` • \`${r.primaryLanguage}\`` : '';
        const pushed = r.pushedAt ? ` • Pushed ${formatDueUnix(r.pushedAt)}` : '';
        lines.push(
          `• ${vis} **[${r.nameWithOwner}](${r.url})**${lang} — Issues: \`${r.openIssues}\` • PRs: \`${r.openPrs}\`${pushed}`
        );
      }
    }
  } else if (tab === 'milestones') {
    title = 'Developer Dashboard — Milestones';
    if (milestones.length === 0 && (!snapshot || snapshot.githubMilestones.length === 0)) {
      lines.push('No milestones yet. Click **New Milestone** below to create one and assign todos.');
    } else {
      if (milestones.length > 0) {
        lines.push('**Bot Milestones (with assigned todos)**');
        for (const m of milestones.slice(0, 8)) {
          const todos = await devDb.listTodosByMilestone(m.id);
          const done = todos.filter((t) => t.stage === 'completed').length;
          const repoNote = m.repoFullName ? ` • \`${m.repoFullName}\`` : '';
          lines.push(
            `• **#${m.id} ${m.title}**${repoNote} — ${progressBar(done, todos.length)} • Due: ${formatDueUnix(m.dueAt)}`
          );
        }
      }
      if (snapshot && snapshot.githubMilestones.length > 0) {
        lines.push('', '**GitHub Milestones**');
        for (const gm of snapshot.githubMilestones.slice(0, 8)) {
          const total = gm.openIssues + gm.closedIssues;
          lines.push(
            `• **[${gm.repoFullName}: ${gm.title}](${gm.url})** — ${progressBar(gm.closedIssues, total)} • Due: ${formatDueUnix(gm.dueOn)}`
          );
        }
      }
    }
  }

  const embed: APIEmbed = {
    color: 0x5865f2,
    title,
    description: lines.join('\n').slice(0, 4000),
    fields: overviewFields.length > 0 ? overviewFields : undefined,
    footer: {
      text: snapshot
        ? `GitHub: ${snapshot.login} • Cached ${formatDueUnix(snapshot.fetchedAt)}`
        : 'Developer Mode Dashboard'
    }
  };

  const tabRow = {
    type: ComponentType.ACTION_ROW,
    components: [
      {
        type: ComponentType.BUTTON,
        style: tab === 'tasks' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:dash:tab:tasks',
        label: `Tasks (${pendingTodos.length})`
      },
      {
        type: ComponentType.BUTTON,
        style: tab === 'prs_issues' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:dash:tab:prs_issues',
        label: 'PRs & Issues'
      },
      {
        type: ComponentType.BUTTON,
        style: tab === 'repos' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:dash:tab:repos',
        label: 'Repos'
      },
      {
        type: ComponentType.BUTTON,
        style: tab === 'milestones' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: 'dev:dash:tab:milestones',
        label: 'Milestones'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: `dev:dash:refresh:${tab}`,
        label: 'Refresh'
      }
    ]
  };

  const components: unknown[] = [tabRow];

  if (tab === 'prs_issues') {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:dash:filter_type:${filterRepo}`,
          placeholder: 'Filter by type',
          options: [
            { label: 'All (Active PRs + Issues + Reviews)', value: 'all', default: filterType === 'all' },
            { label: 'Active / Authored PRs', value: 'active_prs', default: filterType === 'active_prs' },
            { label: 'Assigned PRs', value: 'prs', default: filterType === 'prs' },
            {
              label: 'Review Requested PRs',
              value: 'review_requested',
              default: filterType === 'review_requested'
            },
            {
              label: 'In-Progress Issues',
              value: 'in_progress_issues',
              default: filterType === 'in_progress_issues'
            },
            { label: 'All Open Issues', value: 'issues', default: filterType === 'issues' }
          ]
        }
      ]
    });

    if (snapshot && snapshot.repos.length > 0) {
      const repoOptions = [
        { label: 'All Repositories', value: 'all', default: filterRepo === 'all' },
        ...snapshot.repos.slice(0, 24).map((r) => ({
          label: r.nameWithOwner.slice(0, 100),
          value: r.nameWithOwner.slice(0, 100),
          default: filterRepo === r.nameWithOwner
        }))
      ];
      components.push({
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: `dev:dash:filter_repo:${filterType}`,
            placeholder: 'Filter by repository',
            options: repoOptions
          }
        ]
      });
    }

    if (snapshot) {
      const remindCandidates = dedupeWorkItems([
        ...(filterType === 'all' || filterType === 'active_prs' ? activePrs : []),
        ...(filterType === 'prs' ? snapshot.assignedPrs : []),
        ...(filterType === 'all' || filterType === 'issues' ? allOpenIssues : []),
        ...(filterType === 'in_progress_issues' ? inProgressIssues : []),
        ...(filterType === 'all' || filterType === 'review_requested' ? reviewPrs : [])
      ])
        .filter((item) => filterRepo === 'all' || item.repoFullName === filterRepo)
        .slice(0, 25);

      if (remindCandidates.length > 0) {
        components.push({
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.STRING_SELECT,
              custom_id: 'dev:dash:remind_issue',
              placeholder: '1-Click Remind: pick an Issue or PR',
              options: remindCandidates.map((item) => ({
                label: `${item.repoFullName}#${item.number}: ${item.title}`.slice(0, 100),
                value: `${item.kind}:${item.repoFullName}#${item.number}`.slice(0, 100),
                description: item.milestoneDueOn
                  ? `Milestone due ${item.milestoneDueOn.slice(0, 10)}`
                  : 'Click to pick reminder time'
              }))
            }
          ]
        });
      }
    }
  } else if (tab === 'milestones') {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.PRIMARY,
          custom_id: 'dev:ms:new_btn',
          label: 'New Milestone'
        }
      ]
    });
  }

  components.push(buildNavRow('dash'));

  return { embeds: [embed], components };
}

export async function buildDevTodoPanel(params: {
  devDb: DevDatabase;
  userId: string;
  guildId: string | null;
  selectedListId?: number;
  selectedTodoId?: number;
  notice?: string;
}) {
  const { devDb, userId, guildId, notice } = params;
  const lists = await devDb.listAccessibleTodoLists(userId, guildId);
  const activeList =
    (params.selectedListId ? lists.find((l) => l.id === params.selectedListId) : lists[0]) ?? null;

  const todos = activeList ? await devDb.listTodosByList(activeList.id) : [];
  const activeTodo: DevTodo | null =
    (params.selectedTodoId ? todos.find((t) => t.id === params.selectedTodoId) : todos[0]) ?? null;

  const lines: string[] = [];
  if (notice) lines.push(notice, '');

  if (!activeList) {
    lines.push('You have no todo lists yet. Click **New List** to create a repository or general list.');
  } else {
    const scopeLabel = activeList.repoFullName ? `Repo: \`${activeList.repoFullName}\`` : 'General';
    const visLabel = activeList.visibility === 'shared' ? 'Shared (Server)' : 'Personal';
    lines.push(`**List:** ${activeList.name} (${scopeLabel} • ${visLabel})`, '');
    if (todos.length === 0) {
      lines.push('No todos in this list yet. Click **Add Todo** to create one.');
    } else {
      for (const t of todos.slice(0, 12)) {
        const marker = activeTodo?.id === t.id ? '👉 ' : '';
        const msPart = t.milestoneId ? ` • MS #${t.milestoneId}` : '';
        const linkPart = t.linkedRepo
          ? ` • ${t.linkedRepo}${t.linkedPrNumber ? `#${t.linkedPrNumber}` : t.linkedIssueNumber ? `#${t.linkedIssueNumber}` : ''}`
          : '';
        lines.push(
          `${marker}${STAGE_EMOJI[t.stage]} **#${t.id} ${t.title}** — \`${STAGE_LABELS[t.stage]}\` • \`${t.priority}\`${msPart}${linkPart}`
        );
      }
    }
  }

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: 'Developer Todo Manager',
    description: lines.join('\n').slice(0, 4000),
    footer: {
      text: activeTodo
        ? `Selected Todo #${activeTodo.id} • Auto-complete on close: ${activeTodo.autoCompleteOnClose ? 'ON' : 'OFF'}`
        : 'Developer Mode • Todo Lists'
    }
  };

  const components: unknown[] = [];

  if (lists.length > 0) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: 'dev:todo:select_list',
          placeholder: 'Select a Todo List',
          options: lists.slice(0, 25).map((l) => ({
            label: `${l.name} (${l.repoFullName ?? 'General'})`.slice(0, 100),
            value: String(l.id),
            description: l.visibility === 'shared' ? 'Shared server list' : 'Personal list',
            default: l.id === activeList?.id
          }))
        }
      ]
    });
  }

  if (todos.length > 0 && activeList) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:todo:select_item:${activeList.id}`,
          placeholder: 'Select a Todo item to update',
          options: todos.slice(0, 25).map((t) => ({
            label: `#${t.id} ${t.title}`.slice(0, 100),
            value: String(t.id),
            description: `${STAGE_LABELS[t.stage]} • ${t.priority}`,
            default: t.id === activeTodo?.id
          }))
        }
      ]
    });
  }

  if (activeTodo && activeList) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:todo:stage:${activeList.id}:${activeTodo.id}`,
          placeholder: 'Change stage',
          options: ALL_TODO_STAGES.map((st) => ({
            label: `${STAGE_EMOJI[st]} ${STAGE_LABELS[st]}`,
            value: st,
            default: activeTodo.stage === st
          }))
        }
      ]
    });
  }

  const btnRow: unknown[] = [
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: 'dev:todo:new_list_btn',
      label: 'New List'
    }
  ];
  if (activeList) {
    btnRow.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.SUCCESS,
      custom_id: `dev:todo:new_item_btn:${activeList.id}`,
      label: 'Add Todo'
    });
  }
  if (activeTodo && activeList) {
    btnRow.push(
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: `dev:todo:rem_btn:${activeList.id}:${activeTodo.id}`,
        label: 'Remind'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: `dev:todo:autoclose:${activeList.id}:${activeTodo.id}`,
        label: activeTodo.autoCompleteOnClose ? 'AutoClose: ON' : 'AutoClose: OFF'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.DANGER,
        custom_id: `dev:todo:del_item:${activeList.id}:${activeTodo.id}`,
        label: 'Delete Todo'
      }
    );
  }
  if (activeList && activeList.ownerUserId === userId && !activeTodo) {
    btnRow.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.DANGER,
      custom_id: `dev:todo:del_list:${activeList.id}`,
      label: 'Delete List'
    });
  }
  components.push({ type: ComponentType.ACTION_ROW, components: btnRow });

  components.push(buildNavRow('todo'));
  return { embeds: [embed], components };
}

export async function buildDevReminderPanel(params: {
  devDb: DevDatabase;
  userId: string;
  guildId: string | null;
  timezone: string;
  profile?: DevProfile;
  selectedReminderId?: number;
  notice?: string;
}) {
  const { devDb, userId, guildId, timezone, notice } = params;
  const profile = params.profile ?? (await devDb.ensureProfile(userId, true));
  const reminders = await devDb.listRemindersForUser(userId, guildId);
  const active =
    (params.selectedReminderId
      ? reminders.find((r) => r.id === params.selectedReminderId)
      : reminders[0]) ?? null;

  const autoTargets: string[] = [];
  if (profile.autoRemindTodos) autoTargets.push('Todos');
  if (profile.autoRemindMilestones) autoTargets.push('Milestones');
  if (profile.autoRemindIssues) autoTargets.push('Assigned Issues/PRs');

  const lines: string[] = [];
  if (notice) lines.push(notice, '');
  lines.push(
    `**Timezone:** \`${timezone}\``,
    `**Default Due Alerts:** ${
      profile.defaultDueOffsets.length > 0
        ? profile.defaultDueOffsets.map((o) => `\`${o}\``).join(', ')
        : 'Off'
    }`,
    `**Auto-Remind For:** ${autoTargets.length > 0 ? autoTargets.join(', ') : 'None'}`,
    ''
  );

  if (reminders.length === 0) {
    lines.push(
      'No manual reminders scheduled. Use the dropdowns below to configure automatic due-date alerts, or click **New Reminder**.'
    );
  } else {
    for (const r of reminders.slice(0, 12)) {
      const marker = active?.id === r.id ? '👉 ' : '';
      const ch = r.channelId ? `<#${r.channelId}>` : 'Default / DM';
      lines.push(
        `${marker}**#${r.id} ${r.title}** — \`${r.status}\` • \`${r.repeatMode}\` • ${formatDueUnix(r.remindAt)} • ${ch}`
      );
    }
  }

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: 'Developer Reminders & Default Due Alerts',
    description: lines.join('\n').slice(0, 4000),
    footer: { text: 'Click-and-set defaults fire automatically for due dates — no typing needed' }
  };

  const components: unknown[] = [];
  if (reminders.length > 0) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: 'dev:rem:select',
          placeholder: 'Select a Reminder',
          options: reminders.slice(0, 25).map((r) => ({
            label: `#${r.id} ${r.title}`.slice(0, 100),
            value: String(r.id),
            description: `${r.status} • ${r.repeatMode}`,
            default: r.id === active?.id
          }))
        }
      ]
    });
  }

  components.push({
    type: ComponentType.ACTION_ROW,
    components: [
      {
        type: ComponentType.STRING_SELECT,
        custom_id: 'dev:rem:due_offsets',
        placeholder: 'Default due-date alert times (multi-select)',
        min_values: 0,
        max_values: DUE_OFFSET_OPTIONS.length,
        options: DUE_OFFSET_OPTIONS.map((opt) => ({
          label: opt.label,
          value: opt.value,
          default: profile.defaultDueOffsets.includes(opt.value)
        }))
      }
    ]
  });

  components.push({
    type: ComponentType.ACTION_ROW,
    components: [
      {
        type: ComponentType.STRING_SELECT,
        custom_id: 'dev:rem:auto_targets',
        placeholder: 'Auto-remind on due dates for... (multi-select)',
        min_values: 0,
        max_values: 3,
        options: [
          {
            label: 'Todos with due dates',
            value: 'todos',
            default: profile.autoRemindTodos
          },
          {
            label: 'Milestones with due dates',
            value: 'milestones',
            default: profile.autoRemindMilestones
          },
          {
            label: 'Assigned GitHub Issues & PRs (milestone due)',
            value: 'issues',
            default: profile.autoRemindIssues
          }
        ]
      }
    ]
  });

  const btnRow: unknown[] = [
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: 'dev:rem:new_btn',
      label: 'New Reminder'
    }
  ];
  if (active) {
    btnRow.push(
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: `dev:rem:snooze:${active.id}:60`,
        label: 'Snooze 1h'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: `dev:rem:dismiss:${active.id}`,
        label: 'Dismiss'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.DANGER,
        custom_id: `dev:rem:del:${active.id}`,
        label: 'Delete'
      }
    );
  }
  components.push({ type: ComponentType.ACTION_ROW, components: btnRow });
  components.push(buildNavRow('rem'));

  return { embeds: [embed], components };
}

export function buildQuickRemindPanel(params: {
  kind: 'todo' | 'issue' | 'pr';
  targetKey: string;
  label: string;
  dueAt?: string | null;
  backTarget: string;
}) {
  const { kind, targetKey, label, dueAt, backTarget } = params;
  const prefix = `dev:qrem:${kind}:${targetKey}`;
  const row1: unknown[] = [
    { type: ComponentType.BUTTON, style: ButtonStyle.PRIMARY, custom_id: `${prefix}:15m`, label: '+15m' },
    { type: ComponentType.BUTTON, style: ButtonStyle.PRIMARY, custom_id: `${prefix}:1h`, label: '+1h' },
    { type: ComponentType.BUTTON, style: ButtonStyle.PRIMARY, custom_id: `${prefix}:3h`, label: '+3h' },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: `${prefix}:tom9`,
      label: 'Tomorrow 9am'
    }
  ];

  const row2: unknown[] = [];
  if (dueAt) {
    row2.push(
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: `${prefix}:due1h`,
        label: '1h before due'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: `${prefix}:due24h`,
        label: '24h before due'
      }
    );
  }
  row2.push(
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: `dev:qrem_custom:${kind}:${targetKey}`,
      label: 'Custom...'
    },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: backTarget,
      label: 'Back'
    }
  );

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: '1-Click Quick Reminder',
    description: `Pick when to be reminded about **${label}**${dueAt ? `\nDue: ${formatDueUnix(dueAt)}` : ''}.`,
    footer: { text: 'Click any preset to schedule immediately — no typing required' }
  };

  return {
    embeds: [embed],
    components: [
      { type: ComponentType.ACTION_ROW, components: row1 },
      { type: ComponentType.ACTION_ROW, components: row2 }
    ]
  };
}

export type AddTodoDuePreset = '0' | '3h' | 't9' | '2d' | '3d' | '7d' | '14d' | 'c';

export interface AddTodoDraft {
  listId: number;
  priority: TodoPriority;
  due: AddTodoDuePreset;
  milestoneId: number;
  autoClose: boolean;
  link: string;
}

const PRIO_TO_CODE: Record<TodoPriority, string> = {
  low: 'l',
  normal: 'n',
  high: 'h',
  urgent: 'u'
};

const CODE_TO_PRIO: Record<string, TodoPriority> = {
  l: 'low',
  n: 'normal',
  h: 'high',
  u: 'urgent'
};

const DUE_PRESET_LABELS: Record<AddTodoDuePreset, string> = {
  '0': 'No due date',
  '3h': 'Later today (+3h)',
  t9: 'Tomorrow 9am',
  '2d': 'In 2 days (+2d)',
  '3d': 'In 3 days (+3d)',
  '7d': 'In 1 week (+7d)',
  '14d': 'In 2 weeks (+14d)',
  c: 'Custom date (enter in modal)'
};

const VALID_DUE_PRESETS = new Set<AddTodoDuePreset>([
  '0',
  '3h',
  't9',
  '2d',
  '3d',
  '7d',
  '14d',
  'c'
]);

export function encodeAddTodoDraft(draft: AddTodoDraft): string {
  const prioCode = PRIO_TO_CODE[draft.priority] ?? 'n';
  return `${draft.listId}:${prioCode}:${draft.due}:${draft.milestoneId}:${draft.autoClose ? '1' : '0'}:${draft.link || '0'}`;
}

export function decodeAddTodoDraft(parts: string[]): AddTodoDraft {
  const listId = Number.parseInt(parts[0] ?? '0', 10) || 0;
  const priority = CODE_TO_PRIO[parts[1] ?? 'n'] ?? 'normal';
  const rawDue = (parts[2] ?? '0') as AddTodoDuePreset;
  const due: AddTodoDuePreset = VALID_DUE_PRESETS.has(rawDue) ? rawDue : '0';
  const milestoneId = Number.parseInt(parts[3] ?? '0', 10) || 0;
  const autoClose = parts[4] === '1';
  const link = parts.slice(5).join(':') || '0';
  return { listId, priority, due, milestoneId, autoClose, link };
}

export function parseGitHubLinkInput(raw: string): {
  linkedRepo: string | null;
  linkedIssueNumber: number | null;
  linkedPrNumber: number | null;
  linkedCommitSha: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0' || trimmed === 'c') {
    return {
      linkedRepo: null,
      linkedIssueNumber: null,
      linkedPrNumber: null,
      linkedCommitSha: null
    };
  }
  const refMatch = /^(?:(pr|p|i):)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/i.exec(trimmed);
  if (refMatch) {
    const prefix = (refMatch[1] ?? '').toLowerCase();
    const linkedRepo = refMatch[2]!;
    const num = Number.parseInt(refMatch[3]!, 10);
    if (prefix === 'pr' || prefix === 'p') {
      return {
        linkedRepo,
        linkedIssueNumber: null,
        linkedPrNumber: num,
        linkedCommitSha: null
      };
    }
    return {
      linkedRepo,
      linkedIssueNumber: num,
      linkedPrNumber: null,
      linkedCommitSha: null
    };
  }
  if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
    return {
      linkedRepo: null,
      linkedIssueNumber: null,
      linkedPrNumber: null,
      linkedCommitSha: trimmed
    };
  }
  if (trimmed.includes('/')) {
    return {
      linkedRepo: trimmed,
      linkedIssueNumber: null,
      linkedPrNumber: null,
      linkedCommitSha: null
    };
  }
  return {
    linkedRepo: null,
    linkedIssueNumber: null,
    linkedPrNumber: null,
    linkedCommitSha: null
  };
}

export function resolveAddTodoDuePreset(
  preset: AddTodoDuePreset,
  timezone: string,
  customRaw?: string
): string | null {
  if (preset === '0') return null;
  if (preset === '3h') return parseReminderTime('+3h', timezone);
  if (preset === 't9') {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return parseReminderTime(`${tomorrow} 09:00`, timezone);
  }
  if (preset === '2d' || preset === '3d' || preset === '7d' || preset === '14d') {
    return parseReminderTime(`+${preset}`, timezone);
  }
  return customRaw ? parseReminderTime(customRaw, timezone) : null;
}

export function getSuggestedTodoLinks(
  snapshot: DevDashboardSnapshot | null,
  listRepoFullName: string | null
): Array<{
  token: string;
  item: DevDashboardSnapshot['assignedPrs'][number];
  label: string;
  description: string;
}> {
  if (!snapshot) return [];
  const combined = dedupeWorkItems([
    ...(snapshot.authoredPrs ?? []),
    ...snapshot.assignedPrs,
    ...(snapshot.reviewRequestedPrs ?? []),
    ...(snapshot.activeIssues ?? []),
    ...snapshot.assignedIssues
  ]);

  const targetRepo = listRepoFullName?.toLowerCase() ?? null;
  const sorted = targetRepo
    ? [...combined].sort((a, b) => {
        const aMatch = a.repoFullName.toLowerCase() === targetRepo ? 0 : 1;
        const bMatch = b.repoFullName.toLowerCase() === targetRepo ? 0 : 1;
        return aMatch - bMatch;
      })
    : combined;

  return sorted.slice(0, 23).map((item, idx) => {
    const raw = `${item.kind === 'pr' ? 'p' : 'i'}:${item.repoFullName}#${item.number}`;
    const token = raw.length > 60 ? `@${idx}` : raw;
    const prefix = item.kind === 'pr' ? 'PR' : 'Issue';
    return {
      token,
      item,
      label: `${prefix} ${item.repoFullName}#${item.number}: ${item.title}`.slice(0, 100),
      description: (item.kind === 'pr' ? 'Pull Request' : item.isInProgress ? 'In-Progress Issue' : 'Issue').slice(
        0,
        100
      )
    };
  });
}

export async function buildAddTodoPicker(params: {
  ctx: CommandContext;
  devDb: DevDatabase;
  profile: DevProfile;
  guildId: string | null;
  list: { id: number; name: string; repoFullName: string | null };
  draft: AddTodoDraft;
  notice?: string;
}) {
  const { ctx, devDb, profile, guildId, list, draft, notice } = params;
  const { snapshot } = await getOrRefreshDashboardSnapshot(ctx, devDb, profile, false);
  const milestones = await devDb.listAccessibleMilestones(profile.userId, guildId);
  const suggestedLinks = getSuggestedTodoLinks(snapshot, list.repoFullName);
  const state = encodeAddTodoDraft(draft);

  const selectedSuggestion = suggestedLinks.find((s) => s.token === draft.link);
  const linkDisplay =
    draft.link === '0'
      ? 'None'
      : draft.link === 'c'
        ? 'Custom (enter in modal)'
        : selectedSuggestion
          ? `${selectedSuggestion.item.repoFullName}#${selectedSuggestion.item.number} (${selectedSuggestion.item.title})`
          : draft.link;

  const selectedMs = draft.milestoneId > 0 ? milestones.find((m) => m.id === draft.milestoneId) : null;

  const lines: string[] = [];
  if (notice) lines.push(notice, '');
  lines.push(
    `**List:** ${list.name}${list.repoFullName ? ` (\`${list.repoFullName}\`)` : ' (General)'}`,
    `**Priority:** \`${draft.priority}\``,
    `**Due Date:** \`${DUE_PRESET_LABELS[draft.due]}\``,
    `**GitHub Link:** ${linkDisplay}`,
    `**Milestone:** ${selectedMs ? `#${selectedMs.id} ${selectedMs.title}` : 'None'}`,
    `**Auto-Complete on Close:** ${draft.autoClose ? 'ON' : 'OFF'}`
  );

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: 'Add Todo Item — Quick Options',
    description: lines.join('\n').slice(0, 4000),
    footer: { text: 'Pick any options below, then click Enter Title & Create' }
  };

  const components: unknown[] = [
    {
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:at:p:${state}`,
          placeholder: 'Priority',
          options: [
            { label: 'Priority: Low', value: 'low', default: draft.priority === 'low' },
            { label: 'Priority: Normal', value: 'normal', default: draft.priority === 'normal' },
            { label: 'Priority: High', value: 'high', default: draft.priority === 'high' },
            { label: 'Priority: Urgent', value: 'urgent', default: draft.priority === 'urgent' }
          ]
        }
      ]
    },
    {
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:at:d:${state}`,
          placeholder: 'Due Date (suggested presets)',
          options: (Object.keys(DUE_PRESET_LABELS) as AddTodoDuePreset[]).map((preset) => ({
            label: DUE_PRESET_LABELS[preset],
            value: preset,
            default: draft.due === preset
          }))
        }
      ]
    },
    {
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:at:l:${state}`,
          placeholder: 'Suggested GitHub Issue / PR link',
          options: [
            {
              label: 'No GitHub link',
              value: '0',
              description: 'Standalone task',
              default: draft.link === '0'
            },
            ...suggestedLinks.map((s) => ({
              label: s.label,
              value: s.token,
              description: s.description,
              default: draft.link === s.token
            })),
            {
              label: 'Custom link / commit SHA (enter in modal)',
              value: 'c',
              description: 'Type owner/repo#123, pr:owner/repo#5, or commit SHA',
              default: draft.link === 'c'
            }
          ]
        }
      ]
    }
  ];

  if (milestones.length > 0) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `dev:at:m:${state}`,
          placeholder: 'Milestone (optional)',
          options: [
            {
              label: 'No milestone',
              value: '0',
              default: draft.milestoneId === 0
            },
            ...milestones.slice(0, 24).map((m) => ({
              label: `#${m.id} ${m.title}`.slice(0, 100),
              value: String(m.id),
              description: m.repoFullName ? m.repoFullName.slice(0, 100) : 'General milestone',
              default: draft.milestoneId === m.id
            }))
          ]
        }
      ]
    });
  }

  components.push({
    type: ComponentType.ACTION_ROW,
    components: [
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SUCCESS,
        custom_id: `dev:at:go:${state}`,
        label: 'Enter Title & Create'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: `dev:at:a:${state}`,
        label: draft.autoClose ? 'AutoClose: ON' : 'AutoClose: OFF'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: `dev:todo:new_item_manual:${draft.listId}`,
        label: 'Manual Form...'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: 'dev:nav:todo',
        label: 'Back'
      }
    ]
  });

  return { embeds: [embed], components };
}

export async function buildNewTodoListPicker(params: {
  ctx: CommandContext;
  devDb: DevDatabase;
  profile: DevProfile;
  isDm: boolean;
  visibility: DevVisibility;
}) {
  const { ctx, devDb, profile, isDm, visibility } = params;
  const { snapshot } = await getOrRefreshDashboardSnapshot(ctx, devDb, profile, false);
  const repos = snapshot?.repos ?? [];

  const options = [
    {
      label: 'General (No repository)',
      value: '__general__',
      description: 'Standalone todo list not tied to a specific repo'
    },
    ...repos.slice(0, 24).map((r) => ({
      label: r.nameWithOwner.slice(0, 100),
      value: r.nameWithOwner.slice(0, 85),
      description: `${r.isPrivate ? 'Private' : 'Public'} • ${r.openIssues} issues • ${r.openPrs} PRs`.slice(
        0,
        100
      )
    }))
  ];

  const row2: unknown[] = [];
  if (!isDm) {
    row2.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: `dev:todo:new_list_vis:${visibility === 'personal' ? 'shared' : 'personal'}`,
      label: visibility === 'personal' ? 'Visibility: Personal' : 'Visibility: Shared'
    });
  }
  row2.push(
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: 'dev:todo:new_list_manual',
      label: 'Type Repo Manually...'
    },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: 'dev:nav:todo',
      label: 'Back'
    }
  );

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: 'Create Todo List',
    description: [
      `Pick a repository (or **General**) from your visible repos below.`,
      !isDm
        ? `**Visibility:** \`${visibility === 'shared' ? 'Shared (Server)' : 'Personal'}\` *(click button to toggle)*`
        : '**Visibility:** `Personal (DM)`',
      repos.length === 0
        ? '\n*No cached repos found — link your GitHub PAT in `/dev setup` or use **Type Repo Manually...**.*'
        : ''
    ]
      .filter(Boolean)
      .join('\n'),
    footer: { text: 'Selecting a repository will only ask for the list name' }
  };

  return {
    embeds: [embed],
    components: [
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: `dev:todo:new_list_repo:${visibility}`,
            placeholder: 'Choose a repository or General',
            options
          }
        ]
      },
      { type: ComponentType.ACTION_ROW, components: row2 }
    ]
  };
}

export async function buildDevSettingsPanel(params: {
  devDb: DevDatabase;
  profile: DevProfile;
  guildId: string | null;
  serverSettings: DevServerSettings | null;
  isAdmin: boolean;
  adminTargetUserId?: string;
  notice?: string;
}) {
  const { devDb, profile, guildId, serverSettings, isAdmin, adminTargetUserId, notice } = params;

  const lines: string[] = [];
  if (notice) lines.push(notice, '');
  lines.push(
    `**Developer Mode:** ${profile.enabled ? 'Enabled' : 'Disabled'}`,
    `**GitHub Login:** ${profile.githubLogin ? `\`${profile.githubLogin}\`` : 'Not linked'}`,
    `**Personal PAT:** ${profile.githubTokenEnc ? 'Configured (encrypted)' : 'Not set'}`,
    `**Timezone:** \`${profile.timezone}\``,
    `**Daily Digest Time:** \`${formatHourLabel(profile.dailyDigestHour)}\` • **Stale PR Threshold:** \`${profile.staleDaysThreshold}d\``,
    '',
    '**Automated Maintainer Notifications:**',
    ...ALL_DEV_NOTIFICATION_CATEGORIES.map((cat) => {
      const on = isCategoryEnabled(profile, cat);
      const extra =
        cat === 'security_alerts' && profile.securityScopeMissing
          ? ' *(PAT missing `security_events` scope)*'
          : '';
      return `• ${on ? '✅' : '⬜'} ${CATEGORY_LABELS[cat]}: **${on ? 'ON' : 'OFF'}**${extra}`;
    })
  );

  if (guildId) {
    lines.push(
      '',
      '**Server Delivery & Pings:**',
      `• Channel: ${serverSettings?.defaultChannelId ? `<#${serverSettings.defaultChannelId}> (auto-pings <@${profile.userId}>)` : 'DM fallback'}`,
      `• Admin-configured extra pings: ${
        (serverSettings?.extraPingUserIds.length ?? 0) + (serverSettings?.extraPingRoleIds.length ?? 0) > 0
          ? [
              ...(serverSettings?.extraPingUserIds ?? []).map((id) => `<@${id}>`),
              ...(serverSettings?.extraPingRoleIds ?? []).map((id) => `<@&${id}>`)
            ].join(' ')
          : 'None'
      }`
    );

    if (isAdmin && adminTargetUserId) {
      const targetSettings = await devDb.getServerSettings(guildId, adminTargetUserId);
      const extraUsers = targetSettings?.extraPingUserIds.map((id) => `<@${id}>`) ?? [];
      const extraRoles = targetSettings?.extraPingRoleIds.map((id) => `<@&${id}>`) ?? [];
      lines.push(
        '',
        `**Admin Managing Developer <@${adminTargetUserId}>:**`,
        `• Status: ${targetSettings?.enabled === false ? 'Paused in server' : 'Enabled'}`,
        `• Channel: ${targetSettings?.defaultChannelId ? `<#${targetSettings.defaultChannelId}>` : 'DM fallback'}`,
        `• Extra Pings: ${[...extraUsers, ...extraRoles].join(' ') || 'None'}`
      );
    }
  }

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: 'Developer Settings',
    description: lines.join('\n').slice(0, 4000),
    footer: { text: 'Developers manage their own alerts; only Server Admins can edit extra pings' }
  };

  const components: unknown[] = [
    {
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.BUTTON,
          style: profile.enabled ? ButtonStyle.SUCCESS : ButtonStyle.DANGER,
          custom_id: 'dev:cfg:toggle_enabled',
          label: profile.enabled ? 'Dev Mode: ON' : 'Dev Mode: OFF'
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.PRIMARY,
          custom_id: 'dev:setup:pat_btn',
          label: 'Set GitHub PAT'
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          custom_id: 'dev:setup:tz_btn',
          label: 'Set Timezone'
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          custom_id: 'dev:cfg:cycle_digest',
          label: `Digest: ${formatHourLabel(profile.dailyDigestHour)}`
        }
      ]
    },
    {
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: 'dev:cfg:toggle_cat',
          placeholder: 'Toggle an Automated Maintainer Notification',
          options: ALL_DEV_NOTIFICATION_CATEGORIES.map((cat) => ({
            label: `${isCategoryEnabled(profile, cat) ? '✅' : '⬜'} ${CATEGORY_LABELS[cat]}`.slice(0, 100),
            value: cat
          }))
        }
      ]
    }
  ];

  if (guildId) {
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.CHANNEL_SELECT,
          custom_id: 'dev:cfg:channel',
          placeholder: 'Set your server notification channel (permission-checked)',
          channel_types: [ChannelType.GUILD_TEXT, 5]
        }
      ]
    });

    if (isAdmin) {
      if (adminTargetUserId) {
        components.push({
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.MENTIONABLE_SELECT,
              custom_id: `dev:cfg:admin:pings:${adminTargetUserId}`,
              placeholder: 'Admin: Select extra users/roles to ping for this developer',
              min_values: 0,
              max_values: 10
            }
          ]
        });
      } else {
        components.push({
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.USER_SELECT,
              custom_id: 'dev:cfg:admin:user',
              placeholder: 'Admin: Select a developer to manage their ping settings'
            }
          ]
        });
      }
    }
  }

  components.push(buildNavRow('cfg'));
  return { embeds: [embed], components };
}

export async function handleDevComponent(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  const customId = interaction.data?.custom_id ?? '';
  const scope = resolveInteractionScope(interaction);
  if (!scope) {
    return ephemeralText('Unable to determine user scope.');
  }

  const guildId = scope.isDm ? null : scope.scopeId;
  const guildConfig = await ctx.db.ensureGuildConfig(
    scope.scopeId,
    scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
  );
  if (!hasScopeDeveloperPermission(interaction, guildConfig)) {
    return ephemeralText(
      'Developer Mode requires Server Admin permission or the configured Developer Role (`/config dev-role`).'
    );
  }

  const devDb = new DevDatabase(ctx.db.rawDb);
  const actor = getActorIdentity(interaction);
  let profile = await devDb.ensureProfile(actor.userId, true);
  const isAdmin = scope.isDm ? true : isBotAdmin(interaction.member, guildConfig);
  const values = interaction.data?.values ?? [];

  // Reminder delivery buttons (work from any channel/DM for the owner)
  if (customId.startsWith('dev:rem:snooze:')) {
    const [, , , idRaw, minsRaw] = customId.split(':');
    const remId = Number.parseInt(idRaw ?? '', 10);
    const mins = Number.parseInt(minsRaw ?? '60', 10);
    const rem = await devDb.getReminder(remId);
    if (!rem || rem.userId !== actor.userId) {
      return ephemeralText('You can only snooze your own reminders.');
    }
    const nextIso = new Date(Date.now() + mins * 60_000).toISOString();
    await devDb.updateReminder(rem.id, { remindAt: nextIso, status: 'snoozed' });
    return ephemeralText(
      `Snoozed reminder **#${rem.id} ${rem.title}** for **${mins}m** (next alert: ${formatDueUnix(nextIso)}).`
    );
  }

  if (customId.startsWith('dev:rem:dismiss:')) {
    const remId = Number.parseInt(customId.split(':')[3] ?? '', 10);
    const rem = await devDb.getReminder(remId);
    if (!rem || rem.userId !== actor.userId) {
      return ephemeralText('You can only dismiss your own reminders.');
    }
    await devDb.updateReminder(rem.id, { status: 'dismissed' });
    return ephemeralText(`Dismissed reminder **#${rem.id} ${rem.title}**.`);
  }

  // Open Developer Mode from DM /setup startup panel
  if (customId === 'dev:setup:open') {
    if (!profile.githubTokenEnc && scope.isDm && guildConfig.githubTokenEnc) {
      const encryptionKey = await getEncryptionKey(ctx.env);
      const dmPat = await decryptSecret(guildConfig.githubTokenEnc, encryptionKey);
      let login = profile.githubLogin;
      try {
        const u = await fetchAuthenticatedUser(dmPat);
        login = u.login;
      } catch {
        // Keep existing login
      }
      profile = await devDb.upsertProfile(actor.userId, {
        enabled: true,
        githubTokenEnc: guildConfig.githubTokenEnc,
        githubLogin: login
      });
    } else {
      profile = await devDb.upsertProfile(actor.userId, { enabled: true });
    }
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    if (!profile.setupCompleted) {
      return ephemeralMessage(
        buildDevSetupWizard({
          step: 1,
          profile,
          guildConfig,
          serverSettings,
          isDm: scope.isDm,
          hasImportableDmPat: Boolean(scope.isDm && guildConfig.githubTokenEnc),
          notice: 'Developer Mode enabled!'
        })
      );
    }
    return ephemeralMessage(
      buildDevSetupPanel({
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: Boolean(scope.isDm && guildConfig.githubTokenEnc),
        notice: 'Developer Mode enabled!'
      })
    );
  }

  // First-time setup walkthrough handlers
  if (customId.startsWith('dev:wiz:step:')) {
    const stepNum = Number.parseInt(customId.split(':')[3] ?? '1', 10);
    const step = (stepNum === 2 ? 2 : stepNum === 3 ? 3 : 1) as 1 | 2 | 3;
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    const dmCfg = scope.isDm ? guildConfig : await ctx.db.getGuildConfig(`dm:${actor.userId}`);
    return updateMessage(
      buildDevSetupWizard({
        step,
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: Boolean(dmCfg?.githubTokenEnc && !profile.githubTokenEnc)
      })
    );
  }

  if (customId === 'dev:wiz:cats') {
    const selected = new Set(values);
    profile = await devDb.upsertProfile(actor.userId, {
      notifyOwnedRepoChanges: selected.has('owned_repo_changes'),
      notifyIssuePrUpdates: selected.has('issue_pr_updates'),
      notifyReviewMentions: selected.has('review_mentions'),
      notifyCiFailures: selected.has('ci_failures'),
      notifySecurityAlerts: selected.has('security_alerts'),
      notifyPrLifecycle: selected.has('pr_lifecycle'),
      notifyRepoCommunity: selected.has('repo_community'),
      notifyStaleHygiene: selected.has('stale_hygiene'),
      notifyDailyDigest: selected.has('daily_digest')
    });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      buildDevSetupWizard({
        step: 2,
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: false,
        notice: `Updated notification selection (${selected.size} enabled).`
      })
    );
  }

  if (customId === 'dev:wiz:enable_all' || customId === 'dev:wiz:clear_all') {
    const enable = customId === 'dev:wiz:enable_all';
    profile = await devDb.upsertProfile(actor.userId, {
      notifyOwnedRepoChanges: enable,
      notifyIssuePrUpdates: enable,
      notifyReviewMentions: enable,
      notifyCiFailures: enable,
      notifySecurityAlerts: enable,
      notifyPrLifecycle: enable,
      notifyRepoCommunity: enable,
      notifyStaleHygiene: enable,
      notifyDailyDigest: enable
    });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      buildDevSetupWizard({
        step: 2,
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: false,
        notice: enable
          ? 'Enabled all 9 automated maintainer notification categories.'
          : 'Turned all automated notification categories OFF.'
      })
    );
  }

  if (customId === 'dev:wiz:due_offsets') {
    const selectedOffsets = values.filter((v): v is DueReminderOffset =>
      ALL_DUE_REMINDER_OFFSETS.includes(v as DueReminderOffset)
    );
    profile = await devDb.upsertProfile(actor.userId, { defaultDueOffsets: selectedOffsets });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      buildDevSetupWizard({
        step: 3,
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: false,
        notice:
          selectedOffsets.length > 0
            ? `Default due-date alerts set to: ${selectedOffsets.map((o) => `\`${o}\``).join(', ')}.`
            : 'Default due-date alerts turned OFF.'
      })
    );
  }

  if (customId === 'dev:wiz:auto_targets') {
    const selected = new Set(values);
    profile = await devDb.upsertProfile(actor.userId, {
      autoRemindTodos: selected.has('todos'),
      autoRemindMilestones: selected.has('milestones'),
      autoRemindIssues: selected.has('issues')
    });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      buildDevSetupWizard({
        step: 3,
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: false,
        notice: 'Updated automatic due-date alert targets.'
      })
    );
  }

  if (customId === 'dev:wiz:digest_hour') {
    const hr = Number.parseInt(values[0] ?? '9', 10);
    if (Number.isFinite(hr) && hr >= 0 && hr <= 23) {
      profile = await devDb.upsertProfile(actor.userId, { dailyDigestHour: hr });
    }
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      buildDevSetupWizard({
        step: 3,
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: false,
        notice: `Daily Maintainer Digest hour set to \`${formatHourLabel(profile.dailyDigestHour)}\`.`
      })
    );
  }

  if (customId === 'dev:wiz:finish') {
    profile = await devDb.upsertProfile(actor.userId, { setupCompleted: true });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    const dmCfg = scope.isDm ? guildConfig : await ctx.db.getGuildConfig(`dm:${actor.userId}`);
    return updateMessage(
      buildDevSetupPanel({
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: Boolean(dmCfg?.githubTokenEnc && !profile.githubTokenEnc),
        notice: 'Setup complete! Your Developer Mode automation preferences are saved.'
      })
    );
  }

  // Modals
  if (customId === 'dev:setup:pat_btn') {
    return modalResponse('dev:modal:pat', 'Set Personal GitHub PAT', [
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'pat_input',
            label: 'GitHub PAT (encrypted at rest)',
            style: 1,
            placeholder: 'ghp_... or github_pat_...',
            required: true
          }
        ]
      }
    ]);
  }

  if (customId === 'dev:setup:tz_btn') {
    return modalResponse('dev:modal:tz', 'Set Developer Timezone', [
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'tz_input',
            label: 'IANA Timezone (e.g. America/New_York, UTC)',
            style: 1,
            value: profile.timezone,
            required: true
          }
        ]
      }
    ]);
  }

  if (customId === 'dev:ms:new_btn') {
    return modalResponse('dev:modal:milestone', 'Create Milestone', [
      {
        type: 1,
        components: [
          { type: 4, custom_id: 'ms_title', label: 'Milestone Title', style: 1, required: true }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'ms_repo',
            label: 'Repository (owner/repo, optional)',
            style: 1,
            required: false
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'ms_due',
            label: 'Due Date (YYYY-MM-DD or +7d, optional)',
            style: 1,
            required: false
          }
        ]
      }
    ]);
  }

  if (customId === 'dev:todo:new_list_btn') {
    return updateMessage(
      await buildNewTodoListPicker({
        ctx,
        devDb,
        profile,
        isDm: scope.isDm,
        visibility: 'personal'
      })
    );
  }

  if (customId.startsWith('dev:todo:new_list_vis:')) {
    const nextVis = customId.split(':')[3] === 'shared' && !scope.isDm ? 'shared' : 'personal';
    return updateMessage(
      await buildNewTodoListPicker({
        ctx,
        devDb,
        profile,
        isDm: scope.isDm,
        visibility: nextVis
      })
    );
  }

  if (customId.startsWith('dev:todo:new_list_repo:')) {
    const vis = customId.split(':')[3] === 'shared' && !scope.isDm ? 's' : 'p';
    const selectedRepo = values[0] ?? '__general__';
    const shortName =
      selectedRepo === '__general__' ? 'General' : selectedRepo.split('/').pop() ?? selectedRepo;
    return modalResponse(
      `dev:m:nl:${vis}:${selectedRepo.slice(0, 85)}`,
      `New List (${shortName.slice(0, 28)})`,
      [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: 'list_name',
              label: 'List Name',
              style: 1,
              value: `${shortName} Tasks`.slice(0, 80),
              required: true
            }
          ]
        }
      ]
    );
  }

  if (customId === 'dev:todo:new_list_manual') {
    return modalResponse('dev:modal:new_list', 'Create Todo List', [
      {
        type: 1,
        components: [
          { type: 4, custom_id: 'list_name', label: 'List Name', style: 1, required: true }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'list_repo',
            label: 'Repository (owner/repo, blank for General)',
            style: 1,
            required: false
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'list_vis',
            label: 'Visibility (personal or shared)',
            style: 1,
            value: 'personal',
            required: false
          }
        ]
      }
    ]);
  }

  if (customId.startsWith('dev:todo:new_item_btn:')) {
    const listId = Number.parseInt(customId.split(':')[3] ?? '', 10);
    const list = Number.isFinite(listId) ? await devDb.getTodoList(listId) : null;
    if (!list) {
      return ephemeralText('That todo list no longer exists. Please select or create a todo list first.');
    }
    return updateMessage(
      await buildAddTodoPicker({
        ctx,
        devDb,
        profile,
        guildId,
        list,
        draft: {
          listId: list.id,
          priority: 'normal',
          due: '0',
          milestoneId: 0,
          autoClose: false,
          link: '0'
        }
      })
    );
  }

  if (customId.startsWith('dev:at:')) {
    const parts = customId.split(':');
    const action = parts[2];
    const draft = decodeAddTodoDraft(parts.slice(3));
    const list = draft.listId > 0 ? await devDb.getTodoList(draft.listId) : null;

    if (action === 'go') {
      let titlePlaceholder = 'What needs to be done?';
      if (draft.link !== '0' && draft.link !== 'c') {
        const { snapshot } = await getOrRefreshDashboardSnapshot(ctx, devDb, profile, false);
        const suggested = getSuggestedTodoLinks(snapshot, list?.repoFullName ?? null).find(
          (s) => s.token === draft.link
        );
        if (suggested) {
          titlePlaceholder = suggested.item.title.slice(0, 100);
        }
      }

      const rows: Array<{ type: number; components: unknown[] }> = [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: 'todo_title',
              label: 'Task Title',
              style: 1,
              placeholder: titlePlaceholder,
              required: true
            }
          ]
        }
      ];

      if (draft.due === 'c') {
        rows.push({
          type: 1,
          components: [
            {
              type: 4,
              custom_id: 'todo_due',
              label: 'Due Date (optional)',
              style: 1,
              placeholder: 'YYYY-MM-DD HH:MM or +2d',
              required: false
            }
          ]
        });
      }

      if (draft.link === 'c') {
        rows.push({
          type: 1,
          components: [
            {
              type: 4,
              custom_id: 'todo_link',
              label: 'GitHub Link (optional)',
              style: 1,
              placeholder: 'owner/repo#123, pr:owner/repo#5, or commit SHA',
              required: false
            }
          ]
        });
      }

      return modalResponse(`dev:m:at:${encodeAddTodoDraft(draft)}`, 'Add Todo Item', rows);
    }

    if (!list) {
      return ephemeralText('That todo list no longer exists. Please select or create a todo list first.');
    }

    if (action === 'p') {
      const val = values[0] as TodoPriority | undefined;
      if (val && (val === 'low' || val === 'normal' || val === 'high' || val === 'urgent')) {
        draft.priority = val;
      }
    } else if (action === 'd') {
      const val = values[0] as AddTodoDuePreset | undefined;
      if (val && VALID_DUE_PRESETS.has(val)) {
        draft.due = val;
      }
    } else if (action === 'l') {
      draft.link = values[0] ?? '0';
    } else if (action === 'm') {
      draft.milestoneId = Number.parseInt(values[0] ?? '0', 10) || 0;
    } else if (action === 'a') {
      draft.autoClose = !draft.autoClose;
    }

    return updateMessage(
      await buildAddTodoPicker({
        ctx,
        devDb,
        profile,
        guildId,
        list,
        draft
      })
    );
  }

  if (customId.startsWith('dev:todo:new_item_manual:')) {
    const listId = customId.split(':')[3]!;
    return modalResponse(`dev:modal:new_todo:${listId}`, 'Add Todo Item', [
      {
        type: 1,
        components: [
          { type: 4, custom_id: 'todo_title', label: 'Task Title', style: 1, required: true }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'todo_link',
            label: 'GitHub Link (optional)',
            style: 1,
            placeholder: 'owner/repo#123, pr:owner/repo#5, or commit SHA',
            required: false
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'todo_due',
            label: 'Due Date (optional)',
            style: 1,
            placeholder: 'YYYY-MM-DD HH:MM or +2d',
            required: false
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'todo_meta',
            label: 'Priority & Milestone (optional)',
            style: 1,
            placeholder: 'low/normal/high/urgent | ms:1 | autoclose',
            required: false
          }
        ]
      }
    ]);
  }

  if (customId.startsWith('dev:todo:rem_btn:')) {
    const [, , , , todoIdRaw] = customId.split(':');
    const todoId = Number.parseInt(todoIdRaw ?? '', 10);
    const todo = Number.isFinite(todoId) ? await devDb.getTodo(todoId) : null;
    if (!todo) {
      return ephemeralText('Todo item not found.');
    }
    return updateMessage(
      buildQuickRemindPanel({
        kind: 'todo',
        targetKey: String(todo.id),
        label: `#${todo.id} ${todo.title}`,
        dueAt: todo.dueAt,
        backTarget: 'dev:nav:todo'
      })
    );
  }

  if (customId.startsWith('dev:qrem_custom:')) {
    const [, , kind, targetKey] = customId.split(':');
    const todoId = kind === 'todo' ? targetKey : '0';
    return modalResponse(`dev:modal:new_rem:${todoId}`, 'Set Custom Reminder', [
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'rem_title',
            label: 'Reminder Title',
            style: 1,
            value: kind === 'todo' ? `Todo #${targetKey}` : targetKey ?? '',
            required: true
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'rem_when',
            label: 'When to Remind',
            style: 1,
            placeholder: '+2h, 24h before due, or YYYY-MM-DD HH:MM',
            required: true
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'rem_repeat',
            label: 'Repeat (once, daily, weekly)',
            style: 1,
            value: 'once',
            required: false
          }
        ]
      }
    ]);
  }

  if (customId === 'dev:rem:new_btn') {
    return modalResponse('dev:modal:new_rem:0', 'Create Reminder', [
      {
        type: 1,
        components: [
          { type: 4, custom_id: 'rem_title', label: 'Reminder Title', style: 1, required: true }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'rem_when',
            label: 'When (+2h, +1d, or YYYY-MM-DD HH:MM)',
            style: 1,
            placeholder: '+2h',
            required: true
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'rem_repeat',
            label: 'Repeat (once, daily, weekly)',
            style: 1,
            value: 'once',
            required: false
          }
        ]
      },
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'rem_msg',
            label: 'Custom Notification Message (optional)',
            style: 2,
            required: false
          }
        ]
      }
    ]);
  }

  // Import DM PAT
  if (customId === 'dev:setup:import_dm_pat') {
    const dmConfig = await ctx.db.getGuildConfig(`dm:${actor.userId}`);
    if (!dmConfig?.githubTokenEnc) {
      return ephemeralText('No DM GitHub PAT found to import.');
    }
    try {
      const encryptionKey = await getEncryptionKey(ctx.env);
      const pat = await decryptSecret(dmConfig.githubTokenEnc, encryptionKey);
      const user = await fetchAuthenticatedUser(pat);
      profile = await devDb.upsertProfile(actor.userId, {
        enabled: true,
        githubTokenEnc: dmConfig.githubTokenEnc,
        githubLogin: user.login
      });
      const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
      const panelArgs = {
        profile,
        guildConfig,
        serverSettings,
        isDm: scope.isDm,
        hasImportableDmPat: false,
        notice: `Imported DM PAT for \`${user.login}\`.`
      };
      return updateMessage(
        !profile.setupCompleted
          ? buildDevSetupWizard({ step: 1, ...panelArgs })
          : buildDevSetupPanel(panelArgs)
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to verify your DM PAT with GitHub.';
      return ephemeralText(`Error importing DM PAT: ${msg}`);
    }
  }

  // Channel selection (with Discord chat permission check)
  if ((customId === 'dev:setup:channel' || customId === 'dev:cfg:channel') && guildId) {
    const channelId = values[0];
    if (!channelId) {
      return ephemeralText('Please select a channel.');
    }
    const permCheck = await verifyUserCanChatInChannel({
      botToken: ctx.env.DISCORD_TOKEN,
      guildId,
      channelId,
      userId: actor.userId,
      memberRoles: interaction.member?.roles ?? [],
      memberPermissions: interaction.member?.permissions
    });
    if (!permCheck.allowed) {
      return ephemeralText(
        permCheck.reason ?? `You do not have permission to chat in <#${channelId}>.`
      );
    }

    const serverSettings = await devDb.upsertServerSettings(guildId, actor.userId, {
      enabled: true,
      defaultChannelId: channelId
    });
    if (customId === 'dev:setup:channel') {
      const panelArgs = {
        profile,
        guildConfig,
        serverSettings,
        isDm: false,
        hasImportableDmPat: false,
        notice: `Alert channel set to <#${channelId}> (auto-pings <@${actor.userId}>).`
      };
      return updateMessage(
        !profile.setupCompleted
          ? buildDevSetupWizard({ step: 1, ...panelArgs })
          : buildDevSetupPanel(panelArgs)
      );
    }
    return updateMessage(
      await buildDevSettingsPanel({
        devDb,
        profile,
        guildId,
        serverSettings,
        isAdmin,
        notice: `Alert channel set to <#${channelId}> (auto-pings <@${actor.userId}>).`
      })
    );
  }

  // Navigation & Dashboard
  if (customId.startsWith('dev:nav:dash:') || customId.startsWith('dev:dash:tab:')) {
    const tab = (customId.split(':')[3] as DevDashboardTab) || 'tasks';
    return updateMessage(await buildDevDashboard({ ctx, devDb, profile, guildId, tab }));
  }

  if (customId.startsWith('dev:dash:refresh:')) {
    const tab = (customId.split(':')[3] as DevDashboardTab) || 'tasks';
    return updateMessage(
      await buildDevDashboard({
        ctx,
        devDb,
        profile,
        guildId,
        tab,
        forceRefresh: true,
        notice: 'Dashboard refreshed from GitHub.'
      })
    );
  }

  if (customId.startsWith('dev:dash:filter_type:')) {
    const filterRepo = customId.split(':')[3] ?? 'all';
    const filterType = (values[0] as DevWorkFilterType) ?? 'all';
    return updateMessage(
      await buildDevDashboard({
        ctx,
        devDb,
        profile,
        guildId,
        tab: 'prs_issues',
        filterType,
        filterRepo
      })
    );
  }

  if (customId.startsWith('dev:dash:filter_repo:')) {
    const filterType = (customId.split(':')[3] as DevWorkFilterType) ?? 'all';
    const filterRepo = values[0] ?? 'all';
    return updateMessage(
      await buildDevDashboard({
        ctx,
        devDb,
        profile,
        guildId,
        tab: 'prs_issues',
        filterType,
        filterRepo
      })
    );
  }

  if (customId === 'dev:nav:todo') {
    return updateMessage(await buildDevTodoPanel({ devDb, userId: actor.userId, guildId }));
  }

  if (customId === 'dev:nav:rem') {
    return updateMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone
      })
    );
  }

  if (customId === 'dev:nav:cfg') {
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      await buildDevSettingsPanel({ devDb, profile, guildId, serverSettings, isAdmin })
    );
  }

  // Todo interactive handlers
  if (customId === 'dev:todo:select_list') {
    const listId = Number.parseInt(values[0] ?? '', 10);
    return updateMessage(
      await buildDevTodoPanel({ devDb, userId: actor.userId, guildId, selectedListId: listId })
    );
  }

  if (customId.startsWith('dev:todo:select_item:')) {
    const listId = Number.parseInt(customId.split(':')[3] ?? '', 10);
    const todoId = Number.parseInt(values[0] ?? '', 10);
    return updateMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: listId,
        selectedTodoId: todoId
      })
    );
  }

  if (customId.startsWith('dev:todo:stage:')) {
    const [, , , listIdRaw, todoIdRaw] = customId.split(':');
    const listId = Number.parseInt(listIdRaw ?? '', 10);
    const todoId = Number.parseInt(todoIdRaw ?? '', 10);
    const stage = values[0] as TodoStage;
    if (ALL_TODO_STAGES.includes(stage)) {
      await devDb.updateTodo(todoId, { stage });
    }
    return updateMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: listId,
        selectedTodoId: todoId,
        notice: `Updated todo #${todoId} stage to **${STAGE_LABELS[stage]}**.`
      })
    );
  }

  if (customId.startsWith('dev:todo:autoclose:')) {
    const [, , , listIdRaw, todoIdRaw] = customId.split(':');
    const listId = Number.parseInt(listIdRaw ?? '', 10);
    const todoId = Number.parseInt(todoIdRaw ?? '', 10);
    const todo = await devDb.getTodo(todoId);
    if (todo) {
      await devDb.updateTodo(todoId, { autoCompleteOnClose: !todo.autoCompleteOnClose });
    }
    return updateMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: listId,
        selectedTodoId: todoId
      })
    );
  }

  if (customId.startsWith('dev:todo:del_item:')) {
    const [, , , listIdRaw, todoIdRaw] = customId.split(':');
    const listId = Number.parseInt(listIdRaw ?? '', 10);
    const todoId = Number.parseInt(todoIdRaw ?? '', 10);
    await devDb.deleteTodo(todoId);
    return updateMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: listId,
        notice: `Deleted todo #${todoId}.`
      })
    );
  }

  if (customId.startsWith('dev:todo:del_list:')) {
    const listId = Number.parseInt(customId.split(':')[3] ?? '', 10);
    const list = await devDb.getTodoList(listId);
    if (list && list.ownerUserId === actor.userId) {
      await devDb.deleteTodoList(listId);
    }
    return updateMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        notice: 'Deleted todo list.'
      })
    );
  }

  // Reminder panel controls
  if (customId === 'dev:dash:remind_issue') {
    const rawVal = values[0] ?? '';
    const colonIdx = rawVal.indexOf(':');
    const kind = (colonIdx > 0 ? rawVal.slice(0, colonIdx) : 'issue') as 'issue' | 'pr';
    const ref = colonIdx > 0 ? rawVal.slice(colonIdx + 1) : rawVal;
    const { snapshot } = await getOrRefreshDashboardSnapshot(ctx, devDb, profile, false);
    const allItems = [
      ...(snapshot?.assignedIssues ?? []),
      ...(snapshot?.assignedPrs ?? []),
      ...(snapshot?.reviewRequestedPrs ?? [])
    ];
    const matched = allItems.find((i) => `${i.repoFullName}#${i.number}` === ref);
    return updateMessage(
      buildQuickRemindPanel({
        kind,
        targetKey: ref.slice(0, 70),
        label: matched ? `${ref}: ${matched.title}` : ref,
        dueAt: matched?.milestoneDueOn ?? null,
        backTarget: 'dev:nav:dash:prs_issues'
      })
    );
  }

  if (customId.startsWith('dev:qrem:')) {
    const parts = customId.split(':');
    const kind = parts[2] as 'todo' | 'issue' | 'pr';
    const preset = parts[parts.length - 1] ?? '1h';
    const targetKey = parts.slice(3, parts.length - 1).join(':');

    let title = targetKey;
    let todoId: number | null = null;
    let dueAt: string | null = null;

    if (kind === 'todo') {
      const idNum = Number.parseInt(targetKey, 10);
      const todo = Number.isFinite(idNum) ? await devDb.getTodo(idNum) : null;
      if (todo) {
        todoId = todo.id;
        title = todo.title;
        dueAt = todo.dueAt;
      }
    } else if (profile.dashboardCacheJson) {
      try {
        const snap = JSON.parse(profile.dashboardCacheJson) as DevDashboardSnapshot;
        const found = [...snap.assignedIssues, ...snap.assignedPrs, ...snap.reviewRequestedPrs].find(
          (i) => `${i.repoFullName}#${i.number}` === targetKey
        );
        if (found) {
          title = `${targetKey}: ${found.title}`.slice(0, 120);
          dueAt = found.milestoneDueOn ?? null;
        }
      } catch {
        // Ignore cache parse error
      }
    }

    let remindAt: string | null = null;
    if (preset === '15m') remindAt = parseReminderTime('+15m', profile.timezone);
    else if (preset === '1h') remindAt = parseReminderTime('+1h', profile.timezone);
    else if (preset === '3h') remindAt = parseReminderTime('+3h', profile.timezone);
    else if (preset === 'tom9') {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      remindAt = parseReminderTime(`${tomorrow} 09:00`, profile.timezone);
    } else if (preset === 'due1h' && dueAt) {
      remindAt = parseReminderTime('1h before due', profile.timezone, dueAt);
    } else if (preset === 'due24h' && dueAt) {
      remindAt = parseReminderTime('24h before due', profile.timezone, dueAt);
    }

    if (!remindAt) {
      remindAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    }

    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    const rem = await devDb.createReminder({
      userId: actor.userId,
      guildId,
      channelId: serverSettings?.defaultChannelId ?? null,
      todoId,
      title,
      remindAt,
      repeatMode: 'once'
    });

    return updateMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone,
        profile,
        selectedReminderId: rem.id,
        notice: `Scheduled 1-click reminder **#${rem.id} ${rem.title}** for ${formatDueUnix(rem.remindAt)}.`
      })
    );
  }

  if (customId === 'dev:rem:due_offsets') {
    const selectedOffsets = values.filter((v): v is DueReminderOffset =>
      ALL_DUE_REMINDER_OFFSETS.includes(v as DueReminderOffset)
    );
    profile = await devDb.upsertProfile(actor.userId, { defaultDueOffsets: selectedOffsets });
    return updateMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone,
        profile,
        notice:
          selectedOffsets.length > 0
            ? `Default due-date alerts set to: ${selectedOffsets.map((o) => `\`${o}\``).join(', ')}.`
            : 'Disabled default due-date alerts.'
      })
    );
  }

  if (customId === 'dev:rem:auto_targets') {
    const selected = new Set(values);
    profile = await devDb.upsertProfile(actor.userId, {
      autoRemindTodos: selected.has('todos'),
      autoRemindMilestones: selected.has('milestones'),
      autoRemindIssues: selected.has('issues')
    });
    return updateMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone,
        profile,
        notice: 'Updated automatic due-date alert targets.'
      })
    );
  }

  if (customId === 'dev:rem:select') {
    const remId = Number.parseInt(values[0] ?? '', 10);
    return updateMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone,
        selectedReminderId: remId
      })
    );
  }

  if (customId.startsWith('dev:rem:del:')) {
    const remId = Number.parseInt(customId.split(':')[3] ?? '', 10);
    const rem = await devDb.getReminder(remId);
    if (rem && rem.userId === actor.userId) {
      await devDb.deleteReminder(remId);
    }
    return updateMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone,
        notice: `Deleted reminder #${remId}.`
      })
    );
  }

  // Settings toggles
  if (customId === 'dev:cfg:toggle_enabled') {
    profile = await devDb.upsertProfile(actor.userId, { enabled: !profile.enabled });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      await buildDevSettingsPanel({ devDb, profile, guildId, serverSettings, isAdmin })
    );
  }

  if (customId === 'dev:cfg:cycle_digest') {
    const idx = DIGEST_HOUR_OPTIONS.indexOf(
      profile.dailyDigestHour as (typeof DIGEST_HOUR_OPTIONS)[number]
    );
    const nextHour = DIGEST_HOUR_OPTIONS[(idx + 1) % DIGEST_HOUR_OPTIONS.length] ?? 9;
    profile = await devDb.upsertProfile(actor.userId, { dailyDigestHour: nextHour });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      await buildDevSettingsPanel({
        devDb,
        profile,
        guildId,
        serverSettings,
        isAdmin,
        notice: `Daily Maintainer Digest hour set to \`${formatHourLabel(nextHour)}\`.`
      })
    );
  }

  if (customId === 'dev:cfg:toggle_cat') {
    const cat = values[0] as DevNotificationCategory;
    const patch: Partial<Parameters<DevDatabase['upsertProfile']>[1]> = {};
    if (cat === 'owned_repo_changes') patch.notifyOwnedRepoChanges = !profile.notifyOwnedRepoChanges;
    if (cat === 'issue_pr_updates') patch.notifyIssuePrUpdates = !profile.notifyIssuePrUpdates;
    if (cat === 'review_mentions') patch.notifyReviewMentions = !profile.notifyReviewMentions;
    if (cat === 'ci_failures') patch.notifyCiFailures = !profile.notifyCiFailures;
    if (cat === 'security_alerts') patch.notifySecurityAlerts = !profile.notifySecurityAlerts;
    if (cat === 'pr_lifecycle') patch.notifyPrLifecycle = !profile.notifyPrLifecycle;
    if (cat === 'repo_community') patch.notifyRepoCommunity = !profile.notifyRepoCommunity;
    if (cat === 'stale_hygiene') patch.notifyStaleHygiene = !profile.notifyStaleHygiene;
    if (cat === 'daily_digest') patch.notifyDailyDigest = !profile.notifyDailyDigest;
    profile = await devDb.upsertProfile(actor.userId, patch);
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return updateMessage(
      await buildDevSettingsPanel({
        devDb,
        profile,
        guildId,
        serverSettings,
        isAdmin,
        notice: `Toggled **${CATEGORY_LABELS[cat] ?? cat}**.`
      })
    );
  }

  // Admin-only ping management for other developers
  if (customId === 'dev:cfg:admin:user' && guildId) {
    if (!isAdmin) {
      return ephemeralText('Only Server Admins can manage other developers’ ping settings.');
    }
    const targetUserId = values[0];
    const serverSettings = await devDb.getServerSettings(guildId, actor.userId);
    return updateMessage(
      await buildDevSettingsPanel({
        devDb,
        profile,
        guildId,
        serverSettings,
        isAdmin,
        adminTargetUserId: targetUserId
      })
    );
  }

  if (customId.startsWith('dev:cfg:admin:pings:') && guildId) {
    if (!isAdmin) {
      return ephemeralText(
        'Only Server Admins can set other users or roles to be pinged by developer notifications.'
      );
    }
    const targetUserId = customId.split(':')[4]!;
    const resolvedUsers = interaction.data?.resolved?.users ?? {};
    const resolvedRoles = interaction.data?.resolved?.roles ?? {};
    const extraPingUserIds: string[] = [];
    const extraPingRoleIds: string[] = [];
    for (const id of values) {
      if (resolvedRoles[id]) {
        extraPingRoleIds.push(id);
      } else if (resolvedUsers[id] || /^\d{17,22}$/.test(id)) {
        extraPingUserIds.push(id);
      }
    }
    await devDb.upsertServerSettings(guildId, targetUserId, {
      extraPingUserIds,
      extraPingRoleIds
    });
    const serverSettings = await devDb.getServerSettings(guildId, actor.userId);
    return updateMessage(
      await buildDevSettingsPanel({
        devDb,
        profile,
        guildId,
        serverSettings,
        isAdmin,
        adminTargetUserId: targetUserId,
        notice: `Updated extra pings for <@${targetUserId}>.`
      })
    );
  }

  return ephemeralText('Unsupported Developer Mode interaction.');
}

function getModalInput(interaction: APIInteraction, customId: string): string {
  return (
    interaction.data?.components
      ?.flatMap((r) => r.components)
      .find((c) => c.custom_id === customId)
      ?.value?.trim() ?? ''
  );
}

export async function handleDevModal(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  const customId = interaction.data?.custom_id ?? '';
  const scope = resolveInteractionScope(interaction);
  if (!scope) {
    return ephemeralText('Unable to determine user scope.');
  }
  const guildId = scope.isDm ? null : scope.scopeId;
  const guildConfig = await ctx.db.ensureGuildConfig(
    scope.scopeId,
    scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
  );
  if (!hasScopeDeveloperPermission(interaction, guildConfig)) {
    return ephemeralText(
      'Developer Mode requires Server Admin permission or the configured Developer Role.'
    );
  }

  const devDb = new DevDatabase(ctx.db.rawDb);
  const actor = getActorIdentity(interaction);
  let profile = await devDb.ensureProfile(actor.userId, true);
  const isAdmin = scope.isDm ? true : isBotAdmin(interaction.member, guildConfig);

  if (customId === 'dev:modal:pat') {
    const pat = getModalInput(interaction, 'pat_input');
    if (!pat) return ephemeralText('GitHub PAT cannot be empty.');
    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          const user = await fetchAuthenticatedUser(pat);
          const encryptionKey = await getEncryptionKey(ctx.env);
          const encrypted = await encryptSecret(pat, encryptionKey);
          const updatedProfile = await devDb.upsertProfile(actor.userId, {
            enabled: true,
            githubTokenEnc: encrypted,
            githubLogin: user.login
          });
          const serverSettings = guildId
            ? await devDb.getServerSettings(guildId, actor.userId)
            : null;
          const panelArgs = {
            profile: updatedProfile,
            guildConfig,
            serverSettings,
            isDm: scope.isDm,
            hasImportableDmPat: false,
            notice: `Linked GitHub account \`${user.login}\` and encrypted your personal PAT.`
          };
          await editInteractionResponse(
            ctx.env.DISCORD_CLIENT_ID,
            interaction.token,
            !updatedProfile.setupCompleted
              ? buildDevSetupWizard({ step: 1, ...panelArgs })
              : buildDevSetupPanel(panelArgs)
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to save GitHub PAT.';
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          }).catch(() => undefined);
        }
      })()
    );
    return deferredEphemeral();
  }

  if (customId === 'dev:modal:tz') {
    const tz = getModalInput(interaction, 'tz_input');
    if (!tz || !isValidTimezone(tz)) {
      return ephemeralText(`\`${tz}\` is not a valid IANA timezone (try \`UTC\` or \`America/New_York\`).`);
    }
    profile = await devDb.upsertProfile(actor.userId, { timezone: tz });
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
    return ephemeralMessage(
      await buildDevSettingsPanel({
        devDb,
        profile,
        guildId,
        serverSettings,
        isAdmin,
        notice: `Timezone updated to \`${tz}\`.`
      })
    );
  }

  if (customId === 'dev:modal:milestone') {
    const title = getModalInput(interaction, 'ms_title');
    const repo = getModalInput(interaction, 'ms_repo') || null;
    const dueRaw = getModalInput(interaction, 'ms_due');
    const dueAt = dueRaw ? parseReminderTime(dueRaw, profile.timezone) : null;
    const ms = await devDb.createMilestone({
      ownerUserId: actor.userId,
      guildId,
      visibility: 'personal',
      repoFullName: repo,
      title,
      dueAt
    });
    return ephemeralMessage(
      await buildDevDashboard({
        ctx,
        devDb,
        profile,
        guildId,
        tab: 'milestones',
        notice: `Created milestone **#${ms.id} ${ms.title}**.`
      })
    );
  }

  if (customId === 'dev:modal:new_list') {
    const name = getModalInput(interaction, 'list_name');
    const repoFullName = getModalInput(interaction, 'list_repo') || null;
    const visRaw = getModalInput(interaction, 'list_vis').toLowerCase();
    const visibility: DevVisibility =
      !scope.isDm && visRaw === 'shared' ? 'shared' : 'personal';
    const list = await devDb.createTodoList({
      ownerUserId: actor.userId,
      guildId: visibility === 'shared' ? guildId : null,
      visibility,
      repoFullName,
      name
    });
    return ephemeralMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: list.id,
        notice: `Created ${visibility} todo list **${list.name}**.`
      })
    );
  }

  if (customId.startsWith('dev:m:nl:')) {
    const parts = customId.split(':');
    const visFlag = parts[3];
    const repoRaw = parts.slice(4).join(':');
    const visibility: DevVisibility = !scope.isDm && visFlag === 's' ? 'shared' : 'personal';
    const repoFullName = !repoRaw || repoRaw === '__general__' ? null : repoRaw;
    const name = getModalInput(interaction, 'list_name');
    if (!name) {
      return ephemeralText('List name cannot be empty.');
    }
    const list = await devDb.createTodoList({
      ownerUserId: actor.userId,
      guildId: visibility === 'shared' ? guildId : null,
      visibility,
      repoFullName,
      name
    });
    return ephemeralMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: list.id,
        notice: `Created ${visibility} todo list **${list.name}**.`
      })
    );
  }

  if (customId.startsWith('dev:m:at:')) {
    const draft = decodeAddTodoDraft(customId.split(':').slice(3));
    const list = draft.listId > 0 ? await devDb.getTodoList(draft.listId) : null;
    if (!list) {
      return ephemeralText('That todo list no longer exists. Please select or create a todo list first.');
    }

    const title = getModalInput(interaction, 'todo_title');
    if (!title) {
      return ephemeralText('Task title cannot be empty.');
    }

    const customDueRaw = draft.due === 'c' ? getModalInput(interaction, 'todo_due') : '';
    const dueAt = resolveAddTodoDuePreset(draft.due, profile.timezone, customDueRaw);

    let resolvedLinkRaw = draft.link;
    if (draft.link === 'c') {
      resolvedLinkRaw = getModalInput(interaction, 'todo_link');
    } else if (draft.link.startsWith('@')) {
      const idx = Number.parseInt(draft.link.slice(1), 10);
      const { snapshot } = await getOrRefreshDashboardSnapshot(ctx, devDb, profile, false);
      const suggested = getSuggestedTodoLinks(snapshot, list.repoFullName);
      const matched = Number.isFinite(idx) ? suggested[idx] : undefined;
      if (matched) {
        resolvedLinkRaw = `${matched.item.kind === 'pr' ? 'p' : 'i'}:${matched.item.repoFullName}#${matched.item.number}`;
      }
    }
    const parsedLink = parseGitHubLinkInput(resolvedLinkRaw);

    let milestoneId: number | null = null;
    if (draft.milestoneId > 0) {
      const accessible = await devDb.listAccessibleMilestones(actor.userId, guildId);
      const matchedMs = accessible.find((m) => m.id === draft.milestoneId);
      if (matchedMs) {
        milestoneId = matchedMs.id;
      }
    }

    const todo = await devDb.createTodo({
      listId: list.id,
      milestoneId,
      creatorUserId: actor.userId,
      title,
      priority: draft.priority,
      dueAt,
      linkedRepo: parsedLink.linkedRepo,
      linkedIssueNumber: parsedLink.linkedIssueNumber,
      linkedPrNumber: parsedLink.linkedPrNumber,
      linkedCommitSha: parsedLink.linkedCommitSha,
      autoCompleteOnClose: draft.autoClose
    });

    return ephemeralMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: list.id,
        selectedTodoId: todo.id,
        notice: `Added todo **#${todo.id} ${todo.title}**.`
      })
    );
  }

  if (customId.startsWith('dev:modal:new_todo:')) {
    const listId = Number.parseInt(customId.split(':')[3] ?? '', 10);
    const list = Number.isFinite(listId) ? await devDb.getTodoList(listId) : null;
    if (!list) {
      return ephemeralText('That todo list no longer exists. Please select or create a todo list first.');
    }

    const title = getModalInput(interaction, 'todo_title');
    if (!title) {
      return ephemeralText('Task title cannot be empty.');
    }
    const linkRaw = getModalInput(interaction, 'todo_link');
    const dueRaw = getModalInput(interaction, 'todo_due');
    const metaRaw = getModalInput(interaction, 'todo_meta');

    const parsedLink = parseGitHubLinkInput(linkRaw);
    const linkedRepo = parsedLink.linkedRepo;
    const linkedIssueNumber = parsedLink.linkedIssueNumber;
    const linkedPrNumber = parsedLink.linkedPrNumber;
    const linkedCommitSha = parsedLink.linkedCommitSha;

    let priority: TodoPriority = 'normal';
    const prioMatch = /\b(low|normal|high|urgent)\b/i.exec(metaRaw);
    if (prioMatch) priority = prioMatch[1]!.toLowerCase() as TodoPriority;

    let milestoneId: number | null = null;
    let milestoneWarning = '';
    const msMatch = /\bms:(\d+)\b/i.exec(metaRaw);
    if (msMatch) {
      const requestedMs = Number.parseInt(msMatch[1]!, 10);
      const accessible = await devDb.listAccessibleMilestones(actor.userId, guildId);
      const matched =
        accessible.find((m) => m.id === requestedMs) ??
        accessible.find((m) => m.githubMilestoneNumber === requestedMs);
      if (matched) {
        milestoneId = matched.id;
      } else {
        milestoneWarning = `\n⚠️ Milestone #${requestedMs} was not found (create one in Dashboard → Milestones first).`;
      }
    }

    const autoCompleteOnClose = /\bautoclose\b/i.test(metaRaw);
    const dueAt = dueRaw ? parseReminderTime(dueRaw, profile.timezone) : null;

    const todo = await devDb.createTodo({
      listId,
      milestoneId,
      creatorUserId: actor.userId,
      title,
      priority,
      dueAt,
      linkedRepo,
      linkedIssueNumber,
      linkedPrNumber,
      linkedCommitSha,
      autoCompleteOnClose
    });

    return ephemeralMessage(
      await buildDevTodoPanel({
        devDb,
        userId: actor.userId,
        guildId,
        selectedListId: listId,
        selectedTodoId: todo.id,
        notice: `Added todo **#${todo.id} ${todo.title}**.${milestoneWarning}`
      })
    );
  }

  if (customId.startsWith('dev:modal:new_rem:')) {
    const todoIdRaw = Number.parseInt(customId.split(':')[3] ?? '0', 10);
    const todo = todoIdRaw > 0 ? await devDb.getTodo(todoIdRaw) : null;
    const title = getModalInput(interaction, 'rem_title');
    const whenRaw = getModalInput(interaction, 'rem_when');
    const repeatRaw = getModalInput(interaction, 'rem_repeat').toLowerCase();
    const message = getModalInput(interaction, 'rem_msg') || null;

    const remindAt = parseReminderTime(whenRaw, profile.timezone, todo?.dueAt ?? null);
    if (!remindAt) {
      return ephemeralText(
        `Could not parse reminder time \`${whenRaw}\`. Try \`+2h\`, \`24h before due\`, or \`YYYY-MM-DD HH:MM\`.`
      );
    }

    const repeatMode: ReminderRepeatMode =
      repeatRaw === 'daily' ? 'daily' : repeatRaw === 'weekly' ? 'weekly' : 'once';
    const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;

    const rem = await devDb.createReminder({
      userId: actor.userId,
      guildId,
      channelId: serverSettings?.defaultChannelId ?? null,
      todoId: todo?.id ?? null,
      milestoneId: todo?.milestoneId ?? null,
      title,
      message,
      remindAt,
      repeatMode
    });

    return ephemeralMessage(
      await buildDevReminderPanel({
        devDb,
        userId: actor.userId,
        guildId,
        timezone: profile.timezone,
        selectedReminderId: rem.id,
        notice: `Scheduled reminder **#${rem.id} ${rem.title}** for ${formatDueUnix(rem.remindAt)}.`
      })
    );
  }

  return ephemeralText('Unsupported Developer Mode modal.');
}
