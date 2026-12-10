import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { COMMAND_DEFINITIONS } from '../commands/definitions.js';
import { registerGlobalCommands, updateBotAvatar } from '../discord/api.js';
import { logger } from '../utils/logger.js';

async function main(): Promise<void> {
  const discordToken = process.env.DISCORD_TOKEN?.trim();
  const clientId = process.env.DISCORD_CLIENT_ID?.trim();
  const syncAvatar = process.env.SYNC_BOT_AVATAR !== 'false';

  if (!discordToken || !clientId) {
    throw new Error('DISCORD_TOKEN and DISCORD_CLIENT_ID environment variables are required.');
  }

  logger.info(`Registering ${COMMAND_DEFINITIONS.length} global slash commands...`);
  await registerGlobalCommands(discordToken, clientId, COMMAND_DEFINITIONS);
  logger.info('Successfully registered global slash commands.');

  if (syncAvatar) {
    const iconPath = path.resolve(process.cwd(), 'assets', 'bot-icon.png');
    if (fs.existsSync(iconPath)) {
      const buf = fs.readFileSync(iconPath);
      const dataUri = `data:image/png;base64,${buf.toString('base64')}`;
      try {
        await updateBotAvatar(discordToken, dataUri);
        logger.info('Synced assets/bot-icon.png to Discord bot avatar.');
      } catch (error) {
        logger.warn('Could not sync bot avatar (may be rate-limited):', error);
      }
    }
  }
}

main().catch((error) => {
  logger.error('Failed to register commands:', error);
  process.exit(1);
});
