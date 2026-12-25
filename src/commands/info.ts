import type { EventType } from '../db/types.js';
import { editInteractionResponse, fetchCurrentApplication } from '../discord/api.js';
import { PRESET_COLORS } from '../discord/embeds.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeAdminPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import {
  BOT_BANNER_RAW_URL,
  BOT_ICON_RAW_URL,
  BOT_VERSION,
  CHANGELOG_URL,
  CREATOR_GITHUB_URL,
  ISSUES_URL,
  PRIVACY_POLICY_URL,
  RELEASES_URL,
  REPO_URL,
  TERMS_OF_SERVICE_URL,
  buildInviteUrl,
  resolveActiveServerCount
} from '../discord/profile.js';
import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  MessageFlags,
  type APIEmbed,
  type APIInteraction
} from '../discord/types.js';
import { getDefaultPollInterval, getEncryptionKey } from '../env.js';
import { fetchRepoChangelog, parseChangelog } from '../utils/changelog.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import {
  deferredEphemeral,
  ephemeralEmbed,
  ephemeralMessage,
  ephemeralText,
  getIntegerOption,
  getStringOption,
  getSubcommandAndOptions,
  jsonResponse,
  updateMessage,
  type CommandContext,
  type CommandHandler
} from './types.js';

export const settingsCommand: CommandHandler = {
  name: 'settings',
  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const guildId = scope.scopeId;
    const cfg = await ctx.db.ensureGuildConfig(
      guildId,
      scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );
    const accounts = await ctx.db.listTrackedAccounts(guildId);
    const rules = await ctx.db.listRulesForGuild(guildId);
    const activeSnoozes = await ctx.db.listActiveSnoozes(guildId);
    const enabledRules = rules.filter((r) => r.enabled).length;

    const tokenStatus = cfg.githubTokenEnc
      ? scope.isDm
        ? 'Personal PAT Configured'
        : 'Configured (Server PAT)'
      : scope.isDm
        ? 'Not Set (Required for DM polling)'
        : ctx.env.GITHUB_TOKEN
          ? 'Host Default PAT'
          : 'Public Repos Only';

    const webhookStatus =
      cfg.defaultChannelId && cfg.defaultWebhookId ? 'Connected' : 'Not configured';

    const fields: APIEmbed['fields'] = scope.isDm
      ? [
          { name: 'Delivery', value: 'Direct Messages', inline: true },
          { name: 'Poll Interval', value: '600s (fixed for DMs)', inline: true },
          { name: 'GitHub Auth', value: tokenStatus, inline: true },
          {
            name: 'Rules',
            value: `${enabledRules} enabled / ${rules.length} total`,
            inline: true
          },
          { name: 'Bot Branch', value: `\`${cfg.deployBranch}\``, inline: true },
          {
            name: 'Tracked Accounts',
            value:
              accounts.length > 0
                ? accounts.map((a) => `\`${a.githubLogin}\` (${a.accountType})`).join(', ')
                : 'None'
          }
        ]
      : [
          {
            name: 'Default Channel',
            value: cfg.defaultChannelId ? `<#${cfg.defaultChannelId}>` : 'Not set',
            inline: true
          },
          { name: 'Webhook Status', value: webhookStatus, inline: true },
          { name: 'Poll Interval', value: `${cfg.pollIntervalSeconds}s`, inline: true },
          {
            name: 'Bot Admin Role',
            value: cfg.adminRoleId ? `<@&${cfg.adminRoleId}>` : 'None (Manage Server / Admin)',
            inline: true
          },
          {
            name: 'Developer Role',
            value: cfg.devRoleId ? `<@&${cfg.devRoleId}>` : 'None (Admins only)',
            inline: true
          },
          { name: 'GitHub Auth', value: tokenStatus, inline: true },
          {
            name: 'Rules',
            value: `${enabledRules} enabled / ${rules.length} total`,
            inline: true
          },
          { name: 'Bot Branch', value: `\`${cfg.deployBranch}\``, inline: true },
          {
            name: 'Tracked Accounts',
            value:
              accounts.length > 0
                ? accounts.map((a) => `\`${a.githubLogin}\` (${a.accountType})`).join(', ')
                : 'None'
          }
        ];

    if (activeSnoozes.length > 0) {
      fields.push({
        name: `Active Snoozes (${activeSnoozes.length})`,
        value: activeSnoozes
          .slice(0, 5)
          .map(
            (s) =>
              `• [${s.targetType}] \`${s.targetLabel}\` (${s.mode}) until <t:${Math.floor(Date.parse(s.snoozeUntil) / 1000)}:R>`
          )
          .join('\n')
      });
    }

    return ephemeralEmbed({
      color: 0x5865f2,
      title: scope.isDm
        ? 'GitHub Notification Bot — DM Settings'
        : 'GitHub Notification Bot — Settings',
      fields,
      footer: { text: 'Webhook URLs and tokens are encrypted and never displayed.' }
    });
  }
};

