import { editInteractionResponse } from '../discord/api.js';
import { isBotAdmin } from '../discord/permissions.js';
import { getDefaultPollInterval, getEncryptionKey, getMaxAccountsPerGuild } from '../env.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import {
  autocompleteResult,
  deferredEphemeral,
  ephemeralEmbed,
  ephemeralText,
  getActorIdentity,
  getFocusedOption,
  getStringOption,
  getSubcommandAndOptions,
  type CommandHandler
} from './types.js';

export const accountCommand: CommandHandler = {
  name: 'account',
  async autocomplete(interaction, ctx) {
    if (!interaction.guild_id) return autocompleteResult([]);
    const { options } = getSubcommandAndOptions(interaction);
    const focused = getFocusedOption(options);
    const query = (focused?.value ?? '').toLowerCase();

    const accounts = await ctx.db.listTrackedAccounts(interaction.guild_id);
    const choices = accounts
      .filter((a) => a.githubLogin.toLowerCase().includes(query))
      .slice(0, 25)
      .map((a) => ({ name: `${a.githubLogin} (${a.accountType})`, value: a.githubLogin }));
    return autocompleteResult(choices);
  },

  async execute(interaction, ctx) {
    if (!interaction.guild_id) {
      return ephemeralText('This command can only be used inside a Discord server.');
    }

    const guildId = interaction.guild_id;
    const guildConfig = await ctx.db.ensureGuildConfig(guildId, getDefaultPollInterval(ctx.env));
    const { subcommand, options } = getSubcommandAndOptions(interaction);

    if (subcommand === 'list') {
      const accounts = await ctx.db.listTrackedAccounts(guildId);
      if (accounts.length === 0) {
        return ephemeralText(
          'No GitHub accounts are tracked yet. An admin can add one with `/account add`.'
        );
      }

      return ephemeralEmbed({
        color: 0x5865f2,
        title: 'Tracked GitHub Accounts',
        description: accounts
          .map(
            (a) =>
              `• **${a.githubLogin}** (${a.accountType}) — ${a.baselineInitialized ? 'Synced' : 'Pending initial sync'}`
          )
          .join('\n')
      });
    }

    if (!isBotAdmin(interaction.member, guildConfig)) {
      return ephemeralText(
        'You need Administrator, Manage Server, or the Bot Admin role to manage accounts.'
      );
    }

    const login = getStringOption(options, 'login')?.trim();
    if (!login) {
      return ephemeralText('Please provide a GitHub `login`.');
    }

    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          if (subcommand === 'add') {
            const existing = await ctx.db.getTrackedAccountByLogin(guildId, login);
            if (existing) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `GitHub account \`${existing.githubLogin}\` is already being tracked.`
              });
              return;
            }

            const maxAccounts = getMaxAccountsPerGuild(ctx.env);
            const currentAccounts = await ctx.db.listTrackedAccounts(guildId);
            if (currentAccounts.length >= maxAccounts) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `This server has reached the maximum of **${maxAccounts}** tracked GitHub accounts. Remove one with \`/account remove\` first.`
              });
              return;
            }

            const encryptionKey = await getEncryptionKey(ctx.env);
            const token = guildConfig.githubTokenEnc
              ? await decryptSecret(guildConfig.githubTokenEnc, encryptionKey)
              : ctx.env.GITHUB_TOKEN?.trim() || undefined;

            const validated = await ctx.github.validateAccount(login, token);
            await ctx.db.addTrackedAccount(guildId, validated.login, validated.accountType);

            const actor = getActorIdentity(interaction);
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'ACCOUNT_ADDED',
              details: `Added GitHub ${validated.accountType} "${validated.login}"`
            });

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Added GitHub ${validated.accountType} **${validated.login}**. Next: create a notification rule with \`/rule create\`.`
            });
            return;
          }

          if (subcommand === 'remove') {
            const removed = await ctx.db.removeTrackedAccount(guildId, login);
            if (!removed) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `GitHub account \`${login}\` is not currently tracked.`
              });
              return;
            }

            const actor = getActorIdentity(interaction);
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'ACCOUNT_REMOVED',
              details: `Removed GitHub account "${login}" and its associated rules`
            });

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Removed GitHub account **${login}** and its associated rules.`
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unexpected error.';
          logger.error('Account command failed:', error);
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          });
        }
      })()
    );

    return deferredEphemeral();
  }
};
