import { ALL_EVENT_TYPES, type EventType } from '../db/types.js';
import { getDefaultPollInterval } from '../env.js';
import {
  ephemeralEmbed,
  ephemeralText,
  getIntegerOption,
  getStringOption,
  getSubcommandAndOptions,
  type CommandHandler
} from './types.js';

export const settingsCommand: CommandHandler = {
  name: 'settings',
  async execute(interaction, ctx) {
    if (!interaction.guild_id) {
      return ephemeralText('This command can only be used inside a Discord server.');
    }

    const guildId = interaction.guild_id;
    const cfg = await ctx.db.ensureGuildConfig(guildId, getDefaultPollInterval(ctx.env));
    const accounts = await ctx.db.listTrackedAccounts(guildId);
    const rules = await ctx.db.listRulesForGuild(guildId);
    const enabledRules = rules.filter((r) => r.enabled).length;

    const tokenStatus = cfg.githubTokenEnc
      ? 'Configured (Server PAT)'
      : ctx.env.GITHUB_TOKEN
        ? 'Host Default PAT'
        : 'Public Repos Only';

    const webhookStatus =
      cfg.defaultChannelId && cfg.defaultWebhookId ? 'Connected' : 'Not configured';

    return ephemeralEmbed({
      color: 0x5865f2,
      title: 'GitHub Notification Bot — Settings',
      fields: [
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
        { name: 'GitHub Auth', value: tokenStatus, inline: true },
        {
          name: 'Rules',
          value: `${enabledRules} enabled / ${rules.length} total`,
          inline: true
        },
        {
          name: 'Tracked Accounts',
          value:
            accounts.length > 0
              ? accounts.map((a) => `\`${a.githubLogin}\` (${a.accountType})`).join(', ')
              : 'None'
        }
      ],
      footer: { text: 'Webhook URLs and tokens are encrypted and never displayed.' }
    });
  }
};

export const historyCommand: CommandHandler = {
  name: 'history',
  async execute(interaction, ctx) {
    if (!interaction.guild_id) {
      return ephemeralText('This command can only be used inside a Discord server.');
    }

    const guildId = interaction.guild_id;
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
            return `• <t:${ts}:R> [\`${item.eventType}\`] **${item.repoName}** — ${link} (<#${item.channelId}>)`;
          })
          .join('\n'),
        footer: {
          text: `Page ${result.page} of ${result.totalPages} (${result.total} total)`
        }
      });
    }

    if (subcommand === 'changes') {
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

export const statusCommand: CommandHandler = {
  name: 'status',
  async execute(interaction, ctx) {
    const lastCycle = await ctx.db.getMeta('last_poll_cycle_at');
    const lastStatus = await ctx.db.getMeta('last_poll_status');
    const rateRaw = await ctx.db.getMeta('github_rate_limit');
    let rateText = 'Not yet polled';
    if (rateRaw) {
      try {
        const parsed = JSON.parse(rateRaw) as { remaining: number; limit: number };
        rateText = `${parsed.remaining} / ${parsed.limit}`;
      } catch {
        rateText = 'Unknown';
      }
    }

    const accounts = await ctx.db.listTrackedAccounts(interaction.guild_id ?? undefined);

    return ephemeralEmbed({
      color: 0x2ea44f,
      title: 'GitHub Notification Bot — Status',
      fields: [
        { name: 'Version', value: 'v0.2.5', inline: true },
        { name: 'Runtime', value: 'Cloudflare Workers + D1', inline: true },
        { name: 'Tracked Accounts', value: `${accounts.length}`, inline: true },
        {
          name: 'Last Poll Cycle',
          value: lastCycle ? `<t:${Math.floor(Date.parse(lastCycle) / 1000)}:R>` : 'Pending',
          inline: true
        },
        { name: 'Poll Status', value: lastStatus ?? 'Pending', inline: true },
        { name: 'GitHub Rate Limit', value: rateText, inline: true }
      ]
    });
  }
};

export const helpCommand: CommandHandler = {
  name: 'help',
  async execute() {
    return ephemeralEmbed({
      color: 0x5865f2,
      title: 'GitHub Notification Bot — Help',
      fields: [
        {
          name: 'Admin Commands',
          value: [
            '`/setup` — Quick-set default channel, first GitHub account, and poll interval',
            '`/channel set | test` — Set default channel (auto-creates webhook) or send test embed',
            '`/account add | remove | list` — Manage tracked GitHub users/orgs',
            '`/rule create | edit | toggle | delete` — Customize repo/event filters, role pings & templates',
            '`/config poll-interval | admin-role | github-token` — Configure polling, admin role & PAT',
            '`/poll` — Manually trigger an immediate GitHub poll cycle'
          ].join('\n')
        },
        {
          name: 'User Commands',
          value: [
            '`/settings` — View server notification settings (tokens & webhook URLs hidden)',
            '`/rule list` — View all active & disabled rules',
            '`/history notifications | changes` — View past GitHub updates or admin edits',
            '`/status` — Check bot version, last poll cycle & GitHub API rate limit'
          ].join('\n')
        },
        {
          name: 'Supported Events',
          value: `\`${ALL_EVENT_TYPES.join('`, `')}\``
        },
        {
          name: 'Message Placeholders',
          value: '`{repo}`, `{account}`, `{event}`, `{branch}`, `{author}`, `{tag}`, `{roles}`, `{url}`'
        }
      ]
    });
  }
};
