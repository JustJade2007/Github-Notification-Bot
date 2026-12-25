import fs from 'node:fs';
import path from 'node:path';
import type { D1Database, D1PreparedStatement, D1Result, ExecutionContext } from '@cloudflare/workers-types';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configCommand } from '../src/commands/config.js';
import { devCommand } from '../src/commands/dev.js';
import {
  buildDevDashboard,
  buildDevReminderPanel,
  buildDevSettingsPanel,
  buildDevSetupPanel,
  buildDevTodoPanel,
  handleDevComponent,
  handleDevModal,
  parseReminderTime
} from '../src/commands/devUi.js';
import { ruleCommand } from '../src/commands/rule.js';
import { setupCommand } from '../src/commands/setup.js';
import type { CommandContext } from '../src/commands/types.js';
import { BotDatabase } from '../src/db/database.js';
import { DevDatabase } from '../src/db/devDatabase.js';
import { computeChannelPermissions, isBotAdmin, isBotDeveloper } from '../src/discord/permissions.js';
import {
  InteractionResponseType,
  InteractionType,
  type APIInteraction
} from '../src/discord/types.js';
import type { WorkerEnv } from '../src/env.js';
import { getEncryptionKey } from '../src/env.js';
import { GitHubClient, SubrequestBudget } from '../src/github/client.js';
import { DeveloperPoller } from '../src/github/devPoller.js';
import { encryptSecret } from '../src/utils/crypto.js';

function createMockD1(sqlite: Database.Database): D1Database {
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  sqlite.pragma('foreign_keys = ON');
  for (const file of migrationFiles) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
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

function makeEnv(): WorkerEnv {
  return {
    DB: {} as D1Database,
    DISCORD_TOKEN: 'bot-token',
    DISCORD_CLIENT_ID: 'client-123',
    DISCORD_PUBLIC_KEY: '0'.repeat(64),
    ENCRYPTION_KEY: 'test-encryption-key-32-bytes-long!!',
    DEPLOY_BRANCH: 'BETA'
  };
}

function makeExecutionCtx(): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined
  } as unknown as ExecutionContext;
}

