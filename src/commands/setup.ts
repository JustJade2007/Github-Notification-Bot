import { DevDatabase } from '../db/devDatabase.js';
import {
  DiscordDmError,
  createDmChannel,
  editInteractionResponse,
  ensureChannelWebhook,
  sendDirectMessage,
  sendWebhookNotification
} from '../discord/api.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeAdminPermission,
  hasScopeDeveloperPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import { getDefaultPollInterval, getEncryptionKey, getMaxAccountsPerGuild } from '../env.js';
import { GitHubPoller } from '../github/poller.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import {
  deferredEphemeral,
  ephemeralMessage,
  ephemeralText,
  getActorIdentity,
  getIntegerOption,
  getStringOption,
  getSubcommandAndOptions,
  type CommandHandler
} from './types.js';
import { buildSetupPanel, resolveSetupPanelOptions } from './ui.js';

function resolveChannelId(
  pickedChannelId: string | null,
  rawChannelId: string | null
): string | null {
  if (pickedChannelId) return pickedChannelId;
  if (rawChannelId && /^\d{17,22}$/.test(rawChannelId.trim())) {
    return rawChannelId.trim();
  }
  return null;
}

export const setupCommand: CommandHandler = {
  name: 'setup',
  async execute(interaction, ctx) {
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
        'You need Administrator, Manage Server, or the Bot Admin role to run `/setup`.'
      );
    }

    const { options } = getSubcommandAndOptions(interaction);
    const picked = getStringOption(options, 'channel');
    const rawId = getStringOption(options, 'channel_id');
    const channelId = resolveChannelId(picked, rawId);
    const githubLogin = getStringOption(options, 'github_account')?.trim();
    const pollInterval = getIntegerOption(options, 'poll_interval');

    if (!channelId && !githubLogin && !pollInterval) {
      const accounts = await ctx.db.listTrackedAccounts(guildId);
      const actor = getActorIdentity(interaction);
      const panelOpts = await resolveSetupPanelOptions(ctx, guildId, actor.userId);
      return ephemeralMessage(buildSetupPanel(guildConfig, accounts, undefined, panelOpts));
    }

    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          const encryptionKey = await getEncryptionKey(ctx.env);
          const summaryLines: string[] = [];

          if (channelId) {
            if (scope.isDm) {
              summaryLines.push(
                '• Delivery is automatically set to **Direct Messages** (server channels are ignored in DMs).'
              );
            } else {
              const ensured = await ensureChannelWebhook(
                ctx.env.DISCORD_TOKEN,
                ctx.env.DISCORD_CLIENT_ID,
                guildId,
                channelId,
                encryptionKey,
                guildConfig.defaultWebhookId,
                guildConfig.defaultWebhookTokenEnc
              );
              await ctx.db.setDefaultChannelWebhook(
                guildId,
                channelId,
                ensured.webhookId,
                ensured.webhookTokenEnc
              );
              summaryLines.push(
                `• Default channel set to <#${channelId}> (webhook auto-configured).`
              );
            }
          }

          if (pollInterval) {
            if (scope.isDm) {
              summaryLines.push(
                '• Poll interval for personal DMs is fixed at **10 minutes (600s)**.'
              );
            } else {
              await ctx.db.setPollInterval(guildId, pollInterval);
              summaryLines.push(`• Poll interval set to **${pollInterval}s**.`);
            }
          }

          if (githubLogin) {
            const existing = await ctx.db.getTrackedAccountByLogin(guildId, githubLogin);
            if (existing) {
              summaryLines.push(
                `• GitHub account \`${existing.githubLogin}\` is already tracked.`
              );
            } else {
              const maxAccounts = getMaxAccountsPerGuild(ctx.env);
              const currentAccounts = await ctx.db.listTrackedAccounts(guildId);
              if (currentAccounts.length >= maxAccounts) {
                summaryLines.push(
                  `• Skipped adding \`${githubLogin}\`: reached the maximum of **${maxAccounts}** tracked accounts.`
                );
              } else {
                const token = guildConfig.githubTokenEnc
                  ? await decryptSecret(guildConfig.githubTokenEnc, encryptionKey)
                  : scope.isDm
                    ? undefined
                    : ctx.env.GITHUB_TOKEN?.trim() || undefined;
                const validated = await ctx.github.validateAccount(githubLogin, token);
                await ctx.db.addTrackedAccount(guildId, validated.login, validated.accountType);
                const patNote =
                  scope.isDm && !guildConfig.githubTokenEnc
                    ? ' (set your personal GitHub PAT in `/setup` before polling begins)'
                    : ' (baseline will sync silently on next poll)';
                summaryLines.push(
                  `• Added GitHub ${validated.accountType} \`${validated.login}\`${patNote}.`
                );
              }
            }
          }

          const actor = getActorIdentity(interaction);
          await ctx.db.recordAuditLog({
            guildId,
            userId: actor.userId,
            userTag: actor.userTag,
            action: 'SETUP_UPDATED',
            details: summaryLines.join(' ')
          });

          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `**Setup Updated**\n${summaryLines.join('\n')}\n\nNext: use \`/rule create\` to choose which events and repos to send.`
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unexpected error during setup.';
          logger.error('Setup command failed:', error);
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          });
        }
      })()
    );

    return deferredEphemeral();
  }
};

