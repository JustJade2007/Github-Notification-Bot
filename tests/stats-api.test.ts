import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BotDatabase,
  DEPLOY_UPDATING_SINCE_KEY,
  DEPLOY_UPDATING_TTL_MS,
  DEPLOY_UPDATING_VERSION_KEY
} from '../src/db/database.js';
import {
  BOT_VERSION,
  DISCORD_GUILD_COUNT_CACHE_MS,
  getCachedDiscordGuildCount
} from '../src/discord/profile.js';
import { InteractionResponseType, InteractionType } from '../src/discord/types.js';
import type { WorkerEnv } from '../src/env.js';
import worker from '../src/worker.js';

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
            last_row_id: Number(info.lastInsertRowid ?? 0),
            changed_db: info.changes > 0,
            changes: info.changes
          }
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return stmt.raw().all(...params) as T[];
      }
    } as unknown as D1PreparedStatement;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      for (const s of statements) {
        results.push(await s.run<T>());
      }
      return results;
    },
    async exec(sql: string): Promise<D1ExecResult> {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    }
  } as unknown as D1Database;
}

function createEnv(d1: D1Database): WorkerEnv {
  return {
    DB: d1,
    DISCORD_PUBLIC_KEY: '0'.repeat(64),
    DISCORD_TOKEN: 'bot-token',
    DISCORD_CLIENT_ID: '1234567890'
  };
}

const dummyCtx = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined
} as unknown as ExecutionContext;

