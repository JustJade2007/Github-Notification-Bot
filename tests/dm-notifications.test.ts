import fs from 'node:fs';
import path from 'node:path';
import type { D1Database, D1PreparedStatement, D1Result, ExecutionContext } from '@cloudflare/workers-types';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configCommand, GITHUB_TOKEN_MODAL_ID } from '../src/commands/config.js';
import { historyCommand, settingsCommand, statusCommand } from '../src/commands/info.js';
import { ruleCommand } from '../src/commands/rule.js';
import { channelCommand, pollCommand, setupCommand } from '../src/commands/setup.js';
import { accountCommand } from '../src/commands/account.js';
import type { CommandContext } from '../src/commands/types.js';
import { BotDatabase } from '../src/db/database.js';
import {
  InteractionResponseType,
  InteractionType,
  type APIInteraction,
  type APIInteractionOption
} from '../src/discord/types.js';
import type { WorkerEnv } from '../src/env.js';
import { GitHubClient } from '../src/github/client.js';
import { GitHubPoller } from '../src/github/poller.js';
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
    prepare: (sql: string) => makeStatement(sql),
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      return Promise.all(statements.map((s) => s.all<T>()));
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    }
  } as unknown as D1Database;
}

const openDbs: Database.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
});

function createEnv(d1: D1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: d1,
    DISCORD_TOKEN: 'bot-token',
    DISCORD_CLIENT_ID: 'client-123',
    DISCORD_PUBLIC_KEY: '00'.repeat(32),
    ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    GITHUB_TOKEN: 'ghp_host_fallback_token_should_not_be_used_in_dms',
    DEPLOY_BRANCH: 'BETA',
    ...overrides
  };
}

function createDmInteraction(
  userId: string,
  name: string,
  options: APIInteractionOption[] = []
): APIInteraction {
  return {
    id: `int-${Date.now()}`,
    application_id: 'client-123',
    type: InteractionType.APPLICATION_COMMAND,
    token: 'interaction-token',
    user: { id: userId, username: 'dmuser' },
    data: { name, options }
  };
}

