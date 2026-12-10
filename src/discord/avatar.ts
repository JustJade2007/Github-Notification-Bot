import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Client } from 'discord.js';
import type { BotDatabase } from '../db/database.js';
import { logger } from '../utils/logger.js';

const ICON_PATH = path.resolve(process.cwd(), 'assets', 'bot-icon.png');
const META_KEY = 'avatar_sha256';

/**
 * Syncs assets/bot-icon.png to the Discord bot's profile picture when its hash changes.
 */
export async function syncBotAvatar(client: Client, db: BotDatabase): Promise<void> {
  if (!client.user) return;
  if (!fs.existsSync(ICON_PATH)) {
    logger.warn('assets/bot-icon.png not found; skipping bot avatar sync.');
    return;
  }

  try {
    const buffer = fs.readFileSync(ICON_PATH);
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    const previousHash = db.getMeta(META_KEY);

    if (previousHash === hash) {
      logger.debug('Bot avatar is already up to date.');
      return;
    }

    await client.user.setAvatar(buffer);
    db.setMeta(META_KEY, hash);
    logger.info('Updated Discord bot profile picture from assets/bot-icon.png.');
  } catch (error) {
    logger.warn('Failed to sync bot avatar (may be rate-limited by Discord):', error);
  }
}
