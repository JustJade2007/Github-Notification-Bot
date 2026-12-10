import {
  ActionRowBuilder,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle
} from 'discord.js';
import { isBotAdmin, isStrictAdmin } from '../discord/permissions.js';
import { encryptSecret } from '../utils/crypto.js';
import type { SlashCommandModule } from './types.js';

export const GITHUB_TOKEN_MODAL_ID = 'config_github_token_modal';
const GITHUB_TOKEN_INPUT_ID = 'github_pat_input';

export const configCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('config')
    .setDescription('Configure polling, Bot Admin role, and GitHub authentication')
    .addSubcommand((sub) =>
      sub
        .setName('poll-interval')
        .setDescription('Set how often GitHub is polled for updates (60-3600 seconds)')
        .addIntegerOption((opt) =>
          opt
            .setName('seconds')
            .setDescription('Polling interval in seconds')
            .setRequired(true)
            .setMinValue(60)
            .setMaxValue(3600)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('admin-role')
        .setDescription('Set or clear the custom Bot Admin role (Administrator only)')
        .addRoleOption((opt) =>
          opt.setName('role').setDescription('Role to grant Bot Admin access (omit to clear)')
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('github-token')
        .setDescription('Securely set or clear a server-specific GitHub PAT (Administrator only)')
        .addBooleanOption((opt) =>
          opt.setName('clear').setDescription('Set true to remove the stored GitHub PAT')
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

    const guildConfig = ctx.db.ensureGuildConfig(
      interaction.guildId,
      ctx.config.pollIntervalSeconds
    );
    const member = interaction.member as GuildMember | null;
    const sub = interaction.options.getSubcommand();

    if (sub === 'poll-interval') {
      if (!isBotAdmin(member, guildConfig)) {
        await interaction.reply({
          content: 'You need Administrator, Manage Server, or the Bot Admin role to change poll interval.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const seconds = interaction.options.getInteger('seconds', true);
      ctx.db.setPollInterval(interaction.guildId, seconds);
      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'POLL_INTERVAL_UPDATED',
        details: `Set poll interval to ${seconds}s`
      });

      await interaction.reply({
        content: `Polling interval updated to **${seconds} seconds**.`,
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (!isStrictAdmin(member)) {
      await interaction.reply({
        content: 'Only a Discord **Administrator** can manage the Bot Admin role or GitHub token.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (sub === 'admin-role') {
      const role = interaction.options.getRole('role');
      ctx.db.setAdminRole(interaction.guildId, role?.id ?? null);
      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'ADMIN_ROLE_UPDATED',
        details: role ? `Set Bot Admin role to @${role.name} (${role.id})` : 'Cleared Bot Admin role'
      });

      await interaction.reply({
        content: role
          ? `Bot Admin role set to <@&${role.id}>.`
          : 'Cleared custom Bot Admin role.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (sub === 'github-token') {
      const clear = interaction.options.getBoolean('clear') ?? false;
      if (clear) {
        ctx.db.setGuildGithubToken(interaction.guildId, null);
        ctx.db.recordAuditLog({
          guildId: interaction.guildId,
          userId: interaction.user.id,
          userTag: interaction.user.tag,
          action: 'GITHUB_TOKEN_CLEARED',
          details: 'Cleared server GitHub Personal Access Token'
        });
        await interaction.reply({
          content: 'Cleared the stored GitHub token for this server.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const modal = new ModalBuilder()
        .setCustomId(GITHUB_TOKEN_MODAL_ID)
        .setTitle('Configure GitHub Personal Access Token');

      const tokenInput = new TextInputBuilder()
        .setCustomId(GITHUB_TOKEN_INPUT_ID)
        .setLabel('GitHub PAT (encrypted at rest, never shown)')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('ghp_... or github_pat_...')
        .setRequired(true);

      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(tokenInput));
      await interaction.showModal(modal);
    }
  },

  async handleModal(interaction, ctx) {
    if (!interaction.guildId || interaction.customId !== GITHUB_TOKEN_MODAL_ID) return;

    const member = interaction.member as GuildMember | null;
    if (!isStrictAdmin(member)) {
      await interaction.reply({
        content: 'Only a Discord Administrator can set the GitHub token.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const token = interaction.fields.getTextInputValue(GITHUB_TOKEN_INPUT_ID).trim();
    if (!token) {
      await interaction.reply({
        content: 'Token cannot be empty.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const encrypted = encryptSecret(token, ctx.config.encryptionKey);
    ctx.db.setGuildGithubToken(interaction.guildId, encrypted);
    ctx.db.recordAuditLog({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      userTag: interaction.user.tag,
      action: 'GITHUB_TOKEN_SET',
      details: 'Updated server GitHub Personal Access Token (value redacted)'
    });

    await interaction.reply({
      content:
        'GitHub token encrypted and saved securely. It will never be displayed in any command or log.',
      flags: MessageFlags.Ephemeral
    });
  }
};