export const historyCommand: CommandHandler = {
  name: 'history',
  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const guildId = scope.scopeId;
    const { subcommand, options } = getSubcommandAndOptions(interaction);
    const page = getIntegerOption(options, 'page') ?? 1;

    if (subcommand === 'notifications') {
      const repo = getStringOption(options, 'repo')?.trim() || undefined;
      const eventType = (getStringOption(options, 'event') as EventType | null) ?? undefined;
      const result = await ctx.db.listNotificationHistory(guildId, {
        page,
        pageSize: 8,
        repo,
        eventType
      });

      if (result.items.length === 0) {
        return ephemeralText('No notifications recorded yet matching that filter.');
      }

      return ephemeralEmbed({
        color: 0x00d4ff,
        title: 'Notification History',
        description: result.items
          .map((item) => {
            const ts = Math.floor(Date.parse(item.sentAt) / 1000);
            const link = item.url ? `[${item.summary}](${item.url})` : item.summary;
            const target = scope.isDm ? 'DM' : `<#${item.channelId}>`;
            return `• <t:${ts}:R> [\`${item.eventType}\`] **${item.repoName}** — ${link} (${target})`;
          })
          .join('\n'),
        footer: {
          text: `Page ${result.page} of ${result.totalPages} (${result.total} total)`
        }
      });
    }

    if (subcommand === 'changes') {
      const guildConfig = await ctx.db.ensureGuildConfig(
        guildId,
        scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
      );
      if (!hasScopeAdminPermission(interaction, guildConfig)) {
        return ephemeralText(
          'You need Administrator, Manage Server, or the Bot Admin role to view configuration change history.'
        );
      }

      const result = await ctx.db.listAuditLogs(guildId, { page, pageSize: 8 });
      if (result.items.length === 0) {
        return ephemeralText('No configuration changes recorded yet.');
      }

      return ephemeralEmbed({
        color: 0x8b5cf6,
        title: 'Configuration Change History',
        description: result.items
          .map((entry) => {
            const ts = Math.floor(Date.parse(entry.createdAt) / 1000);
            return `• <t:${ts}:R> **${entry.userTag}** (\`${entry.action}\`): ${entry.details}`;
          })
          .join('\n'),
        footer: {
          text: `Page ${result.page} of ${result.totalPages} (${result.total} total)`
        }
      });
    }

    return ephemeralText('Unknown history subcommand.');
  }
};

export const STATUS_REFRESH_BUTTON_ID = 'ui:status:refresh';