describe('Developer Mode (BETA)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces Developer Role vs Admin boundaries and blocks non-admins from /rule or extra pings', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const cfg = await db.setDevRole('guild-1', 'dev-role-1');
    const devMember = { user: { id: 'dev-user-1', username: 'dev' }, roles: ['dev-role-1'], permissions: '0' };
    const plainMember = { user: { id: 'plain-1', username: 'plain' }, roles: [], permissions: '0' };
    const adminMember = { user: { id: 'admin-1', username: 'admin' }, roles: [], permissions: String(1n << 3n) };

    expect(isBotDeveloper(devMember, cfg)).toBe(true);
    expect(isBotAdmin(devMember, cfg)).toBe(false);
    expect(isBotDeveloper(plainMember, cfg)).toBe(false);
    expect(isBotDeveloper(adminMember, cfg)).toBe(true);

    // Developer cannot create server rules
    const ruleRes = await ruleCommand.execute(
      {
        id: 'i-1',
        application_id: 'app',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        guild_id: 'guild-1',
        member: devMember,
        data: { id: 'cmd', name: 'rule', options: [{ type: 1, name: 'create', options: [] }] }
      } as APIInteraction,
      ctx
    );
    const ruleJson = (await ruleRes.json()) as { data?: { content?: string } };
    expect(ruleJson.data?.content).toContain('Administrator');

    // Developer cannot edit another developer's extra pings
    const pingRes = await handleDevComponent(
      {
        id: 'i-2',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: 'guild-1',
        member: devMember,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: 'dev:cfg:admin:pings:other-user',
          values: ['other-user-2']
        }
      } as APIInteraction,
      ctx
    );
    const pingJson = (await pingRes.json()) as { data?: { content?: string } };
    expect(pingJson.data?.content).toContain('Only Server Admins');

    // Admin CAN edit another developer's extra pings
    const adminPingRes = await handleDevComponent(
      {
        id: 'i-3',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: 'guild-1',
        member: adminMember,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: 'dev:cfg:admin:pings:dev-user-1',
          values: ['extra-user-1'],
          resolved: { users: { 'extra-user-1': { id: 'extra-user-1', username: 'extra' } } }
        }
      } as APIInteraction,
      ctx
    );
    expect(adminPingRes.status).toBe(200);
    const devDb = new DevDatabase(d1);
    const saved = await devDb.getServerSettings('guild-1', 'dev-user-1');
    expect(saved?.extraPingUserIds).toEqual(['extra-user-1']);

    // /config dev-role works for admin
    const cfgRes = await configCommand.execute(
      {
        id: 'i-4',
        application_id: 'app',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        guild_id: 'guild-1',
        member: adminMember,
        data: {
          id: 'cmd',
          name: 'config',
          options: [{ type: 1, name: 'dev-role', options: [{ type: 8, name: 'role', value: 'dev-role-2' }] }]
        }
      } as APIInteraction,
      ctx
    );
    const cfgJson = (await cfgRes.json()) as { data?: { content?: string } };
    expect(cfgJson.data?.content).toContain('dev-role-2');
    sqlite.close();
  });

  it('computes Discord channel permissions accurately for writable vs read-only channels', () => {
    const VIEW = 1n << 10n;
    const SEND = 1n << 11n;
    const guildRoles = [
      { id: 'g1', permissions: String(VIEW | SEND) },
      { id: 'dev', permissions: '0' }
    ];

    // @everyone denied SEND_MESSAGES -> blocked
    const readOnly = computeChannelPermissions({
      guildId: 'g1',
      userId: 'u1',
      memberRoles: ['dev'],
      guildRoles,
      overwrites: [{ id: 'g1', type: 0, allow: '0', deny: String(SEND) }]
    });
    expect(readOnly.canView).toBe(true);
    expect(readOnly.canSend).toBe(false);

    // Role overwrite grants SEND_MESSAGES -> allowed
    const writableForRole = computeChannelPermissions({
      guildId: 'g1',
      userId: 'u1',
      memberRoles: ['dev'],
      guildRoles,
      overwrites: [
        { id: 'g1', type: 0, allow: '0', deny: String(SEND) },
        { id: 'dev', type: 0, allow: String(SEND), deny: '0' }
      ]
    });
    expect(writableForRole.canView).toBe(true);
    expect(writableForRole.canSend).toBe(true);
  });

  it('supports Personal & Shared todo lists, 6 stages, milestones, auto-complete, and reminder parsing', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const devDb = new DevDatabase(d1);

    const personal = await devDb.createTodoList({
      ownerUserId: 'u1',
      guildId: null,
      visibility: 'personal',
      repoFullName: 'JustJade2007/Test',
      name: 'Sprint'
    });
    const shared = await devDb.createTodoList({
      ownerUserId: 'u2',
      guildId: 'g1',
      visibility: 'shared',
      repoFullName: null,
      name: 'Team Tasks'
    });

    const u1ListsInServer = await devDb.listAccessibleTodoLists('u1', 'g1');
    expect(u1ListsInServer.map((l) => l.id)).toEqual([personal.id, shared.id]);

    const ms = await devDb.createMilestone({
      ownerUserId: 'u1',
      guildId: null,
      visibility: 'personal',
      repoFullName: 'JustJade2007/Test',
      title: 'v1.1.0',
      dueAt: '2027-01-15T12:00:00.000Z'
    });

    const todo = await devDb.createTodo({
      listId: personal.id,
      milestoneId: ms.id,
      creatorUserId: 'u1',
      title: 'Fix auth edge case',
      stage: 'in_progress',
      linkedRepo: 'JustJade2007/Test',
      linkedPrNumber: 42,
      autoCompleteOnClose: true
    });
    expect(todo.stage).toBe('in_progress');

    const completedCount = await devDb.autoCompleteTodosByLink('u1', 'JustJade2007/Test', 42, 'pr');
    expect(completedCount).toBe(1);
    const updated = await devDb.getTodo(todo.id);
    expect(updated?.stage).toBe('completed');

    const beforeDue = parseReminderTime('24h before due', 'UTC', ms.dueAt);
    expect(beforeDue).toBe('2027-01-14T12:00:00.000Z');

    const abs = parseReminderTime('2027-02-01 09:30', 'UTC');
    expect(abs).toBe('2027-02-01T09:30:00.000Z');
    sqlite.close();
  });

  it('caches GraphQL dashboard (1 API call), polls account alerts excluding self, and delivers reminders with Snooze', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();

    const encryptionKey = await getEncryptionKey(env);
    const patEnc = await encryptSecret('ghp_devtoken123', encryptionKey);
    const devUserId = '111111111111111111';
    const extraAdminId = '222222222222222222';
    await devDb.upsertProfile(devUserId, {
      enabled: true,
      githubLogin: 'JustJade2007',
      githubTokenEnc: patEnc,
      notifyOwnedRepoChanges: true,
      notifyIssuePrUpdates: true,
      notifyReviewMentions: true,
      notifyCiFailures: true,
      notifySecurityAlerts: true
    });
    await devDb.upsertServerSettings('guild-1', devUserId, {
      enabled: true,
      defaultChannelId: 'chan-dev-1',
      extraPingUserIds: [extraAdminId]
    });
    await devDb.createReminder({
      userId: devUserId,
      guildId: 'guild-1',
      channelId: 'chan-dev-1',
      title: 'Tag release',
      remindAt: '2020-01-01T00:00:00.000Z',
      repeatMode: 'daily'
    });

    const discordPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
    let graphqlCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.github.com/graphql') {
        graphqlCalls += 1;
        return new Response(
          JSON.stringify({
            data: {
              viewer: {
                login: 'JustJade2007',
                repositories: {
                  nodes: [
                    {
                      nameWithOwner: 'JustJade2007/Test',
                      url: 'https://github.com/JustJade2007/Test',
                      isPrivate: false,
                      defaultBranchRef: { name: 'main' },
                      issues: { totalCount: 2 },
                      pullRequests: { totalCount: 1 },
                      milestones: { nodes: [] }
                    }
                  ]
                }
              },
              assignedIssues: { nodes: [] },
              assignedPrs: { nodes: [] },
              reviewRequestedPrs: { nodes: [] }
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/notifications?')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { etag: '"n1"' } });
      }
      if (url.includes('/repos/JustJade2007/Test/events')) {
        return new Response(
          JSON.stringify([
            {
              id: 'ev-self',
              type: 'PushEvent',
              created_at: new Date().toISOString(),
              actor: { login: 'JustJade2007' },
              payload: { ref: 'refs/heads/main', commits: [{ message: 'self' }] }
            },
            {
              id: 'ev-other',
              type: 'PushEvent',
              created_at: new Date().toISOString(),
              actor: { login: 'contributor99' },
              payload: { ref: 'refs/heads/main', commits: [{ message: 'fix' }] }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/actions/runs')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (url.includes('/dependabot/alerts')) {
        return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
      }
      if (url.includes('discord.com/api/v10/channels/chan-dev-1/messages')) {
        discordPosts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    // Open dashboard twice: GraphQL should only be called once due to 10-min D1 cache
    await devCommand.execute(
      {
        id: 'i-dash-1',
        application_id: 'app',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        user: { id: devUserId, username: 'dev' },
        data: { id: 'cmd', name: 'dev', options: [{ type: 1, name: 'dashboard', options: [] }] }
      } as APIInteraction,
      ctx
    );
    await devCommand.execute(
      {
        id: 'i-dash-2',
        application_id: 'app',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        user: { id: devUserId, username: 'dev' },
        data: { id: 'cmd', name: 'dev', options: [{ type: 1, name: 'dashboard', options: [] }] }
      } as APIInteraction,
      ctx
    );
    expect(graphqlCalls).toBe(1);

    // Run DeveloperPoller
    const devPoller = new DeveloperPoller(db, devDb, env);
    const summary = await devPoller.runDevPollCycle(new SubrequestBudget(40), { force: true });
    expect(summary.remindersSent).toBe(1);
    expect(summary.devNotificationsSent).toBe(1); // Only contributor99, self excluded!

    // Reminder advanced by daily recurrence
    const rems = await devDb.listRemindersForUser(devUserId, 'guild-1');
    expect(rems[0]?.status).toBe('pending');
    expect(Date.parse(rems[0]!.remindAt)).toBeGreaterThan(Date.now());

    // Dependabot 403 set securityScopeMissing gracefully without error
    const updatedProfile = await devDb.getProfile(devUserId);
    expect(updatedProfile?.securityScopeMissing).toBe(true);
    expect(summary.errors).toEqual([]);

    // Pings included devUserId + extraAdminId
    expect(discordPosts.some((p) => String(p.body.content).includes(`<@${devUserId}>`))).toBe(true);
    expect(discordPosts.some((p) => String(p.body.content).includes(`<@${extraAdminId}>`))).toBe(true);

    // DM /setup shows Enable Developer Mode button
    const setupRes = await setupCommand.execute(
      {
        id: 'i-setup-dm',
        application_id: 'app',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        user: { id: devUserId, username: 'dev' },
        data: { id: 'cmd', name: 'setup', options: [] }
      } as APIInteraction,
      ctx
    );
    const setupJson = (await setupRes.json()) as {
      type: number;
      data?: { components?: Array<{ components?: Array<{ custom_id?: string }> }> };
    };
    expect(setupJson.type).toBe(InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    const allIds = (setupJson.data?.components ?? [])
      .flatMap((r) => r.components ?? [])
      .map((c) => c.custom_id);
    expect(allIds).toContain('dev:setup:open');

    sqlite.close();
  });

  it('produces valid Discord components (<= 5 rows, zero duplicate custom_ids) across all /dev UI panels', async () => {
    const assertValidDiscordComponents = (components: unknown[]) => {
      expect(components.length).toBeLessThanOrEqual(5);
      const seenIds = new Set<string>();
      for (const row of components as Array<{ components?: Array<{ type: number; custom_id?: string }> }>) {
        const items = row.components ?? [];
        expect(items.length).toBeGreaterThanOrEqual(1);
        expect(items.length).toBeLessThanOrEqual(5);
        for (const item of items) {
          if (item.custom_id) {
            expect(seenIds.has(item.custom_id)).toBe(false);
            seenIds.add(item.custom_id);
          }
        }
      }
    };

    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    const targetId = '222222222222222222';
    const guildConfig = await db.ensureGuildConfig('guild-ui', 120);
    const profile = await devDb.ensureProfile(userId, true);
    const serverSettings = await devDb.upsertServerSettings('guild-ui', userId, { enabled: true });

    // Setup panel (server & DM)
    assertValidDiscordComponents(
      buildDevSetupPanel({
        profile,
        guildConfig,
        serverSettings,
        isDm: false,
        hasImportableDmPat: true
      }).components
    );
    assertValidDiscordComponents(
      buildDevSetupPanel({
        profile,
        guildConfig,
        serverSettings: null,
        isDm: true,
        hasImportableDmPat: false
      }).components
    );

    // Dashboard tabs
    for (const tab of ['tasks', 'prs_issues', 'repos', 'milestones'] as const) {
      const dash = await buildDevDashboard({ ctx, devDb, profile, guildId: 'guild-ui', tab });
      assertValidDiscordComponents(dash.components);
    }

    // Todo panel with list + active todo
    const list = await devDb.createTodoList({
      ownerUserId: userId,
      guildId: null,
      visibility: 'personal',
      name: 'My List'
    });
    const todo = await devDb.createTodo({
      listId: list.id,
      creatorUserId: userId,
      title: 'Test Task'
    });
    const todoPanel = await buildDevTodoPanel({
      devDb,
      userId,
      guildId: 'guild-ui',
      selectedListId: list.id,
      selectedTodoId: todo.id
    });
    assertValidDiscordComponents(todoPanel.components);

    // Reminder panel
    await devDb.createReminder({
      userId,
      guildId: 'guild-ui',
      title: 'Check PR',
      remindAt: '2027-01-01T00:00:00.000Z'
    });
    const remPanel = await buildDevReminderPanel({
      devDb,
      userId,
      guildId: 'guild-ui',
      timezone: 'UTC'
    });
    assertValidDiscordComponents(remPanel.components);

    // Settings panel (regular dev & admin with target user selected)
    assertValidDiscordComponents(
      (await buildDevSettingsPanel({ devDb, profile, guildId: 'guild-ui', serverSettings, isAdmin: false }))
        .components
    );
    assertValidDiscordComponents(
      (
        await buildDevSettingsPanel({
          devDb,
          profile,
          guildId: 'guild-ui',
          serverSettings,
          isAdmin: true,
          adminTargetUserId: targetId
        })
      ).components
    );

    sqlite.close();
  });

  it('defers dev:modal:pat and reports GitHub auth errors cleanly without timing out', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const pending: Array<Promise<unknown>> = [];
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: {
        waitUntil: (p: Promise<unknown>) => {
          pending.push(p);
        },
        passThroughOnException: () => undefined
      } as unknown as ExecutionContext
    };

    const editedBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.github.com/user') {
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
        if (auth.includes('bad_pat')) {
          return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
        }
        return new Response(JSON.stringify({ login: 'JustJade2007' }), { status: 200 });
      }
      if (url.includes('/messages/@original')) {
        editedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const userId = '111111111111111111';
    const makePatModal = (val: string) =>
      ({
        id: 'i-pat',
        application_id: 'app',
        type: InteractionType.MODAL_SUBMIT,
        token: 'tok-pat',
        user: { id: userId, username: 'dev' },
        data: {
          id: 'm',
          name: 'dev',
          custom_id: 'dev:modal:pat',
          components: [{ type: 1, components: [{ type: 4, custom_id: 'pat_input', value: val }] }]
        }
      }) as unknown as APIInteraction;

    // Invalid PAT -> deferred immediately, then clean error edit
    const badRes = await handleDevModal(makePatModal('bad_pat'), ctx);
    const badJson = (await badRes.json()) as { type: number };
    expect(badJson.type).toBe(InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    await Promise.all(pending);
    expect(String(editedBodies[0]?.content)).toContain('GitHub authentication failed (401)');

    // Valid PAT -> deferred immediately, then updated setup panel
    pending.length = 0;
    const okRes = await handleDevModal(makePatModal('ghp_good_pat'), ctx);
    const okJson = (await okRes.json()) as { type: number };
    expect(okJson.type).toBe(InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE);
    await Promise.all(pending);
    const saved = await devDb.getProfile(userId);
    expect(saved?.githubLogin).toBe('JustJade2007');
    expect(saved?.githubTokenEnc).toBeTruthy();
    expect(editedBodies[1]?.embeds).toBeTruthy();

    sqlite.close();
  });

  it('validates all Developer Mode modals against Discord label (<= 45 chars) and row limits', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const modalTriggerIds = [
      'dev:setup:pat_btn',
      'dev:setup:tz_btn',
      'dev:ms:new_btn',
      'dev:todo:new_list_manual',
      'dev:todo:new_item_manual:1',
      'dev:at:go:1:n:c:0:0:c',
      'dev:qrem_custom:todo:1',
      'dev:rem:new_btn'
    ];

    for (const customId of modalTriggerIds) {
      const res = await handleDevComponent(
        {
          id: `i-${customId}`,
          application_id: 'app',
          type: InteractionType.MESSAGE_COMPONENT,
          token: 'tok',
          user: { id: '111111111111111111', username: 'dev' },
          data: { id: 'c', name: 'dev', custom_id: customId }
        } as APIInteraction,
        ctx
      );
      const body = (await res.json()) as {
        type: number;
        data?: {
          title?: string;
          components?: Array<{
            components?: Array<{ custom_id?: string; label?: string; placeholder?: string }>;
          }>;
        };
      };
      expect(body.type).toBe(InteractionResponseType.MODAL);
      expect((body.data?.title ?? '').length).toBeLessThanOrEqual(45);
      const rows = body.data?.components ?? [];
      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.length).toBeLessThanOrEqual(5);
      const seen = new Set<string>();
      for (const row of rows) {
        for (const input of row.components ?? []) {
          if (input.custom_id) {
            expect(seen.has(input.custom_id)).toBe(false);
            seen.add(input.custom_id);
          }
          expect((input.label ?? '').length).toBeLessThanOrEqual(45);
          if (input.placeholder) {
            expect(input.placeholder.length).toBeLessThanOrEqual(100);
          }
        }
      }
    }

    sqlite.close();
  });

  it('handles full Add Todo modal submission cleanly even when ms:<id> does not exist', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    const list = await devDb.createTodoList({
      ownerUserId: userId,
      guildId: null,
      visibility: 'personal',
      name: 'Sprint'
    });

    const res = await handleDevModal(
      {
        id: 'i-new-todo',
        application_id: 'app',
        type: InteractionType.MODAL_SUBMIT,
        token: 'tok',
        user: { id: userId, username: 'dev' },
        data: {
          id: 'm',
          name: 'dev',
          custom_id: `dev:modal:new_todo:${list.id}`,
          components: [
            { type: 1, components: [{ type: 4, custom_id: 'todo_title', value: 'Ship v1.0.19' }] },
            { type: 1, components: [{ type: 4, custom_id: 'todo_link', value: 'pr:JustJade2007/Test#12' }] },
            { type: 1, components: [{ type: 4, custom_id: 'todo_due', value: '+2d' }] },
            { type: 1, components: [{ type: 4, custom_id: 'todo_meta', value: 'high | ms:999 | autoclose' }] }
          ]
        }
      } as unknown as APIInteraction,
      ctx
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { data?: { embeds?: Array<{ description?: string }> } };
    const desc = json.data?.embeds?.[0]?.description ?? '';
    expect(desc).toContain('Added todo **#1 Ship v1.0.19**');
    expect(desc).toContain('Milestone #999 was not found');

    const created = await devDb.getTodo(1);
    expect(created?.milestoneId).toBeNull();
    expect(created?.linkedPrNumber).toBe(12);
    expect(created?.priority).toBe('high');
    expect(created?.autoCompleteOnClose).toBe(true);

    sqlite.close();
  });

  it('supports click-and-set default due-date notifications, 1-click quick reminders, and auto-fires alerts', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    const guildId = 'guild-auto';
    await db.ensureGuildConfig(guildId, 120);
    await devDb.upsertProfile(userId, { enabled: true, githubTokenEnc: 'enc-dummy' });
    await devDb.upsertServerSettings(guildId, userId, {
      enabled: true,
      defaultChannelId: 'chan-auto'
    });

    // Click-and-set default due-date offsets and auto targets
    const offsetRes = await handleDevComponent(
      {
        id: 'i-off',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member: { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) },
        data: { id: 'c', name: 'dev', custom_id: 'dev:rem:due_offsets', values: ['24h', '1h'] }
      } as APIInteraction,
      ctx
    );
    expect(offsetRes.status).toBe(200);

    const targetsRes = await handleDevComponent(
      {
        id: 'i-tgt',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member: { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) },
        data: {
          id: 'c',
          name: 'dev',
          custom_id: 'dev:rem:auto_targets',
          values: ['todos', 'milestones', 'issues']
        }
      } as APIInteraction,
      ctx
    );
    expect(targetsRes.status).toBe(200);

    const updatedProfile = await devDb.getProfile(userId);
    expect(updatedProfile?.defaultDueOffsets).toEqual(['24h', '1h']);
    expect(updatedProfile?.autoRemindTodos).toBe(true);
    expect(updatedProfile?.autoRemindIssues).toBe(true);

    // 1-Click Quick Remind on a Todo (no modal text boxes!)
    const list = await devDb.createTodoList({
      ownerUserId: userId,
      guildId: null,
      visibility: 'personal',
      name: 'Work'
    });
    const soonIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const todo = await devDb.createTodo({
      listId: list.id,
      creatorUserId: userId,
      title: 'Review PR #99',
      dueAt: soonIso
    });

    const pickerRes = await handleDevComponent(
      {
        id: 'i-pick',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member: { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) },
        data: { id: 'c', name: 'dev', custom_id: `dev:todo:rem_btn:${list.id}:${todo.id}` }
      } as APIInteraction,
      ctx
    );
    const pickerJson = (await pickerRes.json()) as {
      type: number;
      data?: { components?: Array<{ components?: Array<{ custom_id?: string }> }> };
    };
    expect(pickerJson.type).toBe(InteractionResponseType.UPDATE_MESSAGE);
    const pickerIds = (pickerJson.data?.components ?? [])
      .flatMap((r) => r.components ?? [])
      .map((c) => c.custom_id);
    expect(pickerIds).toContain(`dev:qrem:todo:${todo.id}:1h`);

    const qremRes = await handleDevComponent(
      {
        id: 'i-qrem',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member: { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) },
        data: { id: 'c', name: 'dev', custom_id: `dev:qrem:todo:${todo.id}:1h` }
      } as APIInteraction,
      ctx
    );
    expect(qremRes.status).toBe(200);
    const rems = await devDb.listRemindersForUser(userId, guildId);
    expect(rems.some((r) => r.todoId === todo.id && r.title === 'Review PR #99')).toBe(true);

    // Seed cached dashboard with an assigned issue whose milestone is due in 30 minutes
    const thirtyMinsIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    await devDb.updateDashboardCache(userId, {
      login: 'JustJade2007',
      fetchedAt: new Date().toISOString(),
      repos: [],
      assignedIssues: [
        {
          kind: 'issue',
          number: 77,
          title: 'Fix release script',
          url: 'https://github.com/JustJade2007/Test/issues/77',
          repoFullName: 'JustJade2007/Test',
          updatedAt: new Date().toISOString(),
          labels: [],
          milestoneTitle: 'v1.1',
          milestoneDueOn: thirtyMinsIso
        }
      ],
      assignedPrs: [],
      reviewRequestedPrs: [],
      githubMilestones: []
    });

    const sentPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/channels/chan-auto/messages')) {
        sentPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const poller = new DeveloperPoller(db, devDb, env);
    const first = await poller.runDevPollCycle(new SubrequestBudget(40), { force: true });
    // Todo due in 2h triggers 24h offset (1) + Issue due in 30m triggers 24h and 1h offsets (2) = 3
    expect(first.remindersSent).toBe(3);

    // Second run deduplicates all 3
    const second = await poller.runDevPollCycle(new SubrequestBudget(40), { force: true });
    expect(second.remindersSent).toBe(0);

    sqlite.close();
  });

  it('shows visible repos dropdown on New List and creates repo-linked list from selection', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    const guildId = 'guild-nl';
    await db.ensureGuildConfig(guildId, 120);
    await devDb.upsertProfile(userId, { enabled: true, githubTokenEnc: 'enc-dummy' });
    await devDb.updateDashboardCache(userId, {
      login: 'JustJade2007',
      fetchedAt: new Date().toISOString(),
      repos: [
        {
          nameWithOwner: 'JustJade2007/Github-Notification-Bot',
          url: 'https://github.com/JustJade2007/Github-Notification-Bot',
          isPrivate: false,
          defaultBranch: 'release',
          openIssues: 2,
          openPrs: 1
        }
      ],
      assignedIssues: [],
      assignedPrs: [],
      reviewRequestedPrs: [],
      githubMilestones: []
    });

    const member = { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) };

    const pickerRes = await handleDevComponent(
      {
        id: 'i-nl-btn',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: 'dev:todo:new_list_btn' }
      } as APIInteraction,
      ctx
    );
    const pickerJson = (await pickerRes.json()) as {
      type: number;
      data?: {
        components?: Array<{
          components?: Array<{ custom_id?: string; options?: Array<{ value: string }> }>;
        }>;
      };
    };
    expect(pickerJson.type).toBe(InteractionResponseType.UPDATE_MESSAGE);
    const select = pickerJson.data?.components?.[0]?.components?.[0];
    expect(select?.custom_id).toBe('dev:todo:new_list_repo:personal');
    expect(select?.options?.map((o) => o.value)).toEqual([
      '__general__',
      'JustJade2007/Github-Notification-Bot'
    ]);

    // Selecting repo opens compact 1-field modal
    const modalRes = await handleDevComponent(
      {
        id: 'i-nl-repo',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: 'dev:todo:new_list_repo:personal',
          values: ['JustJade2007/Github-Notification-Bot']
        }
      } as APIInteraction,
      ctx
    );
    const modalJson = (await modalRes.json()) as {
      type: number;
      data?: { custom_id?: string };
    };
    expect(modalJson.type).toBe(InteractionResponseType.MODAL);
    expect(modalJson.data?.custom_id).toBe('dev:m:nl:p:JustJade2007/Github-Notification-Bot');

    // Submitting modal creates the repo-linked todo list
    const submitRes = await handleDevModal(
      {
        id: 'i-nl-submit',
        application_id: 'app',
        type: InteractionType.MODAL_SUBMIT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'm',
          name: 'dev',
          custom_id: modalJson.data!.custom_id!,
          components: [{ type: 1, components: [{ type: 4, custom_id: 'list_name', value: 'Bot Sprint' }] }]
        }
      } as unknown as APIInteraction,
      ctx
    );
    expect(submitRes.status).toBe(200);
    const lists = await devDb.listAccessibleTodoLists(userId, guildId);
    expect(lists[0]?.name).toBe('Bot Sprint');
    expect(lists[0]?.repoFullName).toBe('JustJade2007/Github-Notification-Bot');

    sqlite.close();
  });

  it('renders overview stats, active/authored PRs with CI status, and in-progress issues in dashboard', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    await devDb.upsertProfile(userId, {
      enabled: true,
      githubLogin: 'JustJade2007',
      githubTokenEnc: 'enc-dummy'
    });
    await devDb.updateDashboardCache(userId, {
      login: 'JustJade2007',
      fetchedAt: new Date().toISOString(),
      repos: [
        {
          nameWithOwner: 'JustJade2007/Github-Notification-Bot',
          url: 'https://github.com/JustJade2007/Github-Notification-Bot',
          isPrivate: false,
          defaultBranch: 'release',
          openIssues: 3,
          openPrs: 2,
          primaryLanguage: 'TypeScript',
          pushedAt: new Date().toISOString()
        }
      ],
      assignedIssues: [],
      activeIssues: [
        {
          kind: 'issue',
          number: 88,
          title: 'Add metrics exporter',
          url: 'https://github.com/JustJade2007/Github-Notification-Bot/issues/88',
          repoFullName: 'JustJade2007/Github-Notification-Bot',
          updatedAt: new Date().toISOString(),
          isInProgress: true,
          commentCount: 4,
          labels: ['in progress', 'enhancement']
        }
      ],
      assignedPrs: [],
      authoredPrs: [
        {
          kind: 'pr',
          number: 91,
          title: 'feat: developer dashboard',
          url: 'https://github.com/JustJade2007/Github-Notification-Bot/pull/91',
          repoFullName: 'JustJade2007/Github-Notification-Bot',
          updatedAt: new Date().toISOString(),
          isDraft: false,
          ciState: 'SUCCESS',
          reviewDecision: 'APPROVED',
          commentCount: 2,
          labels: ['beta']
        }
      ],
      reviewRequestedPrs: [],
      githubMilestones: []
    });
    const refreshedProfile = (await devDb.getProfile(userId))!;

    const overview = await buildDevDashboard({
      ctx,
      devDb,
      profile: refreshedProfile,
      guildId: null,
      tab: 'tasks'
    });
    expect(overview.embeds[0]?.fields?.some((f) => f.name === 'Active PRs' && f.value.includes('**1** open'))).toBe(true);
    expect(overview.embeds[0]?.description).toContain('feat: developer dashboard');
    expect(overview.embeds[0]?.description).toContain('In-Progress Issues');
    expect(overview.embeds[0]?.description).toContain('Add metrics exporter');

    const prsTab = await buildDevDashboard({
      ctx,
      devDb,
      profile: refreshedProfile,
      guildId: null,
      tab: 'prs_issues',
      filterType: 'in_progress_issues'
    });
    expect(prsTab.embeds[0]?.description).toContain('🚧 Issue (In Progress)');
    expect(prsTab.embeds[0]?.description).toContain('💬 4');
    expect(prsTab.components.length).toBeLessThanOrEqual(5);

    const reposTab = await buildDevDashboard({
      ctx,
      devDb,
      profile: refreshedProfile,
      guildId: null,
      tab: 'repos'
    });
    expect(reposTab.embeds[0]?.description).toContain('TypeScript');

    sqlite.close();
  });

  it('shows Add Todo Picker with dropdowns and suggested options, then creates todo via compact modal', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    const guildId = 'guild-at';
    await db.ensureGuildConfig(guildId, 120);
    await devDb.upsertProfile(userId, {
      enabled: true,
      githubLogin: 'JustJade2007',
      githubTokenEnc: 'enc-dummy'
    });
    await devDb.updateDashboardCache(userId, {
      login: 'JustJade2007',
      fetchedAt: new Date().toISOString(),
      repos: [],
      assignedIssues: [
        {
          kind: 'issue',
          number: 5,
          title: 'Other repo issue',
          url: 'https://github.com/JustJade2007/Other/issues/5',
          repoFullName: 'JustJade2007/Other',
          updatedAt: new Date().toISOString(),
          labels: []
        }
      ],
      activeIssues: [],
      assignedPrs: [
        {
          kind: 'pr',
          number: 42,
          title: 'Add dropdowns to Add Todo',
          url: 'https://github.com/JustJade2007/Github-Notification-Bot/pull/42',
          repoFullName: 'JustJade2007/Github-Notification-Bot',
          updatedAt: new Date().toISOString(),
          labels: []
        }
      ],
      authoredPrs: [],
      reviewRequestedPrs: [],
      githubMilestones: []
    });

    const list = await devDb.createTodoList({
      ownerUserId: userId,
      guildId,
      visibility: 'personal',
      repoFullName: 'JustJade2007/Github-Notification-Bot',
      name: 'Bot Tasks'
    });
    const ms = await devDb.createMilestone({
      ownerUserId: userId,
      guildId,
      visibility: 'personal',
      repoFullName: 'JustJade2007/Github-Notification-Bot',
      title: 'v1.0.24'
    });

    const member = { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) };

    const openPickerRes = await handleDevComponent(
      {
        id: 'i-at-open',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: `dev:todo:new_item_btn:${list.id}` }
      } as APIInteraction,
      ctx
    );
    const openPickerJson = (await openPickerRes.json()) as {
      type: number;
      data?: {
        components?: Array<{
          components?: Array<{
            custom_id?: string;
            options?: Array<{ value: string; label: string }>;
          }>;
        }>;
      };
    };
    expect(openPickerJson.type).toBe(InteractionResponseType.UPDATE_MESSAGE);
    const rows = openPickerJson.data?.components ?? [];
    expect(rows.length).toBe(5);

    const allIds = rows.flatMap((r) => r.components ?? []).map((c) => c.custom_id ?? '');
    expect(new Set(allIds).size).toBe(allIds.length);
    for (const id of allIds) {
      expect(id.length).toBeLessThanOrEqual(100);
    }

    const linkOptions = rows[2]?.components?.[0]?.options ?? [];
    // Matching repo PR #42 should be sorted before Other repo issue #5
    expect(linkOptions[0]?.value).toBe('0');
    expect(linkOptions[1]?.value).toBe('p:JustJade2007/Github-Notification-Bot#42');
    expect(linkOptions[2]?.value).toBe('i:JustJade2007/Other#5');
    expect(linkOptions[linkOptions.length - 1]?.value).toBe('c');

    // Simulate selecting priority=high, due=2d, link=PR#42, milestone=ms.id, autoClose=ON
    const prioRes = await handleDevComponent(
      {
        id: 'i-at-p',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: `dev:at:p:${list.id}:n:0:0:0:0`,
          values: ['high']
        }
      } as APIInteraction,
      ctx
    );
    expect(prioRes.status).toBe(200);

    const dueRes = await handleDevComponent(
      {
        id: 'i-at-d',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: `dev:at:d:${list.id}:h:0:0:0:0`,
          values: ['2d']
        }
      } as APIInteraction,
      ctx
    );
    expect(dueRes.status).toBe(200);

    const linkRes = await handleDevComponent(
      {
        id: 'i-at-l',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: `dev:at:l:${list.id}:h:2d:0:0:0`,
          values: ['p:JustJade2007/Github-Notification-Bot#42']
        }
      } as APIInteraction,
      ctx
    );
    expect(linkRes.status).toBe(200);

    const msRes = await handleDevComponent(
      {
        id: 'i-at-m',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: `dev:at:m:${list.id}:h:2d:0:0:p:JustJade2007/Github-Notification-Bot#42`,
          values: [String(ms.id)]
        }
      } as APIInteraction,
      ctx
    );
    expect(msRes.status).toBe(200);

    const autoRes = await handleDevComponent(
      {
        id: 'i-at-a',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: `dev:at:a:${list.id}:h:2d:${ms.id}:0:p:JustJade2007/Github-Notification-Bot#42`
        }
      } as APIInteraction,
      ctx
    );
    const autoJson = (await autoRes.json()) as {
      data?: { components?: Array<{ components?: Array<{ custom_id?: string }> }> };
    };
    const goBtnId = autoJson.data?.components?.[4]?.components?.[0]?.custom_id ?? '';
    expect(goBtnId).toBe(
      `dev:at:go:${list.id}:h:2d:${ms.id}:1:p:JustJade2007/Github-Notification-Bot#42`
    );

    // Clicking "Enter Title & Create" opens 1-field modal
    const modalRes = await handleDevComponent(
      {
        id: 'i-at-go',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: goBtnId }
      } as APIInteraction,
      ctx
    );
    const modalJson = (await modalRes.json()) as {
      type: number;
      data?: { custom_id?: string; components?: Array<unknown> };
    };
    expect(modalJson.type).toBe(InteractionResponseType.MODAL);
    expect(modalJson.data?.components?.length).toBe(1);

    // Submitting modal creates the todo with all selected options
    const submitRes = await handleDevModal(
      {
        id: 'i-at-submit',
        application_id: 'app',
        type: InteractionType.MODAL_SUBMIT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'm',
          name: 'dev',
          custom_id: modalJson.data!.custom_id!,
          components: [{ type: 1, components: [{ type: 4, custom_id: 'todo_title', value: 'Ship dropdowns' }] }]
        }
      } as unknown as APIInteraction,
      ctx
    );
    expect(submitRes.status).toBe(200);
    const todos = await devDb.listTodosByList(list.id);
    expect(todos.length).toBe(1);
    expect(todos[0]?.title).toBe('Ship dropdowns');
    expect(todos[0]?.priority).toBe('high');
    expect(todos[0]?.dueAt).toBeTruthy();
    expect(todos[0]?.linkedRepo).toBe('JustJade2007/Github-Notification-Bot');
    expect(todos[0]?.linkedPrNumber).toBe(42);
    expect(todos[0]?.milestoneId).toBe(ms.id);
    expect(todos[0]?.autoCompleteOnClose).toBe(true);

    sqlite.close();
  });

  it('runs first-time /dev setup walkthrough with all notifications OFF by default and validates wizard UI limits', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();
    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: makeExecutionCtx()
    };

    const userId = '111111111111111111';
    const guildId = 'guild-wiz';
    await db.ensureGuildConfig(guildId, 120);
    const member = { user: { id: userId, username: 'dev' }, roles: [], permissions: String(1n << 3n) };

    // First /dev setup opens Step 1/3 walkthrough and all notification categories are OFF by default
    const step1Res = await devCommand.execute(
      {
        id: 'i-wiz-cmd',
        application_id: 'app',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'cmd', name: 'dev', options: [{ type: 1, name: 'setup', options: [] }] }
      } as APIInteraction,
      ctx
    );
    const step1Json = (await step1Res.json()) as {
      data?: { embeds?: Array<{ title?: string }>; components?: Array<{ components?: Array<{ custom_id?: string }> }> };
    };
    expect(step1Json.data?.embeds?.[0]?.title).toContain('Step 1/3');
    expect((step1Json.data?.components ?? []).length).toBeLessThanOrEqual(5);

    const fresh = await devDb.getProfile(userId);
    expect(fresh?.setupCompleted).toBe(false);
    expect(fresh?.notifyOwnedRepoChanges).toBe(false);
    expect(fresh?.notifyIssuePrUpdates).toBe(false);
    expect(fresh?.notifyReviewMentions).toBe(false);
    expect(fresh?.notifyCiFailures).toBe(false);
    expect(fresh?.notifySecurityAlerts).toBe(false);
    expect(fresh?.notifyPrLifecycle).toBe(false);
    expect(fresh?.notifyRepoCommunity).toBe(false);
    expect(fresh?.notifyStaleHygiene).toBe(false);
    expect(fresh?.notifyDailyDigest).toBe(false);
    expect(fresh?.defaultDueOffsets).toEqual([]);
    expect(fresh?.autoRemindTodos).toBe(false);

    // Step 2: select categories and verify UI limits
    const step2Res = await handleDevComponent(
      {
        id: 'i-wiz-2',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: 'dev:wiz:step:2' }
      } as APIInteraction,
      ctx
    );
    const step2Json = (await step2Res.json()) as {
      data?: { embeds?: Array<{ title?: string }>; components?: Array<{ components?: Array<{ custom_id?: string }> }> };
    };
    expect(step2Json.data?.embeds?.[0]?.title).toContain('Step 2/3');
    expect((step2Json.data?.components ?? []).length).toBeLessThanOrEqual(5);

    await handleDevComponent(
      {
        id: 'i-wiz-cats',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: {
          id: 'c',
          name: 'dev',
          custom_id: 'dev:wiz:cats',
          values: ['pr_lifecycle', 'ci_failures', 'daily_digest']
        }
      } as APIInteraction,
      ctx
    );

    const step3Res = await handleDevComponent(
      {
        id: 'i-wiz-3',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: 'dev:wiz:step:3' }
      } as APIInteraction,
      ctx
    );
    const step3Json = (await step3Res.json()) as {
      data?: { embeds?: Array<{ title?: string }>; components?: Array<{ components?: Array<{ custom_id?: string }> }> };
    };
    expect(step3Json.data?.embeds?.[0]?.title).toContain('Step 3/3');
    expect((step3Json.data?.components ?? []).length).toBeLessThanOrEqual(5);

    await handleDevComponent(
      {
        id: 'i-wiz-hr',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: 'dev:wiz:digest_hour', values: ['8'] }
      } as APIInteraction,
      ctx
    );

    const finishRes = await handleDevComponent(
      {
        id: 'i-wiz-fin',
        application_id: 'app',
        type: InteractionType.MESSAGE_COMPONENT,
        token: 'tok',
        guild_id: guildId,
        member,
        data: { id: 'c', name: 'dev', custom_id: 'dev:wiz:finish' }
      } as APIInteraction,
      ctx
    );
    const finishJson = (await finishRes.json()) as {
      data?: { embeds?: Array<{ title?: string }> };
    };
    expect(finishJson.data?.embeds?.[0]?.title).toBe('Developer Mode Setup');

    const completed = await devDb.getProfile(userId);
    expect(completed?.setupCompleted).toBe(true);
    expect(completed?.notifyPrLifecycle).toBe(true);
    expect(completed?.notifyCiFailures).toBe(true);
    expect(completed?.notifyDailyDigest).toBe(true);
    expect(completed?.notifyRepoCommunity).toBe(false);
    expect(completed?.dailyDigestHour).toBe(8);

    sqlite.close();
  });

  it('supports silent first-run baseline, PR lifecycle, community events, secret scanning, stale hygiene, and daily digest', async () => {
    const sqlite = new Database(':memory:');
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const devDb = new DevDatabase(d1);
    const env = makeEnv();

    const encryptionKey = await getEncryptionKey(env);
    const patEnc = await encryptSecret('ghp_maintainer123', encryptionKey);
    const userId = '111111111111111111';
    const guildId = 'guild-maint';
    await db.ensureGuildConfig(guildId, 120);
    await devDb.upsertProfile(userId, {
      enabled: true,
      setupCompleted: true,
      githubLogin: 'JustJade2007',
      githubTokenEnc: patEnc,
      timezone: 'UTC',
      notifyOwnedRepoChanges: true,
      notifyRepoCommunity: true,
      notifySecurityAlerts: true,
      notifyPrLifecycle: true,
      notifyStaleHygiene: true,
      notifyDailyDigest: true,
      dailyDigestHour: 0
    });
    await devDb.upsertServerSettings(guildId, userId, {
      enabled: true,
      defaultChannelId: 'chan-maint'
    });

    const staleUpdatedIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const reviewStaleIso = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    let releaseInjected = false;
    const sentEmbeds: Array<{ title?: string; description?: string }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.github.com/graphql') {
        return new Response(
          JSON.stringify({
            data: {
              viewer: {
                login: 'JustJade2007',
                repositories: {
                  nodes: [
                    {
                      nameWithOwner: 'JustJade2007/Test',
                      url: 'https://github.com/JustJade2007/Test',
                      isPrivate: false,
                      defaultBranchRef: { name: 'main' },
                      issues: { totalCount: 1 },
                      pullRequests: { totalCount: 2 },
                      milestones: { nodes: [] }
                    }
                  ]
                }
              },
              assignedIssues: { nodes: [] },
              activeIssues: { nodes: [] },
              assignedPrs: { nodes: [] },
              authoredPrs: {
                nodes: [
                  {
                    number: 10,
                    title: 'Ready feature',
                    url: 'https://github.com/JustJade2007/Test/pull/10',
                    updatedAt: new Date().toISOString(),
                    isDraft: false,
                    reviewDecision: 'APPROVED',
                    mergeable: 'MERGEABLE',
                    comments: { totalCount: 1 },
                    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
                    repository: { nameWithOwner: 'JustJade2007/Test' },
                    labels: { nodes: [] },
                    milestone: null
                  },
                  {
                    number: 11,
                    title: 'Old conflicting PR',
                    url: 'https://github.com/JustJade2007/Test/pull/11',
                    updatedAt: staleUpdatedIso,
                    isDraft: false,
                    reviewDecision: 'CHANGES_REQUESTED',
                    mergeable: 'CONFLICTING',
                    comments: { totalCount: 0 },
                    commits: { nodes: [] },
                    repository: { nameWithOwner: 'JustJade2007/Test' },
                    labels: { nodes: [] },
                    milestone: null
                  }
                ]
              },
              reviewRequestedPrs: {
                nodes: [
                  {
                    number: 12,
                    title: 'Waiting review',
                    url: 'https://github.com/JustJade2007/Test/pull/12',
                    updatedAt: reviewStaleIso,
                    isDraft: false,
                    reviewDecision: 'REVIEW_REQUIRED',
                    mergeable: 'MERGEABLE',
                    comments: { totalCount: 0 },
                    commits: { nodes: [] },
                    repository: { nameWithOwner: 'JustJade2007/Test' },
                    labels: { nodes: [] },
                    milestone: null
                  }
                ]
              }
            }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/repos/JustJade2007/Test/events')) {
        const events = [
          {
            id: 'ev-rev-1',
            type: 'PullRequestReviewEvent',
            created_at: new Date().toISOString(),
            actor: { login: 'reviewer1' },
            payload: {
              review: { state: 'APPROVED', html_url: 'https://github.com/JustJade2007/Test/pull/10#r1' },
              pull_request: { number: 10, title: 'Ready feature' }
            }
          }
        ];
        if (releaseInjected) {
          events.push({
            id: 'ev-rel-2',
            type: 'ReleaseEvent',
            created_at: new Date().toISOString(),
            actor: { login: 'releaser' },
            payload: {
              action: 'published',
              release: { tag_name: 'v2.0.0', html_url: 'https://github.com/JustJade2007/Test/releases/tag/v2.0.0' }
            } as unknown as (typeof events)[0]['payload']
          });
        }
        return new Response(JSON.stringify(events), { status: 200 });
      }
      if (url.includes('/dependabot/alerts')) {
        return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
      }
      if (url.includes('/secret-scanning/alerts')) {
        return new Response(
          JSON.stringify([
            {
              number: 3,
              secret_type_display_name: 'GitHub Personal Access Token',
              html_url: 'https://github.com/JustJade2007/Test/security/secret-scanning/3',
              created_at: new Date().toISOString()
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/channels/chan-maint/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          embeds?: Array<{ title?: string; description?: string }>;
        };
        if (body.embeds?.[0]) sentEmbeds.push(body.embeds[0]);
        return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const poller = new DeveloperPoller(db, devDb, env);

    // 1. Silent first-run baseline (force: false, lastPolledAt: null): 0 alerts sent
    const baseline = await poller.runDevPollCycle(new SubrequestBudget(40), {
      guildId,
      userId
    });
    expect(baseline.profilesPolled).toBe(1);
    expect(baseline.devNotificationsSent).toBe(0);
    expect(sentEmbeds.length).toBe(0);

    // 2. Second poll with new ReleaseEvent: sends only the new ReleaseEvent + Daily Digest (once/day)
    releaseInjected = true;
    const second = await poller.runDevPollCycle(new SubrequestBudget(40), {
      force: true,
      guildId,
      userId
    });
    expect(second.devNotificationsSent).toBe(2);
    expect(sentEmbeds.some((e) => e.title?.includes('Repo Community: JustJade2007/Test'))).toBe(true);
    expect(sentEmbeds.some((e) => e.title?.includes('Daily Maintainer Briefing'))).toBe(true);

    // 3. Third poll same day: 0 duplicate notifications and 0 duplicate digest
    const third = await poller.runDevPollCycle(new SubrequestBudget(40), {
      force: true,
      guildId,
      userId
    });
    expect(third.devNotificationsSent).toBe(0);

    sqlite.close();
  });
});
