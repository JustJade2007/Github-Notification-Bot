import type { BotDatabase } from '../db/database.js';
import type { WorkerEnv } from '../env.js';
import { logger } from '../utils/logger.js';
import {
  fetchCurrentApplication,
  updateApplicationProfile,
  type ApplicationProfilePatch
} from './api.js';

export const BOT_VERSION = '1.0.16';

export const CREATOR_GITHUB_URL = 'https://github.com/JustJade2007';
export const REPO_URL = 'https://github.com/JustJade2007/Github-Notification-Bot';
export const RELEASES_URL = 'https://github.com/JustJade2007/Github-Notification-Bot/releases';
export const ISSUES_URL = 'https://github.com/JustJade2007/Github-Notification-Bot/issues';
export const CHANGELOG_URL =
  'https://github.com/JustJade2007/Github-Notification-Bot/blob/release/CHANGELOG.md';
export const TERMS_OF_SERVICE_URL =
  'https://github.com/JustJade2007/Github-Notification-Bot/blob/release/TERMS_OF_SERVICE.md';
export const PRIVACY_POLICY_URL =
  'https://github.com/JustJade2007/Github-Notification-Bot/blob/release/PRIVACY_POLICY.md';

export const BOT_ICON_RAW_URL =
  'https://raw.githubusercontent.com/JustJade2007/Github-Notification-Bot/release/assets/bot-icon.png';
export const BOT_BANNER_RAW_URL =
  'https://raw.githubusercontent.com/JustJade2007/Github-Notification-Bot/release/assets/bot-banner.png';

export const BOT_PERMISSIONS = '536890368';
export const APP_TAGS = ['GitHub', 'Notifications', 'Webhooks', 'Developer', 'Open Source'];

export const PROFILE_DESCRIPTION_MAX_LENGTH = 400;
export const PROFILE_SYNC_INTERVAL_MS = 60 * 60 * 1000;

export function buildInviteUrl(clientId: string): string {
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=${BOT_PERMISSIONS}&scope=bot%20applications.commands`;
}

export interface ProfileStatsInput {
  version: string;
  activeServers: number;
  trackedAccounts: number;
  trackedRepos: number;
  activeRules: number;
  notificationsSent: number;
}

export function formatCompactNumber(value: number): string {
  const n = Math.max(0, Math.floor(value));
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 10_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return n.toLocaleString('en-US');
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${formatCompactNumber(count)} ${count === 1 ? singular : plural}`;
}

/**
 * Builds the Discord Application "About Me" description (strictly <= 400 chars)
 * with live stats and clickable GitHub links.
 */
export function buildProfileDescription(input: ProfileStatsInput): string {
  const line1 = 'Real-time GitHub alerts for Discord — commits, PRs, issues, releases & CI.';
  const line2 = `📊 v${input.version} • ${pluralize(input.activeServers, 'server')} • ${pluralize(input.trackedAccounts, 'account')} • ${pluralize(input.trackedRepos, 'repo')} • ${pluralize(input.notificationsSent, 'alert')}`;
  const line3 = '⚡ Serverless • Custom rules, role pings & /about';
  const linksFull = `🔗 [GitHub](${REPO_URL}) • [Issues](${ISSUES_URL}) • [Creator](${CREATOR_GITHUB_URL})`;
  const linksCompact = `🔗 [GitHub](${REPO_URL}) • [Issues](${ISSUES_URL})`;

  const candidates = [
    [line1, line2, line3, linksFull].join('\n'),
    [line1, line2, linksFull].join('\n'),
    [line1, line2, linksCompact].join('\n'),
    [line2, linksCompact].join('\n')
  ];

  for (const candidate of candidates) {
    if (candidate.length <= PROFILE_DESCRIPTION_MAX_LENGTH) {
      return candidate;
    }
  }

  return candidates[candidates.length - 1]!.slice(0, PROFILE_DESCRIPTION_MAX_LENGTH);
}

export interface BuildApplicationProfileOptions {
  stats: ProfileStatsInput;
  iconDataUri?: string;
  coverImageDataUri?: string;
}

export function buildApplicationProfilePayload(
  options: BuildApplicationProfileOptions
): ApplicationProfilePatch {
  const payload: ApplicationProfilePatch = {
    description: buildProfileDescription(options.stats),
    tags: [...APP_TAGS],
    terms_of_service_url: TERMS_OF_SERVICE_URL,
    privacy_policy_url: PRIVACY_POLICY_URL,
    install_params: {
      scopes: ['bot', 'applications.commands'],
      permissions: BOT_PERMISSIONS
    }
  };

  if (options.iconDataUri) {
    payload.icon = options.iconDataUri;
  }
  if (options.coverImageDataUri) {
    payload.cover_image = options.coverImageDataUri;
  }

  return payload;
}

const META_FINGERPRINT_KEY = 'profile_sync_fingerprint';
const META_VERSION_KEY = 'profile_sync_version';
const META_SYNCED_AT_KEY = 'profile_sync_at';
const META_GUILD_COUNT_KEY = 'discord_guild_count';
const META_GUILD_COUNT_AT_KEY = 'discord_guild_count_at';

export const DISCORD_GUILD_COUNT_CACHE_MS = 5 * 60 * 1000;

