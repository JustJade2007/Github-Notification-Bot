import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { snoozeCommand } from '../src/commands/snooze.js';
import { BotDatabase } from '../src/db/database.js';
import type { NotificationSnooze } from '../src/db/types.js';
import { sendWebhookNotification } from '../src/discord/api.js';
import { dispatchRuleBatch } from '../src/discord/dispatch.js';
import {
  ApplicationCommandOptionType,
  InteractionResponseType,
  InteractionType,
  type APIInteraction
} from '../src/discord/types.js';
import { getEncryptionKey, type WorkerEnv } from '../src/env.js';
import { GitHubClient, SubrequestBudget } from '../src/github/client.js';
import { flushDueSnoozedUpdates } from '../src/github/poller.js';
import type { GitHubUpdate } from '../src/github/types.js';
import {
  evaluateSnoozesForUpdate,
  formatSnoozeDuration,
  normalizeSnoozeTarget,
  parseSnoozeDuration,
  snoozeMatchesUpdate
} from '../src/rules/snooze.js';
import { encryptSecret } from '../src/utils/crypto.js';

vi.mock('../src/discord/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/discord/api.js')>();
  return {
    ...actual,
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
    sendWebhookNotification: vi.fn().mockResolvedValue({ ok: true, status: 204 }),
    isBotInGuild: vi.fn().mockResolvedValue(true)
  };
});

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
      async raw<T = unknown[]>(): Promise<T[]> {
        return stmt.raw(true).all(...params) as T[];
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
      }
    } as unknown as D1PreparedStatement;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const out: D1Result<T>[] = [];
      for (const s of statements) out.push(await s.run<T>());
      return out;
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    }
  } as unknown as D1Database;
}

function makeEnv(db: D1Database): WorkerEnv {
  return {
    DB: db,
    DISCORD_TOKEN: 'discord-bot-token',
    DISCORD_CLIENT_ID: 'client-123',
    DISCORD_PUBLIC_KEY: '00'.repeat(32),
    ENCRYPTION_KEY: '11'.repeat(32),
    DEPLOY_BRANCH: 'release'
  };
}

function makeUpdate(overrides: Partial<GitHubUpdate> = {}): GitHubUpdate {
  return {
    itemKey: `event:${Math.random().toString(36).slice(2)}`,
    accountLogin: 'OctoOrg',
    repoFullName: 'OctoOrg/WebApp',
    repoShortName: 'WebApp',
    repoUrl: 'https://github.com/OctoOrg/WebApp',
    eventType: 'commits',
    title: '1 new commit pushed to WebApp:main',
    description: '`abc1234` feat: initial',
    url: 'https://github.com/OctoOrg/WebApp/commit/abc123456789',
    authorLogin: 'alice',
    authorAvatarUrl: null,
    authorUrl: null,
    branch: 'main',
    defaultBranch: 'main',
    tag: null,
    isPrerelease: false,
    timestamp: new Date().toISOString(),
    commits: [
      {
        sha: 'abc1234',
        message: 'feat: initial',
        url: 'https://github.com/OctoOrg/WebApp/commit/abc123456789',
        authorName: 'alice'
      }
    ],
    totalCommits: 1,
    ...overrides
  };
}

function makeSnoozeCommandInteraction(
  subcommand: string,
  options: Array<{ name: string; type: number; value: string | boolean }>,
  permissions = '8'
): APIInteraction {
  return {
    id: 'int-1',
    application_id: 'client-123',
    type: InteractionType.APPLICATION_COMMAND,
    token: 'tok-1',
    guild_id: 'guild-1',
    channel_id: 'chan-1',
    member: {
      user: { id: 'user-1', username: 'admin' },
      roles: [],
      permissions
    },
    data: {
      id: 'cmd-1',
      name: 'snooze',
      options: [
        {
          name: subcommand,
          type: ApplicationCommandOptionType.SUB_COMMAND,
          options: options.map((o) => ({
            name: o.name,
            type: o.type,
            value: o.value
          }))
        }
      ]
    }
  };
}

