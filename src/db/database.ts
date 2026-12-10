import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { redactSecrets } from '../utils/redact.js';
import type {
  AccountType,
  AuditLogEntry,
  EventType,
  GuildConfig,
  NotificationHistoryEntry,
  NotificationRule,
  PaginatedResult,
  RepoMode,
  TrackedAccount
} from './types.js';

interface GuildConfigRow {
  guild_id: string;
  default_channel_id: string | null;
  default_webhook_id: string | null;
  default_webhook_token_enc: string | null;
  admin_role_id: string | null;
  github_token_enc: string | null;
  poll_interval_seconds: number;
  created_at: string;
  updated_at: string;
}

interface TrackedAccountRow {
  id: number;
  guild_id: string;
  github_login: string;
  account_type: AccountType;
  last_event_id: string | null;
  etag: string | null;
  last_polled_at: string | null;
  baseline_initialized: number;
  created_at: string;
}

interface NotificationRuleRow {
  id: number;
  guild_id: string;
  account_id: number;
  account_login?: string;
  name: string;
  repo_mode: RepoMode;
  repo_list: string;
  events: string;
  branch_filter: string | null;
  include_prereleases: number;
  role_ids: string;
  message_template: string | null;
  embed_color: string | null;
  webhook_name: string | null;
  channel_id: string | null;
  webhook_id: string | null;
  webhook_token_enc: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface NotificationHistoryRow {
  id: number;
  guild_id: string;
  rule_id: number | null;
  account_login: string;
  repo_name: string;
  event_type: EventType;
  summary: string;
  url: string | null;
  channel_id: string;
  sent_at: string;
}

interface AuditLogRow {
  id: number;
  guild_id: string;
  user_id: string;
  user_tag: string;
  action: string;
  details: string;
  created_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export class BotDatabase {
  private readonly db: Database.Database;

  constructor(databasePath: string) {
    if (databasePath !== ':memory:') {
      const dir = path.dirname(databasePath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(databasePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS guild_configs (
        guild_id TEXT PRIMARY KEY,
        default_channel_id TEXT,
        default_webhook_id TEXT,
        default_webhook_token_enc TEXT,
        admin_role_id TEXT,
        github_token_enc TEXT,
        poll_interval_seconds INTEGER NOT NULL DEFAULT 120,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tracked_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        github_login TEXT NOT NULL,
        account_type TEXT NOT NULL DEFAULT 'user',
        last_event_id TEXT,
        etag TEXT,
        last_polled_at TEXT,
        baseline_initialized INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(guild_id, github_login)
      );

      CREATE TABLE IF NOT EXISTS notification_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        account_id INTEGER NOT NULL REFERENCES tracked_accounts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        repo_mode TEXT NOT NULL DEFAULT 'all',
        repo_list TEXT NOT NULL DEFAULT '[]',
        events TEXT NOT NULL DEFAULT '[]',
        branch_filter TEXT,
        include_prereleases INTEGER NOT NULL DEFAULT 0,
        role_ids TEXT NOT NULL DEFAULT '[]',
        message_template TEXT,
        embed_color TEXT,
        webhook_name TEXT,
        channel_id TEXT,
        webhook_id TEXT,
        webhook_token_enc TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS seen_items (
        guild_id TEXT NOT NULL,
        account_id INTEGER NOT NULL,
        item_key TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        PRIMARY KEY (guild_id, account_id, item_key)
      );

      CREATE TABLE IF NOT EXISTS notification_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        rule_id INTEGER,
        account_login TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        url TEXT,
        channel_id TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_tag TEXT NOT NULL,
        action TEXT NOT NULL,
        details TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_rules_guild_account ON notification_rules(guild_id, account_id);
      CREATE INDEX IF NOT EXISTS idx_history_guild_sent ON notification_history(guild_id, sent_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_guild_created ON audit_logs(guild_id, created_at DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  // --- Bot Meta ---

  getMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  // --- Guild Config ---

  private mapGuildConfig(row: GuildConfigRow): GuildConfig {
    return {
      guildId: row.guild_id,
      defaultChannelId: row.default_channel_id,
      defaultWebhookId: row.default_webhook_id,
      defaultWebhookTokenEnc: row.default_webhook_token_enc,
      adminRoleId: row.admin_role_id,
      githubTokenEnc: row.github_token_enc,
      pollIntervalSeconds: row.poll_interval_seconds,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  getGuildConfig(guildId: string): GuildConfig | null {
    const row = this.db
      .prepare('SELECT * FROM guild_configs WHERE guild_id = ?')
      .get(guildId) as GuildConfigRow | undefined;
    return row ? this.mapGuildConfig(row) : null;
  }

  ensureGuildConfig(guildId: string, defaultPollInterval = 120): GuildConfig {
    const existing = this.getGuildConfig(guildId);
    if (existing) return existing;
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO guild_configs (guild_id, poll_interval_seconds, created_at, updated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(guildId, defaultPollInterval, now, now);
    return this.getGuildConfig(guildId)!;
  }

  setDefaultChannelWebhook(
    guildId: string,
    channelId: string,
    webhookId: string,
    webhookTokenEnc: string
  ): GuildConfig {
    this.ensureGuildConfig(guildId);
    this.db
      .prepare(
        `UPDATE guild_configs
         SET default_channel_id = ?, default_webhook_id = ?, default_webhook_token_enc = ?, updated_at = ?
         WHERE guild_id = ?`
      )
      .run(channelId, webhookId, webhookTokenEnc, nowIso(), guildId);
    return this.getGuildConfig(guildId)!;
  }

  setAdminRole(guildId: string, roleId: string | null): GuildConfig {
    this.ensureGuildConfig(guildId);
    this.db
      .prepare(`UPDATE guild_configs SET admin_role_id = ?, updated_at = ? WHERE guild_id = ?`)
      .run(roleId, nowIso(), guildId);
    return this.getGuildConfig(guildId)!;
  }

  setGuildGithubToken(guildId: string, tokenEnc: string | null): GuildConfig {
    this.ensureGuildConfig(guildId);
    this.db
      .prepare(`UPDATE guild_configs SET github_token_enc = ?, updated_at = ? WHERE guild_id = ?`)
      .run(tokenEnc, nowIso(), guildId);
    return this.getGuildConfig(guildId)!;
  }

  setPollInterval(guildId: string, seconds: number): GuildConfig {
    this.ensureGuildConfig(guildId);
    this.db
      .prepare(`UPDATE guild_configs SET poll_interval_seconds = ?, updated_at = ? WHERE guild_id = ?`)
      .run(seconds, nowIso(), guildId);
    return this.getGuildConfig(guildId)!;
  }

  // --- Tracked Accounts ---

  private mapAccount(row: TrackedAccountRow): TrackedAccount {
    return {
      id: row.id,
      guildId: row.guild_id,
      githubLogin: row.github_login,
      accountType: row.account_type,
      lastEventId: row.last_event_id,
      etag: row.etag,
      lastPolledAt: row.last_polled_at,
      baselineInitialized: row.baseline_initialized === 1,
      createdAt: row.created_at
    };
  }

  addTrackedAccount(guildId: string, githubLogin: string, accountType: AccountType): TrackedAccount {
    this.ensureGuildConfig(guildId);
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO tracked_accounts (guild_id, github_login, account_type, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(guildId, githubLogin, accountType, now);
    return this.getTrackedAccountByLogin(guildId, githubLogin)!;
  }

  getTrackedAccountById(id: number): TrackedAccount | null {
    const row = this.db
      .prepare('SELECT * FROM tracked_accounts WHERE id = ?')
      .get(id) as TrackedAccountRow | undefined;
    return row ? this.mapAccount(row) : null;
  }

  getTrackedAccountByLogin(guildId: string, githubLogin: string): TrackedAccount | null {
    const row = this.db
      .prepare('SELECT * FROM tracked_accounts WHERE guild_id = ? AND LOWER(github_login) = LOWER(?)')
      .get(guildId, githubLogin) as TrackedAccountRow | undefined;
    return row ? this.mapAccount(row) : null;
  }

  listTrackedAccounts(guildId?: string): TrackedAccount[] {
    const rows = guildId
      ? (this.db
          .prepare('SELECT * FROM tracked_accounts WHERE guild_id = ? ORDER BY github_login ASC')
          .all(guildId) as TrackedAccountRow[])
      : (this.db
          .prepare('SELECT * FROM tracked_accounts ORDER BY id ASC')
          .all() as TrackedAccountRow[]);
    return rows.map((r) => this.mapAccount(r));
  }

  removeTrackedAccount(guildId: string, githubLogin: string): boolean {
    const info = this.db
      .prepare('DELETE FROM tracked_accounts WHERE guild_id = ? AND LOWER(github_login) = LOWER(?)')
      .run(guildId, githubLogin);
    return info.changes > 0;
  }

  updateAccountPollState(
    accountId: number,
    fields: {
      etag?: string | null;
      lastEventId?: string | null;
      lastPolledAt?: string;
      baselineInitialized?: boolean;
    }
  ): void {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (fields.etag !== undefined) {
      sets.push('etag = ?');
      values.push(fields.etag);
    }
    if (fields.lastEventId !== undefined) {
      sets.push('last_event_id = ?');
      values.push(fields.lastEventId);
    }
    if (fields.lastPolledAt !== undefined) {
      sets.push('last_polled_at = ?');
      values.push(fields.lastPolledAt);
    }
    if (fields.baselineInitialized !== undefined) {
      sets.push('baseline_initialized = ?');
      values.push(fields.baselineInitialized ? 1 : 0);
    }

    if (sets.length === 0) return;
    values.push(accountId);
    this.db.prepare(`UPDATE tracked_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  // --- Notification Rules ---

  private mapRule(row: NotificationRuleRow): NotificationRule {
    return {
      id: row.id,
      guildId: row.guild_id,
      accountId: row.account_id,
      accountLogin: row.account_login,
      name: row.name,
      repoMode: row.repo_mode,
      repoList: safeJsonArray<string>(row.repo_list),
      events: safeJsonArray<EventType>(row.events),
      branchFilter: row.branch_filter,
      includePrereleases: row.include_prereleases === 1,
      roleIds: safeJsonArray<string>(row.role_ids),
      messageTemplate: row.message_template,
      embedColor: row.embed_color,
      webhookName: row.webhook_name,
      channelId: row.channel_id,
      webhookId: row.webhook_id,
      webhookTokenEnc: row.webhook_token_enc,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  createRule(input: {
    guildId: string;
    accountId: number;
    name: string;
    repoMode: RepoMode;
    repoList: string[];
    events: EventType[];
    branchFilter?: string | null;
    includePrereleases?: boolean;
    roleIds?: string[];
    messageTemplate?: string | null;
    embedColor?: string | null;
    webhookName?: string | null;
    channelId?: string | null;
    webhookId?: string | null;
    webhookTokenEnc?: string | null;
  }): NotificationRule {
    const now = nowIso();
    const info = this.db
      .prepare(
        `INSERT INTO notification_rules (
          guild_id, account_id, name, repo_mode, repo_list, events,
          branch_filter, include_prereleases, role_ids, message_template,
          embed_color, webhook_name, channel_id, webhook_id, webhook_token_enc,
          enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        input.guildId,
        input.accountId,
        input.name,
        input.repoMode,
        JSON.stringify(input.repoList),
        JSON.stringify(input.events),
        input.branchFilter ?? null,
        input.includePrereleases ? 1 : 0,
        JSON.stringify(input.roleIds ?? []),
        input.messageTemplate ?? null,
        input.embedColor ?? null,
        input.webhookName ?? null,
        input.channelId ?? null,
        input.webhookId ?? null,
        input.webhookTokenEnc ?? null,
        now,
        now
      );
    return this.getRuleById(Number(info.lastInsertRowid))!;
  }

  getRuleById(ruleId: number): NotificationRule | null {
    const row = this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.id = ?`
      )
      .get(ruleId) as NotificationRuleRow | undefined;
    return row ? this.mapRule(row) : null;
  }

  getRuleByName(guildId: string, name: string): NotificationRule | null {
    const row = this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.guild_id = ? AND LOWER(r.name) = LOWER(?)`
      )
      .get(guildId, name) as NotificationRuleRow | undefined;
    return row ? this.mapRule(row) : null;
  }

  listRulesForGuild(guildId: string): NotificationRule[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.guild_id = ?
         ORDER BY r.id ASC`
      )
      .all(guildId) as NotificationRuleRow[];
    return rows.map((r) => this.mapRule(r));
  }

  listRulesForAccount(accountId: number): NotificationRule[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.account_id = ?
         ORDER BY r.id ASC`
      )
      .all(accountId) as NotificationRuleRow[];
    return rows.map((r) => this.mapRule(r));
  }

  updateRule(
    ruleId: number,
    patch: Partial<{
      name: string;
      repoMode: RepoMode;
      repoList: string[];
      events: EventType[];
      branchFilter: string | null;
      includePrereleases: boolean;
      roleIds: string[];
      messageTemplate: string | null;
      embedColor: string | null;
      webhookName: string | null;
      channelId: string | null;
      webhookId: string | null;
      webhookTokenEnc: string | null;
      enabled: boolean;
    }>
  ): NotificationRule | null {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (patch.name !== undefined) {
      sets.push('name = ?');
      values.push(patch.name);
    }
    if (patch.repoMode !== undefined) {
      sets.push('repo_mode = ?');
      values.push(patch.repoMode);
    }
    if (patch.repoList !== undefined) {
      sets.push('repo_list = ?');
      values.push(JSON.stringify(patch.repoList));
    }
    if (patch.events !== undefined) {
      sets.push('events = ?');
      values.push(JSON.stringify(patch.events));
    }
    if (patch.branchFilter !== undefined) {
      sets.push('branch_filter = ?');
      values.push(patch.branchFilter);
    }
    if (patch.includePrereleases !== undefined) {
      sets.push('include_prereleases = ?');
      values.push(patch.includePrereleases ? 1 : 0);
    }
    if (patch.roleIds !== undefined) {
      sets.push('role_ids = ?');
      values.push(JSON.stringify(patch.roleIds));
    }
    if (patch.messageTemplate !== undefined) {
      sets.push('message_template = ?');
      values.push(patch.messageTemplate);
    }
    if (patch.embedColor !== undefined) {
      sets.push('embed_color = ?');
      values.push(patch.embedColor);
    }
    if (patch.webhookName !== undefined) {
      sets.push('webhook_name = ?');
      values.push(patch.webhookName);
    }
    if (patch.channelId !== undefined) {
      sets.push('channel_id = ?');
      values.push(patch.channelId);
    }
    if (patch.webhookId !== undefined) {
      sets.push('webhook_id = ?');
      values.push(patch.webhookId);
    }
    if (patch.webhookTokenEnc !== undefined) {
      sets.push('webhook_token_enc = ?');
      values.push(patch.webhookTokenEnc);
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      values.push(patch.enabled ? 1 : 0);
    }

    if (sets.length === 0) return this.getRuleById(ruleId);
    sets.push('updated_at = ?');
    values.push(nowIso(), ruleId);

    this.db.prepare(`UPDATE notification_rules SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getRuleById(ruleId);
  }

  deleteRule(guildId: string, ruleId: number): boolean {
    const info = this.db
      .prepare('DELETE FROM notification_rules WHERE guild_id = ? AND id = ?')
      .run(guildId, ruleId);
    return info.changes > 0;
  }

  // --- Deduplication ---

  isItemSeen(guildId: string, accountId: number, itemKey: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM seen_items WHERE guild_id = ? AND account_id = ? AND item_key = ?')
      .get(guildId, accountId, itemKey);
    return row !== undefined;
  }

  markItemSeen(guildId: string, accountId: number, itemKey: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO seen_items (guild_id, account_id, item_key, seen_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(guildId, accountId, itemKey, nowIso());
  }

  pruneSeenItems(maxAgeDays = 30): number {
    const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    const info = this.db.prepare('DELETE FROM seen_items WHERE seen_at < ?').run(cutoff);
    return info.changes;
  }

  // --- Notification History ---

  recordNotification(entry: {
    guildId: string;
    ruleId: number | null;
    accountLogin: string;
    repoName: string;
    eventType: EventType;
    summary: string;
    url: string | null;
    channelId: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO notification_history (
          guild_id, rule_id, account_login, repo_name, event_type, summary, url, channel_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.guildId,
        entry.ruleId,
        entry.accountLogin,
        entry.repoName,
        entry.eventType,
        redactSecrets(entry.summary),
        entry.url,
        entry.channelId,
        nowIso()
      );
  }

  listNotificationHistory(
    guildId: string,
    options: { page?: number; pageSize?: number; repo?: string; eventType?: EventType } = {}
  ): PaginatedResult<NotificationHistoryEntry> {
    const page = Math.max(1, options.page ?? 1);
    const pageSize = Math.min(25, Math.max(1, options.pageSize ?? 8));
    const where: string[] = ['guild_id = ?'];
    const params: unknown[] = [guildId];

    if (options.repo) {
      where.push('LOWER(repo_name) LIKE LOWER(?)');
      params.push(`%${options.repo}%`);
    }
    if (options.eventType) {
      where.push('event_type = ?');
      params.push(options.eventType);
    }

    const whereSql = where.join(' AND ');
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM notification_history WHERE ${whereSql}`)
      .get(...params) as { cnt: number };

    const total = countRow.cnt;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const offset = (Math.min(page, totalPages) - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT * FROM notification_history
         WHERE ${whereSql}
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, pageSize, offset) as NotificationHistoryRow[];

    return {
      items: rows.map((r) => ({
        id: r.id,
        guildId: r.guild_id,
        ruleId: r.rule_id,
        accountLogin: r.account_login,
        repoName: r.repo_name,
        eventType: r.event_type,
        summary: r.summary,
        url: r.url,
        channelId: r.channel_id,
        sentAt: r.sent_at
      })),
      total,
      page: Math.min(page, totalPages),
      pageSize,
      totalPages
    };
  }

  // --- Audit Logs ---

  recordAuditLog(entry: {
    guildId: string;
    userId: string;
    userTag: string;
    action: string;
    details: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (guild_id, user_id, user_tag, action, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.guildId,
        entry.userId,
        entry.userTag,
        entry.action,
        redactSecrets(entry.details),
        nowIso()
      );
  }

  listAuditLogs(
    guildId: string,
    options: { page?: number; pageSize?: number } = {}
  ): PaginatedResult<AuditLogEntry> {
    const page = Math.max(1, options.page ?? 1);
    const pageSize = Math.min(25, Math.max(1, options.pageSize ?? 8));

    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM audit_logs WHERE guild_id = ?')
      .get(guildId) as { cnt: number };

    const total = countRow.cnt;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const offset = (Math.min(page, totalPages) - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT * FROM audit_logs
         WHERE guild_id = ?
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      )
      .all(guildId, pageSize, offset) as AuditLogRow[];

    return {
      items: rows.map((r) => ({
        id: r.id,
        guildId: r.guild_id,
        userId: r.user_id,
        userTag: r.user_tag,
        action: r.action,
        details: r.details,
        createdAt: r.created_at
      })),
      total,
      page: Math.min(page, totalPages),
      pageSize,
      totalPages
    };
  }
}
