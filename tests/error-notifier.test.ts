import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotDatabase } from '../src/db/database.js';
import {
  DEFAULT_ERROR_DM_COOLDOWN_MS,
  notifyGuildAdminOfError,
  recordLastGuildAdmin
} from '../src/discord/errorNotifier.js';
import type { WorkerEnv } from '../src/env.js';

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

function makeEnv(d1: D1Database): WorkerEnv {
  return {
    DB: d1,
    DISCORD_TOKEN: 'bot-token',
    DISCORD_CLIENT_ID: '111111111111111111',
    DISCORD_PUBLIC_KEY: '00'.repeat(32)
  };
}

describe('Admin Error Tracking & DM Notifier', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('prefers last interacting admin, redacts secrets, and enforces 30m cooldown', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    await recordLastGuildAdmin(db, 'guild-err', 'admin-last-77');

    const recipients: string[] = [];
    const sentBodies: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/users/@me/channels')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { recipient_id: string };
        recipients.push(parsed.recipient_id);
        return new Response(JSON.stringify({ id: 'dm-1' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-1/messages')) {
        sentBodies.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const t0 = 1_700_000_000_000;
    const sent1 = await notifyGuildAdminOfError(db, env, {
      guildId: 'guild-err',
      context: 'Rule "releases" notification delivery',
      errorMessage: 'Failed with token ghp_secret1234567890abcdef and https://discord.com/api/webhooks/123/secret',
      dedupeKey: 'rule:1',
      nowMs: t0
    });

    expect(sent1).toBe(true);
    expect(recipients).toEqual(['admin-last-77']);
    expect(sentBodies[0]).not.toContain('ghp_secret1234567890abcdef');
    expect(sentBodies[0]).not.toContain('https://discord.com/api/webhooks/123/secret');

    // Within 30m cooldown -> suppressed
    const sentDuringCooldown = await notifyGuildAdminOfError(db, env, {
      guildId: 'guild-err',
      context: 'Rule "releases" notification delivery',
      errorMessage: 'Still failing',
      dedupeKey: 'rule:1',
      nowMs: t0 + 60_000
    });
    expect(sentDuringCooldown).toBe(false);
    expect(sentBodies).toHaveLength(1);

    // After 30m cooldown -> sends again
    const sentAfterCooldown = await notifyGuildAdminOfError(db, env, {
      guildId: 'guild-err',
      context: 'Rule "releases" notification delivery',
      errorMessage: 'Still failing',
      dedupeKey: 'rule:1',
      nowMs: t0 + DEFAULT_ERROR_DM_COOLDOWN_MS + 1000
    });
    expect(sentAfterCooldown).toBe(true);
    expect(sentBodies).toHaveLength(2);
  });

  it('falls back to BOT_ADD inviter or guild owner when no admin has interacted yet', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    const recipients: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/audit-logs')) {
        return new Response(
          JSON.stringify({
            audit_log_entries: [{ target_id: '111111111111111111', user_id: 'inviter-55' }]
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/users/@me/channels')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { recipient_id: string };
        recipients.push(parsed.recipient_id);
        return new Response(JSON.stringify({ id: 'dm-2' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-2/messages')) {
        return new Response(JSON.stringify({ id: 'msg-2' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const sent = await notifyGuildAdminOfError(db, env, {
      guildId: 'guild-fresh',
      context: 'GitHub polling for "octocat"',
      errorMessage: '403 Forbidden',
      dedupeKey: 'poll:octocat'
    });

    expect(sent).toBe(true);
    expect(recipients).toEqual(['inviter-55']);
  });
});