async function buildStatusPayload(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<{ embeds: APIEmbed[]; components: unknown[] }> {
  const lastCycle = await ctx.db.getMeta('last_poll_cycle_at');
  const lastStatus = await ctx.db.getMeta('last_poll_status');

  const scope = resolveInteractionScope(interaction);
  const accounts = scope ? await ctx.db.listTrackedAccounts(scope.scopeId) : null;
  const guildConfig = scope ? await ctx.db.getGuildConfig(scope.scopeId) : null;

  let token: string | undefined;
  let tokenSource = scope?.isDm ? 'Personal PAT Required (Not Set)' : 'Public / No PAT';
  if (guildConfig?.githubTokenEnc) {
    try {
      const key = await getEncryptionKey(ctx.env);
      token = await decryptSecret(guildConfig.githubTokenEnc, key);
      tokenSource = scope?.isDm ? 'Personal PAT' : 'Server PAT';
    } catch {
      tokenSource = scope?.isDm ? 'Personal PAT (decrypt error)' : 'Server PAT (decrypt error)';
    }
  } else if (!scope?.isDm && ctx.env.GITHUB_TOKEN?.trim()) {
    token = ctx.env.GITHUB_TOKEN.trim();
    tokenSource = 'Host PAT';
  }

  let rateText = 'Not yet polled';
  const liveRate = ctx.github?.fetchRateLimit ? await ctx.github.fetchRateLimit(token) : null;
  if (liveRate) {
    rateText = `${liveRate.remaining.toLocaleString('en-US')} / ${liveRate.limit.toLocaleString('en-US')} (${tokenSource})`;
  } else {
    const rateRaw = await ctx.db.getMeta('github_rate_limit');
    if (rateRaw) {
      try {
        const parsed = JSON.parse(rateRaw) as { remaining: number; limit: number };
        rateText = `${parsed.remaining.toLocaleString('en-US')} / ${parsed.limit.toLocaleString('en-US')}`;
      } catch {
        rateText = 'Unknown';
      }
    }
  }

  const serverBranch = guildConfig?.deployBranch ?? 'release';
  const runningBranch = ctx.env.DEPLOY_BRANCH ?? 'release';
  const branchText =
    serverBranch === runningBranch
      ? `\`${serverBranch}\``
      : `\`${serverBranch}\` (running \`${runningBranch}\`)`;

  return {
    embeds: [
      {
        color: 0x2ea44f,
        title: 'GitHub Notification Bot — Status',
        fields: [
          { name: 'Version', value: `v${BOT_VERSION}`, inline: true },
          { name: scope?.isDm ? 'DM Branch' : 'Server Branch', value: branchText, inline: true },
          { name: 'Runtime', value: 'Cloudflare Workers + D1', inline: true },
          {
            name: 'Tracked Accounts',
            value: accounts !== null ? `${accounts.length}` : 'N/A',
            inline: true
          },
          {
            name: 'Last Poll Cycle',
            value: lastCycle ? `<t:${Math.floor(Date.parse(lastCycle) / 1000)}:R>` : 'Pending',
            inline: true
          },
          { name: 'Poll Status', value: lastStatus ?? 'Pending', inline: true },
          { name: 'GitHub Rate Limit', value: rateText, inline: true }
        ],
        timestamp: new Date().toISOString()
      }
    ],
    components: [
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.PRIMARY,
            custom_id: STATUS_REFRESH_BUTTON_ID,
            label: 'Refresh'
          }
        ]
      }
    ]
  };
}

export async function handleStatusRefresh(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  return updateMessage(await buildStatusPayload(interaction, ctx));
}

export const statusCommand: CommandHandler = {
  name: 'status',
  async execute(interaction, ctx) {
    return ephemeralMessage(await buildStatusPayload(interaction, ctx));
  }
};

export const ABOUT_REFRESH_BUTTON_ID = 'ui:about:refresh';

async function buildAboutPayload(
  _interaction: APIInteraction,
  ctx: CommandContext
): Promise<{ embeds: APIEmbed[]; components: unknown[] }> {
  const [stats, app] = await Promise.all([
    ctx.db.getGlobalStats(),
    ctx.env.DISCORD_TOKEN?.trim()
      ? fetchCurrentApplication(ctx.env.DISCORD_TOKEN.trim())
      : Promise.resolve(null)
  ]);

  const activeServers = resolveActiveServerCount(
    app?.approximate_guild_count,
    stats.configuredServers
  );
  const inviteUrl = buildInviteUrl(ctx.env.DISCORD_CLIENT_ID);

  return {
    embeds: [
      {
        color: 0x5865f2,
        title: 'GitHub Notification Bot — Profile & Live Stats',
        url: REPO_URL,
        description:
          'Serverless Discord bot for real-time GitHub repository notifications — commits, releases, pull requests, issues, branches, stars/forks, and GitHub Actions workflows with custom rules, role pings, and AES-256-GCM encrypted secrets.',
        thumbnail: { url: BOT_ICON_RAW_URL },
        image: { url: BOT_BANNER_RAW_URL },
        fields: [
          { name: 'Version', value: `v${BOT_VERSION}`, inline: true },
          { name: 'Active Servers', value: `${activeServers.toLocaleString('en-US')}`, inline: true },
          {
            name: 'Tracked Accounts',
            value: `${stats.trackedAccounts.toLocaleString('en-US')}`,
            inline: true
          },
          {
            name: 'Tracked Repos',
            value: `${stats.trackedRepos.toLocaleString('en-US')}`,
            inline: true
          },
          {
            name: 'Active Rules',
            value: `${stats.activeRules.toLocaleString('en-US')}`,
            inline: true
          },
          {
            name: 'Notifications Sent',
            value: `${stats.notificationsSent.toLocaleString('en-US')}`,
            inline: true
          },
          {
            name: 'Messages (24h)',
            value: `${stats.notificationsLast24h.toLocaleString('en-US')}`,
            inline: true
          },
          { name: 'Runtime', value: 'Cloudflare Workers + D1', inline: true },
          { name: 'Creator', value: `[@JustJade2007](${CREATOR_GITHUB_URL})`, inline: true },
          { name: 'License', value: `[CC BY-NC 4.0](${TERMS_OF_SERVICE_URL})`, inline: true }
        ],
        footer: { text: 'Click Refresh for live stats • Run /help to get started' },
        timestamp: new Date().toISOString()
      }
    ],
    components: [
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.PRIMARY,
            custom_id: ABOUT_REFRESH_BUTTON_ID,
            label: 'Refresh'
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'GitHub Repo',
            url: REPO_URL
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Add to Server',
            url: inviteUrl
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Changelog',
            url: CHANGELOG_URL
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Issues & Feedback',
            url: ISSUES_URL
          }
        ]
      },
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Creator Profile',
            url: CREATOR_GITHUB_URL
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Releases',
            url: RELEASES_URL
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'License',
            url: TERMS_OF_SERVICE_URL
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Security & Privacy',
            url: PRIVACY_POLICY_URL
          }
        ]
      }
    ]
  };
}

