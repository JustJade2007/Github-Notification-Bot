import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotDatabase } from '../src/db/database.js';
import type { WorkerEnv } from '../src/env.js';
import type { GitHubClient } from '../src/github/client.js';
import { GitHubPoller } from '../src/github/poller.js';
import type { RawGitHubEvent } from '../src/github/types.js';
import { encryptSecret } from '../src/utils/crypto.js';
import { getEncryptionKey } from '../src/env.js';

vi.mock('../src/discord/api.js', () => ({
  ensureChannelWebhook: vi.fn(
    async (
      _token: string,
      _clientId: string,
      _guildId: string,
      _channelId: string,
      _encryptionKey: CryptoKey,
      existingWebhookId: string | null,
      existingWebhookTokenEnc: string | null
    ) => ({
      webhookId: existingWebhookId ?? 'wh-1',
      webhookTokenEnc: existingWebhookTokenEnc ?? 'enc'
    })
  ),
  sendWebhookNotification: vi.fn().mockResolvedValue({ ok: true, status: 204 })
}));

function createMockD1(sqlite: Database.Database): D1Database {
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  sqlite.pragma('foreign_keys = ON');
  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    sqlite.exec(sql);
  }

  const makeStatement = (sql: string, params: unknown[] = []): D1PreparedStatement => {
    const stmt = sqlite.prepare(sql);
    return {
      bind(...values: unknown[]) {
        return makeStatement(sql, values);
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const row = stmt.get(...params) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] as T) ?? null;
        return row as T;
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        const results = stmt.all(...params) as T[];
        return {
          results,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: results.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0
          }
        };
      },
      async run<T = unknown>(): Promise<D1Result<T>> {
        const info = stmt.run(...params);
        return {
          results: [] as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: info.changes,
            last_row_id: Number(info.lastInsertRowid),
            changed_db: info.changes > 0,
            changes: info.changes
          }
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return stmt.raw().all(...params) as T[];
      }
    } as D1PreparedStatement;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch() {
      return [];
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    }
  } as unknown as D1Database;
}

