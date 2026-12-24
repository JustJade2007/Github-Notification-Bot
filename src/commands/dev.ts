import { ephemeralText, type CommandHandler } from './types.js';

export const devCommand: CommandHandler = {
  name: 'dev',
  async execute() {
    return ephemeralText(
      'Developer Mode (`/dev`) is currently available on the `BETA` branch. Run `/config branch BETA` to try it!'
    );
  }
};
