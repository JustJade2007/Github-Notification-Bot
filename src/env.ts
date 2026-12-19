import { importEncryptionKey } from './utils/crypto.js';
import { logger, setLogLevel, type LogLevel } from './utils/logger.js';

export interface WorkerEnv {
  DB: D1Database;
  DISCORD_TOKEN: string;
  DISCORD_CLIENT_ID: string;
  DISCORD_PUBLIC_KEY: string;
  ENCRYPTION_KEY?: string;
  GITHUB_TOKEN?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_WEBHOOK_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  POLL_INTERVAL_SECONDS?: string;
  MAX_ACCOUNTS_PER_GUILD?: string;
  MAX_RULES_PER_GUILD?: string;
  POLL_SUBREQUEST_BUDGET?: string;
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
  const parsed = Number.parseInt(env.POLL_INTERVAL_SECONDS ?? '300', 10);
  if (Number.isNaN(parsed)) return 300;
  return Math.min(3600, Math.max(60, parsed));
}

export function getMaxAccountsPerGuild(env: WorkerEnv): number {
  const parsed = Number.parseInt(env.MAX_ACCOUNTS_PER_GUILD ?? '5', 10);
  if (Number.isNaN(parsed)) return 5;
  return Math.min(100, Math.max(1, parsed));
}

export function getMaxRulesPerGuild(env: WorkerEnv): number {
  const parsed = Number.parseInt(env.MAX_RULES_PER_GUILD ?? '10', 10);
  if (Number.isNaN(parsed)) return 10;
  return Math.min(200, Math.max(1, parsed));
}

export function getPollSubrequestBudget(env: WorkerEnv): number {
  const parsed = Number.parseInt(env.POLL_SUBREQUEST_BUDGET ?? '38', 10);
  if (Number.isNaN(parsed)) return 38;
  return Math.min(48, Math.max(5, parsed));
}

export function getGitHubStateSecret(env: WorkerEnv): string {
  return (
    env.ENCRYPTION_KEY?.trim() ||
    env.GITHUB_APP_WEBHOOK_SECRET?.trim() ||
    `fallback-state-key:${env.DISCORD_CLIENT_ID}`
  );
}

export async function getEncryptionKey(env: WorkerEnv): Promise<CryptoKey> {
  const raw = env.ENCRYPTION_KEY?.trim();
  if (raw && raw.length > 0) {
    return importEncryptionKey(raw);
  }
  if (env.DEPLOY_BRANCH === 'release') {
    throw new Error('ENCRYPTION_KEY secret is required in production (release) deployments.');
  }
  logger.warn(
    'ENCRYPTION_KEY secret is not set; using fallback key derived from DISCORD_CLIENT_ID. Set ENCRYPTION_KEY in production!'
  );
  return importEncryptionKey(`fallback-dev-key:${env.DISCORD_CLIENT_ID}`);
}
