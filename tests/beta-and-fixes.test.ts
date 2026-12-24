import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changelogCommand, statusCommand } from '../src/commands/info.js';
import type { CommandContext } from '../src/commands/types.js';
import { BotDatabase } from '../src/db/database.js';
import { appendBetaWipToPayload, formatBetaWipNotice } from '../src/discord/api.js';
import { InteractionType } from '../src/discord/types.js';
import * as verifyModule from '../src/discord/verify.js';
import { sendWelcomeDmIfNeeded } from '../src/discord/welcome.js';
import worker from '../src/worker.js';
import { getEncryptionKey, type WorkerEnv } from '../src/env.js';
import { GitHubClient } from '../src/github/client.js';
import { GitHubPoller } from '../src/github/poller.js';
import { encryptSecret } from '../src/utils/crypto.js';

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

function makeEnv(d1: D1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: d1,
    DISCORD_TOKEN: 'bot-token',
    DISCORD_CLIENT_ID: '111111111111111111',
    DISCORD_PUBLIC_KEY: '00'.repeat(32),
    ENCRYPTION_KEY: 'c'.repeat(64),
    ...overrides
  };
}

describe('v0.2.36 Fixes, Beta Branch & Welcome DM', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('/status fetches live GitHub /rate_limit with the server PAT instead of showing stale 60/60', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);
    const key = await getEncryptionKey(env);
    const patEnc = await encryptSecret('ghp_testpat123', key);

    await db.ensureGuildConfig('guild-pat', 300);
    await db.setGuildGithubToken('guild-pat', patEnc);
    await db.setMeta('github_rate_limit', JSON.stringify({ remaining: 60, limit: 60 }));

    let seenAuthHeader = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://api.github.com/rate_limit') {
        const headers = new Headers(init?.headers);
        seenAuthHeader = headers.get('Authorization') ?? '';
        return new Response(
          JSON.stringify({ resources: { core: { limit: 5000, remaining: 4987, reset: 1800000000 } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    });

    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: {
        waitUntil: () => {},
        passThroughOnException: () => {}
      } as unknown as ExecutionContext
    };

    const res = await statusCommand.execute(
      {
        id: 'int-status',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        guild_id: 'guild-pat'
      },
      ctx
    );

    const body = (await res.json()) as {
      data: { embeds: Array<{ fields: Array<{ name: string; value: string }> }> };
    };
    expect(seenAuthHeader).toBe('Bearer ghp_testpat123');
    const rateField = body.data.embeds[0]!.fields.find((f) => f.name === 'GitHub Rate Limit');
    expect(rateField?.value).toBe('4,987 / 5,000 (Server PAT)');
  });

  it('/changelog fetches the server selected BETA branch before falling back to release', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    await db.ensureGuildConfig('guild-beta', 300);
    await db.setGuildDeployBranch('guild-beta', 'BETA');

    const requestedUrls: string[] = [];
    let editedEmbedFooter = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes('/BETA/CHANGELOG.md')) {
        return new Response('## [0.2.36-beta] - 2026-12-19\n\n### Added\n- Beta feature\n', {
          status: 200
        });
      }
      if (url.includes('/messages/@original')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          embeds?: Array<{ footer?: { text?: string } }>;
        };
        editedEmbedFooter = parsed.embeds?.[0]?.footer?.text ?? '';
        return new Response(JSON.stringify({ id: 'msg' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const waitTasks: Promise<unknown>[] = [];
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: {
        waitUntil: (p: Promise<unknown>) => {
          waitTasks.push(p);
        },
        passThroughOnException: () => {}
      } as unknown as ExecutionContext
    };

    await changelogCommand.execute(
      {
        id: 'int-cl',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-cl',
        guild_id: 'guild-beta'
      },
      ctx
    );
    await Promise.all(waitTasks);

    expect(requestedUrls[0]).toContain('/BETA/CHANGELOG.md');
    expect(editedEmbedFooter).toContain('Branch: BETA');
  });

  it('appends WIP P.S. on beta branches and omits it on release', () => {
    expect(formatBetaWipNotice('release')).toBeNull();
    expect(formatBetaWipNotice(null)).toBeNull();
    expect(formatBetaWipNotice('BETA')).toContain('work in progress (WIP)');

    const betaPayload: { content?: string } = { content: 'Hello' };
    appendBetaWipToPayload(betaPayload, 'BETA');
    expect(betaPayload.content).toContain('Hello\n\n*P.S. You are on the `BETA` branch');

    const releasePayload: { content?: string } = { content: 'Hello' };
    appendBetaWipToPayload(releasePayload, 'release');
    expect(releasePayload.content).toBe('Hello');
  });

  it('delivers BETA branch PushEvents even when the same commit SHA was already seen on release', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);
    const key = await getEncryptionKey(env);
    const whTokenEnc = await encryptSecret('wh-tok', key);

    await db.ensureGuildConfig('guild-b', 300);
    await db.setDefaultChannelWebhook('guild-b', 'chan-1', 'wh-1', whTokenEnc);
    await db.setGuildDeployBranch('guild-b', 'BETA');

    const acct = await db.getTrackedAccountByLogin('guild-b', 'JustJade2007');
    await db.updateAccountPollState(acct!.id, { baselineInitialized: true });

    const sharedSha = 'deadbeef1234567890abcdef1234567890abcdef';
    // Simulate this commit already seen on `release`
    await db.markItemSeen(
      'guild-b',
      acct!.id,
      `commit:justjade2007/github-notification-bot:release:${sharedSha}`
    );

    const webhookPayloads: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('discord.com/api/v10/webhooks/wh-1/wh-tok')) {
        webhookPayloads.push(String(init?.body ?? ''));
        return new Response(null, { status: 204 });
      }
      if (url.includes('/users/JustJade2007/events/public')) {
        return new Response(
          JSON.stringify([
            {
              id: 'ev-beta-1',
              type: 'PushEvent',
              created_at: new Date().toISOString(),
              actor: { login: 'JustJade2007' },
              repo: { name: 'JustJade2007/Github-Notification-Bot' },
              payload: {
                ref: 'refs/heads/BETA',
                before: '0000000000000000000000000000000000000000',
                head: sharedSha,
                size: 1,
                commits: [{ sha: sharedSha, message: 'Beta push update' }]
              }
            }
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const poller = new GitHubPoller(db, new GitHubClient(), env);
    const summary = await poller.runPollCycle({ force: true, guildId: 'guild-b' });

    expect(summary.notificationsSent).toBe(1);
    expect(webhookPayloads).toHaveLength(1);
    expect(webhookPayloads[0]).toContain('work in progress (WIP)');
  });

  it('sends a one-time welcome DM with setup steps to the inviting admin', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    let dmRecipient = '';
    let sentMessageBody = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/audit-logs')) {
        return new Response(
          JSON.stringify({
            audit_log_entries: [{ target_id: '111111111111111111', user_id: 'admin-99' }]
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/users/@me/channels')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { recipient_id: string };
        dmRecipient = parsed.recipient_id;
        return new Response(JSON.stringify({ id: 'dm-chan-1' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-chan-1/messages')) {
        sentMessageBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ id: 'dm-msg-1' }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const first = await sendWelcomeDmIfNeeded(db, env, 'guild-new', 'fallback-user', 'Test Server');
    expect(first).toBe(true);
    expect(dmRecipient).toBe('admin-99');
    expect(sentMessageBody).toContain('/setup');
    expect(sentMessageBody).toContain('/rule create');

    // Second call is deduplicated
    const second = await sendWelcomeDmIfNeeded(db, env, 'guild-new', 'fallback-user', 'Test Server');
    expect(second).toBe(false);
  });

  it('shows updating notice on BETA worker during beta build without affecting release /stats or DND presence', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = { ...makeEnv(d1), DEPLOY_BRANCH: 'BETA' };

    const nowIso = new Date().toISOString();
    await db.setMeta('deploy_updating_version:BETA', '1.0.23');
    await db.setMeta('deploy_updating_since:BETA', nowIso);

    // BETA status is updating, release status & /stats remain false (no DND status change)
    expect(await db.getDeployUpdatingStatus(Date.now(), 'BETA')).toMatchObject({
      updating: true,
      targetVersion: '1.0.23'
    });
    expect(await db.getDeployUpdatingStatus(Date.now(), 'release')).toMatchObject({
      updating: false,
      targetVersion: null
    });

    const statsRes = await worker.fetch(
      new Request('https://example.workers.dev/stats'),
      { ...env, DEPLOY_BRANCH: 'release' },
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    const statsJson = (await statsRes.json()) as { updating: boolean };
    expect(statsJson.updating).toBe(false);

    // Interaction on BETA worker returns ephemeral Updating embed
    const payload = JSON.stringify({
      id: 'int-beta-upd',
      application_id: '111111111111111111',
      type: InteractionType.APPLICATION_COMMAND,
      token: 'tok',
      guild_id: 'guild-beta-1',
      data: { id: 'cmd', name: 'status' }
    });
    vi.spyOn(verifyModule, 'verifyDiscordRequest').mockResolvedValue({
      isValid: true,
      rawBody: payload
    });

    const betaRes = await worker.fetch(
      new Request('https://example.workers.dev/interactions', {
        method: 'POST',
        body: payload
      }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    const betaJson = (await betaRes.json()) as {
      data?: { embeds?: Array<{ title?: string; description?: string }> };
    };
    expect(betaJson.data?.embeds?.[0]?.title).toContain('(BETA) — Updating');
    expect(betaJson.data?.embeds?.[0]?.description).toContain('v1.0.23');
    expect(betaJson.data?.embeds?.[0]?.description).toContain('/config branch release');
  });
});
