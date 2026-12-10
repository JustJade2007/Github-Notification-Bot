import 'dotenv/config';
import crypto from 'node:crypto';
import { z } from 'zod';
import { deriveEncryptionKey } from './utils/crypto.js';
import { logger, setLogLevel, type LogLevel } from './utils/logger.js';

const envSchema = z.object({
  DISCORD_TOKEN: z.string().min(1, 'DISCORD_TOKEN is required'),
  DISCORD_CLIENT_ID: z.string().min(1, 'DISCORD_CLIENT_ID is required'),
  ENCRYPTION_KEY: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(60).max(3600).default(120),
  DATABASE_PATH: z.string().min(1).default('./data/bot.sqlite'),
  SYNC_BOT_AVATAR: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info')
});

export interface AppConfig {
  discordToken: string;
  discordClientId: string;
  encryptionKey: Buffer;
  githubToken?: string;
  pollIntervalSeconds: number;
  databasePath: string;
  syncBotAvatar: boolean;
  logLevel: LogLevel;
}

export function loadConfig(): AppConfig {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }

  const data = parsed.data;
  setLogLevel(data.LOG_LEVEL);

  let encryptionKey: Buffer;
  if (data.ENCRYPTION_KEY && data.ENCRYPTION_KEY.trim().length > 0) {
    encryptionKey = deriveEncryptionKey(data.ENCRYPTION_KEY.trim());
  } else {
    logger.warn(
      'ENCRYPTION_KEY is not set; deriving a fallback key from DISCORD_CLIENT_ID. Set ENCRYPTION_KEY in production!'
    );
    encryptionKey = crypto
      .createHash('sha256')
      .update(`fallback-dev-key:${data.DISCORD_CLIENT_ID}`, 'utf8')
      .digest();
  }

  return {
    discordToken: data.DISCORD_TOKEN.trim(),
    discordClientId: data.DISCORD_CLIENT_ID.trim(),
    encryptionKey,
    githubToken: data.GITHUB_TOKEN?.trim() || undefined,
    pollIntervalSeconds: data.POLL_INTERVAL_SECONDS,
    databasePath: data.DATABASE_PATH,
    syncBotAvatar: data.SYNC_BOT_AVATAR,
    logLevel: data.LOG_LEVEL
  };
}
