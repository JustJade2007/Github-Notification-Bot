import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ALL_EVENT_TYPES, type EventType } from '../db/types.js';
import type { SlashCommandModule } from './types.js';

export const settingsCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('settings')
    .setDescription('View current notification settings (secrets & webhook URLs are hidden)')
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const cfg = ctx.db.ensureGuildConfig(interaction.guildId, ctx.config.pollIntervalSeconds);
    const accounts = ctx.db.listTrackedAccounts(interaction.guildId);
    const rules = ctx.db.listRulesForGuild(interaction.guildId);
    const enabledRules = rules.filter((r) => r.enabled).length;

    const tokenStatus = cfg.githubTokenEnc
      ? 'Configured (Server PAT)'
      : ctx.config.githubToken
        ? 'Host Default PAT'
        : 'Public Repos Only';

    const webhookStatus =
      cfg.defaultChannelId && cfg.defaultWebhookId ? 'Connected' : 'Not configured';

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('GitHub Notification Bot — Settings')
      .addFields(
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
      )
      .setFooter({ text: 'Webhook URLs and tokens are encrypted and never displayed.' });

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }
};

export const historyCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('history')
    .setDescription('View past notifications sent or past configuration edits')
    .addSubcommand((sub) =>
      sub
        .setName('notifications')
        .setDescription('Show past GitHub notifications sent to this server')
        .addIntegerOption((opt) =>
          opt.setName('page').setDescription('Page number (default 1)').setMinValue(1)
        )
        .addStringOption((opt) =>
          opt.setName('repo').setDescription('Filter by repository name')
        )
        .addStringOption((opt) =>
          opt
            .setName('event')
            .setDescription('Filter by event type')
            .addChoices(...ALL_EVENT_TYPES.map((e) => ({ name: e, value: e })))
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('changes')
        .setDescription('Show audit log of admin setting and rule changes')
        .addIntegerOption((opt) =>
          opt.setName('page').setDescription('Page number (default 1)').setMinValue(1)
        )
    )
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const sub = interaction.options.getSubcommand();
    const page = interaction.options.getInteger('page') ?? 1;

    if (sub === 'notifications') {
      const repo = interaction.options.getString('repo')?.trim() || undefined;
      const eventType = (interaction.options.getString('event') as EventType | null) ?? undefined;
      const result = ctx.db.listNotificationHistory(interaction.guildId, {
        page,
        pageSize: 8,
        repo,
        eventType
      });

      if (result.items.length === 0) {
        await interaction.reply({
          content: 'No notifications recorded yet matching that filter.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setColor(0x00d4ff)
        .setTitle('Notification History')
        .setDescription(
          result.items
            .map((item) => {
              const ts = Math.floor(Date.parse(item.sentAt) / 1000);
              const link = item.url ? `[${item.summary}](${item.url})` : item.summary;
              return `• <t:${ts}:R> [\`${item.eventType}\`] **${item.repoName}** — ${link} (<#${item.channelId}>)`;
            })
            .join('\n')
        )
        .setFooter({
          text: `Page ${result.page} of ${result.totalPages} (${result.total} total)`
        });

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    if (sub === 'changes') {
      const result = ctx.db.listAuditLogs(interaction.guildId, { page, pageSize: 8 });
      if (result.items.length === 0) {
        await interaction.reply({
          content: 'No configuration changes recorded yet.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setColor(0x8b5cf6)
        .setTitle('Configuration Change History')
        .setDescription(
          result.items
            .map((entry) => {
              const ts = Math.floor(Date.parse(entry.createdAt) / 1000);
              return `• <t:${ts}:R> **${entry.userTag}** (\`${entry.action}\`): ${entry.details}`;
            })
            .join('\n')
        )
        .setFooter({
          text: `Page ${result.page} of ${result.totalPages} (${result.total} total)`
        });

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }
  }
};

export const statusCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('status')
    .setDescription('Check bot uptime, last poll time, and GitHub API rate limit')
    .toJSON(),

  async execute(interaction, ctx) {
    const uptimeSec = Math.floor((Date.now() - ctx.startedAt.getTime()) / 1000);
    const hours = Math.floor(uptimeSec / 3600);
    const mins = Math.floor((uptimeSec % 3600) / 60);
    const secs = uptimeSec % 60;

    const rate = ctx.github.getRateLimitStatus();
    const lastCycle = ctx.poller.getLastCycleAt();
    const accountsCount = interaction.guildId
      ? ctx.db.listTrackedAccounts(interaction.guildId).length
      : ctx.db.listTrackedAccounts().length;

    const embed = new EmbedBuilder()
      .setColor(0x2ea44f)
      .setTitle('GitHub Notification Bot — Status')
      .addFields(
        { name: 'Version', value: 'v0.1.0', inline: true },
        { name: 'Uptime', value: `${hours}h ${mins}m ${secs}s`, inline: true },
        { name: 'Tracked Accounts', value: `${accountsCount}`, inline: true },
        {
          name: 'Last Poll Cycle',
          value: lastCycle ? `<t:${Math.floor(Date.parse(lastCycle) / 1000)}:R>` : 'Pending',
          inline: true
        },
        {
          name: 'GitHub Rate Limit',
          value: `${rate.remaining} / ${rate.limit}`,
          inline: true
        }
      );

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }
};

export const helpCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('View available commands, event types, and message template placeholders')
    .toJSON(),

  async execute(interaction) {
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle('GitHub Notification Bot — Help')
      .addFields(
        {
          name: 'Admin Commands',
          value: [
            '`/setup` — Quick-set default channel, first GitHub account, and poll interval',
            '`/channel set | test` — Set default channel (auto-creates webhook) or send test embed',
            '`/account add | remove | list` — Manage tracked GitHub users/orgs',
            '`/rule create | edit | toggle | delete` — Customize repo/event filters, role pings & templates',
            '`/config poll-interval | admin-role | github-token` — Configure polling, admin role & PAT'
          ].join('\n')
        },
        {
          name: 'User Commands',
          value: [
            '`/settings` — View server notification settings (tokens & webhook URLs hidden)',
            '`/rule list` — View all active & disabled rules',
            '`/history notifications | changes` — View past GitHub updates or admin edits',
            '`/status` — Check bot uptime & GitHub API rate limit'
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
      );

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }
};
