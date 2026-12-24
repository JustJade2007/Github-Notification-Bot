import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aboutCommand, ABOUT_REFRESH_BUTTON_ID } from '../src/commands/info.js';
import type { CommandContext } from '../src/commands/types.js';
import { BotDatabase } from '../src/db/database.js';
import {
  APP_TAGS,
  BOT_BANNER_RAW_URL,
  BOT_ICON_RAW_URL,
  BOT_PERMISSIONS,
  BOT_VERSION,
  PRIVACY_POLICY_URL,
  PROFILE_DESCRIPTION_MAX_LENGTH,
  PROFILE_SYNC_INTERVAL_MS,
  REPO_URL,
  TERMS_OF_SERVICE_URL,
  buildApplicationProfilePayload,
  buildProfileDescription,
  syncDiscordProfileIfNeeded
} from '../src/discord/profile.js';
import { ButtonStyle, ComponentType, InteractionType } from '../src/discord/types.js';
import type { WorkerEnv } from '../src/env.js';
import { GitHubClient } from '../src/github/client.js';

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

describe('Discord profile builder & sync', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('builds dynamic About Me descriptions within 400 chars with singular/plural and links', () => {
    const singular = buildProfileDescription({
      version: BOT_VERSION,
      activeServers: 1,
      trackedAccounts: 1,
      trackedRepos: 1,
      activeRules: 1,
      notificationsSent: 1
    });

    expect(singular.length).toBeLessThanOrEqual(PROFILE_DESCRIPTION_MAX_LENGTH);
    expect(singular).toContain(`v${BOT_VERSION}`);
    expect(singular).toContain('1 server');
    expect(singular).toContain('1 account');
    expect(singular).toContain('1 repo');
    expect(singular).toContain('1 alert');
    expect(singular).toContain(`[GitHub](${REPO_URL})`);

    const large = buildProfileDescription({
      version: BOT_VERSION,
      activeServers: 1_250_000,
      trackedAccounts: 45_200,
      trackedRepos: 980_000,
      activeRules: 120_000,
      notificationsSent: 15_400_000
    });

    expect(large.length).toBeLessThanOrEqual(PROFILE_DESCRIPTION_MAX_LENGTH);
    expect(large).toContain('1.3M servers');
    expect(large).toContain('45.2K accounts');
    expect(large).toContain('980K repos');
    expect(large).toContain('15.4M alerts');
  });

  it('builds full application profile payload with tags, links, install_params, and images', () => {
    const payload = buildApplicationProfilePayload({
      stats: {
        version: BOT_VERSION,
        activeServers: 12,
        trackedAccounts: 25,
        trackedRepos: 40,
        activeRules: 18,
        notificationsSent: 500
      },
      iconDataUri: 'data:image/png;base64,ICON',
      coverImageDataUri: 'data:image/png;base64,COVER'
    });

    expect(payload.description?.length).toBeLessThanOrEqual(PROFILE_DESCRIPTION_MAX_LENGTH);
    expect(payload.tags).toEqual(APP_TAGS);
    expect(payload.tags?.length).toBe(5);
    for (const tag of payload.tags ?? []) {
      expect(tag.length).toBeLessThanOrEqual(20);
    }
    expect(payload.terms_of_service_url).toBe(TERMS_OF_SERVICE_URL);
    expect(payload.privacy_policy_url).toBe(PRIVACY_POLICY_URL);
    expect(payload.install_params).toEqual({
      scopes: ['bot', 'applications.commands'],
      permissions: BOT_PERMISSIONS
    });
    expect(payload.icon).toBe('data:image/png;base64,ICON');
    expect(payload.cover_image).toBe('data:image/png;base64,COVER');
  });

  it('syncs throttled profile updates only on release branch and respects cooldown/version', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const db = new BotDatabase(createMockD1(sqlite));
    await db.ensureGuildConfig('guild-1', 120);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/applications/@me') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ id: 'app-1', approximate_guild_count: 7 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.endsWith('/applications/@me') && init?.method === 'PATCH') {
        return new Response(JSON.stringify({ id: 'app-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('Not found', { status: 404 });
    });

    // Skips non-release branch
    const betaSynced = await syncDiscordProfileIfNeeded(
      db,
      { DISCORD_TOKEN: 'bot-tok', DEPLOY_BRANCH: 'beta-test' },
      1_000_000
    );
    expect(betaSynced).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Syncs on first run on release
    const t0 = 1_700_000_000_000;
    const firstSync = await syncDiscordProfileIfNeeded(
      db,
      { DISCORD_TOKEN: 'bot-tok', DEPLOY_BRANCH: 'release' },
      t0
    );
    expect(firstSync).toBe(true);
    const patchCall = fetchSpy.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    const patchBody = JSON.parse(String(patchCall?.[1]?.body)) as { description: string };
    expect(patchBody.description).toContain('7 servers');

    // Skips when unchanged
    const unchangedSync = await syncDiscordProfileIfNeeded(
      db,
      { DISCORD_TOKEN: 'bot-tok', DEPLOY_BRANCH: 'release' },
      t0 + PROFILE_SYNC_INTERVAL_MS + 1000
    );
    expect(unchangedSync).toBe(false);

    // Add another server so stats change, but within 1-hour cooldown -> skips
    await db.ensureGuildConfig('guild-2', 120);
    await db.addTrackedAccount('guild-2', 'octocat', 'user');
    const withinCooldown = await syncDiscordProfileIfNeeded(
      db,
      { DISCORD_TOKEN: 'bot-tok', DEPLOY_BRANCH: 'release' },
      t0 + 60_000
    );
    expect(withinCooldown).toBe(false);

    // After cooldown with changed stats -> syncs
    const afterCooldown = await syncDiscordProfileIfNeeded(
      db,
      { DISCORD_TOKEN: 'bot-tok', DEPLOY_BRANCH: 'release' },
      t0 + PROFILE_SYNC_INTERVAL_MS + 1000
    );
    expect(afterCooldown).toBe(true);

    // Version mismatch -> syncs immediately even within cooldown
    await db.setMeta('profile_sync_version', '0.2.32');
    const versionBumpSync = await syncDiscordProfileIfNeeded(
      db,
      { DISCORD_TOKEN: 'bot-tok', DEPLOY_BRANCH: 'release' },
      t0 + PROFILE_SYNC_INTERVAL_MS + 2000
    );
    expect(versionBumpSync).toBe(true);
  });

  it('renders /about embed with banner, thumbnail, live stats, and GitHub/invite buttons', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    await db.ensureGuildConfig('guild-1', 120);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: '123456', approximate_guild_count: 14 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env: {
        DB: d1,
        DISCORD_TOKEN: 'bot-tok',
        DISCORD_CLIENT_ID: '123456',
        DISCORD_PUBLIC_KEY: '00'.repeat(32)
      } as WorkerEnv,
      executionCtx: {
        waitUntil: () => {},
        passThroughOnException: () => {}
      } as unknown as ExecutionContext
    };

    const res = await aboutCommand.execute(
      {
        id: 'int-1',
        application_id: '123456',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        guild_id: 'guild-1'
      },
      ctx
    );

    const body = (await res.json()) as {
      data: {
        embeds: Array<{
          title?: string;
          thumbnail?: { url: string };
          image?: { url: string };
          fields?: Array<{ name: string; value: string }>;
        }>;
        components: Array<{
          type: number;
          components: Array<{
            type: number;
            style: number;
            label: string;
            custom_id?: string;
            url?: string;
          }>;
        }>;
      };
    };

    const embed = body.data.embeds[0]!;
    expect(embed.title).toContain('Profile & Live Stats');
    expect(embed.thumbnail?.url).toBe(BOT_ICON_RAW_URL);
    expect(embed.image?.url).toBe(BOT_BANNER_RAW_URL);
    expect(embed.fields?.find((f) => f.name === 'Version')?.value).toBe(`v${BOT_VERSION}`);
    expect(embed.fields?.find((f) => f.name === 'Active Servers')?.value).toBe('14');
    expect(embed.fields?.find((f) => f.name === 'Tracked Accounts')?.value).toBe('1');

    expect(body.data.components).toHaveLength(2);
    const row1 = body.data.components[0]!.components;
    const row2 = body.data.components[1]!.components;
    expect(row1[0]).toMatchObject({
      type: ComponentType.BUTTON,
      style: ButtonStyle.PRIMARY,
      custom_id: ABOUT_REFRESH_BUTTON_ID,
      label: 'Refresh'
    });
    expect(row1.some((b) => b.style === ButtonStyle.LINK && b.url === REPO_URL)).toBe(true);
    expect(row1.some((b) => b.style === ButtonStyle.LINK && b.url?.includes('client_id=123456'))).toBe(
      true
    );
    expect(row2.some((b) => b.style === ButtonStyle.LINK && b.url === TERMS_OF_SERVICE_URL)).toBe(
      true
    );
    expect(row2.some((b) => b.style === ButtonStyle.LINK && b.url === PRIVACY_POLICY_URL)).toBe(
      true
    );
  });

  it('uses live Discord approximate_guild_count even when lower than historical guild_configs rows', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('g1', 300);
    await db.ensureGuildConfig('g2', 300);
    await db.ensureGuildConfig('g3', 300);

    let patchedDescription = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/applications/@me') && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ id: 'app', approximate_guild_count: 1 }), {
            status: 200
          });
        }
        if (url.endsWith('/applications/@me') && init?.method === 'PATCH') {
          const parsed = JSON.parse(String(init.body ?? '{}')) as { description?: string };
          patchedDescription = parsed.description ?? '';
          return new Response(JSON.stringify({ id: 'app' }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      })
    );

    const synced = await syncDiscordProfileIfNeeded(db, {
      DISCORD_TOKEN: 'bot-token',
      DEPLOY_BRANCH: 'release'
    });
    expect(synced).toBe(true);
    expect(patchedDescription).toContain('1 server');

    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env: {
        DB: d1,
        DISCORD_PUBLIC_KEY: '0'.repeat(64),
        DISCORD_TOKEN: 'bot-token',
        DISCORD_CLIENT_ID: '123456'
      },
      executionCtx: { waitUntil: () => undefined } as unknown as ExecutionContext
    };

    const aboutRes = await aboutCommand.execute(
      {
        id: 'i-about',
        application_id: '123456',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        guild_id: 'g1'
      },
      ctx
    );
    const aboutBody = (await aboutRes.json()) as {
      data: { embeds: Array<{ fields?: Array<{ name: string; value: string }> }> };
    };
    expect(
      aboutBody.data.embeds[0]?.fields?.find((f) => f.name === 'Active Servers')?.value
    ).toBe('1');
  });
});
