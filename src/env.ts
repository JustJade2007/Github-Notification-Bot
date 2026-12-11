import { importEncryptionKey } from './utils/crypto.js';
import { logger, setLogLevel, type LogLevel } from './utils/logger.js';

export interface WorkerEnv {
  DB: D1Database;
  DISCORD_TOKEN: string;
  DISCORD_CLIENT_ID: string;
  DISCORD_PUBLIC_KEY: string;
  ENCRYPTION_KEY?: string;
  GITHUB_TOKEN?: string;
  POLL_INTERVAL_SECONDS?: string;
  LOG_LEVEL?: string;
  DEPLOY_BRANCH?: string;
}

export function initLogging(env: WorkerEnv): void {
  const lvl = (env.LOG_LEVEL ?? 'info').toLowerCase();
  if (lvl === 'debug' || lvl === 'info' || lvl === 'warn' || lvl === 'error') {
    setLogLevel(lvl as LogLevel);
  }
}

export function getDefaultPollInterval(env: WorkerEnv): number {
  const parsed = Number.parseInt(env.POLL_INTERVAL_SECONDS ?? '120', 10);
  if (Number.isNaN(parsed)) return 120;
  return Math.min(3600, Math.max(60, parsed));
}

export async function getEncryptionKey(env: WorkerEnv): Promise<CryptoKey> {
  const raw = env.ENCRYPTION_KEY?.trim();
  if (raw && raw.length > 0) {
    return importEncryptionKey(raw);
  }
  logger.warn(
    'ENCRYPTION_KEY secret is not set; using fallback key derived from DISCORD_CLIENT_ID. Set ENCRYPTION_KEY in production!'
  );
  return importEncryptionKey(`fallback-dev-key:${env.DISCORD_CLIENT_ID}`);
}
