import { accountCommand } from './account.js';
import { configCommand } from './config.js';
import { helpCommand, historyCommand, settingsCommand, statusCommand } from './info.js';
import { ruleCommand } from './rule.js';
import { channelCommand, setupCommand } from './setup.js';
import type { SlashCommandModule } from './types.js';

export const ALL_COMMANDS: SlashCommandModule[] = [
  setupCommand,
  channelCommand,
  accountCommand,
  ruleCommand,
  configCommand,
  settingsCommand,
  historyCommand,
  statusCommand,
  helpCommand
];

export const COMMAND_MAP = new Map<string, SlashCommandModule>(
  ALL_COMMANDS.map((cmd) => [cmd.data.name, cmd])
);
