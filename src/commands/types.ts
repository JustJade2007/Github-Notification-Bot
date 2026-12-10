import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  Client,
  ModalSubmitInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody
} from 'discord.js';
import type { AppConfig } from '../config.js';
import type { BotDatabase } from '../db/database.js';
import type { GitHubClient } from '../github/client.js';
import type { GitHubPoller } from '../github/poller.js';

export interface CommandContext {
  client: Client;
  db: BotDatabase;
  github: GitHubClient;
  poller: GitHubPoller;
  config: AppConfig;
  startedAt: Date;
}

export interface SlashCommandModule {
  data: RESTPostAPIChatInputApplicationCommandsJSONBody;
  execute: (interaction: ChatInputCommandInteraction, ctx: CommandContext) => Promise<void>;
  autocomplete?: (interaction: AutocompleteInteraction, ctx: CommandContext) => Promise<void>;
  handleModal?: (interaction: ModalSubmitInteraction, ctx: CommandContext) => Promise<void>;
}
