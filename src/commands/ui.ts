import {
  ALL_EVENT_TYPES,
  type AccountScope,
  type BranchMode,
  type EventType,
  type GuildConfig,
  type NotificationRule,
  type RepoMode,
  type TrackedAccount
} from '../db/types.js';
import { editInteractionResponse, ensureChannelWebhook } from '../discord/api.js';
import {
  EVENT_LABELS,
  formatPingMentions,
  PRESET_COLORS,
  resolveColorHex
} from '../discord/embeds.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeAdminPermission,
  hasScopeStrictAdminPermission,
  isDmScope,
  resolveInteractionScope
} from '../discord/scope.js';
import {
  ButtonStyle,
  ChannelType,
  ComponentType,
  type APIEmbed,
  type APIInteraction
} from '../discord/types.js';
import {
  getDefaultPollInterval,
  getEncryptionKey,
  getGitHubStateSecret,
  getMaxAccountsPerGuild,
  getMaxRulesPerGuild
} from '../env.js';
import { buildGitHubAppInstallUrl, createGitHubInstallState } from '../github/webhook.js';
import { decryptSecret, encryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import {
  deferredUpdateMessage,
  ephemeralMessage,
  ephemeralText,
  getActorIdentity,
  modalResponse,
  updateMessage,
  type CommandContext
} from './types.js';

const SESSION_TTL_MS = 30 * 60 * 1000;
const SETUP_ADD_ACCOUNT_MODAL_ID = 'ui:setup:add_account_modal';
const SETUP_PAT_MODAL_ID = 'ui:setup:pat_modal';
const GITHUB_PAT_CREATE_URL = 'https://github.com/settings/personal-access-tokens/new';
const POLL_INTERVAL_PRESETS = [
  { label: 'Every 2 minutes (120s)', value: '120' },
  { label: 'Every 5 minutes (300s)', value: '300' },
  { label: 'Every 10 minutes (600s)', value: '600' },
  { label: 'Every 15 minutes (900s)', value: '900' },
  { label: 'Every 30 minutes (1800s)', value: '1800' },
  { label: 'Every 60 minutes (3600s)', value: '3600' }
];

const EVENT_DESCRIPTIONS: Record<EventType, string> = {
  commits: 'Pushes and new commits',
  releases: 'Published releases',
  prs: 'All PR events (created, comments, merged, closed)',
  pr_created: 'Pull request opened',
  pr_comment: 'PR comments & review comments',
  pr_merged: 'Pull request merged',
  issues: 'All issue events (created, deleted, modified, comments)',
  issue_created: 'Issue opened',
  issue_deleted: 'Issue deleted',
  issue_modified: 'Issue edited, closed, reopened, or labeled',
  issue_comment: 'Comment added to an issue',
  repos: 'All repository events (created, deleted, updated)',
  repo_created: 'Repository created on account',
  repo_deleted: 'Repository deleted from account',
  branches_tags: 'Branches or tags created/deleted',
  stars_forks: 'Repository stars and forks',
  workflows: 'Completed GitHub Actions workflow runs'
};

export type RuleBuilderTab = 'basics' | 'repos' | 'style';

export interface RuleBuilderDraft {
  mode: 'create' | 'edit';
  ruleId?: number;
  name: string;
  accountLogin: string;
  accountScope: AccountScope;
  events: EventType[];
  repoMode: RepoMode;
  repoList: string[];
  branchMode: BranchMode;
  branchFilter: string | null;
  includePrereleases: boolean;
  roleIds: string[];
  userIds: string[];
  pingCooldownMinutes: number;
  channelId: string | null;
  embedColor: string | null;
  showPreviews: boolean;
  messageTemplate: string | null;
  webhookName: string | null;
  imageUrl: string | null;
  enabled: boolean;
}

export interface RuleBuilderSession extends RuleBuilderDraft {
  sid: string;
  guildId: string;
  userId: string;
  expiresAt: number;
  tab: RuleBuilderTab;
  confirmDelete?: boolean;
  availableRepos?: string[];
  reposFetchedFor?: string;
  notice?: string;
}

function generateSessionId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sessionMetaKey(sid: string): string {
  return `ui_session:${sid}`;
}

async function saveSession(ctx: CommandContext, session: RuleBuilderSession): Promise<void> {
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  await ctx.db.setMeta(sessionMetaKey(session.sid), JSON.stringify(session));
}

async function loadSession(
  ctx: CommandContext,
  sid: string,
  guildId: string,
  userId: string
): Promise<RuleBuilderSession | null> {
  const raw = await ctx.db.getMeta(sessionMetaKey(sid));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RuleBuilderSession;
    if (parsed.guildId !== guildId || parsed.userId !== userId || Date.now() > parsed.expiresAt) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function deleteSession(ctx: CommandContext, sid: string): Promise<void> {
  await ctx.db.deleteMeta(sessionMetaKey(sid));
}

function getModalInputs(interaction: APIInteraction): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of interaction.data?.components ?? []) {
    for (const comp of row.components ?? []) {
      map.set(comp.custom_id, comp.value ?? '');
    }
  }
  return map;
}

async function resolveGuildGitHubToken(
  ctx: CommandContext,
  guildConfig: GuildConfig
): Promise<string | undefined> {
  if (guildConfig.githubTokenEnc) {
    try {
      const key = await getEncryptionKey(ctx.env);
      return await decryptSecret(guildConfig.githubTokenEnc, key);
    } catch {
      return isDmScope(guildConfig.guildId)
        ? undefined
        : ctx.env.GITHUB_TOKEN?.trim() || undefined;
    }
  }
  if (isDmScope(guildConfig.guildId)) {
    return undefined;
  }
  return ctx.env.GITHUB_TOKEN?.trim() || undefined;
}

export function ruleToDraft(rule: NotificationRule): RuleBuilderDraft {
  return {
    mode: 'edit',
    ruleId: rule.id,
    name: rule.name,
    accountLogin: rule.accountLogin ?? '',
    accountScope: rule.accountScope ?? 'repos',
    events: [...rule.events],
    repoMode: rule.repoMode,
    repoList: [...rule.repoList],
    branchMode: rule.branchMode,
    branchFilter: rule.branchFilter,
    includePrereleases: rule.includePrereleases,
    roleIds: [...rule.roleIds],
    userIds: [...(rule.userIds ?? [])],
    pingCooldownMinutes: rule.pingCooldownMinutes,
    channelId: rule.channelId,
    embedColor: rule.embedColor,
    showPreviews: rule.showPreviews,
    messageTemplate: rule.messageTemplate,
    webhookName: rule.webhookName,
    imageUrl: rule.imageUrl,
    enabled: rule.enabled
  };
}

export interface SetupPanelOptions {
  connectGitHubUrl?: string;
  installedAccounts?: string[];
}

