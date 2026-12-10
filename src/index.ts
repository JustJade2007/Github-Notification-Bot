import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { GITHUB_TOKEN_MODAL_ID, configCommand } from './commands/config.js';
import { COMMAND_MAP } from './commands/registry.js';
import type { CommandContext } from './commands/types.js';
import { loadConfig } from './config.js';
import { BotDatabase } from './db/database.js';
import { syncBotAvatar } from './discord/avatar.js';
import { GitHubClient } from './github/client.js';
import { GitHubPoller } from './github/poller.js';
import { registerSlashCommands } from './scripts/registerCommands.js';
import { logger } from './utils/logger.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = new BotDatabase(config.databasePath);
  const github = new GitHubClient();
  const startedAt = new Date();

  const client = new Client({
    intents: [GatewayIntentBits.Guilds]
  });

  const poller = new GitHubPoller(client, db, github, config);
  const ctx: CommandContext = { client, db, github, poller, config, startedAt };

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info(`Logged in as ${readyClient.user.tag} (v0.1.0)`);

    try {
      await registerSlashCommands(config.discordToken, config.discordClientId);
    } catch (error) {
      logger.error('Failed to register slash commands on startup:', error);
    }

    if (config.syncBotAvatar) {
      await syncBotAvatar(readyClient, db);
    }

    poller.start();
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isAutocomplete()) {
        const cmd = COMMAND_MAP.get(interaction.commandName);
        if (cmd?.autocomplete) {
          await cmd.autocomplete(interaction, ctx);
        }
        return;
      }

      if (interaction.isModalSubmit()) {
        if (interaction.customId === GITHUB_TOKEN_MODAL_ID && configCommand.handleModal) {
          await configCommand.handleModal(interaction, ctx);
        }
        return;
      }

      if (interaction.isChatInputCommand()) {
        const cmd = COMMAND_MAP.get(interaction.commandName);
        if (!cmd) return;
        await cmd.execute(interaction, ctx);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'An unexpected error occurred.';
      logger.error(`Interaction error (${interaction.id}):`, error);

      if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: `Error: ${message}` }).catch(() => undefined);
        } else {
          await interaction
            .reply({ content: `Error: ${message}`, flags: MessageFlags.Ephemeral })
            .catch(() => undefined);
        }
      }
    }
  });

  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    poller.stop();
    client.destroy();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await client.login(config.discordToken);
}

main().catch((error) => {
  logger.error('Fatal startup error:', error);
  process.exit(1);
});
