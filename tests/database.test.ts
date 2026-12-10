import { afterEach, describe, expect, it } from 'vitest';
import { BotDatabase } from '../src/db/database.js';

describe('BotDatabase', () => {
  const dbs: BotDatabase[] = [];

  function createDb(): BotDatabase {
    const db = new BotDatabase(':memory:');
    dbs.push(db);
    return db;
  }

  afterEach(() => {
    while (dbs.length > 0) {
      dbs.pop()?.close();
    }
  });

  it('manages guild config, accounts, rules, and deduplication', () => {
    const db = createDb();
    const cfg = db.ensureGuildConfig('guild-1', 120);
    expect(cfg.pollIntervalSeconds).toBe(120);

    const account = db.addTrackedAccount('guild-1', 'octocat', 'user');
    expect(account.baselineInitialized).toBe(false);

    const rule = db.createRule({
      guildId: 'guild-1',
      accountId: account.id,
      name: 'all-commits',
      repoMode: 'all',
      repoList: [],
      events: ['commits'],
      roleIds: ['role-1']
    });
    expect(rule.enabled).toBe(true);

    expect(db.isItemSeen('guild-1', account.id, 'event:1')).toBe(false);
    db.markItemSeen('guild-1', account.id, 'event:1');
    expect(db.isItemSeen('guild-1', account.id, 'event:1')).toBe(true);
  });

  it('redacts secrets when recording audit logs and paginates history', () => {
    const db = createDb();
    db.ensureGuildConfig('guild-1');

    db.recordAuditLog({
      guildId: 'guild-1',
      userId: 'user-1',
      userTag: 'admin#0001',
      action: 'TEST',
      details: 'Attempted https://discord.com/api/webhooks/123456/secretTokenHere'
    });

    const logs = db.listAuditLogs('guild-1');
    expect(logs.items).toHaveLength(1);
    expect(logs.items[0]?.details).toContain('[REDACTED_WEBHOOK_URL]');
    expect(logs.items[0]?.details).not.toContain('secretTokenHere');

    db.recordNotification({
      guildId: 'guild-1',
      ruleId: null,
      accountLogin: 'octocat',
      repoName: 'octocat/hello',
      eventType: 'releases',
      summary: 'Released v0.1.0',
      url: 'https://github.com/octocat/hello/releases/tag/v0.1.0',
      channelId: 'chan-1'
    });

    const history = db.listNotificationHistory('guild-1', { eventType: 'releases' });
    expect(history.total).toBe(1);
    expect(history.items[0]?.repoName).toBe('octocat/hello');
  });
});