describe('Personal DM Notifications (BETA)', () => {
  it('supports DM /setup, /account, /rule, /config, /poll, /channel test, /settings, /history, and /status', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = createEnv(d1);

    const pendingPromises: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil: (p: Promise<unknown>) => {
        pendingPromises.push(p);
      },
      passThroughOnException: () => undefined
    } as unknown as ExecutionContext;

    const github = new GitHubClient();
    vi.spyOn(github, 'validateAccount').mockResolvedValue({
      login: 'JustJade2007',
      accountType: 'user',
      avatarUrl: 'https://avatars.githubusercontent.com/u/1',
      htmlUrl: 'https://github.com/JustJade2007'
    });
    vi.spyOn(github, 'fetchRepoDefaultBranch').mockResolvedValue('main');
    vi.spyOn(github, 'fetchRateLimit').mockResolvedValue({
      limit: 5000,
      remaining: 4999,
      resetAt: new Date(Date.now() + 3600_000).toISOString()
    });

    const ctx: CommandContext = { db, github, env, executionCtx };
    const userId = '555111222333';

    // /setup (interactive DM panel)
    const setupRes = await setupCommand.execute(createDmInteraction(userId, 'setup'), ctx);
    const setupBody = (await setupRes.json()) as {
      data: { embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }>; components: unknown[] };
    };
    expect(setupBody.data.embeds[0]?.title).toContain('Personal DM Setup');
    expect(setupBody.data.embeds[0]?.fields.some((f) => f.value === 'Direct Messages')).toBe(true);
    expect(setupBody.data.embeds[0]?.fields.some((f) => f.value.includes('10 minutes'))).toBe(true);
    // Channel select & interval select rows omitted in DM mode (only 2 button rows)
    expect(setupBody.data.components).toHaveLength(2);

    // /config poll-interval (locked to 600s)
    const intervalRes = await configCommand.execute(
      createDmInteraction(userId, 'config', [
        { name: 'poll-interval', type: 1, options: [{ name: 'seconds', type: 4, value: 120 }] }
      ]),
      ctx
    );
    const intervalBody = (await intervalRes.json()) as { data: { content: string } };
    expect(intervalBody.data.content).toContain('10 minutes (600 seconds)');

    // /poll blocked without personal PAT
    const blockedPollRes = await pollCommand.execute(createDmInteraction(userId, 'poll'), ctx);
    const blockedPollBody = (await blockedPollRes.json()) as { data: { content: string } };
    expect(blockedPollBody.data.content).toContain('requires your own GitHub Personal Access Token');

    // /config github-token modal + submit
    const modalRes = await configCommand.execute(
      createDmInteraction(userId, 'config', [{ name: 'github-token', type: 1, options: [] }]),
      ctx
    );
    const modalBody = (await modalRes.json()) as { type: number; data: { custom_id: string } };
    expect(modalBody.type).toBe(InteractionResponseType.MODAL);
    expect(modalBody.data.custom_id).toBe(GITHUB_TOKEN_MODAL_ID);

    await configCommand.handleModal!(
      {
        id: 'm1',
        application_id: 'client-123',
        type: InteractionType.MODAL_SUBMIT,
        token: 'tok',
        user: { id: userId, username: 'dmuser' },
        data: {
          custom_id: GITHUB_TOKEN_MODAL_ID,
          components: [{ type: 1, components: [{ type: 4, custom_id: 'github_pat_input', value: 'ghp_personal_dm_pat_123456' }] }]
        }
      },
      ctx
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/users/@me/channels')) {
        return new Response(JSON.stringify({ id: 'dm-chan-1' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-chan-1/messages') || url.includes('/messages/@original')) {
        return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // /account add & /account list
    await accountCommand.execute(
      createDmInteraction(userId, 'account', [
        { name: 'add', type: 1, options: [{ name: 'login', type: 3, value: 'JustJade2007' }] }
      ]),
      ctx
    );
    await Promise.all(pendingPromises.splice(0));

    const listAccRes = await accountCommand.execute(
      createDmInteraction(userId, 'account', [{ name: 'list', type: 1, options: [] }]),
      ctx
    );
    const listAccBody = (await listAccRes.json()) as { data: { embeds: Array<{ description: string }> } };
    expect(listAccBody.data.embeds[0]?.description).toContain('JustJade2007');

    // /rule create (server-only fields ignored) & /rule test (send: true -> DM)
    await ruleCommand.execute(
      createDmInteraction(userId, 'rule', [
        {
          name: 'create',
          type: 1,
          options: [
            { name: 'name', type: 3, value: 'my-dm-rule' },
            { name: 'account', type: 3, value: 'JustJade2007' },
            { name: 'events', type: 3, value: 'commits' },
            { name: 'role', type: 8, value: '999999' },
            { name: 'channel_id', type: 3, value: '123456789012345678' }
          ]
        }
      ]),
      ctx
    );
    await Promise.all(pendingPromises.splice(0));

    const createdRule = await db.getRuleByName(`dm:${userId}`, 'my-dm-rule');
    expect(createdRule).not.toBeNull();
    expect(createdRule?.roleIds).toEqual([]);
    expect(createdRule?.channelId).toBeNull();

    await ruleCommand.execute(
      createDmInteraction(userId, 'rule', [
        {
          name: 'test',
          type: 1,
          options: [
            { name: 'rule', type: 3, value: 'my-dm-rule' },
            { name: 'event', type: 3, value: 'commits' },
            { name: 'send', type: 5, value: true }
          ]
        }
      ]),
      ctx
    );
    await Promise.all(pendingPromises.splice(0));

    // /channel test in DM
    await channelCommand.execute(
      createDmInteraction(userId, 'channel', [{ name: 'test', type: 1, options: [] }]),
      ctx
    );
    await Promise.all(pendingPromises.splice(0));

    const dmMessageCalls = fetchMock.mock.calls.filter(([u]) =>
      u.toString().endsWith('/channels/dm-chan-1/messages')
    );
    expect(dmMessageCalls).toHaveLength(2);

    // /settings, /status, /history
    const settingsRes = await settingsCommand.execute(createDmInteraction(userId, 'settings'), ctx);
    const settingsBody = (await settingsRes.json()) as {
      data: { embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }> };
    };
    expect(settingsBody.data.embeds[0]?.title).toContain('DM Settings');
    expect(settingsBody.data.embeds[0]?.fields.some((f) => f.value === 'Personal PAT Configured')).toBe(true);

    const statusRes = await statusCommand.execute(createDmInteraction(userId, 'status'), ctx);
    const statusBody = (await statusRes.json()) as {
      data: { embeds: Array<{ fields: Array<{ name: string; value: string }> }> };
    };
    expect(statusBody.data.embeds[0]?.fields.some((f) => f.name === 'DM Branch')).toBe(true);

    const historyRes = await historyCommand.execute(
      createDmInteraction(userId, 'history', [{ name: 'changes', type: 1, options: [] }]),
      ctx
    );
    expect(historyRes.status).toBe(200);
  });

  it('skips DM polling without a personal PAT, enforces 600s interval, delivers via Bot DM when PAT is set, and updates /stats', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = createEnv(d1);

    await db.ensureGuildConfig('real-server-1', 300);
    await db.ensureGuildConfig('dm:7770001', 120);
    await db.setGuildDeployBranch('dm:7770001', 'BETA');

    const acc = await db.addTrackedAccount('dm:7770001', 'octocat', 'user');
    await db.updateAccountPollState(acc.id, {
      lastEventId: '100',
      etag: 'etag-1',
      baselineInitialized: true
    });
    await db.createRule({
      guildId: 'dm:7770001',
      accountId: acc.id,
      name: 'dm-commits',
      repoMode: 'all',
      repoList: [],
      events: ['commits'],
      branchMode: 'all',
      branchFilter: null,
      includePrereleases: false,
      roleIds: [],
      pingCooldownMinutes: 0,
      messageTemplate: null,
      embedColor: null,
      webhookName: null,
      channelId: null,
      webhookId: null,
      webhookTokenEnc: null
    });

    const github = new GitHubClient();
    const fetchEventsSpy = vi.spyOn(github, 'fetchAccountEvents').mockResolvedValue({
      notModified: false,
      etag: 'etag-2',
      events: [
        {
          id: '201',
          type: 'PushEvent',
          actor: { login: 'octocat' },
          repo: { name: 'octocat/Test-Repo', url: 'https://api.github.com/repos/octocat/Test-Repo' },
          payload: {
            ref: 'refs/heads/main',
            size: 1,
            commits: [{ sha: 'abc1234', message: 'feat: dm test', author: { name: 'Jade' } }]
          },
          created_at: new Date().toISOString()
        }
      ]
    });
    vi.spyOn(github, 'fetchAccountRepos').mockResolvedValue([]);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/users/@me/channels')) {
        return new Response(JSON.stringify({ id: 'dm-channel-777' }), { status: 200 });
      }
      if (url.endsWith('/channels/dm-channel-777/messages')) {
        return new Response(JSON.stringify({ id: 'dm-msg-1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Without personal PAT: skipped (never uses env.GITHUB_TOKEN)
    const poller = new GitHubPoller(db, github, env);
    const noPatSummary = await poller.runPollCycle({ force: true });
    expect(noPatSummary.accountsPolled).toBe(2);
    expect(noPatSummary.notificationsSent).toBe(0);
    expect(noPatSummary.details.some((d) => d.includes('personal GitHub PAT required'))).toBe(true);
    expect(fetchEventsSpy).not.toHaveBeenCalled();

    // 2. With personal PAT encrypted in D1: polls & delivers via Bot DM
    const { encryptSecret } = await import('../src/utils/crypto.js');
    const { getEncryptionKey } = await import('../src/env.js');
    const key = await getEncryptionKey(env);
    await db.setGuildGithubToken('dm:7770001', await encryptSecret('ghp_user_pat_12345', key));

    const withPatSummary = await poller.runPollCycle({ force: true });
    expect(withPatSummary.notificationsSent).toBe(1);
    expect(fetchEventsSpy).toHaveBeenCalledTimes(2);
    expect(fetchEventsSpy.mock.calls[0]?.[3]).toBe('ghp_user_pat_12345');

    // 3. Enforce 600s interval even if pollIntervalSeconds in DB was 120s
    const defaultAcc = (await db.getTrackedAccountByLogin('dm:7770001', 'JustJade2007'))!;
    const fiveMinutesAgo = new Date(Date.now() - 300_000).toISOString();
    await db.updateAccountPollState(defaultAcc.id, {
      lastEventId: '201',
      etag: 'etag-2',
      lastPolledAt: fiveMinutesAgo
    });
    await db.updateAccountPollState(acc.id, {
      lastEventId: '201',
      etag: 'etag-2',
      lastPolledAt: fiveMinutesAgo
    });
    const deferredSummary = await poller.runPollCycle({ force: false });
    expect(deferredSummary.accountsPolled).toBe(0);

    // 4. /stats excludes dm:% from servers, exposes dmUsers, and counts DM messages in messagesLast24h
    const statsRes = await worker.fetch(
      new Request('https://example.com/stats', { method: 'GET' }),
      env,
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext
    );
    const statsBody = (await statsRes.json()) as {
      servers: number;
      configuredServers: number;
      dmUsers: number;
      messagesLast24h: number;
      notificationsSent: number;
    };
    expect(statsBody.servers).toBe(1);
    expect(statsBody.configuredServers).toBe(1);
    expect(statsBody.dmUsers).toBe(1);
    expect(statsBody.messagesLast24h).toBe(1);
    expect(statsBody.notificationsSent).toBe(1);
  });

  it('auto-disables all DM rules when Discord returns 403 (DMs closed or bot blocked)', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = createEnv(d1);

    await db.ensureGuildConfig('dm:8880001', 600);
    await db.setGuildDeployBranch('dm:8880001', 'BETA');
    await db.setDefaultDmChannel('dm:8880001', 'dm-chan-closed');

    const { encryptSecret } = await import('../src/utils/crypto.js');
    const { getEncryptionKey } = await import('../src/env.js');
    const key = await getEncryptionKey(env);
    await db.setGuildGithubToken('dm:8880001', await encryptSecret('ghp_user_pat_888', key));

    const acc = await db.addTrackedAccount('dm:8880001', 'octocat', 'user');
    await db.updateAccountPollState(acc.id, {
      lastEventId: '100',
      etag: 'etag-1',
      baselineInitialized: true
    });
    const rule = await db.createRule({
      guildId: 'dm:8880001',
      accountId: acc.id,
      name: 'dm-403-rule',
      repoMode: 'all',
      repoList: [],
      events: ['commits'],
      branchMode: 'all',
      branchFilter: null,
      includePrereleases: false,
      roleIds: [],
      pingCooldownMinutes: 0,
      messageTemplate: null,
      embedColor: null,
      webhookName: null,
      channelId: null,
      webhookId: null,
      webhookTokenEnc: null
    });
    expect(rule.enabled).toBe(true);

    const github = new GitHubClient();
    vi.spyOn(github, 'fetchAccountEvents').mockResolvedValue({
      notModified: false,
      etag: 'etag-2',
      events: [
        {
          id: '202',
          type: 'PushEvent',
          actor: { login: 'octocat' },
          repo: { name: 'octocat/Test-Repo', url: 'https://api.github.com/repos/octocat/Test-Repo' },
          payload: {
            ref: 'refs/heads/main',
            size: 1,
            commits: [{ sha: 'def5678', message: 'fix: 403 test', author: { name: 'Jade' } }]
          },
          created_at: new Date().toISOString()
        }
      ]
    });
    vi.spyOn(github, 'fetchAccountRepos').mockResolvedValue([]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/channels/dm-chan-closed/messages')) {
          return new Response(JSON.stringify({ message: 'Cannot send messages to this user', code: 50007 }), {
            status: 403
          });
        }
        return new Response('{}', { status: 200 });
      })
    );

    const poller = new GitHubPoller(db, github, env);
    const summary = await poller.runPollCycle({ force: true });
    expect(summary.notificationsSent).toBe(0);

    const reloaded = await db.getRuleById(rule.id);
    expect(reloaded?.enabled).toBe(false);
  });

  it('allows DM /setup directly on the release branch without requiring /config branch BETA', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    const keyPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const pubHex = Array.from(pubRaw)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const env = createEnv(d1, {
      DISCORD_PUBLIC_KEY: pubHex,
      DEPLOY_BRANCH: 'release'
    });

    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({
      id: 'int-release-dm',
      application_id: 'client-123',
      type: InteractionType.APPLICATION_COMMAND,
      token: 'interaction-token',
      user: { id: '777888999', username: 'releasedmuser' },
      data: { name: 'setup', options: [] }
    });
    const message = new TextEncoder().encode(timestamp + body);
    const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', keyPair.privateKey, message));
    const sigHex = Array.from(sig)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const req = new Request('https://example.com/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Ed25519': sigHex,
        'X-Signature-Timestamp': timestamp
      },
      body
    });

    const dummyCtx = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined
    } as unknown as ExecutionContext;

    const res = await worker.fetch(req, env, dummyCtx);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { content?: string; embeds?: Array<{ title: string }> };
    };
    expect(json.data.content ?? '').not.toContain('currently in BETA');
    expect(json.data.embeds?.[0]?.title).toContain('Personal DM Setup');
    expect(await db.getGuildConfig('dm:777888999')).not.toBeNull();
  });
});