export async function handleAboutRefresh(
  interaction: APIInteraction,
  ctx: CommandContext
): Promise<Response> {
  return updateMessage(await buildAboutPayload(interaction, ctx));
}

export const aboutCommand: CommandHandler = {
  name: 'about',
  async execute(interaction, ctx) {
    return ephemeralMessage(await buildAboutPayload(interaction, ctx));
  }
};

export const helpCommand: CommandHandler = {
  name: 'help',
  async execute(interaction, ctx) {
    const { options } = getSubcommandAndOptions(interaction);
    const topic = getStringOption(options, 'topic') ?? 'overview';

    if (topic === 'events') {
      return ephemeralEmbed({
        color: 0x00d4ff,
        title: 'Help — Event Types & Filters',
        description: [
          'Use comma-separated event names or `all` in `/rule create` and `/rule edit`:',
          '',
          '• `commits` — Pushes and new commits (supports `branch_filter`)',
          '• `releases` — Published releases (supports `include_prereleases`)',
          '• `prs` — All PR events (`pr_created`, `pr_comment`, `pr_merged`, closed/reopened)',
          '• `pr_created` — Pull request opened',
          '• `pr_comment` — Pull request comments and review comments',
          '• `pr_merged` — Pull request merged',
          '• `issues` — All issue events (`issue_created`, `issue_deleted`, `issue_modified`, `issue_comment`)',
          '• `issue_created` — Issue opened',
          '• `issue_deleted` — Issue deleted',
          '• `issue_modified` — Issue edited, closed, reopened, labeled, or assigned',
          '• `issue_comment` — Comment added on an issue',
          '• `repos` — All repository events (`repo_created`, `repo_deleted`, visibility/updates)',
          '• `repo_created` — Repository created on the tracked account',
          '• `repo_deleted` — Repository deleted from the tracked account',
          '• `branches_tags` — Branches or tags created/deleted (supports `branch_filter`)',
          '• `stars_forks` — Stars (`WatchEvent`) and forks (`ForkEvent`)',
          '• `workflows` — Completed GitHub Actions workflow runs (supports `branch_filter`)',
          '• `all` — Tracks every event category above'
        ].join('\n'),
        fields: [
          {
            name: 'Repository & Branch Filtering',
            value: [
              '• **Repos**: Omit `repos` & `repo_mode` → **all** repos; set `repos` alone → **Only listed** (`include`).',
              '• **Branches** (`branch_mode`): Defaults to **Primary/default branch only** (`default`). Switch to `all`, `include` (only listed), or `exclude` (all except listed) with `branch_filter` (e.g. `main,beta-test,release/*`).'
            ].join('\n')
          }
        ]
      });
    }

    if (topic === 'templates') {
      return ephemeralEmbed({
        color: 0x8b5cf6,
        title: 'Help — Message Templates & Placeholders',
        description: [
          'Customize `message_template` on `/rule create` or `/rule edit` to control the text above the embed:',
          '',
          '• `{repo}` — Full repository name (`owner/repo`)',
          '• `{account}` — Tracked GitHub account login',
          '• `{event}` — Human-readable event label (`Commits`, `Release`, etc.)',
          '• `{branch}` — Branch name (or `N/A`)',
          '• `{author}` — GitHub actor login',
          '• `{tag}` — Release tag (or `N/A`)',
          '• `{roles}` — Mentioned Discord roles configured on the rule (includes users if `{users}` is omitted)',
          '• `{users}` — Mentioned Discord users configured on the rule',
          '• `{pings}` — Combined Discord roles & users configured on the rule',
          '• `{url}` — Direct link to the commit/release/PR/issue'
        ].join('\n'),
        footer: {
          text: 'If you set roles without {roles} in your template, role pings are prepended automatically.'
        }
      });
    }

    if (topic === 'colors') {
      const colorLines = Object.entries(PRESET_COLORS).map(
        ([key, val]) => `• \`${key}\` — **${val.label}** (\`${val.hex}\`)`
      );
      return ephemeralEmbed({
        color: 0x5865f2,
        title: 'Help — Preset Embed Colors',
        description: [
          'Pick a preset from the `/rule create` or `/rule edit` `color` autocomplete, or enter any 6-digit hex code (e.g. `#5865F2`):',
          '',
          ...colorLines
        ].join('\n'),
        footer: { text: 'Use "none" in /rule edit to reset back to event-based default colors.' }
      });
    }

    if (topic === 'permissions') {
      return ephemeralEmbed({
        color: 0x2ea44f,
        title: 'Help — Permissions & Security',
        fields: [
          {
            name: 'Everyone',
            value:
              'Can run `/settings`, `/rule list`, `/account list`, `/history notifications`, `/history changes`, `/status`, `/about`, `/changelog`, `/feedback`, `/credit`, and `/help`.'
          },
          {
            name: 'Bot Admins (Administrator, Manage Server, or Bot Admin Role)',
            value:
              'Can run `/setup`, `/channel`, `/account add|remove`, `/rule create|edit|toggle|delete`, `/config poll-interval`, and `/poll`.'
          },
          {
            name: 'Strict Administrators (Discord Administrator Only)',
            value: 'Can run `/config admin-role`, `/config github-token`, and `/config branch`.'
          },
          {
            name: 'Secret Protection',
            value:
              'All GitHub PATs and Discord webhook tokens are encrypted at rest with AES-256-GCM and never exposed in any command, embed, or audit log.'
          }
        ]
      });
    }

    if (topic === 'repos') {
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
          'You need Administrator, Manage Server, or the Bot Admin role to inspect visible repositories.'
        );
      }
      const accounts = await ctx.db.listTrackedAccounts(guildId);

      if (accounts.length === 0) {
        return ephemeralText(
          scope.isDm
            ? 'No GitHub accounts are tracked yet. Add one with `/account add` or `/setup`.'
            : 'No GitHub accounts are tracked in this server yet. An admin can add one with `/account add`.'
        );
      }

      ctx.executionCtx.waitUntil(
        (async () => {
          try {
            const encryptionKey = await getEncryptionKey(ctx.env);
            const token = guildConfig.githubTokenEnc
              ? await decryptSecret(guildConfig.githubTokenEnc, encryptionKey)
              : scope.isDm
                ? undefined
                : ctx.env.GITHUB_TOKEN?.trim() || undefined;

            const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
            for (const account of accounts.slice(0, 3)) {
              try {
                const repos = await ctx.github.fetchAccountRepos(
                  account.githubLogin,
                  account.accountType,
                  token
                );
                const list =
                  repos.length > 0
                    ? repos
                        .slice(0, 15)
                        .map((r) => `\`${r.split('/').pop() ?? r}\``)
                        .join(', ')
                    : 'No visible repositories found.';
                fields.push({
                  name: `${account.githubLogin} (${account.accountType})`,
                  value: list.slice(0, 1024)
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                fields.push({
                  name: `${account.githubLogin} (${account.accountType})`,
                  value: `Could not fetch repos: ${msg}`
                });
              }
            }

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              embeds: [
                {
                  color: 0x5865f2,
                  title: 'Help — Visible Repositories',
                  description:
                    'Up to 15 most recently pushed repositories visible for each tracked account (copy any name into `/rule create repos:...`):',
                  fields,
                  footer: {
                    text: guildConfig.githubTokenEnc || ctx.env.GITHUB_TOKEN
                      ? 'Includes private repos accessible to your configured PAT.'
                      : 'Public repositories only (no PAT configured).'
                  }
                }
              ]
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Unexpected error.';
            logger.error('Help repos topic failed:', error);
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Error: ${msg}`
            });
          }
        })()
      );

      return deferredEphemeral();
    }

    return ephemeralEmbed({
      color: 0x5865f2,
      title: 'GitHub Notification Bot — Help',
      description:
        'Use `/help topic:...` for detailed guides on **Event Types**, **Visible Repositories**, **Message Templates**, **Preset Colors**, and **Permissions**.\n\n**Personal DM Notifications:** Use `/setup`, `/account`, `/rule`, and `/poll` directly in DMs (requires your own GitHub PAT; polls every 10 minutes).',
      fields: [
        {
          name: 'Admin Commands',
          value: [
            '`/setup` — Open the interactive setup panel (or pass args for one-shot setup)',
            '`/channel set | test` — Set default channel (auto-creates webhook) or send test embed',
            '`/account add | remove | list` — Manage tracked GitHub users/orgs',
            '`/rule create | edit | toggle | delete | test` — Interactive UI (omit args) or CLI flags for repo/event filters & pings',
            '`/snooze rule | repo | user | cancel | clear` — Temporarily snooze updates (queue & deliver at end, or ignore)',
            '`/config poll-interval | admin-role | dev-role | github-token | branch` — Configure polling, admin/dev roles, PAT & bot branch',
            '`/poll` — Manually trigger an immediate GitHub poll cycle'
          ].join('\n')
        },
        {
          name: 'Developer Mode (`/dev`)',
          value: [
            '`/dev setup` — Enable Developer Mode, link your personal PAT, and set a writable server channel',
            '`/dev dashboard` — View Pending Tasks, Assigned PRs & Issues (with filters), Repos & Milestones',
            '`/dev todo` — Create Personal or Shared todo lists, update 6 stages, and link GitHub items',
            '`/dev reminder` — Set due-date or standalone reminders with Snooze/Dismiss buttons',
            '`/dev settings` — Toggle account alerts, timezone, channel, and (Admins) extra developer pings'
          ].join('\n')
        },
        {
          name: 'User Commands',
          value: [
            '`/settings` — View server notification settings (tokens & webhook URLs hidden)',
            '`/rule list` — View all active & disabled rules',
            '`/snooze list` — View active snoozes and queued update counts',
            '`/history notifications | changes` — View past GitHub updates or admin edits',
            '`/status` — Check bot version, last poll cycle & GitHub API rate limit',
            '`/about` — View the full bot profile, live global stats & GitHub links',
            '`/changelog` — View recent bot updates from `CHANGELOG.md`',
            '`/feedback` — Open the GitHub Issues page to report bugs or request features',
            '`/credit` — View bot creator, GitHub repository link, and license'
          ].join('\n')
        }
      ]
    });
  }
};

const REPO_ISSUES_URL = 'https://github.com/JustJade2007/Github-Notification-Bot/issues';
const REPO_NEW_ISSUE_URL = `${REPO_ISSUES_URL}/new/choose`;
const REPO_BUG_REPORT_URL = `${REPO_ISSUES_URL}/new?labels=bug`;

export const reportCommand: CommandHandler = {
  name: 'report',
  async execute() {
    return jsonResponse({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: MessageFlags.EPHEMERAL,
        embeds: [
          {
            color: 0xed4245,
            title: 'GitHub Notification Bot — Report a Bug',
            description:
              'Encountered a bug or unexpected behavior? Click **Report Bug on GitHub** below to open a new issue with steps to reproduce, or browse existing issues first.',
            fields: [
              {
                name: 'Issues Page',
                value: `[JustJade2007/Github-Notification-Bot/issues](${REPO_ISSUES_URL})`
              }
            ]
          }
        ],
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 5,
                label: 'Report Bug on GitHub',
                url: REPO_BUG_REPORT_URL
              },
              {
                type: 2,
                style: 5,
                label: 'View Existing Issues',
                url: REPO_ISSUES_URL
              }
            ]
          }
        ]
      }
    });
  }
};

export const feedbackCommand: CommandHandler = {
  name: 'feedback',
  async execute() {
    return jsonResponse({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: MessageFlags.EPHEMERAL,
        embeds: [
          {
            color: 0x5865f2,
            title: 'GitHub Notification Bot — Feedback & Issues',
            description:
              'Found a bug or have an idea for a new feature? Use the buttons below to open an issue or browse existing issues on GitHub.',
            fields: [
              {
                name: 'Issues Page',
                value: `[JustJade2007/Github-Notification-Bot/issues](${REPO_ISSUES_URL})`
              }
            ]
          }
        ],
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 5,
                label: 'Open Feedback / Issue',
                url: REPO_NEW_ISSUE_URL
              },
              {
                type: 2,
                style: 5,
                label: 'View Existing Issues',
                url: REPO_ISSUES_URL
              }
            ]
          }
        ]
      }
    });
  }
};

const LICENSE_URL = 'https://creativecommons.org/licenses/by-nc/4.0/';

export const creditCommand: CommandHandler = {
  name: 'credit',
  async execute() {
    return jsonResponse({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        flags: MessageFlags.EPHEMERAL,
        embeds: [
          {
            color: 0x5865f2,
            title: 'GitHub Notification Bot — Credits & License',
            thumbnail: { url: 'https://github.com/JustJade2007.png' },
            fields: [
              {
                name: 'Creator',
                value: `[@JustJade2007](${CREATOR_GITHUB_URL})`,
                inline: true
              },
              {
                name: 'Repository',
                value: `[JustJade2007/Github-Notification-Bot](${REPO_URL})`,
                inline: true
              },
              {
                name: 'License',
                value: `[CC BY-NC 4.0](${LICENSE_URL}) — Free to copy and use with attribution; non-commercial use only.`,
                inline: false
              }
            ]
          }
        ],
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 5,
                label: 'GitHub Profile',
                url: CREATOR_GITHUB_URL
              },
              {
                type: 2,
                style: 5,
                label: 'Bot Repository',
                url: REPO_URL
              },
              {
                type: 2,
                style: 5,
                label: 'License (CC BY-NC 4.0)',
                url: LICENSE_URL
              }
            ]
          }
        ]
      }
    });
  }
};

export const changelogCommand: CommandHandler = {
  name: 'changelog',
  async execute(interaction, ctx) {
    const { options } = getSubcommandAndOptions(interaction);
    const requestedVersion = getStringOption(options, 'version')?.trim().replace(/^v/i, '') || null;

    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          const guildConfig = interaction.guild_id
            ? await ctx.db.getGuildConfig(interaction.guild_id)
            : null;
          const targetBranch = guildConfig?.deployBranch ?? ctx.env.DEPLOY_BRANCH ?? 'release';
          const { markdown, blobUrl, branch } = await fetchRepoChangelog(targetBranch);
          const entries = parseChangelog(markdown);

          if (entries.length === 0) {
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: 'No changelog entries found.'
            });
            return;
          }

          let selected = entries.slice(0, 3);
          if (requestedVersion) {
            const match = entries.find(
              (e) => e.version.toLowerCase() === requestedVersion.toLowerCase()
            );
            if (!match) {
              const available = entries
                .slice(0, 10)
                .map((e) => `\`${e.version}\``)
                .join(', ');
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `Version \`${requestedVersion}\` was not found in \`CHANGELOG.md\`.\nRecent versions: ${available}`
              });
              return;
            }
            selected = [match];
          }

          const description = selected
            .map((e) => {
              const header = e.date ? `**v${e.version}** *(${e.date})*` : `**v${e.version}**`;
              return `${header}\n${e.body}`;
            })
            .join('\n\n')
            .slice(0, 3900);

          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            embeds: [
              {
                color: 0x00d4ff,
                title: requestedVersion
                  ? `Changelog — v${selected[0]!.version}`
                  : 'GitHub Notification Bot — Recent Changelog',
                description,
                footer: {
                  text: `Branch: ${branch} • Showing ${selected.length} of ${entries.length} release(s)`
                }
              }
            ],
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 5,
                    label: 'View Full CHANGELOG.md',
                    url: blobUrl
                  }
                ]
              }
            ]
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unexpected error.';
          logger.error('Changelog command failed:', error);
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          });
        }
      })()
    );

    return deferredEphemeral();
  }
};
