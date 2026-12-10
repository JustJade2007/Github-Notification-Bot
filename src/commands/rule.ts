import {
  ChannelType,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder
} from 'discord.js';
import {
  ALL_EVENT_TYPES,
  type EventType,
  type RepoMode
} from '../db/types.js';
import { isBotAdmin } from '../discord/permissions.js';
import { ensureChannelWebhook } from '../discord/webhooks.js';
import type { SlashCommandModule } from './types.js';

function parseEventsInput(raw: string): EventType[] {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'all' || trimmed === '*') {
    return [...ALL_EVENT_TYPES];
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const valid = new Set<EventType>();
  for (const part of parts) {
    if ((ALL_EVENT_TYPES as readonly string[]).includes(part)) {
      valid.add(part as EventType);
    } else {
      throw new Error(
        `Unknown event "${part}". Valid events: ${ALL_EVENT_TYPES.join(', ')}, or "all".`
      );
    }
  }
  if (valid.size === 0) {
    throw new Error(`Specify at least one event (${ALL_EVENT_TYPES.join(', ')}, or "all").`);
  }
  return [...valid];
}

function parseCsvList(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseRoleIds(primaryRoleId: string | null, extraRolesRaw: string | null): string[] {
  const ids = new Set<string>();
  if (primaryRoleId) ids.add(primaryRoleId);
  if (extraRolesRaw) {
    for (const token of extraRolesRaw.split(/[\s,]+/)) {
      const cleaned = token.replace(/[<@&>]/g, '').trim();
      if (/^\d{17,22}$/.test(cleaned)) {
        ids.add(cleaned);
      }
    }
  }
  return [...ids];
}

export const ruleCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('rule')
    .setDescription('Create, edit, and view GitHub notification rules')
    .addSubcommand((sub) =>
      sub
        .setName('create')
        .setDescription('Create a new notification rule')
        .addStringOption((opt) =>
          opt.setName('name').setDescription('Unique name for this rule').setRequired(true)
        )
        .addStringOption((opt) =>
          opt
            .setName('account')
            .setDescription('Tracked GitHub account')
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption((opt) =>
          opt
            .setName('events')
            .setDescription(
              'Comma-separated: commits,releases,prs,issues,repos,branches_tags,stars_forks,workflows (or "all")'
            )
            .setRequired(true)
        )
        .addStringOption((opt) =>
          opt
            .setName('repo_mode')
            .setDescription('Which repositories this rule applies to')
            .addChoices(
              { name: 'All repositories', value: 'all' },
              { name: 'Only listed repositories', value: 'include' },
              { name: 'All except listed repositories', value: 'exclude' }
            )
        )
        .addStringOption((opt) =>
          opt.setName('repos').setDescription('Comma-separated repo names (e.g. my-repo,owner/api)')
        )
        .addStringOption((opt) =>
          opt
            .setName('branch_filter')
            .setDescription('Comma-separated branch patterns (e.g. main,release/*)')
        )
        .addBooleanOption((opt) =>
          opt.setName('include_prereleases').setDescription('Include pre-releases for release events')
        )
        .addRoleOption((opt) =>
          opt.setName('role').setDescription('Role to ping when this rule triggers')
        )
        .addStringOption((opt) =>
          opt.setName('extra_roles').setDescription('Additional role IDs or @mentions')
        )
        .addStringOption((opt) =>
          opt
            .setName('message_template')
            .setDescription('Custom message ({repo}, {account}, {event}, {branch}, {author}, {tag}, {roles}, {url})')
        )
        .addStringOption((opt) =>
          opt.setName('color').setDescription('Hex embed color (e.g. #5865F2)')
        )
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Override channel for this rule')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addStringOption((opt) =>
          opt.setName('channel_id').setDescription('Override raw channel ID for this rule')
        )
        .addStringOption((opt) =>
          opt.setName('webhook_name').setDescription('Custom webhook display name')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('edit')
        .setDescription('Edit an existing notification rule')
        .addStringOption((opt) =>
          opt
            .setName('rule')
            .setDescription('Rule to edit')
            .setRequired(true)
            .setAutocomplete(true)
        )
        .addStringOption((opt) =>
          opt.setName('events').setDescription('New comma-separated events or "all"')
        )
        .addStringOption((opt) =>
          opt
            .setName('repo_mode')
            .setDescription('Repository filter mode')
            .addChoices(
              { name: 'All repositories', value: 'all' },
              { name: 'Only listed repositories', value: 'include' },
              { name: 'All except listed repositories', value: 'exclude' }
            )
        )
        .addStringOption((opt) =>
          opt.setName('repos').setDescription('Comma-separated repo names')
        )
        .addStringOption((opt) =>
          opt.setName('branch_filter').setDescription('Branch patterns (use "none" to clear)')
        )
        .addBooleanOption((opt) =>
          opt.setName('include_prereleases').setDescription('Include pre-releases')
        )
        .addRoleOption((opt) => opt.setName('role').setDescription('Primary role to ping'))
        .addStringOption((opt) =>
          opt.setName('extra_roles').setDescription('Additional role IDs (use "none" to clear all)')
        )
        .addStringOption((opt) =>
          opt.setName('message_template').setDescription('Custom message template ("none" to clear)')
        )
        .addStringOption((opt) =>
          opt.setName('color').setDescription('Hex color ("none" to reset)')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('toggle')
        .setDescription('Enable or disable a notification rule')
        .addStringOption((opt) =>
          opt
            .setName('rule')
            .setDescription('Rule to toggle')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('delete')
        .setDescription('Delete a notification rule')
        .addStringOption((opt) =>
          opt
            .setName('rule')
            .setDescription('Rule to delete')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('View all notification rules configured in this server')
    )
    .toJSON(),

  async autocomplete(interaction, ctx) {
    if (!interaction.guildId) return;
    const focused = interaction.options.getFocused(true);
    const query = focused.value.toLowerCase();

    if (focused.name === 'account') {
      const accounts = ctx.db.listTrackedAccounts(interaction.guildId);
      await interaction.respond(
        accounts
          .filter((a) => a.githubLogin.toLowerCase().includes(query))
          .slice(0, 25)
          .map((a) => ({ name: a.githubLogin, value: a.githubLogin }))
      );
      return;
    }

    if (focused.name === 'rule') {
      const rules = ctx.db.listRulesForGuild(interaction.guildId);
      await interaction.respond(
        rules
          .filter((r) => r.name.toLowerCase().includes(query))
          .slice(0, 25)
          .map((r) => ({
            name: `${r.name} (${r.accountLogin ?? r.accountId}) [${r.enabled ? 'ON' : 'OFF'}]`,
            value: r.name
          }))
      );
    }
  },

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const guildConfig = ctx.db.ensureGuildConfig(
      interaction.guildId,
      ctx.config.pollIntervalSeconds
    );
    const sub = interaction.options.getSubcommand();

    if (sub === 'list') {
      const rules = ctx.db.listRulesForGuild(interaction.guildId);
      if (rules.length === 0) {
        await interaction.reply({
          content: 'No notification rules configured yet.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`Notification Rules (${rules.length})`)
        .setDescription(
          rules
            .slice(0, 15)
            .map((r) => {
              const status = r.enabled ? 'Enabled' : 'Disabled';
              const targetChannel = r.channelId ?? guildConfig.defaultChannelId;
              const channelText = targetChannel ? `<#${targetChannel}>` : 'No channel';
              const repoText =
                r.repoMode === 'all'
                  ? 'All repos'
                  : `${r.repoMode}: ${r.repoList.join(', ') || 'none'}`;
              const rolesText =
                r.roleIds.length > 0 ? r.roleIds.map((id) => `<@&${id}>`).join(' ') : 'None';
              return [
                `**${r.name}** [${status}] — Account: \`${r.accountLogin ?? r.accountId}\``,
                `Events: \`${r.events.join(', ')}\` • Repos: ${repoText}`,
                `Channel: ${channelText} • Pings: ${rolesText}${r.branchFilter ? ` • Branches: \`${r.branchFilter}\`` : ''}`
              ].join('\n');
            })
            .join('\n\n')
        );

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    const member = interaction.member as GuildMember | null;
    if (!isBotAdmin(member, guildConfig)) {
      await interaction.reply({
        content: 'You need Administrator, Manage Server, or the Bot Admin role to modify rules.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (sub === 'create') {
      const name = interaction.options.getString('name', true).trim();
      const accountLogin = interaction.options.getString('account', true).trim();
      const eventsRaw = interaction.options.getString('events', true);
      const repoMode = (interaction.options.getString('repo_mode') ?? 'all') as RepoMode;
      const repoList = parseCsvList(interaction.options.getString('repos'));
      const branchFilter = interaction.options.getString('branch_filter')?.trim() || null;
      const includePrereleases = interaction.options.getBoolean('include_prereleases') ?? false;
      const role = interaction.options.getRole('role');
      const extraRoles = interaction.options.getString('extra_roles');
      const roleIds = parseRoleIds(role?.id ?? null, extraRoles);
      const messageTemplate = interaction.options.getString('message_template')?.trim() || null;
      const embedColor = interaction.options.getString('color')?.trim() || null;
      const pickedChannel = interaction.options.getChannel('channel');
      const rawChannelId = interaction.options.getString('channel_id')?.trim() || null;
      const webhookName = interaction.options.getString('webhook_name')?.trim() || null;

      if (ctx.db.getRuleByName(interaction.guildId, name)) {
        await interaction.editReply({ content: `A rule named \`${name}\` already exists.` });
        return;
      }

      const account = ctx.db.getTrackedAccountByLogin(interaction.guildId, accountLogin);
      if (!account) {
        await interaction.editReply({
          content: `GitHub account \`${accountLogin}\` is not tracked. Add it first with \`/account add\`.`
        });
        return;
      }

      if (repoMode !== 'all' && repoList.length === 0) {
        await interaction.editReply({
          content: `When \`repo_mode\` is \`${repoMode}\`, you must specify \`repos\`.`
        });
        return;
      }

      const events = parseEventsInput(eventsRaw);

      let overrideChannelId: string | null = null;
      let overrideWebhookId: string | null = null;
      let overrideWebhookTokenEnc: string | null = null;

      if (pickedChannel?.id) {
        overrideChannelId = pickedChannel.id;
      } else if (rawChannelId && /^\d{17,22}$/.test(rawChannelId)) {
        overrideChannelId = rawChannelId;
      }

      if (overrideChannelId) {
        const ensured = await ensureChannelWebhook(
          ctx.client,
          interaction.guildId,
          overrideChannelId,
          ctx.config.encryptionKey,
          null,
          null,
          webhookName ?? 'GitHub Updates'
        );
        overrideWebhookId = ensured.webhookId;
        overrideWebhookTokenEnc = ensured.webhookTokenEnc;
      }

      const created = ctx.db.createRule({
        guildId: interaction.guildId,
        accountId: account.id,
        name,
        repoMode,
        repoList,
        events,
        branchFilter,
        includePrereleases,
        roleIds,
        messageTemplate,
        embedColor,
        webhookName,
        channelId: overrideChannelId,
        webhookId: overrideWebhookId,
        webhookTokenEnc: overrideWebhookTokenEnc
      });

      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'RULE_CREATED',
        details: `Created rule "${created.name}" for ${account.githubLogin} (${events.join(', ')})`
      });

      await interaction.editReply({
        content: `Created rule **${created.name}** for \`${account.githubLogin}\` tracking \`${events.join(', ')}\`.`
      });
      return;
    }

    const ruleName = interaction.options.getString('rule', true).trim();
    const existing = ctx.db.getRuleByName(interaction.guildId, ruleName);
    if (!existing) {
      await interaction.editReply({ content: `Rule \`${ruleName}\` was not found.` });
      return;
    }

    if (sub === 'toggle') {
      const updated = ctx.db.updateRule(existing.id, { enabled: !existing.enabled })!;
      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'RULE_TOGGLED',
        details: `${updated.enabled ? 'Enabled' : 'Disabled'} rule "${updated.name}"`
      });
      await interaction.editReply({
        content: `Rule **${updated.name}** is now **${updated.enabled ? 'Enabled' : 'Disabled'}**.`
      });
      return;
    }

    if (sub === 'delete') {
      ctx.db.deleteRule(interaction.guildId, existing.id);
      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'RULE_DELETED',
        details: `Deleted rule "${existing.name}"`
      });
      await interaction.editReply({ content: `Deleted rule **${existing.name}**.` });
      return;
    }

    if (sub === 'edit') {
      const eventsRaw = interaction.options.getString('events');
      const repoMode = interaction.options.getString('repo_mode') as RepoMode | null;
      const reposRaw = interaction.options.getString('repos');
      const branchFilterRaw = interaction.options.getString('branch_filter');
      const includePrereleases = interaction.options.getBoolean('include_prereleases');
      const role = interaction.options.getRole('role');
      const extraRolesRaw = interaction.options.getString('extra_roles');
      const templateRaw = interaction.options.getString('message_template');
      const colorRaw = interaction.options.getString('color');

      const patch: Parameters<typeof ctx.db.updateRule>[1] = {};
      if (eventsRaw) patch.events = parseEventsInput(eventsRaw);
      if (repoMode) patch.repoMode = repoMode;
      if (reposRaw !== null) patch.repoList = parseCsvList(reposRaw);
      if (branchFilterRaw !== null) {
        patch.branchFilter =
          branchFilterRaw.trim().toLowerCase() === 'none' ? null : branchFilterRaw.trim();
      }
      if (includePrereleases !== null) patch.includePrereleases = includePrereleases;
      if (extraRolesRaw?.trim().toLowerCase() === 'none') {
        patch.roleIds = [];
      } else if (role || extraRolesRaw !== null) {
        patch.roleIds = parseRoleIds(role?.id ?? null, extraRolesRaw);
      }
      if (templateRaw !== null) {
        patch.messageTemplate =
          templateRaw.trim().toLowerCase() === 'none' ? null : templateRaw.trim();
      }
      if (colorRaw !== null) {
        patch.embedColor = colorRaw.trim().toLowerCase() === 'none' ? null : colorRaw.trim();
      }

      const updated = ctx.db.updateRule(existing.id, patch)!;
      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'RULE_EDITED',
        details: `Edited rule "${updated.name}" (${Object.keys(patch).join(', ') || 'no changes'})`
      });

      await interaction.editReply({ content: `Updated rule **${updated.name}**.` });
    }
  }
};
