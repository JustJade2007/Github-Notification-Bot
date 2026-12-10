import { REST, Routes } from 'discord.js';
import { ALL_COMMANDS } from '../commands/registry.js';
import { loadConfig } from '../config.js';
import { logger } from '../utils/logger.js';

export async function registerSlashCommands(
  discordToken: string,
  clientId: string
): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(discordToken);
  const body = ALL_COMMANDS.map((cmd) => cmd.data);

  logger.info(`Registering ${body.length} global slash commands...`);
  await rest.put(Routes.applicationCommands(clientId), { body });
  logger.info('Successfully registered global slash commands.');
}

// Run directly when invoked as a script: npm run register-commands
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('registerCommands.ts')) {
  const config = loadConfig();
  registerSlashCommands(config.discordToken, config.discordClientId).catch((error) => {
    logger.error('Failed to register slash commands:', error);
    process.exit(1);
  });
}
