import fs from 'node:fs';
import path from 'node:path';
import type { D1Database, D1PreparedStatement, D1Result, ExecutionContext } from '@cloudflare/workers-types';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ruleCommand } from '../src/commands/rule.js';
import type { CommandContext } from '../src/commands/types.js';
import { buildRuleBuilderMessage, handleUiComponent, type RuleBuilderSession } from '../src/commands/ui.js';
import { BotDatabase } from '../src/db/database.js';
import { sendWebhookNotification } from '../src/discord/api.js';
import { ComponentType, InteractionType, type APIInteractionOption } from '../src/discord/types.js';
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

describe('Per-Rule User Pings & Mixed User/Role Mentions', () => {
  it('resolves typed usernames (e.g. JustJade07), mixes users & roles in /rule create and /rule edit, and clears with none', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('guild-1', 300);
    await db.addTrackedAccount('guild-1', 'octocat', 'user');

    const pendingPromises: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil: (p: Promise<unknown>) => {
        pendingPromises.push(p);
      },
      passThroughOnException: () => undefined
    } as unknown as ExecutionContext;

    const env: WorkerEnv = {
      DB: d1,
      DISCORD_TOKEN: 'bot-token',
      DISCORD_CLIENT_ID: 'client-123',
      DISCORD_PUBLIC_KEY: '00'.repeat(32),
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/guilds/guild-1/members/search?query=JustJade07')) {
        return new Response(
          JSON.stringify([
            { user: { id: '222333444555666777', username: 'JustJade07', global_name: 'Jade' } }
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctx: CommandContext = { db, github: new GitHubClient(), env, executionCtx };
    const makeRuleCmd = (sub: string, options: APIInteractionOption[]) => ({
      id: '1',
      application_id: 'client-123',
      type: InteractionType.APPLICATION_COMMAND,
      token: 'tok',
      guild_id: 'guild-1',
      member: { permissions: '8', roles: [], user: { id: '999', username: 'admin' } },
      data: { name: 'rule', options: [{ name: sub, type: 1, options }] }
    });

    await ruleCommand.execute(
      makeRuleCmd('create', [
        { name: 'name', type: 3, value: 'mixed-pings' },
        { name: 'account', type: 3, value: 'octocat' },
        { name: 'events', type: 3, value: 'commits' },
        { name: 'role', type: 8, value: '111222333444555666' },
        { name: 'user', type: 6, value: '333444555666777888' },
        { name: 'extra_users', type: 3, value: 'JustJade07, <@444555666777888999>' }
      ]),
      ctx
    );
    await Promise.all(pendingPromises.splice(0));

    const created = await db.getRuleByName('guild-1', 'mixed-pings');
    expect(created).not.toBeNull();
    expect(created?.roleIds).toEqual(['111222333444555666']);
    expect(created?.userIds).toEqual([
      '333444555666777888',
      '222333444555666777',
      '444555666777888999'
    ]);

    const listRes = await ruleCommand.execute(makeRuleCmd('list', []), ctx);
    const listBody = (await listRes.json()) as { data: { embeds: Array<{ description: string }> } };
    expect(listBody.data.embeds[0]?.description).toContain('<@&111222333444555666>');
    expect(listBody.data.embeds[0]?.description).toContain('<@222333444555666777>');

    await ruleCommand.execute(
      makeRuleCmd('edit', [
        { name: 'rule', type: 3, value: 'mixed-pings' },
        { name: 'extra_users', type: 3, value: 'none' }
      ]),
      ctx
    );
    await Promise.all(pendingPromises.splice(0));

    const cleared = await db.getRuleByName('guild-1', 'mixed-pings');
    expect(cleared?.userIds).toEqual([]);
    expect(cleared?.roleIds).toEqual(['111222333444555666']);
  });

  it('uses MENTIONABLE_SELECT in Rule Builder style tab and splits resolved users & roles', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    await db.ensureGuildConfig('guild-1', 300);

    const session: RuleBuilderSession = {
      sid: 'sess1234',
      guildId: 'guild-1',
      userId: '500',
      expiresAt: Date.now() + 60_000,
      tab: 'style',
      mode: 'create',
      name: 'my-rule',
      accountLogin: 'octocat',
      accountScope: 'repos',
      events: ['commits'],
      repoMode: 'all',
      repoList: [],
      branchMode: 'default',
      branchFilter: null,
      includePrereleases: false,
      roleIds: ['111'],
      userIds: ['222'],
      pingCooldownMinutes: 30,
      channelId: null,
      embedColor: null,
      showPreviews: true,
      messageTemplate: null,
      webhookName: null,
      imageUrl: null,
      enabled: true
    };

    const msg = buildRuleBuilderMessage(session, []);
    const allComps = (msg.components as Array<{ components: Array<{ type: number; custom_id?: string; default_values?: unknown[] }> }>).flatMap((r) => r.components);
    const pingComp = allComps.find((c) => c.custom_id === 'ui:rule:sess1234:pings')!;
    expect(pingComp.type).toBe(ComponentType.MENTIONABLE_SELECT);
    expect(pingComp.default_values).toEqual([
      { id: '222', type: 'user' },
      { id: '111', type: 'role' }
    ]);

    await db.setMeta(`ui_session:${session.sid}`, JSON.stringify(session));
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env: {
        DB: d1,
        DISCORD_TOKEN: 'bot-token',
        DISCORD_CLIENT_ID: 'client-123',
        DISCORD_PUBLIC_KEY: '00'.repeat(32)
      },
      executionCtx: {
        waitUntil: () => undefined,
        passThroughOnException: () => undefined
      } as unknown as ExecutionContext
    };

    await handleUiComponent(
      {
        id: 'c1',
        application_id: 'client-123',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: 'guild-1',
        member: { permissions: '8', roles: [], user: { id: '500', username: 'admin' } },
        data: {
          custom_id: 'ui:rule:sess1234:pings',
          values: ['777', '888', '999'],
          resolved: {
            users: { '777': { id: '777', username: 'JustJade07' }, '999': { id: '999', username: 'Other' } },
            roles: { '888': { id: '888', name: 'Devs' } }
          }
        }
      },
      ctx
    );

    const saved = JSON.parse((await db.getMeta(`ui_session:${session.sid}`))!) as RuleBuilderSession;
    expect(saved.userIds).toEqual(['777', '999']);
    expect(saved.roleIds).toEqual(['888']);
  });

  it('sends allowed_mentions with both roles and users in sendWebhookNotification', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await sendWebhookNotification('wh-1', 'wh-tok', {
      content: '<@&111> <@222>',
      embeds: [{ title: 'Test' }],
      roleIds: ['111'],
      userIds: ['222']
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as {
      allowed_mentions: { roles: string[]; users: string[] };
    };
    expect(body.allowed_mentions).toEqual({ roles: ['111'], users: ['222'] });
  });
});