describe('Public website stats API (/stats and /api/stats)', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('returns server count, 24h message count, CORS, and Cache-Control headers on GET /stats and /api/stats', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('guild-1', 300);
    await db.ensureGuildConfig('guild-2', 300);

    // Insert 1 notification older than 24h and 2 recent notifications
    const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    sqlite
      .prepare(
        `INSERT INTO notification_history (
          guild_id, rule_id, account_login, repo_name, event_type, summary, url, channel_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('guild-1', null, 'octocat', 'octocat/old', 'commits', 'Old', null, 'chan-1', oldIso);

    await db.recordNotification({
      guildId: 'guild-1',
      ruleId: null,
      accountLogin: 'octocat',
      repoName: 'octocat/new-1',
      eventType: 'commits',
      summary: 'Recent 1',
      url: 'https://github.com/octocat/new-1',
      channelId: 'chan-1'
    });
    await db.recordNotification({
      guildId: 'guild-2',
      ruleId: null,
      accountLogin: 'octocat',
      repoName: 'octocat/new-2',
      eventType: 'releases',
      summary: 'Recent 2',
      url: 'https://github.com/octocat/new-2',
      channelId: 'chan-2'
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: '123', approximate_guild_count: 14 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const env = createEnv(d1);

    for (const pathname of ['/stats', '/api/stats']) {
      const res = await worker.fetch(
        new Request(`https://example.com${pathname}`, { method: 'GET' }),
        env,
        dummyCtx
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
      expect(res.headers.get('Content-Type')).toContain('application/json');

      const body = (await res.json()) as Record<string, unknown>;
      expect(body.status).toBe('ok');
      expect(body.version).toBe(BOT_VERSION);
      expect(body.servers).toBe(14);
      expect(body.configuredServers).toBe(2);
      expect(body.messagesLast24h).toBe(2);
      expect(body.notificationsLast24h).toBe(2);
      expect(body.notificationsSent).toBe(3);
      expect(body.updating).toBe(false);
      expect(body.updatingToVersion).toBeNull();
      expect(typeof body.updatedAt).toBe('string');
      expect(Number.isNaN(Date.parse(String(body.updatedAt)))).toBe(false);
    }

    // Second request hit the 5-minute D1 cache so Discord /applications/@me was called once
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('responds to OPTIONS preflight on /stats and /api/stats with 204 and CORS headers', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const env = createEnv(d1);

    for (const pathname of ['/stats', '/api/stats']) {
      const res = await worker.fetch(
        new Request(`https://example.com${pathname}`, { method: 'OPTIONS' }),
        env,
        dummyCtx
      );

      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
      expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
    }
  });

  it('caches Discord guild count for 5 minutes and falls back to stale cache when Discord API fails', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    const t0 = Date.UTC(2026, 11, 19, 10, 0, 0);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: '123', approximate_guild_count: 25 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
      .mockResolvedValueOnce(new Response('Internal Error', { status: 500 }));

    // Cold cache fetches from Discord
    expect(await getCachedDiscordGuildCount(db, 'bot-token', t0)).toBe(25);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Within 5 minutes uses D1 cache without calling Discord
    expect(await getCachedDiscordGuildCount(db, 'bot-token', t0 + 60_000)).toBe(25);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // After 5 minutes retries Discord, and on failure falls back to stale cached count
    expect(
      await getCachedDiscordGuildCount(db, 'bot-token', t0 + DISCORD_GUILD_COUNT_CACHE_MS + 1000)
    ).toBe(25);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('exposes updating and updatingToVersion with no-store Cache-Control and auto-expires after TTL', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = createEnv(d1);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: '123', approximate_guild_count: 10 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const freshSince = new Date(Date.now() - 60_000).toISOString();
    await db.setMeta(DEPLOY_UPDATING_VERSION_KEY, '1.0.3');
    await db.setMeta(DEPLOY_UPDATING_SINCE_KEY, freshSince);

    const activeRes = await worker.fetch(
      new Request('https://example.com/stats', { method: 'GET' }),
      env,
      dummyCtx
    );
    expect(activeRes.status).toBe(200);
    expect(activeRes.headers.get('Cache-Control')).toBe('no-store');
    const activeBody = (await activeRes.json()) as Record<string, unknown>;
    expect(activeBody.updating).toBe(true);
    expect(activeBody.updatingToVersion).toBe('1.0.3');

    // Simulate expired deploy_updating_since (> 15 min TTL)
    const expiredSince = new Date(Date.now() - DEPLOY_UPDATING_TTL_MS - 5_000).toISOString();
    await db.setMeta(DEPLOY_UPDATING_SINCE_KEY, expiredSince);

    expect(await db.getDeployUpdatingStatus()).toEqual({
      updating: false,
      targetVersion: null,
      since: null
    });

    const expiredRes = await worker.fetch(
      new Request('https://example.com/stats', { method: 'GET' }),
      env,
      dummyCtx
    );
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.headers.get('Cache-Control')).toBe('public, max-age=60');
    const expiredBody = (await expiredRes.json()) as Record<string, unknown>;
    expect(expiredBody.updating).toBe(false);
    expect(expiredBody.updatingToVersion).toBeNull();
  });

  it('responds with Under Maintenance (try again in 5 minutes) to commands during maintenance while allowing PING', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const pubHex = Array.from(pubRaw)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const env: WorkerEnv = {
      ...createEnv(d1),
      DISCORD_PUBLIC_KEY: pubHex,
      DEPLOY_BRANCH: 'release'
    };

    await db.setMeta(DEPLOY_UPDATING_VERSION_KEY, '1.0.6');
    await db.setMeta(DEPLOY_UPDATING_SINCE_KEY, new Date().toISOString());

    const signInteraction = async (payload: unknown): Promise<Request> => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify(payload);
      const message = new TextEncoder().encode(timestamp + body);
      const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, message));
      const sigHex = Array.from(sig)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return new Request('https://example.com/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature-Ed25519': sigHex,
          'X-Signature-Timestamp': timestamp
        },
        body
      });
    };

    const pingRes = await worker.fetch(
      await signInteraction({ id: '1', application_id: '2', type: InteractionType.PING, token: 't' }),
      env,
      dummyCtx
    );
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ type: InteractionResponseType.PONG });

    const cmdRes = await worker.fetch(
      await signInteraction({
        id: '2',
        application_id: '2',
        type: InteractionType.APPLICATION_COMMAND,
        token: 't',
        guild_id: 'guild-1',
        data: { name: 'status' }
      }),
      env,
      dummyCtx
    );
    expect(cmdRes.status).toBe(200);
    const cmdBody = (await cmdRes.json()) as {
      type: number;
      data: { embeds: Array<{ title: string; description: string }> };
    };
    expect(cmdBody.type).toBe(InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    expect(cmdBody.data.embeds[0]?.title).toContain('Under Maintenance');
    expect(cmdBody.data.embeds[0]?.description).toContain('v1.0.6');
    expect(cmdBody.data.embeds[0]?.description).toContain('5 minutes');
  });

  it('supports DM /config branch selection, routes DM interactions to BETA, and excludes dm:% from server count', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('guild-real-1', 300);
    await db.upsertDeployedBranch({
      branch: 'BETA',
      workerName: 'github-notification-bot-b-beta',
      workerUrl: 'https://beta-worker.example.com',
      commitSha: 'abc123'
    });

    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const pubHex = Array.from(pubRaw)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const env: WorkerEnv = {
      ...createEnv(d1),
      DISCORD_PUBLIC_KEY: pubHex,
      DEPLOY_BRANCH: 'release'
    };

    const signInteraction = async (payload: unknown): Promise<Request> => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify(payload);
      const message = new TextEncoder().encode(timestamp + body);
      const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, message));
      const sigHex = Array.from(sig)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return new Request('https://example.com/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature-Ed25519': sigHex,
          'X-Signature-Timestamp': timestamp
        },
        body
      });
    };

    const branchRes = await worker.fetch(
      await signInteraction({
        id: '10',
        application_id: '2',
        type: InteractionType.APPLICATION_COMMAND,
        token: 't',
        user: { id: '999888777', username: 'dmtester' },
        data: {
          name: 'config',
          options: [
            {
              name: 'branch',
              type: 1,
              options: [{ name: 'branch', type: 3, value: 'BETA' }]
            }
          ]
        }
      }),
      env,
      dummyCtx
    );
    expect(branchRes.status).toBe(200);
    const branchBody = (await branchRes.json()) as { data: { content: string } };
    expect(branchBody.data.content).toContain('BETA');

    const dmCfg = await db.getGuildConfig('dm:999888777');
    expect(dmCfg?.deployBranch).toBe('BETA');

    const globalStats = await db.getGlobalStats();
    expect(globalStats.configuredServers).toBe(1);
    expect(globalStats.dmUsers).toBe(1);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      expect(url).toBe('https://beta-worker.example.com/interactions');
      expect((init?.headers as Record<string, string>)['X-Routed-Branch']).toBe('BETA');
      return new Response(
        JSON.stringify({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: 'Handled by BETA', flags: 64 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const forwardedRes = await worker.fetch(
      await signInteraction({
        id: '11',
        application_id: '2',
        type: InteractionType.APPLICATION_COMMAND,
        token: 't',
        user: { id: '999888777', username: 'dmtester' },
        data: { name: 'setup' }
      }),
      env,
      dummyCtx
    );
    expect(forwardedRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const forwardedBody = (await forwardedRes.json()) as { data: { content: string } };
    expect(forwardedBody.data.content).toBe('Handled by BETA');
  });

  it('exposes betaAvailable, betaBranch, and betaVersion on /stats from D1 or /health fallback', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = createEnv(d1);

    const emptyRes = await worker.fetch(new Request('https://example.com/stats'), env, dummyCtx);
    const emptyBody = (await emptyRes.json()) as {
      betaAvailable: boolean;
      betaBranch: string | null;
      betaVersion: string | null;
    };
    expect(emptyBody.betaAvailable).toBe(false);
    expect(emptyBody.betaBranch).toBeNull();
    expect(emptyBody.betaVersion).toBeNull();

    await db.upsertDeployedBranch({
      branch: 'BETA',
      workerName: 'github-notification-bot-b-beta',
      workerUrl: 'https://beta-worker.example.com',
      commitSha: 'def999'
    });

    const healthFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://beta-worker.example.com/health') {
        return new Response(JSON.stringify({ status: 'ok', version: '1.0.11' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', healthFetch);

    const fallbackRes = await worker.fetch(new Request('https://example.com/stats'), env, dummyCtx);
    const fallbackBody = (await fallbackRes.json()) as {
      betaAvailable: boolean;
      betaBranch: string | null;
      betaVersion: string | null;
    };
    expect(fallbackBody.betaAvailable).toBe(true);
    expect(fallbackBody.betaBranch).toBe('BETA');
    expect(fallbackBody.betaVersion).toBe('1.0.11');
    expect(await db.getMeta('deployed_branch_version:BETA')).toBe('1.0.11');
  });

  it('drops servers count when Discord approximate_guild_count is lower than historical guild_configs rows', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = createEnv(d1);

    await db.ensureGuildConfig('guild-1', 300);
    await db.ensureGuildConfig('guild-2', 300);
    await db.ensureGuildConfig('guild-3', 300);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ id: '1234567890', approximate_guild_count: 1 }), {
          status: 200
        })
      )
    );

    const res = await worker.fetch(new Request('https://example.com/stats'), env, dummyCtx);
    const body = (await res.json()) as { servers: number; configuredServers: number };
    expect(body.configuredServers).toBe(3);
    expect(body.servers).toBe(1);

    // Falls back to configuredServers when Discord API is unavailable and no cache exists
    const sqliteNoCache = new Database(':memory:');
    openDbs.push(sqliteNoCache);
    const d1NoCache = createMockD1(sqliteNoCache);
    const dbNoCache = new BotDatabase(d1NoCache);
    await dbNoCache.ensureGuildConfig('g1', 300);
    await dbNoCache.ensureGuildConfig('g2', 300);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unavailable', { status: 503 }))
    );

    const fallbackRes = await worker.fetch(
      new Request('https://example.com/stats'),
      createEnv(d1NoCache),
      dummyCtx
    );
    const fallbackBody = (await fallbackRes.json()) as { servers: number };
    expect(fallbackBody.servers).toBe(2);
  });
});