describe('GitHubPoller stale and duplicate event filtering', () => {
  const sqlites: Database.Database[] = [];

  async function setupPoller(
    events: RawGitHubEvent[],
    lastEventId = '1000',
    options: {
      accountScope?: 'repos' | 'activity';
      ruleEvents?: Array<'commits' | 'releases'>;
      repoEvents?: RawGitHubEvent[];
      repoReleases?: Array<{
        id: number;
        tagName: string;
        name: string;
        body: string;
        prerelease: boolean;
        htmlUrl: string;
        publishedAt: string;
        authorLogin: string;
        authorAvatarUrl: string | null;
        authorUrl: string | null;
        assetImageUrl: string | null;
      }>;
    } = {}
  ) {
    const sqlite = new Database(':memory:');
    sqlites.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    const env: WorkerEnv = {
      DB: d1,
      DISCORD_TOKEN: 'test-token',
      DISCORD_CLIENT_ID: '1234567890',
      DISCORD_PUBLIC_KEY: '0'.repeat(64),
      ENCRYPTION_KEY: 'test-encryption-key-32-bytes-long!'
    };
    const key = await getEncryptionKey(env);
    const webhookTokenEnc = await encryptSecret('webhook-secret', key);

    await db.setDefaultChannelWebhook('guild-1', 'chan-1', 'wh-1', webhookTokenEnc);
    const accounts = await db.listTrackedAccounts('guild-1');
    const account = accounts[0]!;
    await db.updateAccountPollState(account.id, {
      baselineInitialized: true,
      lastEventId,
      lastPolledAt: new Date(Date.now() - 300_000).toISOString()
    });

    // Replace default rule with one that tracks all branches on Github-Notification-Bot
    const existingRules = await db.listRulesForAccount(account.id);
    for (const r of existingRules) {
      await db.deleteRule('guild-1', r.id);
    }
    await db.createRule({
      guildId: 'guild-1',
      accountId: account.id,
      accountScope: options.accountScope ?? 'repos',
      name: 'Discord Bot Updates',
      repoMode: 'include',
      repoList: ['Github-Notification-Bot'],
      events: options.ruleEvents ?? ['commits'],
      branchMode: 'all'
    });

    const github = {
      fetchAccountEvents: vi.fn().mockResolvedValue({
        notModified: false,
        etag: '"etag-1"',
        events
      }),
      fetchRepoEvents: vi.fn().mockResolvedValue(options.repoEvents ?? []),
      fetchRepoReleases: vi.fn().mockResolvedValue(options.repoReleases ?? []),
      fetchRepoDefaultBranch: vi.fn().mockResolvedValue('main'),
      fetchRepoBranches: vi.fn().mockResolvedValue([]),
      fetchRecentRepoCommits: vi.fn().mockResolvedValue([]),
      fetchPushCommits: vi.fn().mockResolvedValue(null),
      getRateLimitStatus: vi.fn().mockReturnValue({ limit: 5000, remaining: 4999, resetAt: null })
    } as unknown as GitHubClient;

    const poller = new GitHubPoller(db, github, env);
    return { db, account, poller };
  }

  afterEach(() => {
    vi.clearAllMocks();
    while (sqlites.length > 0) {
      sqlites.pop()?.close();
    }
  });

  it('skips stale PushEvents older than 1 hour and marks them seen', async () => {
    const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
    const { db, account, poller } = await setupPoller([
      {
        id: '2000',
        type: 'PushEvent',
        actor: { login: 'JustJade2007' },
        repo: { name: 'JustJade2007/Github-Notification-Bot' },
        payload: {
          ref: 'refs/heads/beta-test',
          before: '1111111111111111111111111111111111111111',
          head: '27e5c8d000000000000000000000000000000000',
          size: 1,
          commits: [{ sha: '27e5c8d000000000000000000000000000000000', message: 'feat: old commit' }]
        },
        created_at: fourHoursAgo
      }
    ]);

    const summary = await poller.runPollCycle(true);
    expect(summary.notificationsSent).toBe(0);
    expect(await db.isItemSeen('guild-1', account.id, 'event:2000')).toBe(true);
  });

  it('skips a PushEvent when its headSha was already seen via direct commit polling', async () => {
    const headSha = '27e5c8d000000000000000000000000000000000';
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { db, account, poller } = await setupPoller([
      {
        id: '2001',
        type: 'PushEvent',
        actor: { login: 'JustJade2007' },
        repo: { name: 'JustJade2007/Github-Notification-Bot' },
        payload: {
          ref: 'refs/heads/beta-test',
          before: '1111111111111111111111111111111111111111',
          head: headSha,
          size: 1,
          commits: [{ sha: headSha, message: 'feat: already seen commit' }]
        },
        created_at: twoMinutesAgo
      }
    ]);

    await db.markItemSeen(
      'guild-1',
      account.id,
      `commit:justjade2007/github-notification-bot:${headSha}`
    );

    const summary = await poller.runPollCycle(true);
    expect(summary.notificationsSent).toBe(0);
    expect(await db.isItemSeen('guild-1', account.id, 'event:2001')).toBe(true);
  });

  it('does not drop newer ReleaseEvents whose numeric id is smaller than account.lastEventId', async () => {
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { poller } = await setupPoller(
      [
        {
          id: '23342669640',
          type: 'ReleaseEvent',
          actor: { login: 'JustJade2007' },
          repo: { name: 'JustJade2007/Github-Notification-Bot' },
          payload: {
            action: 'published',
            release: {
              tag_name: 'v0.1.12',
              name: 'v0.1.12',
              body: 'New release',
              prerelease: false,
              html_url: 'https://github.com/JustJade2007/Github-Notification-Bot/releases/tag/v0.1.12'
            }
          },
          created_at: twoMinutesAgo
        }
      ],
      '30032523651',
      { ruleEvents: ['releases'] }
    );

    const summary = await poller.runPollCycle(true);
    expect(summary.notificationsSent).toBe(1);
  });

  it('detects github-actions[bot] releases for repos-scoped rules without duplicates, and skips them for activity-scoped rules', async () => {
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const botReleaseEvent: RawGitHubEvent = {
      id: '23342669641',
      type: 'ReleaseEvent',
      actor: { login: 'github-actions[bot]' },
      repo: { name: 'JustJade2007/Github-Notification-Bot' },
      payload: {
        action: 'published',
        release: {
          tag_name: 'v0.1.13',
          name: 'v0.1.13',
          body: 'Automated release',
          prerelease: false,
          html_url: 'https://github.com/JustJade2007/Github-Notification-Bot/releases/tag/v0.1.13'
        }
      },
      created_at: twoMinutesAgo
    };
    const directRelease = {
      id: 481067201,
      tagName: 'v0.1.13',
      name: 'v0.1.13',
      body: 'Automated release',
      prerelease: false,
      htmlUrl: 'https://github.com/JustJade2007/Github-Notification-Bot/releases/tag/v0.1.13',
      publishedAt: twoMinutesAgo,
      authorLogin: 'github-actions[bot]',
      authorAvatarUrl: null,
      authorUrl: null,
      assetImageUrl: null
    };

    const reposScoped = await setupPoller([], '1000', {
      accountScope: 'repos',
      ruleEvents: ['releases'],
      repoEvents: [botReleaseEvent],
      repoReleases: [directRelease]
    });
    const reposSummary = await reposScoped.poller.runPollCycle(true);
    expect(reposSummary.notificationsSent).toBe(1);

    const activityScoped = await setupPoller([botReleaseEvent], '1000', {
      accountScope: 'activity',
      ruleEvents: ['releases']
    });
    const activitySummary = await activityScoped.poller.runPollCycle(true);
    expect(activitySummary.notificationsSent).toBe(0);
  });
});