function makeExecutionCtx(): { ctx: ExecutionContext; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
      passThroughOnException() {}
    } as unknown as ExecutionContext
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('snooze helpers', () => {
  it('parses and formats snooze durations within [1m, 30d]', () => {
    expect(parseSnoozeDuration('15m')).toBe(15 * 60_000);
    expect(parseSnoozeDuration('2h30m')).toBe((2 * 60 + 30) * 60_000);
    expect(parseSnoozeDuration('1d 4h')).toBe(28 * 3_600_000);
    expect(parseSnoozeDuration('45')).toBe(45 * 60_000);
    expect(parseSnoozeDuration('1w')).toBe(7 * 86_400_000);

    expect(parseSnoozeDuration('0m')).toBeNull();
    expect(parseSnoozeDuration('-5m')).toBeNull();
    expect(parseSnoozeDuration('31d')).toBeNull();
    expect(parseSnoozeDuration('soon')).toBeNull();

    expect(formatSnoozeDuration(150 * 60_000)).toBe('2h 30m');
    expect(formatSnoozeDuration(26 * 3_600_000)).toBe('1d 2h');
  });

  it('normalizes repo and user snooze targets', () => {
    expect(normalizeSnoozeTarget('repo', ' https://github.com/OctoOrg/WebApp/ ')).toEqual({
      value: 'octoorg/webapp',
      label: 'OctoOrg/WebApp'
    });
    expect(normalizeSnoozeTarget('user', '@AliceDev')).toEqual({
      value: 'alicedev',
      label: 'AliceDev'
    });
  });

  it('matches rule, repo (full, short, wildcard), and user (account, author, owner) snoozes', () => {
    const update = makeUpdate();
    const base: Omit<NotificationSnooze, 'targetType' | 'targetValue'> = {
      id: 1,
      guildId: 'g1',
      targetLabel: 'x',
      mode: 'queue',
      snoozeUntil: new Date(Date.now() + 60_000).toISOString(),
      createdByUserId: 'u1',
      createdByTag: 'u1',
      createdAt: '',
      updatedAt: ''
    };

    expect(snoozeMatchesUpdate({ ...base, targetType: 'rule', targetValue: '7' }, { id: 7 }, update)).toBe(true);
    expect(snoozeMatchesUpdate({ ...base, targetType: 'rule', targetValue: '8' }, { id: 7 }, update)).toBe(false);

    expect(snoozeMatchesUpdate({ ...base, targetType: 'repo', targetValue: 'octoorg/webapp' }, { id: 7 }, update)).toBe(true);
    expect(snoozeMatchesUpdate({ ...base, targetType: 'repo', targetValue: 'webapp' }, { id: 7 }, update)).toBe(true);
    expect(snoozeMatchesUpdate({ ...base, targetType: 'repo', targetValue: 'octoorg/*' }, { id: 7 }, update)).toBe(true);
    expect(snoozeMatchesUpdate({ ...base, targetType: 'repo', targetValue: 'other/*' }, { id: 7 }, update)).toBe(false);

    expect(snoozeMatchesUpdate({ ...base, targetType: 'user', targetValue: 'octoorg' }, { id: 7 }, update)).toBe(true);
    expect(snoozeMatchesUpdate({ ...base, targetType: 'user', targetValue: 'alice' }, { id: 7 }, update)).toBe(true);
    expect(snoozeMatchesUpdate({ ...base, targetType: 'user', targetValue: 'bob' }, { id: 7 }, update)).toBe(false);
  });

  it('gives ignore precedence over queue and picks latest deliverAfter among queues', () => {
    const now = Date.now();
    const t1 = new Date(now + 60_000).toISOString();
    const t2 = new Date(now + 300_000).toISOString();
    const update = makeUpdate();

    const q1: NotificationSnooze = {
      id: 1,
      guildId: 'g1',
      targetType: 'rule',
      targetValue: '1',
      targetLabel: 'Rule 1',
      mode: 'queue',
      snoozeUntil: t1,
      createdByUserId: 'u',
      createdByTag: 'u',
      createdAt: '',
      updatedAt: ''
    };
    const q2: NotificationSnooze = { ...q1, id: 2, targetType: 'repo', targetValue: 'webapp', snoozeUntil: t2 };
    const ig: NotificationSnooze = { ...q1, id: 3, targetType: 'user', targetValue: 'alice', mode: 'ignore' };

    const queueRes = evaluateSnoozesForUpdate([q1, q2], { id: 1 }, update, now);
    expect(queueRes.action).toBe('queue');
    if (queueRes.action === 'queue') {
      expect(queueRes.deliverAfter).toBe(t2);
    }

    const ignoreRes = evaluateSnoozesForUpdate([q1, ig], { id: 1 }, update, now);
    expect(ignoreRes.action).toBe('ignore');
  });
});

