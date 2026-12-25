import { accountCommand } from './account.js';
import { configCommand } from './config.js';
import { devCommand } from './dev.js';
import {
  aboutCommand,
  changelogCommand,
  creditCommand,
  feedbackCommand,
  helpCommand,
  historyCommand,
  reportCommand,
  settingsCommand,
  statusCommand
} from './info.js';
import { ruleCommand } from './rule.js';
import { channelCommand, pollCommand, setupCommand } from './setup.js';
import { snoozeCommand } from './snooze.js';
import type { CommandHandler } from './types.js';

export const ALL_COMMAND_HANDLERS: CommandHandler[] = [
  setupCommand,
  channelCommand,
  pollCommand,
  accountCommand,
  ruleCommand,
  snoozeCommand,
  configCommand,
  devCommand,
  settingsCommand,
  historyCommand,
  statusCommand,
  aboutCommand,
  helpCommand,
  feedbackCommand,
  reportCommand,
  creditCommand,
  changelogCommand
];

export const COMMAND_MAP = new Map<string, CommandHandler>(
  ALL_COMMAND_HANDLERS.map((cmd) => [cmd.name, cmd])
);