export const channelCommand: CommandHandler = {
  name: 'channel',
  async execute(interaction, ctx) {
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
        'You need Administrator, Manage Server, or the Bot Admin role to manage channels.'
      );
    }

    const { subcommand, options } = getSubcommandAndOptions(interaction);

    if (scope.isDm && subcommand === 'set') {
      return ephemeralText(
        'Personal DM notifications always deliver directly to this DM — no channel or webhook is needed.'
      );
    }

    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          if (scope.isDm && subcommand === 'test') {
            let dmChannelId = guildConfig.defaultChannelId;
            if (!dmChannelId) {
              dmChannelId = await createDmChannel(ctx.env.DISCORD_TOKEN, scope.userId);
              await ctx.db.setDefaultDmChannel(guildId, dmChannelId);
            }
            try {
              await sendDirectMessage(ctx.env.DISCORD_TOKEN, dmChannelId, {
                embeds: [
                  {
                    color: 0x5865f2,
                    title: 'DM Notification Test Successful',
                    description:
                      'GitHub Notification Bot is connected and ready to deliver updates to your DMs.',
                    timestamp: new Date().toISOString()
                  }
                ]
              });
            } catch (err) {
              if (err instanceof DiscordDmError && err.status === 403) {
                await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                  content:
                    'Could not send a DM (Discord returned 403). Please enable Direct Messages from server members in your Discord privacy settings.'
                });
                return;
              }
              throw err;
            }
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: 'Test notification sent to your DMs.'
            });
            return;
          }

          const encryptionKey = await getEncryptionKey(ctx.env);

          if (subcommand === 'set') {
            const picked = getStringOption(options, 'channel');
            const rawId = getStringOption(options, 'channel_id');
            const channelId = resolveChannelId(picked, rawId);

            if (!channelId) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: 'Please provide a valid `channel` or numeric `channel_id`.'
              });
              return;
            }

            const ensured = await ensureChannelWebhook(
              ctx.env.DISCORD_TOKEN,
              ctx.env.DISCORD_CLIENT_ID,
              guildId,
              channelId,
              encryptionKey,
              guildConfig.defaultWebhookId,
              guildConfig.defaultWebhookTokenEnc
            );
            await ctx.db.setDefaultChannelWebhook(
              guildId,
              channelId,
              ensured.webhookId,
              ensured.webhookTokenEnc
            );

            const actor = getActorIdentity(interaction);
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'CHANNEL_SET',
              details: `Set default notification channel to <#${channelId}>`
            });

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Default notification channel set to <#${channelId}>. Webhook is ready.`
            });
            return;
          }

          if (subcommand === 'test') {
            if (!guildConfig.defaultChannelId) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: 'No default channel is configured yet. Run `/channel set` first.'
              });
              return;
            }

            const ensured = await ensureChannelWebhook(
              ctx.env.DISCORD_TOKEN,
              ctx.env.DISCORD_CLIENT_ID,
              guildId,
              guildConfig.defaultChannelId,
              encryptionKey,
              guildConfig.defaultWebhookId,
              guildConfig.defaultWebhookTokenEnc
            );

            if (
              ensured.webhookId !== guildConfig.defaultWebhookId ||
              ensured.webhookTokenEnc !== guildConfig.defaultWebhookTokenEnc
            ) {
              await ctx.db.setDefaultChannelWebhook(
                guildId,
                guildConfig.defaultChannelId,
                ensured.webhookId,
                ensured.webhookTokenEnc
              );
            }

            const token = await decryptSecret(ensured.webhookTokenEnc, encryptionKey);
            await sendWebhookNotification(ensured.webhookId, token, {
              embeds: [
                {
                  color: 0x5865f2,
                  title: 'Webhook Test Successful',
                  description:
                    'GitHub Notification Bot is connected and ready to deliver embeds here.',
                  timestamp: new Date().toISOString()
                }
              ]
            });

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Test notification sent to <#${guildConfig.defaultChannelId}>.`
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unexpected error.';
          logger.error('Channel command failed:', error);
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          });
        }
      })()
    );

    return deferredEphemeral();
  }
};

