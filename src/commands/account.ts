import { EmbedBuilder, GuildMember, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { isBotAdmin } from '../discord/permissions.js';
import { decryptSecret } from '../utils/crypto.js';
import type { SlashCommandModule } from './types.js';

export const accountCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('account')
    .setDescription('Manage tracked GitHub accounts for this server')
    .addSubcommand((sub) =>
      sub
        .setName('add')
        .setDescription('Add a GitHub user or organization to track')
        .addStringOption((opt) =>
          opt.setName('login').setDescription('GitHub username or org name').setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('remove')
        .setDescription('Stop tracking a GitHub account and delete its rules')
        .addStringOption((opt) =>
          opt
            .setName('login')
            .setDescription('GitHub username or org name')
            .setRequired(true)
            .setAutocomplete(true)
        )
    )
    .addSubcommand((sub) =>
      sub.setName('list').setDescription('List all tracked GitHub accounts in this server')
    )
    .toJSON(),

  async autocomplete(interaction, ctx) {
    if (!interaction.guildId) return;
    const focused = interaction.options.getFocused().toLowerCase();
    const accounts = ctx.db.listTrackedAccounts(interaction.guildId);
    const choices = accounts
      .filter((a) => a.githubLogin.toLowerCase().includes(focused))
      .slice(0, 25)
      .map((a) => ({ name: `${a.githubLogin} (${a.accountType})`, value: a.githubLogin }));
    await interaction.respond(choices);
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
      const accounts = ctx.db.listTrackedAccounts(interaction.guildId);
      if (accounts.length === 0) {
        await interaction.reply({
          content: 'No GitHub accounts are tracked yet. An admin can add one with `/account add`.',
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Tracked GitHub Accounts')
        .setDescription(
          accounts
            .map(
              (a) =>
                `• **${a.githubLogin}** (${a.accountType}) — ${a.baselineInitialized ? 'Synced' : 'Pending initial sync'}`
            )
            .join('\n')
        );

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    const member = interaction.member as GuildMember | null;
    if (!isBotAdmin(member, guildConfig)) {
      await interaction.reply({
        content: 'You need Administrator, Manage Server, or the Bot Admin role to manage accounts.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const login = interaction.options.getString('login', true).trim();

    if (sub === 'add') {
      const existing = ctx.db.getTrackedAccountByLogin(interaction.guildId, login);
      if (existing) {
        await interaction.editReply({
          content: `GitHub account \`${existing.githubLogin}\` is already being tracked.`
        });
        return;
      }

      const token = guildConfig.githubTokenEnc
        ? decryptSecret(guildConfig.githubTokenEnc, ctx.config.encryptionKey)
        : ctx.config.githubToken;

      const validated = await ctx.github.validateAccount(login, token);
      ctx.db.addTrackedAccount(interaction.guildId, validated.login, validated.accountType);

      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'ACCOUNT_ADDED',
        details: `Added GitHub ${validated.accountType} "${validated.login}"`
      });

      await interaction.editReply({
        content: `Added GitHub ${validated.accountType} **${validated.login}**. Next: create a notification rule with \`/rule create\`.`
      });
      return;
    }

    if (sub === 'remove') {
      const removed = ctx.db.removeTrackedAccount(interaction.guildId, login);
      if (!removed) {
        await interaction.editReply({
          content: `GitHub account \`${login}\` is not currently tracked.`
        });
        return;
      }

      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'ACCOUNT_REMOVED',
        details: `Removed GitHub account "${login}" and its associated rules`
      });

      await interaction.editReply({
        content: `Removed GitHub account **${login}** and its associated rules.`
      });
    }
  }
};
