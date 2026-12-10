import { isBotAdmin, isStrictAdmin } from '../discord/permissions.js';
import { InteractionResponseType } from '../discord/types.js';
import { getDefaultPollInterval, getEncryptionKey } from '../env.js';
import { encryptSecret } from '../utils/crypto.js';
import {
  ephemeralText,
  getActorIdentity,
  getBooleanOption,
  getIntegerOption,
  getStringOption,
  getSubcommandAndOptions,
  jsonResponse,
  type CommandHandler
} from './types.js';

export const GITHUB_TOKEN_MODAL_ID = 'config_github_token_modal';
const GITHUB_TOKEN_INPUT_ID = 'github_pat_input';

export const configCommand: CommandHandler = {
  name: 'config',
  async execute(interaction, ctx) {
    if (!interaction.guild_id) {
      return ephemeralText('This command can only be used inside a Discord server.');
    }

    const guildId = interaction.guild_id;
    const guildConfig = await ctx.db.ensureGuildConfig(guildId, getDefaultPollInterval(ctx.env));
    const { subcommand, options } = getSubcommandAndOptions(interaction);
    const actor = getActorIdentity(interaction);

    if (subcommand === 'poll-interval') {
      if (!isBotAdmin(interaction.member, guildConfig)) {
        return ephemeralText(
          'You need Administrator, Manage Server, or the Bot Admin role to change poll interval.'
        );
      }

      const seconds = getIntegerOption(options, 'seconds');
      if (!seconds) {
        return ephemeralText('Please provide a valid `seconds` value (120-3600).');
      }

      await ctx.db.setPollInterval(guildId, seconds);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'POLL_INTERVAL_UPDATED',
        details: `Set poll interval to ${seconds}s`
      });

      return ephemeralText(`Polling interval updated to **${seconds} seconds**.`);
    }

    if (!isStrictAdmin(interaction.member)) {
      return ephemeralText(
        'Only a Discord **Administrator** can manage the Bot Admin role or GitHub token.'
      );
    }

    if (subcommand === 'admin-role') {
      const roleId = getStringOption(options, 'role');
      await ctx.db.setAdminRole(guildId, roleId ?? null);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'ADMIN_ROLE_UPDATED',
        details: roleId ? `Set Bot Admin role to ${roleId}` : 'Cleared Bot Admin role'
      });

      return ephemeralText(
        roleId ? `Bot Admin role set to <@&${roleId}>.` : 'Cleared custom Bot Admin role.'
      );
    }

    if (subcommand === 'github-token') {
      const clear = getBooleanOption(options, 'clear') ?? false;
      if (clear) {
        await ctx.db.setGuildGithubToken(guildId, null);
        await ctx.db.recordAuditLog({
          guildId,
          userId: actor.userId,
          userTag: actor.userTag,
          action: 'GITHUB_TOKEN_CLEARED',
          details: 'Cleared server GitHub Personal Access Token'
        });
        return ephemeralText('Cleared the stored GitHub token for this server.');
      }

      return jsonResponse({
        type: InteractionResponseType.MODAL,
        data: {
          custom_id: GITHUB_TOKEN_MODAL_ID,
          title: 'Configure GitHub Personal Access Token',
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: GITHUB_TOKEN_INPUT_ID,
                  label: 'GitHub PAT (encrypted at rest, never shown)',
                  style: 1,
                  placeholder: 'ghp_... or github_pat_...',
                  required: true
                }
              ]
            }
          ]
        }
      });
    }

    return ephemeralText('Unknown config subcommand.');
  },

  async handleModal(interaction, ctx) {
    if (!interaction.guild_id || interaction.data?.custom_id !== GITHUB_TOKEN_MODAL_ID) {
      return ephemeralText('Invalid modal submission.');
    }

    if (!isStrictAdmin(interaction.member)) {
      return ephemeralText('Only a Discord Administrator can set the GitHub token.');
    }

    const tokenValue = interaction.data?.components
      ?.flatMap((row) => row.components)
      .find((c) => c.custom_id === GITHUB_TOKEN_INPUT_ID)
      ?.value?.trim();

    if (!tokenValue) {
      return ephemeralText('Token cannot be empty.');
    }

    const encryptionKey = await getEncryptionKey(ctx.env);
    const encrypted = await encryptSecret(tokenValue, encryptionKey);
    await ctx.db.setGuildGithubToken(interaction.guild_id, encrypted);

    const actor = getActorIdentity(interaction);
    await ctx.db.recordAuditLog({
      guildId: interaction.guild_id,
      userId: actor.userId,
      userTag: actor.userTag,
      action: 'GITHUB_TOKEN_SET',
      details: 'Updated server GitHub Personal Access Token (value redacted)'
    });

    return ephemeralText(
      'GitHub token encrypted and saved securely. It will never be displayed in any command or log.'
    );
  }
};