const MANUAL_POLL_COOLDOWN_MS = 3 * 60 * 1000;
const POLL_COOLDOWN_BYPASS_USER_IDS = new Set(['693889331009552395']);

export const pollCommand: CommandHandler = {
  name: 'poll',
  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const guildId = scope.scopeId;
    const guildConfig = await ctx.db.ensureGuildConfig(
      guildId,
      scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );
    const isAdmin = hasScopeAdminPermission(interaction, guildConfig);
    const isDev = hasScopeDeveloperPermission(interaction, guildConfig);
    if (!isAdmin && !isDev) {
      return ephemeralText(
        'You need Administrator, Manage Server, the Bot Admin role, or the Developer role to trigger a poll.'
      );
    }

    if (scope.isDm && !guildConfig.githubTokenEnc) {
      const devProfile = await new DevDatabase(ctx.db.rawDb).getProfile(scope.userId);
      if (!devProfile?.enabled || !devProfile.githubTokenEnc) {
        return ephemeralText(
          'Personal DM polling requires your own GitHub Personal Access Token. Set one via `/setup` or `/config github-token` first.'
        );
      }
    }

    const actor = getActorIdentity(interaction);
    const bypassCooldown = POLL_COOLDOWN_BYPASS_USER_IDS.has(actor.userId);
    const cooldownKey = isAdmin ? `manual_poll_at:${guildId}` : `manual_dev_poll_at:${actor.userId}`;
    const lastManualRaw = await ctx.db.getMeta(cooldownKey);
    const lastManualMs = lastManualRaw ? Date.parse(lastManualRaw) : Number.NaN;
    const nowMs = Date.now();
    if (!bypassCooldown && !Number.isNaN(lastManualMs) && nowMs - lastManualMs < MANUAL_POLL_COOLDOWN_MS) {
      const remainingSec = Math.ceil((MANUAL_POLL_COOLDOWN_MS - (nowMs - lastManualMs)) / 1000);
      return ephemeralText(
        `Please wait **${remainingSec}s** before running \`/poll\` again.`
      );
    }

    if (!bypassCooldown) {
      await ctx.db.setMeta(cooldownKey, new Date(nowMs).toISOString());
    }

    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          const poller = new GitHubPoller(ctx.db, ctx.github, ctx.env);
          const summary = await poller.runPollCycle({
            force: true,
            guildId: isAdmin ? guildId : '__dev_only__',
            userId: actor.userId
          });
          const rate = ctx.github.getRateLimitStatus();
          const status = summary.errors.length === 0 ? 'OK' : summary.errors[0]!.slice(0, 100);
          const lines = [
            `Poll complete (**${status}**): checked **${summary.accountsPolled}** account(s) for this server, sent **${summary.notificationsSent}** notification(s).`,
            `GitHub Rate Limit: **${rate.remaining} / ${rate.limit}**`
          ];
          if (summary.details.length > 0) {
            lines.push(`Details: ${summary.details.join(' | ')}`);
          }
          if (summary.errors.length > 0) {
            lines.push(`Errors: ${summary.errors.slice(0, 3).join(' | ')}`);
          }
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: lines.join('\n').slice(0, 1900)
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unexpected error.';
          logger.error('Manual poll command failed:', error);
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          });
        }
      })()
    );

    return deferredEphemeral();
  }
};
