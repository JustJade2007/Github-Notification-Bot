import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupCommand } from '../src/commands/setup.js';
import type { CommandContext } from '../src/commands/types.js';
import { BotDatabase } from '../src/db/database.js';
import { ButtonStyle, InteractionType } from '../src/discord/types.js';
import type { WorkerEnv } from '../src/env.js';
import { GitHubClient } from '../src/github/client.js';
import { GitHubPoller } from '../src/github/poller.js';
import {
  buildGitHubAppInstallUrl,
  createGitHubInstallState,
  parseGitHubWebhookPayload,
  processGitHubWebhookEvent,
  verifyGitHubInstallState,
  verifyGitHubWebhookSignature
} from '../src/github/webhook.js';
import { encryptSecret } from '../src/utils/crypto.js';
import { getEncryptionKey } from '../src/env.js';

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
    ENCRYPTION_KEY: 'b'.repeat(64),
    GITHUB_APP_SLUG: 'my-gh-bot',
    GITHUB_APP_WEBHOOK_SECRET: 'super-secret-webhook-key',
    ...overrides
  };
}

async function signGitHubBody(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

describe('Phase 2 GitHub App Integration', () => {
  const openDbs: Database.Database[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
  });

  it('verifies X-Hub-Signature-256 HMAC-SHA256 signatures', async () => {
    const body = JSON.stringify({ zen: 'Keep it logically awesome.' });
    const secret = 'my-webhook-secret';
    const validSig = await signGitHubBody(body, secret);

    expect(await verifyGitHubWebhookSignature(body, validSig, secret)).toBe(true);
    expect(await verifyGitHubWebhookSignature(`${body} `, validSig, secret)).toBe(false);
    expect(await verifyGitHubWebhookSignature(body, validSig, 'wrong-secret')).toBe(false);
    expect(await verifyGitHubWebhookSignature(body, 'invalid-prefix', secret)).toBe(false);
    expect(await verifyGitHubWebhookSignature(body, null, secret)).toBe(false);
  });

  it('creates, verifies, and expires signed install state tokens', async () => {
    const secret = 'state-secret-key';
    const t0 = 1_700_000_000_000;
    const state = await createGitHubInstallState('guild-99', 'user-42', secret, t0);
    const url = buildGitHubAppInstallUrl('my-gh-bot', state);
    expect(url).toContain('https://github.com/apps/my-gh-bot/installations/new?state=');

    expect(await verifyGitHubInstallState(state, secret, t0 + 1000)).toEqual({
      guildId: 'guild-99',
      userId: 'user-42'
    });
    expect(await verifyGitHubInstallState(state, 'wrong-secret', t0 + 1000)).toBeNull();
    expect(await verifyGitHubInstallState(`${state}x`, secret, t0 + 1000)).toBeNull();
    expect(await verifyGitHubInstallState(state, secret, t0 + 20 * 60_000)).toBeNull();
  });

  it('parses GitHub webhook payloads into GitHubUpdate objects', () => {
    const repo = {
      full_name: 'JustJade2007/TestRepo',
      name: 'TestRepo',
      html_url: 'https://github.com/JustJade2007/TestRepo',
      default_branch: 'main',
      private: false,
      owner: { login: 'JustJade2007' }
    };
    const sender = { login: 'JustJade2007', html_url: 'https://github.com/JustJade2007' };

    const push = parseGitHubWebhookPayload('push', 'del-1', {
      ref: 'refs/heads/main',
      before: '0000000000000000000000000000000000000000',
      after: 'abcdef1234567',
      commits: [{ id: 'abcdef1234567', message: 'feat: instant push', author: { name: 'Jade', username: 'JustJade2007' } }],
      repository: repo,
      sender
    });
    expect(push?.eventType).toBe('commits');
    expect(push?.headSha).toBe('abcdef1234567');
    expect(push?.branch).toBe('main');

    const release = parseGitHubWebhookPayload('release', 'del-2', {
      action: 'published',
      release: { tag_name: 'v1.0.0', name: 'v1.0.0', body: 'Notes', prerelease: false },
      repository: repo,
      sender
    });
    expect(release?.eventType).toBe('releases');
    expect(release?.tag).toBe('v1.0.0');

    const prMerged = parseGitHubWebhookPayload('pull_request', 'del-3', {
      action: 'closed',
      pull_request: { number: 7, title: 'Add webhooks', merged: true, base: { ref: 'main' } },
      repository: repo,
      sender
    });
    expect(prMerged?.eventType).toBe('pr_merged');

    const issueCommentOnPr = parseGitHubWebhookPayload('issue_comment', 'del-4', {
      action: 'created',
      issue: { number: 7, pull_request: { url: 'https://api.github.com/...' } },
      comment: { body: 'LGTM' },
      repository: repo,
      sender
    });
    expect(issueCommentOnPr?.eventType).toBe('pr_comment');

    const workflow = parseGitHubWebhookPayload('workflow_run', 'del-5', {
      action: 'completed',
      workflow_run: { name: 'CI', conclusion: 'success', head_branch: 'main' },
      repository: repo,
      sender
    });
    expect(workflow?.eventType).toBe('workflows');
  });

  it('dispatches instant webhook notifications, deduplicates, handles installation delete, and skips routine polling', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);
    const key = await getEncryptionKey(env);
    const whTokenEnc = await encryptSecret('wh-tok', key);

    await db.ensureGuildConfig('guild-app', 300);
    await db.setDefaultChannelWebhook('guild-app', 'chan-1', 'wh-1', whTokenEnc);
    await db.upsertGitHubAppInstallation({
      guildId: 'guild-app',
      installationId: '55555',
      accountLogin: 'JustJade2007',
      accountType: 'user',
      installedByUserId: 'user-1'
    });

    const rules = await db.listRulesForGuild('guild-app');
    await db.updateRule(rules[0]!.id, { repoMode: 'all', branchMode: 'all', events: ['commits'] });

    const webhookPosts: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('discord.com/api/v10/webhooks/wh-1/wh-tok')) {
        webhookPosts.push(url);
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const pushPayload = {
      installation: { id: 55555, account: { login: 'JustJade2007', type: 'User' } },
      ref: 'refs/heads/main',
      before: '1111111',
      after: '2222222',
      commits: [{ id: '2222222', message: 'Instant commit', author: { name: 'Jade', username: 'JustJade2007' } }],
      repository: {
        full_name: 'JustJade2007/Github-Notification-Bot',
        name: 'Github-Notification-Bot',
        default_branch: 'release',
        private: false,
        owner: { login: 'JustJade2007', type: 'User' }
      },
      sender: { login: 'JustJade2007' }
    };

    const res1 = await processGitHubWebhookEvent(db, env, 'push', 'delivery-1', pushPayload);
    expect(res1).toEqual({ handled: true, notificationsSent: 1 });
    expect(webhookPosts).toHaveLength(1);

    // Duplicate delivery or same headSha is deduplicated
    const res2 = await processGitHubWebhookEvent(db, env, 'push', 'delivery-2', pushPayload);
    expect(res2).toEqual({ handled: true, notificationsSent: 0 });
    expect(webhookPosts).toHaveLength(1);

    // Fallback poller still runs safely for partial installations without double-posting already-delivered commits
    const poller = new GitHubPoller(db, new GitHubClient(), env);
    const pollSummary = await poller.runPollCycle();
    expect(pollSummary.accountsPolled).toBe(1);
    expect(pollSummary.notificationsSent).toBe(0);

    // Installation deleted cleans up D1
    await processGitHubWebhookEvent(db, env, 'installation', 'delivery-del', {
      action: 'deleted',
      installation: { id: 55555 }
    });
    expect(await db.listGitHubAppInstallationsForGuild('guild-app')).toHaveLength(0);
  });

  it('includes Connect GitHub (Instant) button in /setup when GITHUB_APP_SLUG is configured', async () => {
    const sqlite = new Database(':memory:');
    openDbs.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);
    const env = makeEnv(d1);

    const ctx: CommandContext = {
      db,
      github: new GitHubClient(),
      env,
      executionCtx: {
        waitUntil: () => {},
        passThroughOnException: () => {}
      } as unknown as ExecutionContext
    };

    const res = await setupCommand.execute(
      {
        id: 'int-setup',
        application_id: '111111111111111111',
        type: InteractionType.APPLICATION_COMMAND,
        token: 'tok-setup',
        guild_id: 'guild-setup',
        member: { user: { id: 'u-admin', username: 'admin' }, roles: [], permissions: '8' }
      },
      ctx
    );

    const body = (await res.json()) as {
      data: {
        components: Array<{
          components: Array<{ style?: number; label?: string; url?: string }>;
        }>;
      };
    };

    const row3 = body.data.components[2]!.components;
    const connectBtn = row3.find((b) => b.label === 'Connect GitHub (Instant)');
    expect(connectBtn).toBeDefined();
    expect(connectBtn?.style).toBe(ButtonStyle.LINK);
    expect(connectBtn?.url).toContain('https://github.com/apps/my-gh-bot/installations/new?state=');
  });
});
