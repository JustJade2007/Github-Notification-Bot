import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotDatabase } from '../src/db/database.js';
import { dispatchRuleBatch } from '../src/discord/dispatch.js';
import {
  DEFAULT_ERROR_DM_COOLDOWN_MS,
  SETUP_ALERT_COOLDOWN_MS,
  notifyGuildAdminOfError,
  notifyGuildAdminOfMissingSetup,
  recordLastGuildAdmin
} from '../src/discord/errorNotifier.js';
import { getEncryptionKey, type WorkerEnv } from '../src/env.js';
import { GitHubClient, SubrequestBudget } from '../src/github/client.js';
import { GitHubPoller } from '../src/github/poller.js';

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
      if (/\/guilds\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ id: 'guild-err' }), { status: 200 });
      }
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
      if (/\/guilds\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ id: 'guild-fresh' }), { status: 200 });
      }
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

  it('sends amber Setup Alert DMs with custom nextSteps and enforces 6h cooldown', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    await recordLastGuildAdmin(db, 'guild-setup-dm', 'admin-99');

    const sentPayloads: Array<{ embeds: Array<{ color: number; title: string; fields: Array<{ name: string; value: string }> }> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/guilds\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ id: 'guild-setup-dm' }), { status: 200 });
      }
      if (url.endsWith('/users/@me/channels')) {
        return new Response(JSON.stringify({ id: 'dm-setup' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-setup/messages')) {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ id: 'msg-setup' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const t0 = 1_700_000_000_000;
    const sent = await notifyGuildAdminOfMissingSetup(db, env, {
      guildId: 'guild-setup-dm',
      context: 'Missing GitHub Personal Access Token (PAT)',
      errorMessage: '60 req/hr limit exceeded',
      dedupeKey: 'setup:missing_pat',
      nextSteps: ['• Run `/setup` and click **Set GitHub PAT**'],
      nowMs: t0
    });

    expect(sent).toBe(true);
    expect(sentPayloads[0]?.embeds[0]?.color).toBe(0xf39c12);
    expect(sentPayloads[0]?.embeds[0]?.title).toBe('GitHub Notification Bot — Setup Alert');
    expect(
      sentPayloads[0]?.embeds[0]?.fields.find((f) => f.name === 'Suggested Next Steps')?.value
    ).toContain('Set GitHub PAT');

    // Suppressed within 6h cooldown
    expect(
      await notifyGuildAdminOfMissingSetup(db, env, {
        guildId: 'guild-setup-dm',
        context: 'Missing GitHub Personal Access Token (PAT)',
        errorMessage: '60 req/hr limit exceeded',
        dedupeKey: 'setup:missing_pat',
        nowMs: t0 + 60 * 60 * 1000
      })
    ).toBe(false);

    // Allowed after 6h cooldown
    expect(
      await notifyGuildAdminOfMissingSetup(db, env, {
        guildId: 'guild-setup-dm',
        context: 'Missing GitHub Personal Access Token (PAT)',
        errorMessage: '60 req/hr limit exceeded',
        dedupeKey: 'setup:missing_pat',
        nowMs: t0 + SETUP_ALERT_COOLDOWN_MS + 1000
      })
    ).toBe(true);
  });

  it('alerts admin via DM during poll when default channel or GitHub PAT is missing', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    await db.ensureGuildConfig('guild-missing', 120);
    const accounts = await db.listTrackedAccounts('guild-missing');
    await db.updateAccountPollState(accounts[0]!.id, { baselineInitialized: true });
    await recordLastGuildAdmin(db, 'guild-missing', 'admin-missing-1');

    const dmMessages: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/guilds\/[^/]+$/.test(url)) {
        return new Response(JSON.stringify({ id: 'guild-missing' }), { status: 200 });
      }
      if (url.endsWith('/users/@me/channels')) {
        return new Response(JSON.stringify({ id: 'dm-poll' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-poll/messages')) {
        dmMessages.push(String(init?.body ?? ''));
        return new Response(JSON.stringify({ id: 'msg-poll' }), { status: 200 });
      }
      if (url.includes('/events/public')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '59' }
        });
      }
      // Supplemental repo/commit poll hits 403 rate limit without PAT
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0' }
      });
    });

    const poller = new GitHubPoller(db, new GitHubClient(), env);
    await poller.runPollCycle({ force: true, guildId: 'guild-missing' });

    const combined = dmMessages.join('\n');
    expect(combined).toContain('Missing Notification Channel');
    expect(combined).toContain('Missing GitHub Personal Access Token (PAT)');
    expect(combined).toContain('Set GitHub PAT');
  });

  it('auto-pauses rules, clears pending queue, and suppresses error DMs when bot is removed from a server', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    await db.ensureGuildConfig('guild-removed', 120);
    await db.setDefaultChannelWebhook('guild-removed', 'chan-1', 'wh-1', 'enc-tok');
    await recordLastGuildAdmin(db, 'guild-removed', 'admin-removed-1');
    const rule = (await db.listRulesForGuild('guild-removed'))[0]!;
    await db.enqueuePendingNotification({
      guildId: 'guild-removed',
      ruleId: rule.id,
      channelId: 'chan-1',
      webhookId: 'wh-1',
      webhookTokenEnc: 'enc-tok',
      payloadJson: JSON.stringify({ content: 'hello', embeds: [] }),
      nextRetryAt: '2020-01-01T00:00:00.000Z',
      lastError: '404'
    });

    let dmAttempted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/guilds\/guild-removed$/.test(url)) {
        return new Response(JSON.stringify({ message: 'Unknown Guild' }), { status: 404 });
      }
      if (url.endsWith('/users/@me/channels') || url.includes('/messages')) {
        dmAttempted = true;
      }
      return new Response('Missing Access', { status: 403 });
    });

    const sent = await notifyGuildAdminOfError(db, env, {
      guildId: 'guild-removed',
      context: 'Rule "Bot Release Updates" notification delivery',
      errorMessage: 'Failed to access channel (403)'
    });

    expect(sent).toBe(false);
    expect(dmAttempted).toBe(false);
    const updatedRules = await db.listRulesForGuild('guild-removed');
    expect(updatedRules.every((r) => !r.enabled)).toBe(true);
    const due = await db.listDuePendingNotifications('2099-01-01T00:00:00.000Z', 10, 10);
    expect(due.filter((d) => d.guildId === 'guild-removed')).toHaveLength(0);
  });

  it('auto-pauses rules and suppresses DM during dispatchRuleBatch when bot was kicked', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    const cfg = await db.ensureGuildConfig('guild-kicked', 120);
    await db.setDefaultChannelWebhook('guild-kicked', 'chan-1', 'wh-1', 'enc-tok');
    const rule = (await db.listRulesForGuild('guild-kicked'))[0]!;
    const encryptionKey = await getEncryptionKey(env);
    const errors: string[] = [];

    let dmAttempted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/guilds\/guild-kicked$/.test(url)) {
        return new Response(JSON.stringify({ message: 'Missing Access' }), { status: 403 });
      }
      if (url.endsWith('/users/@me/channels')) {
        dmAttempted = true;
      }
      return new Response('Invalid Webhook Token', { status: 401 });
    });

    const sentCount = await dispatchRuleBatch({
      db,
      env,
      updates: [
        {
          itemKey: 'u1',
          accountLogin: 'JustJade2007',
          repoFullName: 'JustJade2007/Github-Notification-Bot',
          repoShortName: 'Github-Notification-Bot',
          repoUrl: 'https://github.com/JustJade2007/Github-Notification-Bot',
          eventType: 'commits',
          title: '1 commit',
          description: 'test',
          url: 'https://github.com/JustJade2007/Github-Notification-Bot',
          timestamp: new Date().toISOString(),
          authorLogin: 'JustJade2007',
          authorAvatarUrl: null,
          authorUrl: null,
          branch: 'release',
          tag: null,
          isPrerelease: false
        }
      ],
      rule,
      guildConfig: { ...cfg, defaultChannelId: 'chan-1', defaultWebhookId: null, defaultWebhookTokenEnc: null },
      encryptionKey,
      budget: new SubrequestBudget(20),
      errors
    });

    expect(sentCount).toBe(0);
    expect(errors).toEqual([]);
    expect(dmAttempted).toBe(false);
    expect((await db.listRulesForGuild('guild-kicked')).every((r) => !r.enabled)).toBe(true);
  });

  it('does not disable rules on transient Discord 500 when checking guild membership', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    await db.ensureGuildConfig('guild-transient', 120);
    await recordLastGuildAdmin(db, 'guild-transient', 'admin-tr-1');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (/\/guilds\/guild-transient$/.test(url)) {
        return new Response('Internal Server Error', { status: 500 });
      }
      if (url.endsWith('/users/@me/channels')) {
        return new Response(JSON.stringify({ id: 'dm-tr' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-tr/messages')) {
        return new Response(JSON.stringify({ id: 'msg-tr' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const sent = await notifyGuildAdminOfError(db, env, {
      guildId: 'guild-transient',
      context: 'Rule check',
      errorMessage: 'Transient error'
    });

    expect(sent).toBe(true);
    expect((await db.listRulesForGuild('guild-transient')).some((r) => r.enabled)).toBe(true);
  });
});
