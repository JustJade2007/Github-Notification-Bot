import { DevDatabase } from '../db/devDatabase.js';
import { verifyUserCanChatInChannel } from '../discord/api.js';
import { isBotAdmin } from '../discord/permissions.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeDeveloperPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import { getDefaultPollInterval, getEncryptionKey } from '../env.js';
import { fetchAuthenticatedUser } from '../github/devClient.js';
import { decryptSecret } from '../utils/crypto.js';
import {
  buildDevDashboard,
  buildDevReminderPanel,
  buildDevSettingsPanel,
  buildDevSetupPanel,
  buildDevSetupWizard,
  buildDevTodoPanel,
  type DevDashboardTab
} from './devUi.js';
import {
  ephemeralMessage,
  ephemeralText,
  getActorIdentity,
  getStringOption,
  getSubcommandAndOptions,
  type CommandHandler
} from './types.js';

export const devCommand: CommandHandler = {
  name: 'dev',
  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const guildId = scope.isDm ? null : scope.scopeId;
    const guildConfig = await ctx.db.ensureGuildConfig(
      scope.scopeId,
      scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );

    if (!hasScopeDeveloperPermission(interaction, guildConfig)) {
      return ephemeralText(
        'You do not have permission to use Developer Mode in this server. Ask an Administrator to set a Developer Role with `/config dev-role`.'
      );
    }

    const { subcommand, options } = getSubcommandAndOptions(interaction);
    const devDb = new DevDatabase(ctx.db.rawDb);
    const actor = getActorIdentity(interaction);
    const isAdmin = scope.isDm ? true : isBotAdmin(interaction.member, guildConfig);

    if (subcommand === 'setup') {
      let profile = await devDb.upsertProfile(actor.userId, { enabled: true });
      let notice = 'Developer Mode is enabled!';

      if (!profile.githubTokenEnc && scope.isDm && guildConfig.githubTokenEnc) {
        try {
          const encryptionKey = await getEncryptionKey(ctx.env);
          const pat = await decryptSecret(guildConfig.githubTokenEnc, encryptionKey);
          const ghUser = await fetchAuthenticatedUser(pat);
          profile = await devDb.upsertProfile(actor.userId, {
            enabled: true,
            githubTokenEnc: guildConfig.githubTokenEnc,
            githubLogin: ghUser.login
          });
          notice = `Developer Mode enabled and linked to \`${ghUser.login}\` using your DM PAT.`;
        } catch {
          // Allow user to set a fresh PAT in the setup UI
        }
      }

      const channelId = getStringOption(options, 'channel');
      let serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;

      if (channelId && guildId) {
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
        serverSettings = await devDb.upsertServerSettings(guildId, actor.userId, {
          enabled: true,
          defaultChannelId: channelId
        });
        notice = `Developer Mode enabled! Notifications will go to <#${channelId}> and ping you automatically.`;
      }

      const dmCfg = scope.isDm ? guildConfig : await ctx.db.getGuildConfig(`dm:${actor.userId}`);
      const hasImportableDmPat = Boolean(dmCfg?.githubTokenEnc && !profile.githubTokenEnc);
      if (!profile.setupCompleted) {
        return ephemeralMessage(
          buildDevSetupWizard({
            step: 1,
            profile,
            guildConfig,
            serverSettings,
            isDm: scope.isDm,
            hasImportableDmPat,
            notice
          })
        );
      }
      return ephemeralMessage(
        buildDevSetupPanel({
          profile,
          guildConfig,
          serverSettings,
          isDm: scope.isDm,
          hasImportableDmPat,
          notice
        })
      );
    }

    const profile = await devDb.ensureProfile(actor.userId, true);

    if (subcommand === 'dashboard') {
      const tab = (getStringOption(options, 'tab') as DevDashboardTab | null) ?? 'tasks';
      return ephemeralMessage(
        await buildDevDashboard({ ctx, devDb, profile, guildId, tab })
      );
    }

    if (subcommand === 'todo') {
      return ephemeralMessage(
        await buildDevTodoPanel({ devDb, userId: actor.userId, guildId })
      );
    }

    if (subcommand === 'reminder') {
      return ephemeralMessage(
        await buildDevReminderPanel({
          devDb,
          userId: actor.userId,
          guildId,
          timezone: profile.timezone
        })
      );
    }

    if (subcommand === 'settings') {
      const serverSettings = guildId ? await devDb.getServerSettings(guildId, actor.userId) : null;
      return ephemeralMessage(
        await buildDevSettingsPanel({ devDb, profile, guildId, serverSettings, isAdmin })
      );
    }

    return ephemeralText('Unknown `/dev` subcommand.');
  }
};