export function resolveActiveServerCount(
  discordGuildCount: number | null | undefined,
  configuredServers: number
): number {
  if (
    typeof discordGuildCount === 'number' &&
    Number.isFinite(discordGuildCount) &&
    discordGuildCount >= 0
  ) {
    return Math.floor(discordGuildCount);
  }
  return Math.max(0, Math.floor(configuredServers));
}

/**
 * Returns the bot's approximate Discord server count, cached in `bot_meta` for
 * 5 minutes so public `/stats` requests don't hit Discord's API on every call.
 * Returns `null` when neither Discord's API nor the cache has a valid count.
 */
export async function getCachedDiscordGuildCount(
  db: BotDatabase,
  botToken: string | undefined,
  nowMs = Date.now()
): Promise<number | null> {
  const [cachedRaw, cachedAtRaw] = await Promise.all([
    db.getMeta(META_GUILD_COUNT_KEY),
    db.getMeta(META_GUILD_COUNT_AT_KEY)
  ]);

  const parsedCached = cachedRaw !== null ? Number.parseInt(cachedRaw, 10) : Number.NaN;
  const hasValidCached = Number.isInteger(parsedCached) && parsedCached >= 0;
  const cachedAtMs = cachedAtRaw ? Date.parse(cachedAtRaw) : Number.NaN;

  if (
    hasValidCached &&
    !Number.isNaN(cachedAtMs) &&
    nowMs - cachedAtMs < DISCORD_GUILD_COUNT_CACHE_MS
  ) {
    return parsedCached;
  }

  const trimmedToken = botToken?.trim();
  if (trimmedToken) {
    const app = await fetchCurrentApplication(trimmedToken);
    if (typeof app?.approximate_guild_count === 'number' && app.approximate_guild_count >= 0) {
      const count = Math.floor(app.approximate_guild_count);
      await Promise.all([
        db.setMeta(META_GUILD_COUNT_KEY, String(count)),
        db.setMeta(META_GUILD_COUNT_AT_KEY, new Date(nowMs).toISOString())
      ]);
      return count;
    }
  }

  return hasValidCached ? parsedCached : null;
}

/**
 * Throttled sync of the Discord Application profile from the Worker cron.
 * Runs only on the `release` branch, immediately on version bumps, or at most
 * once per hour when live global stats change.
 */
export async function syncDiscordProfileIfNeeded(
  db: BotDatabase,
  env: Pick<WorkerEnv, 'DISCORD_TOKEN' | 'DEPLOY_BRANCH'>,
  nowMs = Date.now()
): Promise<boolean> {
  if ((env.DEPLOY_BRANCH ?? 'release') !== 'release') {
    return false;
  }

  const botToken = env.DISCORD_TOKEN?.trim();
  if (!botToken) {
    return false;
  }

  const [stats, app, lastFingerprint, lastVersion, lastSyncedAtRaw] = await Promise.all([
    db.getGlobalStats(),
    fetchCurrentApplication(botToken),
    db.getMeta(META_FINGERPRINT_KEY),
    db.getMeta(META_VERSION_KEY),
    db.getMeta(META_SYNCED_AT_KEY)
  ]);

  if (typeof app?.approximate_guild_count === 'number' && app.approximate_guild_count >= 0) {
    const cachedCount = Math.floor(app.approximate_guild_count);
    await Promise.all([
      db.setMeta(META_GUILD_COUNT_KEY, String(cachedCount)),
      db.setMeta(META_GUILD_COUNT_AT_KEY, new Date(nowMs).toISOString())
    ]);
  }

  const activeServers = resolveActiveServerCount(
    app?.approximate_guild_count,
    stats.configuredServers
  );
  const fingerprint = [
    BOT_VERSION,
    activeServers,
    stats.trackedAccounts,
    stats.trackedRepos,
    stats.activeRules,
    stats.notificationsSent
  ].join('|');

  const versionChanged = lastVersion !== BOT_VERSION;
  const lastSyncedAtMs = lastSyncedAtRaw ? Date.parse(lastSyncedAtRaw) : Number.NaN;
  const cooldownElapsed =
    Number.isNaN(lastSyncedAtMs) || nowMs - lastSyncedAtMs >= PROFILE_SYNC_INTERVAL_MS;

  if (!versionChanged && (fingerprint === lastFingerprint || !cooldownElapsed)) {
    return false;
  }

  const payload = buildApplicationProfilePayload({
    stats: {
      version: BOT_VERSION,
      activeServers,
      trackedAccounts: stats.trackedAccounts,
      trackedRepos: stats.trackedRepos,
      activeRules: stats.activeRules,
      notificationsSent: stats.notificationsSent
    }
  });

  try {
    await updateApplicationProfile(botToken, payload);
    const syncedAtIso = new Date(nowMs).toISOString();
    await Promise.all([
      db.setMeta(META_FINGERPRINT_KEY, fingerprint),
      db.setMeta(META_VERSION_KEY, BOT_VERSION),
      db.setMeta(META_SYNCED_AT_KEY, syncedAtIso)
    ]);
    logger.info(`Synced Discord application profile (v${BOT_VERSION}, ${activeServers} servers).`);
    return true;
  } catch (error) {
    logger.warn('Failed to sync Discord application profile:', error);
    return false;
  }
}
