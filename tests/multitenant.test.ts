import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountCommand } from '../src/commands/account.js';
import { ruleCommand } from '../src/commands/rule.js';
import { pollCommand } from '../src/commands/setup.js';
import type { CommandContext } from '../src/commands/types.js';
import { BotDatabase } from '../src/db/database.js';
import { DiscordWebhookError, sendWebhookNotification } from '../src/discord/api.js';
import { InteractionType } from '../src/discord/types.js';
import { getEncryptionKey, type WorkerEnv } from '../src/env.js';
import { GitHubClient, SubrequestBudget } from '../src/github/client.js';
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
    ENCRYPTION_KEY: 'a'.repeat(64),
    ...overrides
  };
}

describe('Phase 1 Multi-Tenant Safety & Free-Tier Optimizations', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('scopes /poll to the invoking guild and enforces per-guild cooldown', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    await db.ensureGuildConfig('guild-a', 300);
    await db.ensureGuildConfig('guild-b', 300);
    await db.addTrackedAccount('guild-b', 'octocat', 'user');

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes('discord.com/api/v10/webhooks/')) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const waitTasks: Promise<unknown>[] = [];
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env: makeEnv(d1),
      executionCtx: {
        waitUntil: (p: Promise<unknown>) => {
          waitTasks.push(p);
        },
        passThroughOnException: () => {}
      } as unknown as ExecutionContext
    };

    const res1 = await pollCommand.execute(
      {
        id: 'int-1',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-1',
        guild_id: 'guild-a',
        member: { user: { id: 'u1', username: 'admin' }, roles: [], permissions: '8' }
      },
      ctx
    );
    expect(res1.status).toBe(200);
    await Promise.all(waitTasks);

    // Must not have polled guild-b's octocat account
    expect(requestedUrls.some((u) => u.includes('/users/octocat/'))).toBe(false);

    // Immediate second /poll in guild-a must be rejected by cooldown
    const res2 = await pollCommand.execute(
      {
        id: 'int-2',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-2',
        guild_id: 'guild-a',
        member: { user: { id: 'u1', username: 'admin' }, roles: [], permissions: '8' }
      },
      ctx
    );
    const body2 = (await res2.json()) as { data: { content: string } };
    expect(body2.data.content).toContain('Please wait');

    // Bypass user ID 693889331009552395 can run /poll without cooldown
    const resBypass = await pollCommand.execute(
      {
        id: 'int-3',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-3',
        guild_id: 'guild-a',
        member: { user: { id: '693889331009552395', username: 'owner' }, roles: [], permissions: '8' }
      },
      ctx
    );
    const bodyBypass = (await resBypass.json()) as { type: number; data?: { content?: string } };
    expect(bodyBypass.type).toBe(5); // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
    await Promise.all(waitTasks);
  });

  it('enforces per-guild account and rule quotas', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    await db.ensureGuildConfig('guild-q', 300);

    // Add 1 more account so total = 2 (including auto-seeded JustJade2007)
    const acct2 = await db.addTrackedAccount('guild-q', 'octocat', 'user');

    const edits: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/messages/@original')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { content?: string };
        if (parsed.content) edits.push(parsed.content);
        return new Response(JSON.stringify({ id: 'msg' }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const waitTasks: Promise<unknown>[] = [];
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env: makeEnv(d1, { MAX_ACCOUNTS_PER_GUILD: '2', MAX_RULES_PER_GUILD: '2' }),
      executionCtx: {
        waitUntil: (p: Promise<unknown>) => {
          waitTasks.push(p);
        },
        passThroughOnException: () => {}
      } as unknown as ExecutionContext
    };

    await accountCommand.execute(
      {
        id: 'int-acct',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-acct',
        guild_id: 'guild-q',
        member: { user: { id: 'u1', username: 'admin' }, roles: [], permissions: '8' },
        data: {
          name: 'account',
          options: [{ name: 'add', type: 1, options: [{ name: 'login', type: 3, value: 'torvalds' }] }]
        }
      },
      ctx
    );
    await Promise.all(waitTasks);
    expect(edits[0]).toContain('maximum of **2** tracked GitHub accounts');

    // Add 1 more rule so total = 2 (including auto-seeded Bot Release Updates)
    await db.createRule({
      guildId: 'guild-q',
      accountId: acct2.id,
      name: 'rule-2',
      repoMode: 'all',
      repoList: [],
      events: ['commits']
    });

    await ruleCommand.execute(
      {
        id: 'int-rule',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-rule',
        guild_id: 'guild-q',
        member: { user: { id: 'u1', username: 'admin' }, roles: [], permissions: '8' },
        data: {
          name: 'rule',
          options: [
            {
              name: 'create',
              type: 1,
              options: [
                { name: 'name', type: 3, value: 'rule-3' },
                { name: 'account', type: 3, value: 'octocat' },
                { name: 'events', type: 3, value: 'commits' }
              ]
            }
          ]
        }
      },
      ctx
    );
    await Promise.all(waitTasks);
    expect(edits[1]).toContain('maximum of **2** notification rules');
  });

  it('deduplicates GitHub GETs across guilds and stops cleanly at subrequest budget in oldest-first order', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('guild-1', 300);
    await db.ensureGuildConfig('guild-2', 300);
    await db.ensureGuildConfig('guild-3', 300);
    // Add a unique account to guild-3 with newer last_polled_at so JustJade2007 (never polled) goes first
    const acct3 = await db.addTrackedAccount('guild-3', 'torvalds', 'user');
    await db.updateAccountPollState(acct3.id, { lastPolledAt: '2020-01-01T00:00:00.000Z' });

    const fetchCalls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push(url);
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', etag: '"etag-1"' }
      });
    });

    // Budget of 8 subrequests: JustJade2007 is shared by all 3 guilds so it is fetched once (5 subrequests) and cached for guild-2 & guild-3!
    const poller = new GitHubPoller(
      db,
      new GitHubClient(),
      makeEnv(d1, { POLL_SUBREQUEST_BUDGET: '8' })
    );
    const summary = await poller.runPollCycle();

    expect(summary.errors).toEqual([]);
    // All 3 JustJade2007 accounts were polled using deduplicated cached responses!
    expect(summary.accountsPolled).toBeGreaterThanOrEqual(3);
    const justJadeEventCalls = fetchCalls.filter((u) => u.includes('/users/JustJade2007/events/public'));
    expect(justJadeEventCalls).toHaveLength(1);
    expect(fetchCalls.length).toBeLessThanOrEqual(8);
  });

  it('retries 429/5xx in sendWebhookNotification and enqueues/drains pending_notifications on outage', async () => {
    // 1. Inline 429 retry succeeds on 2nd attempt
    let callCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ retry_after: 0.01 }), {
          status: 429,
          headers: { 'retry-after': '0.01' }
        });
      }
      return new Response(null, { status: 204 });
    });

    const budget = new SubrequestBudget(10);
    await sendWebhookNotification(
      'wh-1',
      'tok-1',
      { embeds: [{ title: 'Test' }] },
      { onSubrequest: () => budget.consume(1), sleep: async () => {} }
    );
    expect(callCount).toBe(2);
    expect(budget.used).toBe(2);

    // 2. Non-transient 404 throws DiscordWebhookError with status 404
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Unknown Webhook', { status: 404 }));
    await expect(
      sendWebhookNotification('wh-1', 'tok-1', { embeds: [{ title: 'Test' }] })
    ).rejects.toMatchObject({ name: 'DiscordWebhookError', status: 404 });
    expect(DiscordWebhookError).toBeDefined();

    // 3. Pending queue enqueue + drain in next cron cycle
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    await db.ensureGuildConfig('guild-q2', 300);
    const env = makeEnv(d1);
    const key = await getEncryptionKey(env);
    const tokenEnc = await encryptSecret('wh-secret', key);

    await db.enqueuePendingNotification({
      guildId: 'guild-q2',
      ruleId: null,
      channelId: 'chan-1',
      webhookId: 'wh-1',
      webhookTokenEnc: tokenEnc,
      payloadJson: JSON.stringify({ embeds: [{ title: 'Queued Alert' }] }),
      nextRetryAt: new Date(Date.now() - 1000).toISOString(),
      lastError: '503 Service Unavailable'
    });

    const webhookPosts: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('discord.com/api/v10/webhooks/wh-1/')) {
        webhookPosts.push(url);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const poller = new GitHubPoller(db, new GitHubClient(), env);
    const summary = await poller.runPollCycle();

    expect(webhookPosts).toHaveLength(1);
    expect(summary.notificationsSent).toBe(1);
    const remaining = await db.listDuePendingNotifications(new Date(Date.now() + 60_000).toISOString(), 5);
    expect(remaining).toHaveLength(0);
  });

  it('uses cached webhook directly without ensureChannelWebhook and recreates on 404', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);
    const key = await getEncryptionKey(env);
    const oldTokenEnc = await encryptSecret('old-wh-token', key);

    await db.ensureGuildConfig('guild-wh', 300);
    await db.setDefaultChannelWebhook('guild-wh', 'chan-1', 'wh-old', oldTokenEnc);
    const acct = await db.getTrackedAccountByLogin('guild-wh', 'JustJade2007');
    expect(acct).not.toBeNull();
    // Mark baseline initialized and adjust rule to match all branches/repos on commits
    await db.updateAccountPollState(acct!.id, { baselineInitialized: true });
    const rules = await db.listRulesForGuild('guild-wh');
    await db.updateRule(rules[0]!.id, {
      repoMode: 'all',
      branchMode: 'all',
      events: ['releases']
    });

    const discordCalls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('discord.com/api/v10/')) {
        discordCalls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.endsWith('/webhooks/wh-old/old-wh-token')) {
          return new Response('Unknown Webhook', { status: 404 });
        }
        if (url.endsWith('/channels/chan-1')) {
          return new Response(JSON.stringify({ id: 'chan-1', type: 0, guild_id: 'guild-wh' }), {
            status: 200
          });
        }
        if (url.endsWith('/channels/chan-1/webhooks') && init?.method !== 'POST') {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.endsWith('/channels/chan-1/webhooks') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'wh-new', token: 'new-wh-token' }), {
            status: 200
          });
        }
        if (url.endsWith('/webhooks/wh-new/new-wh-token')) {
          return new Response(null, { status: 204 });
        }
      }
      if (url.includes('/events')) {
        return new Response(
          JSON.stringify([
            {
              id: 'ev-rel-1',
              type: 'ReleaseEvent',
              created_at: new Date().toISOString(),
              actor: { login: 'JustJade2007' },
              repo: { name: 'JustJade2007/Github-Notification-Bot' },
              payload: {
                action: 'published',
                release: {
                  id: 99,
                  tag_name: 'v0.2.34',
                  name: 'v0.2.34',
                  body: 'Release notes',
                  prerelease: false,
                  html_url: 'https://github.com/JustJade2007/Github-Notification-Bot/releases/tag/v0.2.34'
                }
              }
            }
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const poller = new GitHubPoller(db, new GitHubClient(), env);
    const summary = await poller.runPollCycle({ force: true, guildId: 'guild-wh' });

    expect(summary.notificationsSent).toBe(1);
    // Tried cached webhook first, got 404, recreated wh-new, and sent to wh-new
    expect(discordCalls[0]).toContain('/webhooks/wh-old/old-wh-token');
    expect(discordCalls.some((c) => c.includes('POST https://discord.com/api/v10/channels/chan-1/webhooks'))).toBe(true);
    expect(discordCalls.some((c) => c.includes('/webhooks/wh-new/new-wh-token'))).toBe(true);

    const updatedGuild = await db.getGuildConfig('guild-wh');
    expect(updatedGuild?.defaultWebhookId).toBe('wh-new');
  });

  it('prunes seen_items at most once per 24h during cron runs', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    const pruneSpy = vi.spyOn(db, 'pruneSeenItems');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }));

    const poller = new GitHubPoller(db, new GitHubClient(), env);
    await poller.runPollCycle();
    expect(pruneSpy).toHaveBeenCalledTimes(1);

    // Second run immediately after should skip pruning
    await poller.runPollCycle();
    expect(pruneSpy).toHaveBeenCalledTimes(1);
  });

  it('scopes scheduled cron polling to guilds matching DEPLOY_BRANCH', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('guild-rel', 300);
    await db.ensureGuildConfig('guild-beta', 300);
    await db.setGuildDeployBranch('guild-beta', 'BETA');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }));

    // BETA worker only polls guild-beta (1 account), skipping guild-rel
    const betaPoller = new GitHubPoller(
      db,
      new GitHubClient(),
      makeEnv(d1, { DEPLOY_BRANCH: 'BETA' })
    );
    const betaSummary = await betaPoller.runPollCycle();
    expect(betaSummary.accountsPolled).toBe(1);

    // release worker only polls guild-rel (1 account), skipping guild-beta
    const releasePoller = new GitHubPoller(
      db,
      new GitHubClient(),
      makeEnv(d1, { DEPLOY_BRANCH: 'release' })
    );
    const releaseSummary = await releasePoller.runPollCycle();
    expect(releaseSummary.accountsPolled).toBe(1);
  });

  it('reserves subrequest budget for rule matching and Discord dispatch when supplemental polls exhaust quota', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1, { POLL_SUBREQUEST_BUDGET: '10' });

    await db.ensureGuildConfig('guild-budget', 300);
    await db.setDefaultChannelWebhook('guild-budget', 'chan-1', 'wh-1', await encryptSecret('tok-1', await getEncryptionKey(env)));
    const account = (await db.getTrackedAccountByLogin('guild-budget', 'JustJade2007'))!;
    await db.updateAccountPollState(account.id, { baselineInitialized: true });

    // Create multiple rules covering releases, workflows, and commits across many repos
    await db.createRule({
      guildId: 'guild-budget',
      accountId: account.id,
      name: 'Releases All',
      repoMode: 'all',
      repoList: [],
      events: ['releases'],
      branchMode: 'all',
      branchFilter: null,
      includePrereleases: true,
      roleIds: [],
      messageTemplate: null,
      embedColor: null,
      webhookName: null,
      channelId: 'chan-1',
      webhookId: 'wh-1',
      webhookTokenEnc: await encryptSecret('tok-1', await getEncryptionKey(env)),
      showPreviews: true,
      imageUrl: null,
      accountScope: 'repos'
    });
    await db.createRule({
      guildId: 'guild-budget',
      accountId: account.id,
      name: 'Test Repo Commits',
      repoMode: 'include',
      repoList: ['Test-Repo'],
      events: ['commits', 'workflows'],
      branchMode: 'default',
      branchFilter: null,
      includePrereleases: false,
      roleIds: [],
      messageTemplate: null,
      embedColor: null,
      webhookName: null,
      channelId: 'chan-1',
      webhookId: 'wh-1',
      webhookTokenEnc: await encryptSecret('tok-1', await getEncryptionKey(env)),
      showPreviews: true,
      imageUrl: null,
      accountScope: 'repos'
    });

    const repoList = Array.from({ length: 10 }, (_, i) => ({ full_name: `JustJade2007/Repo-${i}` }));
    const nowIso = new Date().toISOString();
    let discordWebhookCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/webhooks/wh-1/tok-1')) {
        discordWebhookCalls += 1;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/users/JustJade2007/events')) {
        return new Response(
          JSON.stringify([
            {
              id: 'evt-push-1',
              type: 'PushEvent',
              actor: { login: 'JustJade2007', avatar_url: 'https://example.com/a.png' },
              repo: { name: 'JustJade2007/Test-Repo' },
              created_at: nowIso,
              payload: {
                ref: 'refs/heads/main',
                before: '0000000',
                head: 'abcdef1234567',
                size: 1,
                commits: [
                  { sha: 'abcdef1234567', message: 'test push', author: { name: 'JustJade2007' } }
                ]
              }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/repos?')) {
        return new Response(JSON.stringify(repoList), { status: 200 });
      }
      if (url.endsWith('/repos/JustJade2007/Test-Repo')) {
        return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const poller = new GitHubPoller(db, new GitHubClient(), env);
    const summary = await poller.runPollCycle({ force: true, guildId: 'guild-budget' });

    expect(summary.accountsPolled).toBe(1);
    expect(summary.notificationsSent).toBe(1);
    expect(discordWebhookCalls).toBe(1);

    const updatedAccount = (await db.listTrackedAccounts('guild-budget'))[0];
    expect(updatedAccount?.lastPolledAt).toBeTruthy();
  });
});