export async function resolveSetupPanelOptions(
  ctx: CommandContext,
  guildId: string,
  userId?: string
): Promise<SetupPanelOptions> {
  const installations = await ctx.db.listGitHubAppInstallationsForGuild(guildId);
  const installedAccounts = installations
    .map((i) => i.accountLogin ?? `#${i.installationId}`)
    .filter(Boolean);

  const appSlug = ctx.env.GITHUB_APP_SLUG?.trim();
  let connectGitHubUrl: string | undefined;
  if (appSlug && userId) {
    const state = await createGitHubInstallState(guildId, userId, getGitHubStateSecret(ctx.env));
    connectGitHubUrl = buildGitHubAppInstallUrl(appSlug, state);
  }

  return { connectGitHubUrl, installedAccounts };
}

export function buildSetupPanel(
  guildConfig: GuildConfig,
  accounts: TrackedAccount[],
  notice?: string,
  options?: SetupPanelOptions
): { embeds: APIEmbed[]; components: unknown[] } {
  const isDm = isDmScope(guildConfig.guildId);
  const channelValue = isDm
    ? 'Direct Messages'
    : guildConfig.defaultChannelId
      ? `<#${guildConfig.defaultChannelId}> (${guildConfig.defaultWebhookId ? 'Webhook connected' : 'Pending webhook'})`
      : 'Not configured';
  const accountsValue =
    accounts.length > 0
      ? accounts.map((a) => `\`${a.githubLogin}\` (${a.accountType})`).join(', ')
      : 'None yet — click **Add GitHub Account** below.';

  const patValue = guildConfig.githubTokenEnc
    ? 'Configured (encrypted • 5,000 req/hr)'
    : isDm
      ? 'Not set (**Required for DM polling** — click **Set GitHub PAT** below)'
      : 'Not set (click **Set GitHub PAT** below)';

  const appValue =
    options?.installedAccounts && options.installedAccounts.length > 0
      ? `${options.installedAccounts.map((a) => `\`${a}\``).join(', ')} — instant push webhooks active`
      : options?.connectGitHubUrl
        ? 'Not connected — click **Install GitHub App** below, then **Refresh** for instant push updates.'
        : 'Not configured on host (using scheduled polling).';

  const fields: APIEmbed['fields'] = [
    { name: isDm ? 'Delivery' : 'Default Channel', value: channelValue, inline: true },
    {
      name: 'Poll Interval',
      value: isDm ? '10 minutes (fixed for DMs)' : `${guildConfig.pollIntervalSeconds}s`,
      inline: true
    },
    { name: 'GitHub Token (PAT)', value: patValue, inline: true },
    { name: 'GitHub App (Instant Updates)', value: appValue.slice(0, 1024), inline: false },
    { name: 'Tracked Accounts', value: accountsValue.slice(0, 1024), inline: false }
  ];

  const introText = isDm
    ? 'Configure your personal GitHub PAT, GitHub App instant updates, and tracked accounts below. Notifications will be sent to your DMs every 10 minutes.'
    : 'Configure your default channel, poll interval, GitHub PAT, GitHub App instant updates, and tracked accounts below.';

  const embed: APIEmbed = {
    color: 0x5865f2,
    title: isDm
      ? 'GitHub Notification Bot — Personal DM Setup'
      : 'GitHub Notification Bot — Interactive Setup',
    description: notice ? `> ${notice}\n\n${introText}` : introText,
    fields,
    footer: { text: 'Tip: You can also pass arguments directly to /setup for one-shot setup.' }
  };

  const channelSelect: Record<string, unknown> = {
    type: ComponentType.CHANNEL_SELECT,
    custom_id: 'ui:setup:channel',
    placeholder: 'Select default notification text channel',
    channel_types: [ChannelType.GUILD_TEXT],
    min_values: 1,
    max_values: 1
  };
  if (guildConfig.defaultChannelId) {
    channelSelect.default_values = [{ id: guildConfig.defaultChannelId, type: 'channel' }];
  }

  const intervalOptions = POLL_INTERVAL_PRESETS.map((preset) => ({
    label: preset.label,
    value: preset.value,
    default: String(guildConfig.pollIntervalSeconds) === preset.value
  }));
  if (!intervalOptions.some((o) => o.default)) {
    intervalOptions.unshift({
      label: `Current (${guildConfig.pollIntervalSeconds}s)`,
      value: String(guildConfig.pollIntervalSeconds),
      default: true
    });
  }

  const row3Buttons: Array<Record<string, unknown>> = [
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: 'ui:setup:add_account',
      label: 'Add GitHub Account'
    },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SUCCESS,
      custom_id: 'ui:setup:create_rule',
      label: 'Create a Rule →'
    },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: 'ui:setup:refresh',
      label: 'Refresh'
    },
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SECONDARY,
      custom_id: 'ui:setup:done',
      label: 'Done'
    }
  ];

  const row4Buttons: Array<Record<string, unknown>> = [
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: 'ui:setup:set_pat',
      label: guildConfig.githubTokenEnc ? 'Update GitHub PAT' : 'Set GitHub PAT'
    }
  ];
  if (isDm) {
    row4Buttons.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.SUCCESS,
      custom_id: 'dev:setup:open',
      label: 'Enable Developer Mode'
    });
  }
  if (guildConfig.githubTokenEnc) {
    row4Buttons.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.DANGER,
      custom_id: 'ui:setup:clear_pat',
      label: 'Clear PAT'
    });
  }
  row4Buttons.push({
    type: ComponentType.BUTTON,
    style: ButtonStyle.LINK,
    label: 'Get GitHub PAT',
    url: GITHUB_PAT_CREATE_URL
  });
  if (options?.connectGitHubUrl) {
    row4Buttons.push({
      type: ComponentType.BUTTON,
      style: ButtonStyle.LINK,
      label: 'Install GitHub App',
      url: options.connectGitHubUrl
    });
  }

  const components: unknown[] = [];
  if (!isDm) {
    components.push(
      { type: ComponentType.ACTION_ROW, components: [channelSelect] },
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: 'ui:setup:interval',
            placeholder: 'Select polling interval',
            options: intervalOptions.slice(0, 25)
          }
        ]
      }
    );
  }
  components.push(
    {
      type: ComponentType.ACTION_ROW,
      components: row3Buttons
    },
    {
      type: ComponentType.ACTION_ROW,
      components: row4Buttons
    }
  );

  return { embeds: [embed], components };
}

export function buildRuleBuilderMessage(
  session: RuleBuilderSession,
  accounts: TrackedAccount[]
): { embeds: APIEmbed[]; components: unknown[] } {
  const sid = session.sid;
  const missing: string[] = [];
  if (!session.name.trim()) missing.push('Rule Name');
  if (!session.accountLogin) missing.push('GitHub Account');
  if (session.events.length === 0) missing.push('At least 1 Event');

  if (session.confirmDelete) {
    return {
      embeds: [
        {
          color: 0xed4245,
          title: `Delete Rule "${session.name || 'Untitled'}"?`,
          description:
            'This will permanently remove the notification rule. Existing notification history will be kept.'
        }
      ],
      components: [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.BUTTON,
              style: ButtonStyle.DANGER,
              custom_id: `ui:rule:${sid}:delete_confirm`,
              label: 'Confirm Delete'
            },
            {
              type: ComponentType.BUTTON,
              style: ButtonStyle.SECONDARY,
              custom_id: `ui:rule:${sid}:delete_cancel`,
              label: 'Back to Editor'
            }
          ]
        }
      ]
    };
  }

  const repoText =
    session.repoMode === 'all'
      ? 'All repositories'
      : `${session.repoMode}: ${session.repoList.length > 0 ? session.repoList.map((r) => `\`${r}\``).join(', ') : '*none selected*'}`;
  const branchText =
    session.branchMode === 'default'
      ? 'Primary branch only'
      : session.branchMode === 'all'
        ? 'All branches'
        : `${session.branchMode}: \`${session.branchFilter ?? 'none'}\``;
  const isDm = isDmScope(session.guildId);
  const pingsText = formatPingMentions(session.roleIds, session.userIds) || 'None';
  const channelText = isDm
    ? 'Direct Messages'
    : session.channelId
      ? `<#${session.channelId}>`
      : 'Server default';
  const eventsText =
    session.events.length === ALL_EVENT_TYPES.length
      ? `All (${ALL_EVENT_TYPES.length} events)`
      : session.events.length > 0
        ? session.events.map((e) => `\`${e}\``).join(', ')
        : '*None selected*';

  const statusHeader = session.notice
    ? `> ${session.notice}\n\n`
    : missing.length > 0
      ? `**Missing required:** ${missing.join(', ')}\n\n`
      : '';

  const colorInt = session.embedColor
    ? Number.parseInt(session.embedColor.replace('#', ''), 16)
    : 0x5865f2;

  const embed: APIEmbed = {
    color: Number.isNaN(colorInt) ? 0x5865f2 : colorInt,
    title:
      session.mode === 'edit'
        ? `Edit Rule — ${session.name || 'Untitled'}`
        : `Create Rule${session.name ? ` — ${session.name}` : ''}`,
    description: `${statusHeader}**Tab:** ${
      session.tab === 'basics'
        ? 'Basics & Events'
        : session.tab === 'repos'
          ? 'Repos & Branches'
          : 'Pings & Style'
    }`,
    fields: [
      { name: 'Rule Name', value: session.name ? `\`${session.name}\`` : '*Not set*', inline: true },
      {
        name: 'Account',
        value: session.accountLogin
          ? `\`${session.accountLogin}\` • ${session.accountScope === 'activity' ? "User's edits" : "User's repos"}`
          : '*Not set*',
        inline: true
      },
      {
        name: 'Status',
        value: session.enabled ? 'Enabled' : 'Disabled',
        inline: true
      },
      { name: 'Events', value: eventsText.slice(0, 1024), inline: false },
      { name: 'Repositories', value: repoText.slice(0, 1024), inline: true },
      { name: 'Branches', value: branchText.slice(0, 1024), inline: true },
      ...(isDm
        ? []
        : [{ name: 'Pings', value: pingsText.slice(0, 1024), inline: true }]),
      { name: isDm ? 'Delivery' : 'Channel', value: channelText, inline: true },
      {
        name: 'Options',
        value: isDm
          ? `Pre-releases: **${session.includePrereleases ? 'ON' : 'OFF'}** • Previews: **${session.showPreviews ? 'ON' : 'OFF'}** • Color: \`${session.embedColor ?? 'Event Default'}\``
          : `Pre-releases: **${session.includePrereleases ? 'ON' : 'OFF'}** • Previews: **${session.showPreviews ? 'ON' : 'OFF'}** • Ping Cooldown: **${session.pingCooldownMinutes > 0 ? `${session.pingCooldownMinutes}m` : 'Off'}** • Color: \`${session.embedColor ?? 'Event Default'}\``,
        inline: true
      }
    ],
    footer: { text: 'Configure each tab, then click Save Rule.' }
  };

  const components: unknown[] = [];

  // Row 1: Navigation tabs + Modal trigger
  components.push({
    type: ComponentType.ACTION_ROW,
    components: [
      {
        type: ComponentType.BUTTON,
        style: session.tab === 'basics' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: `ui:rule:${sid}:tab:basics`,
        label: 'Basics & Events'
      },
      {
        type: ComponentType.BUTTON,
        style: session.tab === 'repos' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: `ui:rule:${sid}:tab:repos`,
        label: 'Repos & Branches'
      },
      {
        type: ComponentType.BUTTON,
        style: session.tab === 'style' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
        custom_id: `ui:rule:${sid}:tab:style`,
        label: 'Pings & Style'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id:
          session.tab === 'repos'
            ? `ui:rule:${sid}:modal:filters`
            : `ui:rule:${sid}:modal:text`,
        label: session.tab === 'repos' ? 'Wildcards & Branches' : 'Name & Text'
      }
    ]
  });

  if (session.tab === 'basics') {
    if (accounts.length > 0) {
      const accountOptions = accounts.slice(0, 25).map((a) => ({
        label: `${a.githubLogin} (${a.accountType})`,
        value: a.githubLogin,
        default: a.githubLogin.toLowerCase() === session.accountLogin.toLowerCase()
      }));
      components.push({
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: `ui:rule:${sid}:account`,
            placeholder: 'Select tracked GitHub account',
            options: accountOptions
          }
        ]
      });
    }

    const eventOptions = ALL_EVENT_TYPES.map((ev) => ({
      label: `${EVENT_LABELS[ev]} (${ev})`.slice(0, 100),
      value: ev,
      description: EVENT_DESCRIPTIONS[ev].slice(0, 100),
      default: session.events.includes(ev)
    }));
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `ui:rule:${sid}:events`,
          placeholder: 'Select GitHub events to track',
          min_values: 1,
          max_values: eventOptions.length,
          options: eventOptions
        }
      ]
    });

    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:all_events`,
          label:
            session.events.length === ALL_EVENT_TYPES.length
              ? 'Reset to Commits'
              : 'Select All Events'
        },
        {
          type: ComponentType.BUTTON,
          style: session.includePrereleases ? ButtonStyle.SUCCESS : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:toggle_prerelease`,
          label: `Pre-releases: ${session.includePrereleases ? 'ON' : 'OFF'}`
        },
        {
          type: ComponentType.BUTTON,
          style: session.showPreviews ? ButtonStyle.SUCCESS : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:toggle_previews`,
          label: `Previews: ${session.showPreviews ? 'ON' : 'OFF'}`
        },
        {
          type: ComponentType.BUTTON,
          style: ButtonStyle.PRIMARY,
          custom_id: `ui:rule:${sid}:toggle_scope`,
          label: session.accountScope === 'repos' ? "Scope: User's Repos" : "Scope: User's Edits"
        }
      ]
    });
  } else if (session.tab === 'repos') {
    const repoChoices = new Set<string>(session.repoList);
    for (const r of session.availableRepos ?? []) {
      const short = r.split('/').pop() ?? r;
      repoChoices.add(short);
    }
    const repoOptions = [...repoChoices].slice(0, 25).map((repo) => ({
      label: repo.slice(0, 100),
      value: repo.slice(0, 100),
      default: session.repoList.some((x) => x.toLowerCase() === repo.toLowerCase())
    }));

    if (repoOptions.length > 0) {
      components.push({
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: `ui:rule:${sid}:repos`,
            placeholder: 'Pick repositories (optional — or use All repos below)',
            min_values: 0,
            max_values: repoOptions.length,
            options: repoOptions
          }
        ]
      });
    }

    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.BUTTON,
          style: session.repoMode === 'all' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:repomode:all`,
          label: 'Repos: All'
        },
        {
          type: ComponentType.BUTTON,
          style: session.repoMode === 'include' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:repomode:include`,
          label: 'Repos: Include'
        },
        {
          type: ComponentType.BUTTON,
          style: session.repoMode === 'exclude' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:repomode:exclude`,
          label: 'Repos: Exclude'
        }
      ]
    });

    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.BUTTON,
          style: session.branchMode === 'default' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:branchmode:default`,
          label: 'Branch: Primary'
        },
        {
          type: ComponentType.BUTTON,
          style: session.branchMode === 'all' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:branchmode:all`,
          label: 'Branch: All'
        },
        {
          type: ComponentType.BUTTON,
          style: session.branchMode === 'include' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:branchmode:include`,
          label: 'Branch: Include'
        },
        {
          type: ComponentType.BUTTON,
          style: session.branchMode === 'exclude' ? ButtonStyle.PRIMARY : ButtonStyle.SECONDARY,
          custom_id: `ui:rule:${sid}:branchmode:exclude`,
          label: 'Branch: Exclude'
        }
      ]
    });
  } else if (session.tab === 'style') {
    if (!isDm) {
      const defaultPings = [
        ...session.userIds.map((id) => ({ id, type: 'user' })),
        ...session.roleIds.map((id) => ({ id, type: 'role' }))
      ].slice(0, 10);

      const pingSelect: Record<string, unknown> = {
        type: ComponentType.MENTIONABLE_SELECT,
        custom_id: `ui:rule:${sid}:pings`,
        placeholder: 'Select users & roles to ping (optional)',
        min_values: 0,
        max_values: 10
      };
      if (defaultPings.length > 0) {
        pingSelect.default_values = defaultPings;
      }
      components.push({ type: ComponentType.ACTION_ROW, components: [pingSelect] });

      const channelSelect: Record<string, unknown> = {
        type: ComponentType.CHANNEL_SELECT,
        custom_id: `ui:rule:${sid}:channel`,
        placeholder: 'Override channel (optional — uses server default)',
        channel_types: [ChannelType.GUILD_TEXT],
        min_values: 0,
        max_values: 1
      };
      if (session.channelId) {
        channelSelect.default_values = [{ id: session.channelId, type: 'channel' }];
      }
      components.push({ type: ComponentType.ACTION_ROW, components: [channelSelect] });
    }

    const colorOptions = [
      {
        label: 'Event Default (auto color by event type)',
        value: 'none',
        default: !session.embedColor
      },
      ...Object.entries(PRESET_COLORS).map(([key, val]) => ({
        label: `${val.label} (${val.hex})`,
        value: val.hex,
        default: session.embedColor?.toUpperCase() === val.hex.toUpperCase() || key === session.embedColor
      }))
    ];
    components.push({
      type: ComponentType.ACTION_ROW,
      components: [
        {
          type: ComponentType.STRING_SELECT,
          custom_id: `ui:rule:${sid}:color`,
          placeholder: 'Select embed color',
          min_values: 1,
          max_values: 1,
          options: colorOptions.slice(0, 25)
        }
      ]
    });
  }

  // Row 5: Footer actions
  const canSave = missing.length === 0;
  const footerButtons: unknown[] = [
    {
      type: ComponentType.BUTTON,
      style: ButtonStyle.SUCCESS,
      custom_id: `ui:rule:${sid}:save`,
      label: 'Save Rule',
      disabled: !canSave
    }
  ];

  if (session.mode === 'edit') {
    footerButtons.push(
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.SECONDARY,
        custom_id: `ui:rule:${sid}:toggle_enabled`,
        label: session.enabled ? 'Disable' : 'Enable'
      },
      {
        type: ComponentType.BUTTON,
        style: ButtonStyle.DANGER,
        custom_id: `ui:rule:${sid}:delete_prompt`,
        label: 'Delete'
      }
    );
  }

  footerButtons.push({
    type: ComponentType.BUTTON,
    style: ButtonStyle.SECONDARY,
    custom_id: `ui:rule:${sid}:cancel`,
    label: 'Cancel'
  });

  components.push({
    type: ComponentType.ACTION_ROW,
    components: footerButtons
  });

  return { embeds: [embed], components };
}

export async function startRuleBuilder(
  interaction: APIInteraction,
  ctx: CommandContext,
  draft: RuleBuilderDraft,
  asUpdate = false
): Promise<Response> {
  const scope = resolveInteractionScope(interaction);
  const guildId = scope?.scopeId ?? interaction.guild_id!;
  const actor = getActorIdentity(interaction);
  const accounts = await ctx.db.listTrackedAccounts(guildId);

  const resolvedAccount =
    draft.accountLogin || (accounts.length === 1 ? accounts[0]!.githubLogin : '');

  const session: RuleBuilderSession = {
    ...draft,
    accountLogin: resolvedAccount,
    sid: generateSessionId(),
    guildId,
    userId: actor.userId,
    expiresAt: Date.now() + SESSION_TTL_MS,
    tab: 'basics',
    notice:
      accounts.length === 0
        ? 'No GitHub accounts are tracked yet. Run `/account add` or `/setup` first.'
        : undefined
  };

  await saveSession(ctx, session);
  const payload = buildRuleBuilderMessage(session, accounts);
  return asUpdate ? updateMessage(payload) : ephemeralMessage(payload);
}

export async function startRulePicker(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  const scope = resolveInteractionScope(interaction);
  const guildId = scope?.scopeId ?? interaction.guild_id!;
  const rules = await ctx.db.listRulesForGuild(guildId);
  if (rules.length === 0) {
    return ephemeralText(
      'No notification rules exist yet. Run `/rule create` to build one interactively.'
    );
  }

  return ephemeralMessage({
    embeds: [
      {
        color: 0x5865f2,
        title: 'Edit Notification Rule',
        description: 'Choose a rule below to open it in the interactive editor.'
      }
    ],
    components: [
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.STRING_SELECT,
            custom_id: 'ui:rulepick:select',
            placeholder: 'Select a rule to edit',
            options: rules.slice(0, 25).map((r) => ({
              label: `${r.name} [${r.enabled ? 'ON' : 'OFF'}]`.slice(0, 100),
              value: String(r.id),
              description: `${r.accountLogin ?? r.accountId} • ${r.events.join(', ')}`.slice(0, 100)
            }))
          }
        ]
      },
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.SECONDARY,
            custom_id: 'ui:rulepick:cancel',
            label: 'Cancel'
          }
        ]
      }
    ]
  });
}

export async function handleUiComponent(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  const scope = resolveInteractionScope(interaction);
  if (!scope) {
    return ephemeralText('Unable to determine server or DM user scope.');
  }

  const guildId = scope.scopeId;
  const guildConfig = await ctx.db.ensureGuildConfig(
    guildId,
    scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
  );
  if (!hasScopeAdminPermission(interaction, guildConfig)) {
    return ephemeralText(
      'You need Administrator, Manage Server, or the Bot Admin role to use this UI.'
    );
  }

  const customId = interaction.data?.custom_id ?? '';
  const values = interaction.data?.values ?? [];
  const actor = getActorIdentity(interaction);

  // --- /setup UI ---
  if (customId.startsWith('ui:setup:')) {
    if (customId === 'ui:setup:done') {
      return updateMessage({
        content: 'Setup panel closed.',
        embeds: [],
        components: []
      });
    }

    if (customId === 'ui:setup:refresh') {
      const [accounts, panelOpts] = await Promise.all([
        ctx.db.listTrackedAccounts(guildId),
        resolveSetupPanelOptions(ctx, guildId, actor.userId)
      ]);
      return updateMessage(
        buildSetupPanel(guildConfig, accounts, 'Setup panel refreshed.', panelOpts)
      );
    }

    if (customId === 'ui:setup:set_pat') {
      if (!hasScopeStrictAdminPermission(interaction)) {
        return ephemeralText(
          'Only a Discord **Administrator** can configure the server GitHub Personal Access Token.'
        );
      }
      return modalResponse(SETUP_PAT_MODAL_ID, 'Set GitHub Personal Access Token', [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'github_pat',
              label: 'GitHub PAT (encrypted at rest, never shown)',
              style: 1,
              placeholder: 'github_pat_... or ghp_...',
              required: true,
              max_length: 256
            }
          ]
        }
      ]);
    }

    if (customId === 'ui:setup:clear_pat') {
      if (!hasScopeStrictAdminPermission(interaction)) {
        return ephemeralText(
          'Only a Discord **Administrator** can clear the server GitHub Personal Access Token.'
        );
      }
      const updatedCfg = await ctx.db.setGuildGithubToken(guildId, null);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'GITHUB_TOKEN_CLEARED',
        details: 'Cleared server GitHub Personal Access Token via /setup UI'
      });
      const [accounts, panelOpts] = await Promise.all([
        ctx.db.listTrackedAccounts(guildId),
        resolveSetupPanelOptions(ctx, guildId, actor.userId)
      ]);
      return updateMessage(
        buildSetupPanel(
          updatedCfg,
          accounts,
          'Cleared the stored GitHub Personal Access Token.',
          panelOpts
        )
      );
    }

    if (customId === 'ui:setup:add_account') {
      return modalResponse(SETUP_ADD_ACCOUNT_MODAL_ID, 'Add Tracked GitHub Account', [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'github_login',
              label: 'GitHub Username or Organization',
              style: 1,
              placeholder: 'e.g. JustJade2007 or octocat',
              required: true,
              max_length: 100
            }
          ]
        }
      ]);
    }

    if (customId === 'ui:setup:create_rule') {
      return startRuleBuilder(
        interaction,
        ctx,
        {
          mode: 'create',
          name: '',
          accountLogin: '',
          accountScope: 'repos',
          events: ['commits'],
          repoMode: 'all',
          repoList: [],
          branchMode: 'default',
          branchFilter: null,
          includePrereleases: false,
          roleIds: [],
          userIds: [],
          pingCooldownMinutes: 30,
          channelId: null,
          embedColor: null,
          showPreviews: true,
          messageTemplate: null,
          webhookName: null,
          imageUrl: null,
          enabled: true
        },
        true
      );
    }

    if (customId === 'ui:setup:interval') {
      const seconds = Number.parseInt(values[0] ?? '120', 10);
      if (!Number.isNaN(seconds) && seconds >= 120 && seconds <= 3600) {
        const updatedCfg = await ctx.db.setPollInterval(guildId, seconds);
        await ctx.db.recordAuditLog({
          guildId,
          userId: actor.userId,
          userTag: actor.userTag,
          action: 'POLL_INTERVAL_SET',
          details: `Set poll interval to ${seconds}s via /setup UI`
        });
        const [accounts, panelOpts] = await Promise.all([
          ctx.db.listTrackedAccounts(guildId),
          resolveSetupPanelOptions(ctx, guildId, actor.userId)
        ]);
        return updateMessage(
          buildSetupPanel(updatedCfg, accounts, `Poll interval updated to **${seconds}s**.`, panelOpts)
        );
      }
      return deferredUpdateMessage();
    }

    if (customId === 'ui:setup:channel') {
      const channelId = values[0];
      if (!channelId) return deferredUpdateMessage();

      ctx.executionCtx.waitUntil(
        (async () => {
          try {
            const encryptionKey = await getEncryptionKey(ctx.env);
            const ensured = await ensureChannelWebhook(
              ctx.env.DISCORD_TOKEN,
              ctx.env.DISCORD_CLIENT_ID,
              guildId,
              channelId,
              encryptionKey,
              guildConfig.defaultWebhookId,
              guildConfig.defaultWebhookTokenEnc
            );
            const updatedCfg = await ctx.db.setDefaultChannelWebhook(
              guildId,
              channelId,
              ensured.webhookId,
              ensured.webhookTokenEnc
            );
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'CHANNEL_SET',
              details: `Set default notification channel to <#${channelId}> via /setup UI`
            });
            const [accounts, panelOpts] = await Promise.all([
              ctx.db.listTrackedAccounts(guildId),
              resolveSetupPanelOptions(ctx, guildId, actor.userId)
            ]);
            await editInteractionResponse(
              ctx.env.DISCORD_CLIENT_ID,
              interaction.token,
              buildSetupPanel(
                updatedCfg,
                accounts,
                `Default channel set to <#${channelId}>.`,
                panelOpts
              )
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to configure channel.';
            const [accounts, panelOpts] = await Promise.all([
              ctx.db.listTrackedAccounts(guildId),
              resolveSetupPanelOptions(ctx, guildId, actor.userId)
            ]);
            await editInteractionResponse(
              ctx.env.DISCORD_CLIENT_ID,
              interaction.token,
              buildSetupPanel(guildConfig, accounts, `Error: ${msg}`, panelOpts)
            );
          }
        })()
      );
      return deferredUpdateMessage();
    }
  }

  // --- /rule edit Picker ---
  if (customId.startsWith('ui:rulepick:')) {
    if (customId === 'ui:rulepick:cancel') {
      return updateMessage({ content: 'Cancelled.', embeds: [], components: [] });
    }
    if (customId === 'ui:rulepick:select') {
      const ruleId = Number.parseInt(values[0] ?? '', 10);
      const rule = Number.isNaN(ruleId) ? null : await ctx.db.getRuleById(ruleId);
      if (!rule || rule.guildId !== guildId) {
        return updateMessage({
          content: 'Rule was not found.',
          embeds: [],
          components: []
        });
      }
      return startRuleBuilder(interaction, ctx, ruleToDraft(rule), true);
    }
  }

  // --- /rule Builder ---
  if (customId.startsWith('ui:rule:')) {
    const parts = customId.split(':');
    const sid = parts[2] ?? '';
    const action = parts[3] ?? '';
    const arg = parts[4] ?? '';

    const session = await loadSession(ctx, sid, guildId, actor.userId);
    if (!session) {
      return updateMessage({
        content: 'This interactive session has expired. Run `/rule create` or `/rule edit` again.',
        embeds: [],
        components: []
      });
    }

    session.notice = undefined;
    const accounts = await ctx.db.listTrackedAccounts(guildId);

    if (action === 'cancel') {
      await deleteSession(ctx, sid);
      return updateMessage({ content: 'Cancelled.', embeds: [], components: [] });
    }

    if (action === 'delete_prompt') {
      session.confirmDelete = true;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'delete_cancel') {
      session.confirmDelete = false;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'delete_confirm') {
      if (session.ruleId) {
        await ctx.db.deleteRule(guildId, session.ruleId);
        await ctx.db.recordAuditLog({
          guildId,
          userId: actor.userId,
          userTag: actor.userTag,
          action: 'RULE_DELETED',
          details: `Deleted rule "${session.name}" via interactive UI`
        });
      }
      await deleteSession(ctx, sid);
      return updateMessage({
        content: `Deleted rule **${session.name}**.`,
        embeds: [],
        components: []
      });
    }

    if (action === 'modal' && arg === 'text') {
      const textModalRows: unknown[] = [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'name',
              label: 'Rule Name',
              style: 1,
              value: session.name,
              placeholder: 'e.g. main-updates',
              required: true,
              max_length: 80
            }
          ]
        },
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'message_template',
              label: 'Message Template (optional)',
              style: 2,
              value: session.messageTemplate ?? '',
              placeholder: scope.isDm
                ? '{event} in {repo} ({url})'
                : '{roles} {event} in {repo} ({url})',
              required: false,
              max_length: 500
            }
          ]
        }
      ];
      if (!scope.isDm) {
        textModalRows.push({
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'webhook_name',
              label: 'Custom Webhook Name (optional)',
              style: 1,
              value: session.webhookName ?? '',
              placeholder: 'GitHub Updates',
              required: false,
              max_length: 80
            }
          ]
        });
      }
      textModalRows.push({
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.TEXT_INPUT,
            custom_id: 'image_url',
            label: 'Banner Image URL (optional https://)',
            style: 1,
            value: session.imageUrl ?? '',
            placeholder: 'https://example.com/banner.png',
            required: false,
            max_length: 300
          }
        ]
      });
      if (!scope.isDm) {
        textModalRows.push({
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'ping_cooldown',
              label: 'Role Ping Cooldown in min (0-1440, def 30)',
              style: 1,
              value: String(session.pingCooldownMinutes),
              placeholder: '30 (0 = no cooldown)',
              required: false,
              max_length: 4
            }
          ]
        });
      }
      return modalResponse(`ui:rule:${sid}:modal_text`, 'Rule Name & Text Options', textModalRows);
    }

    if (action === 'modal' && arg === 'filters') {
      return modalResponse(`ui:rule:${sid}:modal_filters`, 'Repo Wildcards & Branch Filter', [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'repo_list',
              label: 'Custom Repos / Wildcards (comma-separated)',
              style: 1,
              value: session.repoList.join(', '),
              placeholder: 'e.g. my-repo, api-*, owner/docs',
              required: false,
              max_length: 300
            }
          ]
        },
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.TEXT_INPUT,
              custom_id: 'branch_filter',
              label: 'Branch Filter Patterns (comma-separated)',
              style: 1,
              value: session.branchFilter ?? '',
              placeholder: 'e.g. main, beta-test, release/*',
              required: false,
              max_length: 200
            }
          ]
        }
      ]);
    }

    if (action === 'tab') {
      const nextTab = (arg as RuleBuilderTab) || 'basics';
      session.tab = nextTab;

      if (
        nextTab === 'repos' &&
        session.accountLogin &&
        session.reposFetchedFor !== session.accountLogin.toLowerCase()
      ) {
        const acct = accounts.find(
          (a) => a.githubLogin.toLowerCase() === session.accountLogin.toLowerCase()
        );
        if (acct) {
          ctx.executionCtx.waitUntil(
            (async () => {
              try {
                const token = await resolveGuildGitHubToken(ctx, guildConfig);
                const repos = await ctx.github.fetchAccountRepos(
                  acct.githubLogin,
                  acct.accountType,
                  token
                );
                session.availableRepos = repos.slice(0, 25);
                session.reposFetchedFor = acct.githubLogin.toLowerCase();
              } catch (err) {
                logger.warn('UI repo fetch failed:', err);
                session.availableRepos = [];
                session.reposFetchedFor = acct.githubLogin.toLowerCase();
              }
              await saveSession(ctx, session);
              await editInteractionResponse(
                ctx.env.DISCORD_CLIENT_ID,
                interaction.token,
                buildRuleBuilderMessage(session, accounts)
              );
            })()
          );
          return deferredUpdateMessage();
        }
      }

      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'account') {
      session.accountLogin = values[0] ?? session.accountLogin;
      session.reposFetchedFor = undefined;
      session.availableRepos = undefined;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'events') {
      session.events = values.filter((v): v is EventType =>
        (ALL_EVENT_TYPES as readonly string[]).includes(v)
      );
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'all_events') {
      session.events =
        session.events.length === ALL_EVENT_TYPES.length ? ['commits'] : [...ALL_EVENT_TYPES];
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'toggle_prerelease') {
      session.includePrereleases = !session.includePrereleases;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'toggle_scope') {
      session.accountScope = session.accountScope === 'repos' ? 'activity' : 'repos';
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'toggle_previews') {
      session.showPreviews = !session.showPreviews;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'toggle_enabled') {
      session.enabled = !session.enabled;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'repos') {
      session.repoList = values;
      if (values.length > 0 && session.repoMode === 'all') {
        session.repoMode = 'include';
      } else if (values.length === 0 && session.repoMode !== 'all') {
        session.repoMode = 'all';
      }
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'repomode') {
      session.repoMode = arg as RepoMode;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'branchmode') {
      session.branchMode = arg as BranchMode;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'pings') {
      const resolvedUsers = interaction.data?.resolved?.users;
      const resolvedRoles = interaction.data?.resolved?.roles;
      if (resolvedUsers || resolvedRoles) {
        session.userIds = values.filter((id) => Boolean(resolvedUsers?.[id]));
        session.roleIds = values.filter((id) => Boolean(resolvedRoles?.[id]));
      } else {
        const existingUsers = new Set(session.userIds);
        session.userIds = values.filter((id) => existingUsers.has(id));
        session.roleIds = values.filter((id) => !existingUsers.has(id));
      }
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'roles') {
      session.roleIds = values;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'channel') {
      session.channelId = values[0] ?? null;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'color') {
      const chosen = values[0];
      session.embedColor = !chosen || chosen === 'none' ? null : resolveColorHex(chosen);
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (action === 'save') {
      ctx.executionCtx.waitUntil(
        (async () => {
          try {
            const cleanName = session.name.trim();
            if (!cleanName || !session.accountLogin || session.events.length === 0) {
              session.notice = 'Rule Name, GitHub Account, and at least 1 Event are required.';
              await saveSession(ctx, session);
              await editInteractionResponse(
                ctx.env.DISCORD_CLIENT_ID,
                interaction.token,
                buildRuleBuilderMessage(session, accounts)
              );
              return;
            }

            if (session.repoMode !== 'all' && session.repoList.length === 0) {
              session.notice = `When \`repo_mode\` is \`${session.repoMode}\`, select at least one repository or switch to **Repos: All**.`;
              session.tab = 'repos';
              await saveSession(ctx, session);
              await editInteractionResponse(
                ctx.env.DISCORD_CLIENT_ID,
                interaction.token,
                buildRuleBuilderMessage(session, accounts)
              );
              return;
            }

            if (
              (session.branchMode === 'include' || session.branchMode === 'exclude') &&
              !session.branchFilter
            ) {
              session.notice = `When \`branch_mode\` is \`${session.branchMode}\`, set a branch filter via **Wildcards & Branches**.`;
              session.tab = 'repos';
              await saveSession(ctx, session);
              await editInteractionResponse(
                ctx.env.DISCORD_CLIENT_ID,
                interaction.token,
                buildRuleBuilderMessage(session, accounts)
              );
              return;
            }

            const acct = await ctx.db.getTrackedAccountByLogin(guildId, session.accountLogin);
            if (!acct) {
              session.notice = `Account \`${session.accountLogin}\` is no longer tracked.`;
              await saveSession(ctx, session);
              await editInteractionResponse(
                ctx.env.DISCORD_CLIENT_ID,
                interaction.token,
                buildRuleBuilderMessage(session, accounts)
              );
              return;
            }

            let overrideWebhookId: string | null = null;
            let overrideWebhookTokenEnc: string | null = null;
            if (session.channelId) {
              const encryptionKey = await getEncryptionKey(ctx.env);
              const ensured = await ensureChannelWebhook(
                ctx.env.DISCORD_TOKEN,
                ctx.env.DISCORD_CLIENT_ID,
                guildId,
                session.channelId,
                encryptionKey,
                null,
                null,
                session.webhookName ?? 'GitHub Updates'
              );
              overrideWebhookId = ensured.webhookId;
              overrideWebhookTokenEnc = ensured.webhookTokenEnc;
            }

            if (session.mode === 'create') {
              if (await ctx.db.getRuleByName(guildId, cleanName)) {
                session.notice = `A rule named \`${cleanName}\` already exists.`;
                await saveSession(ctx, session);
                await editInteractionResponse(
                  ctx.env.DISCORD_CLIENT_ID,
                  interaction.token,
                  buildRuleBuilderMessage(session, accounts)
                );
                return;
              }

              const maxRules = getMaxRulesPerGuild(ctx.env);
              const currentRules = await ctx.db.listRulesForGuild(guildId);
              if (currentRules.length >= maxRules) {
                session.notice = `This server has reached the maximum of ${maxRules} notification rules. Delete an unused rule first.`;
                await saveSession(ctx, session);
                await editInteractionResponse(
                  ctx.env.DISCORD_CLIENT_ID,
                  interaction.token,
                  buildRuleBuilderMessage(session, accounts)
                );
                return;
              }

              const created = await ctx.db.createRule({
                guildId,
                accountId: acct.id,
                accountScope: session.accountScope,
                name: cleanName,
                repoMode: session.repoMode,
                repoList: session.repoList,
                events: session.events,
                branchMode: session.branchMode,
                branchFilter: session.branchFilter,
                includePrereleases: session.includePrereleases,
                roleIds: session.roleIds,
                userIds: session.userIds,
                pingCooldownMinutes: session.pingCooldownMinutes,
                messageTemplate: session.messageTemplate,
                embedColor: session.embedColor,
                showPreviews: session.showPreviews,
                imageUrl: session.imageUrl,
                webhookName: session.webhookName,
                channelId: session.channelId,
                webhookId: overrideWebhookId,
                webhookTokenEnc: overrideWebhookTokenEnc
              });

              await ctx.db.recordAuditLog({
                guildId,
                userId: actor.userId,
                userTag: actor.userTag,
                action: 'RULE_CREATED',
                details: `Created rule "${created.name}" for ${acct.githubLogin} (${created.events.join(', ')}) via UI`
              });

              await deleteSession(ctx, sid);
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `Created rule **${created.name}** for \`${acct.githubLogin}\` tracking \`${created.events.join(', ')}\`.`,
                embeds: [],
                components: []
              });
              return;
            }

            const existing = session.ruleId ? await ctx.db.getRuleById(session.ruleId) : null;
            if (!existing || existing.guildId !== guildId) {
              await deleteSession(ctx, sid);
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: 'That rule no longer exists.',
                embeds: [],
                components: []
              });
              return;
            }

            const updated = (await ctx.db.updateRule(existing.id, {
              name: cleanName,
              accountScope: session.accountScope,
              repoMode: session.repoMode,
              repoList: session.repoList,
              events: session.events,
              branchMode: session.branchMode,
              branchFilter: session.branchFilter,
              includePrereleases: session.includePrereleases,
              roleIds: session.roleIds,
              userIds: session.userIds,
              pingCooldownMinutes: session.pingCooldownMinutes,
              messageTemplate: session.messageTemplate,
              embedColor: session.embedColor,
              showPreviews: session.showPreviews,
              imageUrl: session.imageUrl,
              webhookName: session.webhookName,
              channelId: session.channelId,
              ...(session.channelId && session.channelId !== existing.channelId
                ? { webhookId: overrideWebhookId, webhookTokenEnc: overrideWebhookTokenEnc }
                : session.channelId === null
                  ? { webhookId: null, webhookTokenEnc: null }
                  : {}),
              enabled: session.enabled
            }))!;

            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'RULE_EDITED',
              details: `Edited rule "${updated.name}" via interactive UI`
            });

            await deleteSession(ctx, sid);
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Saved changes to rule **${updated.name}** (${updated.enabled ? 'Enabled' : 'Disabled'}).`,
              embeds: [],
              components: []
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Failed to save rule.';
            logger.error('Rule UI save failed:', error);
            session.notice = `Error: ${msg}`;
            await saveSession(ctx, session);
            await editInteractionResponse(
              ctx.env.DISCORD_CLIENT_ID,
              interaction.token,
              buildRuleBuilderMessage(session, accounts)
            );
          }
        })()
      );
      return deferredUpdateMessage();
    }
  }

  return ephemeralText('Unknown UI interaction.');
}

export async function handleUiModal(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  const scope = resolveInteractionScope(interaction);
  if (!scope) {
    return ephemeralText('Unable to determine server or DM user scope.');
  }

  const guildId = scope.scopeId;
  const guildConfig = await ctx.db.ensureGuildConfig(
    guildId,
    scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
  );
  if (!hasScopeAdminPermission(interaction, guildConfig)) {
    return ephemeralText('You need Bot Admin permissions to submit this form.');
  }

  const customId = interaction.data?.custom_id ?? '';
  const inputs = getModalInputs(interaction);
  const actor = getActorIdentity(interaction);

  if (customId === SETUP_PAT_MODAL_ID) {
    if (!hasScopeStrictAdminPermission(interaction)) {
      return ephemeralText(
        'Only a Discord **Administrator** can configure the server GitHub Personal Access Token.'
      );
    }

    const token = (inputs.get('github_pat') ?? '').trim();
    if (token.length < 10) {
      return ephemeralText('That does not look like a valid GitHub Personal Access Token.');
    }

    const encryptionKey = await getEncryptionKey(ctx.env);
    const encrypted = await encryptSecret(token, encryptionKey);
    const updatedCfg = await ctx.db.setGuildGithubToken(guildId, encrypted);

    await ctx.db.recordAuditLog({
      guildId,
      userId: actor.userId,
      userTag: actor.userTag,
      action: 'GITHUB_TOKEN_UPDATED',
      details: 'Updated server GitHub Personal Access Token (encrypted) via /setup UI'
    });

    const [accounts, panelOpts] = await Promise.all([
      ctx.db.listTrackedAccounts(guildId),
      resolveSetupPanelOptions(ctx, guildId, actor.userId)
    ]);
    return updateMessage(
      buildSetupPanel(
        updatedCfg,
        accounts,
        'GitHub Personal Access Token saved (encrypted at rest).',
        panelOpts
      )
    );
  }

  if (customId === SETUP_ADD_ACCOUNT_MODAL_ID) {
    const login = (inputs.get('github_login') ?? '').trim();
    if (!login) {
      return ephemeralText('Please enter a GitHub username or organization.');
    }

    ctx.executionCtx.waitUntil(
      (async () => {
        const panelOpts = await resolveSetupPanelOptions(ctx, guildId, actor.userId);
        try {
          const existing = await ctx.db.getTrackedAccountByLogin(guildId, login);
          if (existing) {
            const accounts = await ctx.db.listTrackedAccounts(guildId);
            await editInteractionResponse(
              ctx.env.DISCORD_CLIENT_ID,
              interaction.token,
              buildSetupPanel(
                guildConfig,
                accounts,
                `\`${existing.githubLogin}\` is already tracked.`,
                panelOpts
              )
            );
            return;
          }

          const maxAccounts = getMaxAccountsPerGuild(ctx.env);
          const currentAccounts = await ctx.db.listTrackedAccounts(guildId);
          if (currentAccounts.length >= maxAccounts) {
            await editInteractionResponse(
              ctx.env.DISCORD_CLIENT_ID,
              interaction.token,
              buildSetupPanel(
                guildConfig,
                currentAccounts,
                `Reached the maximum of ${maxAccounts} tracked GitHub accounts. Remove one with /account remove first.`,
                panelOpts
              )
            );
            return;
          }

          const token = await resolveGuildGitHubToken(ctx, guildConfig);
          const validated = await ctx.github.validateAccount(login, token);
          await ctx.db.addTrackedAccount(guildId, validated.login, validated.accountType);
          await ctx.db.recordAuditLog({
            guildId,
            userId: actor.userId,
            userTag: actor.userTag,
            action: 'ACCOUNT_ADDED',
            details: `Added GitHub ${validated.accountType} "${validated.login}" via /setup UI`
          });
          const accounts = await ctx.db.listTrackedAccounts(guildId);
          await editInteractionResponse(
            ctx.env.DISCORD_CLIENT_ID,
            interaction.token,
            buildSetupPanel(
              guildConfig,
              accounts,
              `Added GitHub ${validated.accountType} \`${validated.login}\`.`,
              panelOpts
            )
          );
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Failed to validate account.';
          const accounts = await ctx.db.listTrackedAccounts(guildId);
          await editInteractionResponse(
            ctx.env.DISCORD_CLIENT_ID,
            interaction.token,
            buildSetupPanel(guildConfig, accounts, `Error: ${msg}`, panelOpts)
          );
        }
      })()
    );
    return deferredUpdateMessage();
  }

  if (customId.startsWith('ui:rule:')) {
    const parts = customId.split(':');
    const sid = parts[2] ?? '';
    const modalType = parts[3] ?? '';

    const session = await loadSession(ctx, sid, guildId, actor.userId);
    if (!session) {
      return updateMessage({
        content: 'This interactive session has expired. Run `/rule create` or `/rule edit` again.',
        embeds: [],
        components: []
      });
    }

    const accounts = await ctx.db.listTrackedAccounts(guildId);

    if (modalType === 'modal_text') {
      session.name = (inputs.get('name') ?? '').trim();
      const tmpl = (inputs.get('message_template') ?? '').trim();
      session.messageTemplate = tmpl || null;
      const whName = (inputs.get('webhook_name') ?? '').trim();
      session.webhookName = whName || null;
      const imgUrl = (inputs.get('image_url') ?? '').trim();
      const cooldownRaw = (inputs.get('ping_cooldown') ?? '').trim();
      let cooldownValid = true;
      if (cooldownRaw) {
        const parsedCooldown = Number.parseInt(cooldownRaw, 10);
        if (!/^\d+$/.test(cooldownRaw) || parsedCooldown < 0 || parsedCooldown > 1440) {
          cooldownValid = false;
          session.notice = 'Invalid Ping Cooldown: enter a whole number between 0 and 1440.';
        } else {
          session.pingCooldownMinutes = parsedCooldown;
        }
      }

      if (imgUrl && !imgUrl.startsWith('https://')) {
        session.notice = 'Invalid Banner Image URL: it must start with `https://`.';
      } else {
        session.imageUrl = imgUrl || null;
        if (cooldownValid) {
          session.notice = undefined;
        }
      }
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }

    if (modalType === 'modal_filters') {
      const reposRaw = (inputs.get('repo_list') ?? '').trim();
      const parsedRepos = reposRaw
        ? reposRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      session.repoList = parsedRepos;
      if (parsedRepos.length > 0 && session.repoMode === 'all') {
        session.repoMode = 'include';
      } else if (parsedRepos.length === 0 && session.repoMode !== 'all') {
        session.repoMode = 'all';
      }

      const branchRaw = (inputs.get('branch_filter') ?? '').trim();
      session.branchFilter = branchRaw || null;
      if (session.branchFilter && (session.branchMode === 'default' || session.branchMode === 'all')) {
        session.branchMode = 'include';
      } else if (
        !session.branchFilter &&
        (session.branchMode === 'include' || session.branchMode === 'exclude')
      ) {
        session.branchMode = 'default';
      }

      session.notice = undefined;
      await saveSession(ctx, session);
      return updateMessage(buildRuleBuilderMessage(session, accounts));
    }
  }

  return ephemeralText('Unsupported modal submission.');
}
