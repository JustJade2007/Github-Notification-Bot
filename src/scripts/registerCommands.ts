import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { COMMAND_DEFINITIONS } from '../commands/definitions.js';
import {
  fetchCurrentApplication,
  registerGlobalCommands,
  updateApplicationProfile,
  updateBotUserProfile
} from '../discord/api.js';
import { BOT_VERSION, buildApplicationProfilePayload } from '../discord/profile.js';
import { logger } from '../utils/logger.js';

function readPngDataUri(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const buf = fs.readFileSync(filePath);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

async function fetchDeployStats(): Promise<{
  configuredServers: number;
  trackedAccounts: number;
  trackedRepos: number;
  activeRules: number;
  notificationsSent: number;
}> {
  const statsUrl = process.env.WORKER_STATS_URL?.trim();
  if (statsUrl) {
    try {
      const res = await fetch(statsUrl);
      if (res.ok) {
        const data = (await res.json()) as Partial<{
          configuredServers: number;
          trackedAccounts: number;
          trackedRepos: number;
          activeRules: number;
          notificationsSent: number;
        }>;
        return {
          configuredServers: data.configuredServers ?? 0,
          trackedAccounts: data.trackedAccounts ?? 0,
          trackedRepos: data.trackedRepos ?? 0,
          activeRules: data.activeRules ?? 0,
          notificationsSent: data.notificationsSent ?? 0
        };
      }
    } catch (error) {
      logger.warn('Could not fetch WORKER_STATS_URL during deploy:', error);
    }
  }
  return {
    configuredServers: 0,
    trackedAccounts: 0,
    trackedRepos: 0,
    activeRules: 0,
    notificationsSent: 0
  };
}

async function main(): Promise<void> {
  const discordToken = process.env.DISCORD_TOKEN?.trim();
  const clientId = process.env.DISCORD_CLIENT_ID?.trim();
  const syncAvatar = process.env.SYNC_BOT_AVATAR !== 'false';
  const syncProfile = process.env.SYNC_BOT_PROFILE !== 'false';

  if (!discordToken || !clientId) {
    throw new Error('DISCORD_TOKEN and DISCORD_CLIENT_ID environment variables are required.');
  }

  logger.info(`Registering ${COMMAND_DEFINITIONS.length} global slash commands...`);
  await registerGlobalCommands(discordToken, clientId, COMMAND_DEFINITIONS);
  logger.info('Successfully registered global slash commands.');

  const assetsDir = path.resolve(process.cwd(), 'assets');
  const iconDataUri = readPngDataUri(path.join(assetsDir, 'bot-icon.png'));
  const bannerDataUri = readPngDataUri(path.join(assetsDir, 'bot-banner.png'));
  const coverDataUri = readPngDataUri(path.join(assetsDir, 'app-cover.png'));

  if (syncAvatar && (iconDataUri || bannerDataUri)) {
    try {
      await updateBotUserProfile(discordToken, {
        ...(iconDataUri ? { avatar: iconDataUri } : {}),
        ...(bannerDataUri ? { banner: bannerDataUri } : {})
      });
      logger.info('Synced bot avatar and profile banner.');
    } catch (error) {
      logger.warn('Combined user profile update failed; retrying individually:', error);
      if (iconDataUri) {
        try {
          await updateBotUserProfile(discordToken, { avatar: iconDataUri });
          logger.info('Synced assets/bot-icon.png to Discord bot avatar.');
        } catch (avatarErr) {
          logger.warn('Could not sync bot avatar (may be rate-limited):', avatarErr);
        }
      }
      if (bannerDataUri) {
        try {
          await updateBotUserProfile(discordToken, { banner: bannerDataUri });
          logger.info('Synced assets/bot-banner.png to Discord bot banner.');
        } catch (bannerErr) {
          logger.warn('Could not sync bot banner (may be rate-limited):', bannerErr);
        }
      }
    }
  }

  if (syncProfile) {
    const [app, workerStats] = await Promise.all([
      fetchCurrentApplication(discordToken),
      fetchDeployStats()
    ]);

    const activeServers = Math.max(app?.approximate_guild_count ?? 0, workerStats.configuredServers);
    const fullPayload = buildApplicationProfilePayload({
      stats: {
        version: BOT_VERSION,
        activeServers,
        trackedAccounts: workerStats.trackedAccounts,
        trackedRepos: workerStats.trackedRepos,
        activeRules: workerStats.activeRules,
        notificationsSent: workerStats.notificationsSent
      },
      iconDataUri,
      coverImageDataUri: coverDataUri
    });

    try {
      await updateApplicationProfile(discordToken, fullPayload);
      logger.info(`Synced full Discord application profile (v${BOT_VERSION}).`);
    } catch (error) {
      logger.warn('Full application profile sync failed; retrying core metadata fields:', error);
      try {
        await updateApplicationProfile(discordToken, {
          description: fullPayload.description,
          tags: fullPayload.tags,
          terms_of_service_url: fullPayload.terms_of_service_url,
          privacy_policy_url: fullPayload.privacy_policy_url
        });
        logger.info('Synced core Discord application profile metadata.');
      } catch (coreErr) {
        logger.warn('Could not sync Discord application profile:', coreErr);
      }
    }
  }
}

main().catch((error) => {
  logger.error('Failed to register commands:', error);
  process.exit(1);
});
