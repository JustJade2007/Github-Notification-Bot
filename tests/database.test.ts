import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { BotDatabase } from '../src/db/database.js';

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
            last_row_id: Number(info.lastInsertRowid),
            changed_db: info.changes > 0,
            changes: info.changes
          }
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return stmt.raw().all(...params) as T[];
      }
    } as D1PreparedStatement;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch() {
      return [];
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    }
  } as unknown as D1Database;
}

describe('BotDatabase (D1)', () => {
  const sqlites: Database.Database[] = [];

  function createDb(): BotDatabase {
    const sqlite = new Database(':memory:');
    sqlites.push(sqlite);
    return new BotDatabase(createMockD1(sqlite));
  }

  afterEach(() => {
    while (sqlites.length > 0) {
      sqlites.pop()?.close();
    }
  });

  it('manages guild config, accounts, rules, and deduplication', async () => {
    const db = createDb();
    const cfg = await db.ensureGuildConfig('guild-1', 120);
    expect(cfg.pollIntervalSeconds).toBe(120);

    const account = await db.addTrackedAccount('guild-1', 'octocat', 'user');
    expect(account.baselineInitialized).toBe(false);

    const rule = await db.createRule({
      guildId: 'guild-1',
      accountId: account.id,
      name: 'all-commits',
      repoMode: 'all',
      repoList: [],
      events: ['commits'],
      branchMode: 'exclude',
      branchFilter: 'gh-pages',
      roleIds: ['role-1'],
      showPreviews: false,
      imageUrl: 'https://example.com/banner.png'
    });
    expect(rule.enabled).toBe(true);
    expect(rule.branchMode).toBe('exclude');
    expect(rule.branchFilter).toBe('gh-pages');
    expect(rule.showPreviews).toBe(false);
    expect(rule.imageUrl).toBe('https://example.com/banner.png');
    expect(rule.pingCooldownMinutes).toBe(30);
    expect(rule.lastPingAt).toBeNull();

    await db.updateRule(rule.id, { pingCooldownMinutes: 15 });
    await db.recordRulePing(rule.id, '2026-12-10T12:00:00Z');
    const updatedRule = await db.getRuleById(rule.id);
    expect(updatedRule?.pingCooldownMinutes).toBe(15);
    expect(updatedRule?.lastPingAt).toBe('2026-12-10T12:00:00Z');

    expect(await db.isItemSeen('guild-1', account.id, 'event:1')).toBe(false);
    await db.markItemSeen('guild-1', account.id, 'event:1');
    expect(await db.isItemSeen('guild-1', account.id, 'event:1')).toBe(true);
  });

  it('redacts secrets when recording audit logs and paginates history', async () => {
    const db = createDb();
    await db.ensureGuildConfig('guild-1');

    await db.recordAuditLog({
      guildId: 'guild-1',
      userId: 'user-1',
      userTag: 'admin',
      action: 'TEST',
      details: 'Attempted https://discord.com/api/webhooks/123456/secretTokenHere'
    });

    const logs = await db.listAuditLogs('guild-1');
    expect(logs.items).toHaveLength(1);
    expect(logs.items[0]?.details).toContain('[REDACTED_WEBHOOK_URL]');
    expect(logs.items[0]?.details).not.toContain('secretTokenHere');

    await db.recordNotification({
      guildId: 'guild-1',
      ruleId: null,
      accountLogin: 'octocat',
      repoName: 'octocat/hello',
      eventType: 'releases',
      summary: 'Released v0.2.0',
      url: 'https://github.com/octocat/hello/releases/tag/v0.2.0',
      channelId: 'chan-1'
    });

    const history = await db.listNotificationHistory('guild-1', { eventType: 'releases' });
    expect(history.total).toBe(1);
    expect(history.items[0]?.repoName).toBe('octocat/hello');
  });

  it('creates default Bot Release Updates rule only for brand-new servers', async () => {
    const db = createDb();
    await db.ensureGuildConfig('new-guild', 120);

    const accounts = await db.listTrackedAccounts('new-guild');
    expect(accounts.map((a) => a.githubLogin)).toContain('JustJade2007');

    const defaultRule = await db.getRuleByName('new-guild', 'Bot Release Updates');
    expect(defaultRule).not.toBeNull();
    expect(defaultRule?.repoMode).toBe('include');
    expect(defaultRule?.repoList).toEqual(['Github-Notification-Bot']);
    expect(defaultRule?.events).toEqual(['commits', 'pr_created', 'pr_merged']);
    expect(defaultRule?.branchMode).toBe('include');
    expect(defaultRule?.branchFilter).toBe('release');

    // Deleting the rule/account and calling ensureGuildConfig again must NOT recreate it
    await db.deleteRule('new-guild', defaultRule!.id);
    await db.removeTrackedAccount('new-guild', 'JustJade2007');
    await db.ensureGuildConfig('new-guild', 120);

    expect(await db.getRuleByName('new-guild', 'Bot Release Updates')).toBeNull();
    expect(await db.listTrackedAccounts('new-guild')).toHaveLength(0);
  });

  it('tracks deployed branches and reverts servers to release when a branch is removed', async () => {
    const db = createDb();
    const cfg = await db.ensureGuildConfig('guild-branch-1', 120);
    expect(cfg.deployBranch).toBe('release');

    await db.upsertDeployedBranch({
      branch: 'beta-test',
      workerName: 'github-notification-bot-b-beta-test',
      workerUrl: 'https://github-notification-bot-b-beta-test.example.workers.dev',
      commitSha: 'abc1234'
    });

    const branches = await db.listDeployedBranches();
    expect(branches).toHaveLength(1);
    expect(branches[0]?.branch).toBe('beta-test');

    const updatedCfg = await db.setGuildDeployBranch('guild-branch-1', 'beta-test');
    expect(updatedCfg.deployBranch).toBe('beta-test');
    const ruleOnBeta = await db.getRuleByName('guild-branch-1', 'Bot Release Updates');
    expect(ruleOnBeta?.branchFilter).toBe('beta-test');

    await db.removeDeployedBranch('beta-test');
    expect(await db.listDeployedBranches()).toHaveLength(0);
    const revertedCfg = await db.getGuildConfig('guild-branch-1');
    expect(revertedCfg?.deployBranch).toBe('release');
    const ruleAfterRevert = await db.getRuleByName('guild-branch-1', 'Bot Release Updates');
    expect(ruleAfterRevert?.branchFilter).toBe('release');

    await db.deleteRule('guild-branch-1', ruleAfterRevert!.id);
    await db.setGuildDeployBranch('guild-branch-1', 'beta-test');
    expect(await db.getRuleByName('guild-branch-1', 'Bot Release Updates')).toBeNull();
  });

  it('aggregates global stats for configured servers, accounts, repos, rules, and notifications', async () => {
    const db = createDb();
    await db.ensureGuildConfig('guild-stats-1', 120);
    await db.ensureGuildConfig('guild-stats-2', 120);

    const acc1 = await db.addTrackedAccount('guild-stats-1', 'Octocat', 'user');
    const acc2 = await db.addTrackedAccount('guild-stats-2', 'octocat', 'user');
    await db.addTrackedAccount('guild-stats-2', 'github', 'org');

    await db.createRule({
      guildId: 'guild-stats-1',
      accountId: acc1.id,
      name: 'include-repos',
      repoMode: 'include',
      repoList: ['hello-world', 'octocat/Spoon-Knife', '*'],
      events: ['commits']
    });
    const disabledRule = await db.createRule({
      guildId: 'guild-stats-2',
      accountId: acc2.id,
      name: 'disabled-include',
      repoMode: 'include',
      repoList: ['ignored-repo'],
      events: ['commits']
    });
    await db.updateRule(disabledRule.id, { enabled: false });

    await db.recordNotification({
      guildId: 'guild-stats-1',
      ruleId: null,
      accountLogin: 'Octocat',
      repoName: 'octocat/hello-world',
      eventType: 'commits',
      summary: 'Test commit',
      url: 'https://github.com/octocat/hello-world',
      channelId: 'chan-1'
    });
    await db.recordNotification({
      guildId: 'guild-stats-2',
      ruleId: null,
      accountLogin: 'github',
      repoName: 'github/docs',
      eventType: 'releases',
      summary: 'Release v1',
      url: 'https://github.com/github/docs',
      channelId: 'chan-2'
    });

    const stats = await db.getGlobalStats();
    expect(stats.configuredServers).toBe(2);
    // JustJade2007 (seeded per guild) + Octocat/octocat (case-insensitive) + github = 3
    expect(stats.trackedAccounts).toBe(3);
    // JustJade2007/Github-Notification-Bot + octocat/hello-world + octocat/spoon-knife + github/docs = 4
    expect(stats.trackedRepos).toBe(4);
    // 2 seeded default rules + 1 enabled rule = 3 (disabled rule excluded)
    expect(stats.activeRules).toBe(3);
    expect(stats.notificationsSent).toBe(2);
    expect(stats.notificationsLast24h).toBe(2);
  });

  it('counts only notifications from the past 24 hours in notificationsLast24h', async () => {
    const sqlite = new Database(':memory:');
    sqlites.push(sqlite);
    const d1 = createMockD1(sqlite);
    const db = new BotDatabase(d1);

    await db.ensureGuildConfig('guild-24h', 120);

    const nowMs = Date.UTC(2026, 11, 19, 12, 0, 0);
    const oldSentAt = new Date(nowMs - 25 * 60 * 60 * 1000).toISOString();
    const recentSentAt = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();

    sqlite
      .prepare(
        `INSERT INTO notification_history (
          guild_id, rule_id, account_login, repo_name, event_type, summary, url, channel_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'guild-24h',
        null,
        'octocat',
        'octocat/old-repo',
        'commits',
        'Old commit',
        'https://github.com/octocat/old-repo',
        'chan-1',
        oldSentAt
      );

    sqlite
      .prepare(
        `INSERT INTO notification_history (
          guild_id, rule_id, account_login, repo_name, event_type, summary, url, channel_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'guild-24h',
        null,
        'octocat',
        'octocat/recent-repo',
        'commits',
        'Recent commit',
        'https://github.com/octocat/recent-repo',
        'chan-1',
        recentSentAt
      );

    const stats = await db.getGlobalStats(nowMs);
    expect(stats.notificationsSent).toBe(2);
    expect(stats.notificationsLast24h).toBe(1);
  });
});