describe('snooze dispatch, flush, and /snooze command', () => {
  it('ignores updates during ignore-mode snooze and delivers queued updates after queue-mode snooze ends', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const env = makeEnv(d1);
    const db = new BotDatabase(d1);
    const key = await getEncryptionKey(env);
    const webhookEnc = await encryptSecret('wh-secret', key);

    const guildConfig = await db.setDefaultChannelWebhook('guild-1', 'chan-1', 'wh-1', webhookEnc);
    const account = await db.addTrackedAccount('guild-1', 'OctoOrg', 'org');
    const rule = await db.createRule({
      guildId: 'guild-1',
      accountId: account.id,
      name: 'MainRule',
      repoMode: 'all',
      repoList: [],
      events: ['commits']
    });

    // 1. Ignore mode on rule drops updates permanently
    const ignoreSnooze = await db.upsertSnooze({
      guildId: 'guild-1',
      targetType: 'rule',
      targetValue: String(rule.id),
      targetLabel: rule.name,
      mode: 'ignore',
      snoozeUntil: new Date(Date.now() + 60_000).toISOString(),
      createdByUserId: 'u1',
      createdByTag: 'u1'
    });

    const budget = new SubrequestBudget(40);
    const errors: string[] = [];
    const sentIgnored = await dispatchRuleBatch({
      db,
      env,
      updates: [makeUpdate({ itemKey: 'ev-ignore-1' })],
      rule,
      guildConfig,
      encryptionKey: key,
      budget,
      errors
    });
    expect(sentIgnored).toBe(0);
    expect(sendWebhookNotification).not.toHaveBeenCalled();
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(0);

    await db.deleteSnooze('guild-1', ignoreSnooze.id);

    // 2. Queue mode on repo holds updates across dispatch and delivers merged batch when expired
    await db.upsertSnooze({
      guildId: 'guild-1',
      targetType: 'repo',
      targetValue: 'octoorg/webapp',
      targetLabel: 'OctoOrg/WebApp',
      mode: 'queue',
      snoozeUntil: new Date(Date.now() + 120_000).toISOString(),
      createdByUserId: 'u1',
      createdByTag: 'u1'
    });

    const sentQueued = await dispatchRuleBatch({
      db,
      env,
      updates: [
        makeUpdate({
          itemKey: 'ev-q-1',
          commits: [{ sha: '1111111', message: 'first', url: 'https://github.com/OctoOrg/WebApp/commit/1111111', authorName: 'alice' }]
        }),
        makeUpdate({
          itemKey: 'ev-q-2',
          commits: [{ sha: '2222222', message: 'second', url: 'https://github.com/OctoOrg/WebApp/commit/2222222', authorName: 'alice' }]
        })
      ],
      rule,
      guildConfig,
      encryptionKey: key,
      budget,
      errors
    });
    expect(sentQueued).toBe(0);
    expect(sendWebhookNotification).not.toHaveBeenCalled();
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(2);

    // Simulate snooze expiration
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    sqlite.prepare('UPDATE notification_snoozes SET snooze_until = ?').run(pastIso);
    sqlite.prepare('UPDATE snoozed_updates SET deliver_after = ?').run(pastIso);

    const flushed = await flushDueSnoozedUpdates(
      db,
      env,
      key,
      budget,
      errors,
      'release',
      new Map()
    );
    expect(flushed).toBe(1);
    expect(sendWebhookNotification).toHaveBeenCalledTimes(1);
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(0);
    sqlite.close();
  });

  it('handles /snooze rule, repo, user, list, cancel (release & discard), clear, and admin checks', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const env = makeEnv(d1);
    const db = new BotDatabase(d1);
    const key = await getEncryptionKey(env);
    const webhookEnc = await encryptSecret('wh-secret', key);

    const guildConfig = await db.setDefaultChannelWebhook('guild-1', 'chan-1', 'wh-1', webhookEnc);
    const account = await db.addTrackedAccount('guild-1', 'OctoOrg', 'org');
    const rule = await db.createRule({
      guildId: 'guild-1',
      accountId: account.id,
      name: 'DeployAlerts',
      repoMode: 'all',
      repoList: [],
      events: ['commits']
    });

    const { ctx: execCtx, pending } = makeExecutionCtx();
    const cmdCtx = { db, github: new GitHubClient(), env, executionCtx: execCtx };

    // Non-admin cannot create snoozes
    const nonAdminRes = await snoozeCommand.execute(
      makeSnoozeCommandInteraction(
        'rule',
        [
          { name: 'rule', type: ApplicationCommandOptionType.STRING, value: 'DeployAlerts' },
          { name: 'duration', type: ApplicationCommandOptionType.STRING, value: '1h' },
          { name: 'mode', type: ApplicationCommandOptionType.STRING, value: 'queue' }
        ],
        '0'
      ),
      cmdCtx
    );
    expect(nonAdminRes.status).toBe(200);
    const nonAdminJson = (await nonAdminRes.json()) as { data?: { content?: string } };
    expect(nonAdminJson.data?.content).toContain('Administrator');

    // Admin snoozes a rule in queue mode
    const ruleRes = await snoozeCommand.execute(
      makeSnoozeCommandInteraction('rule', [
        { name: 'rule', type: ApplicationCommandOptionType.STRING, value: 'DeployAlerts' },
        { name: 'duration', type: ApplicationCommandOptionType.STRING, value: '1h' },
        { name: 'mode', type: ApplicationCommandOptionType.STRING, value: 'queue' }
      ]),
      cmdCtx
    );
    expect(ruleRes.status).toBe(200);

    // Admin snoozes a repo and a user server-wide
    await snoozeCommand.execute(
      makeSnoozeCommandInteraction('repo', [
        { name: 'repo', type: ApplicationCommandOptionType.STRING, value: 'OctoOrg/WebApp' },
        { name: 'duration', type: ApplicationCommandOptionType.STRING, value: '30m' },
        { name: 'mode', type: ApplicationCommandOptionType.STRING, value: 'ignore' }
      ]),
      cmdCtx
    );
    await snoozeCommand.execute(
      makeSnoozeCommandInteraction('user', [
        { name: 'user', type: ApplicationCommandOptionType.STRING, value: 'alice' },
        { name: 'duration', type: ApplicationCommandOptionType.STRING, value: '2h' },
        { name: 'mode', type: ApplicationCommandOptionType.STRING, value: 'queue' }
      ]),
      cmdCtx
    );

    const active = await db.listActiveSnoozes('guild-1');
    expect(active).toHaveLength(3);

    // Non-admin can list active snoozes
    const listRes = await snoozeCommand.execute(
      makeSnoozeCommandInteraction('list', [], '0'),
      cmdCtx
    );
    const listJson = (await listRes.json()) as {
      type: number;
      data?: { embeds?: Array<{ title?: string; description?: string }> };
    };
    expect(listJson.type).toBe(InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    expect(listJson.data?.embeds?.[0]?.title).toContain('Active Snoozes (3)');

    // Enqueue a snoozed update for the rule, cancel the repo snooze & rule snooze so it delivers immediately
    const repoSnooze = active.find((s) => s.targetType === 'repo')!;
    const userSnooze = active.find((s) => s.targetType === 'user')!;
    const ruleSnooze = active.find((s) => s.targetType === 'rule')!;
    await db.deleteSnooze('guild-1', repoSnooze.id);
    await db.deleteSnooze('guild-1', userSnooze.id);

    await dispatchRuleBatch({
      db,
      env,
      updates: [makeUpdate({ itemKey: 'ev-cancel-deliver' })],
      rule,
      guildConfig,
      encryptionKey: key,
      budget: new SubrequestBudget(20),
      errors: []
    });
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(1);

    await snoozeCommand.execute(
      makeSnoozeCommandInteraction('cancel', [
        { name: 'snooze', type: ApplicationCommandOptionType.STRING, value: String(ruleSnooze.id) }
      ]),
      cmdCtx
    );
    await Promise.all(pending);
    expect(sendWebhookNotification).toHaveBeenCalledTimes(1);
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(0);

    // Clear with discard_queued: true discards queued updates
    await snoozeCommand.execute(
      makeSnoozeCommandInteraction('rule', [
        { name: 'rule', type: ApplicationCommandOptionType.STRING, value: 'DeployAlerts' },
        { name: 'duration', type: ApplicationCommandOptionType.STRING, value: '1h' },
        { name: 'mode', type: ApplicationCommandOptionType.STRING, value: 'queue' }
      ]),
      cmdCtx
    );
    await dispatchRuleBatch({
      db,
      env,
      updates: [makeUpdate({ itemKey: 'ev-discard' })],
      rule,
      guildConfig,
      encryptionKey: key,
      budget: new SubrequestBudget(20),
      errors: []
    });
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(1);

    await snoozeCommand.execute(
      makeSnoozeCommandInteraction('clear', [
        { name: 'discard_queued', type: ApplicationCommandOptionType.BOOLEAN, value: true }
      ]),
      cmdCtx
    );
    expect(await db.listActiveSnoozes('guild-1')).toHaveLength(0);
    expect(await db.countSnoozedUpdatesForGuild('guild-1')).toBe(0);
    expect(sendWebhookNotification).toHaveBeenCalledTimes(1);
    sqlite.close();
  });
});
