import { redactSecrets } from '../utils/redact.js';
import {
  expandEventTypeFilter,
  type AccountScope,
  type AccountType,
  type AuditLogEntry,
  type BranchMode,
  type DeployedBranch,
  type EventType,
  type GitHubAppInstallation,
  type GlobalStats,
  type GuildConfig,
  type NotificationHistoryEntry,
  type NotificationRule,
  type NotificationSnooze,
  type PaginatedResult,
  type PendingNotificationEntry,
  type RepoMode,
  type SnoozeMode,
  type SnoozeTargetType,
  type SnoozedUpdateEntry,
  type TrackedAccount
} from './types.js';

interface GuildConfigRow {
  guild_id: string;
  default_channel_id: string | null;
  default_webhook_id: string | null;
  default_webhook_token_enc: string | null;
  admin_role_id: string | null;
  dev_role_id?: string | null;
  github_token_enc: string | null;
  poll_interval_seconds: number;
  deploy_branch?: string;
  created_at: string;
  updated_at: string;
}

interface DeployedBranchRow {
  branch: string;
  worker_name: string;
  worker_url: string;
  commit_sha: string | null;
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
  account_scope?: AccountScope;
  name: string;
  repo_mode: RepoMode;
  repo_list: string;
  events: string;
  branch_mode: BranchMode;
  branch_filter: string | null;
  include_prereleases: number;
  role_ids: string;
  user_ids?: string;
  ping_cooldown_minutes: number;
  last_ping_at: string | null;
  message_template: string | null;
  embed_color: string | null;
  show_previews: number;
  image_url: string | null;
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

const DEFAULT_BOT_ACCOUNT = 'JustJade2007';
const DEFAULT_BOT_REPO = 'Github-Notification-Bot';
const DEFAULT_BOT_BRANCH = 'release';
const DEFAULT_BOT_RULE_NAME = 'Bot Release Updates';

export const DEPLOY_UPDATING_TTL_MS = 15 * 60 * 1000;
export const DEPLOY_UPDATING_VERSION_KEY = 'deploy_updating_version';
export const DEPLOY_UPDATING_SINCE_KEY = 'deploy_updating_since';

export interface DeployUpdatingStatus {
  updating: boolean;
  targetVersion: string | null;
  since: string | null;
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
  constructor(private readonly db: D1Database) {}

  get rawDb(): D1Database {
    return this.db;
  }

  // --- Bot Meta ---

  async getMeta(key: string): Promise<string | null> {
    const row = await this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO bot_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .bind(key, value)
      .run();
  }

  async deleteMeta(key: string): Promise<void> {
    await this.db.prepare('DELETE FROM bot_meta WHERE key = ?').bind(key).run();
  }

  async getDeployUpdatingStatus(
    nowMs = Date.now(),
    branch = 'release'
  ): Promise<DeployUpdatingStatus> {
    const cleanBranch = branch.trim();
    const isRelease = !cleanBranch || cleanBranch.toLowerCase() === 'release';
    const versionKey = isRelease
      ? DEPLOY_UPDATING_VERSION_KEY
      : `${DEPLOY_UPDATING_VERSION_KEY}:${cleanBranch}`;
    const sinceKey = isRelease
      ? DEPLOY_UPDATING_SINCE_KEY
      : `${DEPLOY_UPDATING_SINCE_KEY}:${cleanBranch}`;

    const [versionRaw, sinceRaw] = await Promise.all([
      this.getMeta(versionKey),
      this.getMeta(sinceKey)
    ]);

    const targetVersion = versionRaw?.trim() || null;
    const since = sinceRaw?.trim() || null;
    if (!targetVersion || !since) {
      return { updating: false, targetVersion: null, since: null };
    }

    const sinceMs = Date.parse(since);
    if (
      Number.isNaN(sinceMs) ||
      nowMs - sinceMs < -60_000 ||
      nowMs - sinceMs >= DEPLOY_UPDATING_TTL_MS
    ) {
      return { updating: false, targetVersion: null, since: null };
    }

    return { updating: true, targetVersion, since };
  }

  // --- Guild Config ---

  private mapGuildConfig(row: GuildConfigRow): GuildConfig {
    return {
      guildId: row.guild_id,
      defaultChannelId: row.default_channel_id,
      defaultWebhookId: row.default_webhook_id,
      defaultWebhookTokenEnc: row.default_webhook_token_enc,
      adminRoleId: row.admin_role_id,
      devRoleId: row.dev_role_id ?? null,
      githubTokenEnc: row.github_token_enc,
      pollIntervalSeconds: row.poll_interval_seconds,
      deployBranch: row.deploy_branch ?? 'release',
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async getGuildConfig(guildId: string): Promise<GuildConfig | null> {
    const row = await this.db
      .prepare('SELECT * FROM guild_configs WHERE guild_id = ?')
      .bind(guildId)
      .first<GuildConfigRow>();
    return row ? this.mapGuildConfig(row) : null;
  }

  async ensureGuildConfig(guildId: string, defaultPollInterval = 120): Promise<GuildConfig> {
    const existing = await this.getGuildConfig(guildId);
    if (existing) return existing;
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO guild_configs (guild_id, poll_interval_seconds, created_at, updated_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(guildId, defaultPollInterval, now, now)
      .run();

    // Seed default bot release updates rule only for brand-new servers
    const account = await this.addTrackedAccount(guildId, DEFAULT_BOT_ACCOUNT, 'user');
    await this.createRule({
      guildId,
      accountId: account.id,
      name: DEFAULT_BOT_RULE_NAME,
      repoMode: 'include',
      repoList: [DEFAULT_BOT_REPO],
      events: ['commits', 'pr_created', 'pr_merged'],
      branchMode: 'include',
      branchFilter: DEFAULT_BOT_BRANCH,
      showPreviews: true
    });

    return (await this.getGuildConfig(guildId))!;
  }

  async setDefaultChannelWebhook(
    guildId: string,
    channelId: string,
    webhookId: string,
    webhookTokenEnc: string
  ): Promise<GuildConfig> {
    await this.ensureGuildConfig(guildId);
    await this.db
      .prepare(
        `UPDATE guild_configs
         SET default_channel_id = ?, default_webhook_id = ?, default_webhook_token_enc = ?, updated_at = ?
         WHERE guild_id = ?`
      )
      .bind(channelId, webhookId, webhookTokenEnc, nowIso(), guildId)
      .run();
    return (await this.getGuildConfig(guildId))!;
  }

  async setDefaultDmChannel(scopeId: string, dmChannelId: string): Promise<GuildConfig> {
    await this.ensureGuildConfig(scopeId, 600);
    await this.db
      .prepare(
        `UPDATE guild_configs
         SET default_channel_id = ?, default_webhook_id = NULL, default_webhook_token_enc = NULL, updated_at = ?
         WHERE guild_id = ?`
      )
      .bind(dmChannelId, nowIso(), scopeId)
      .run();
    return (await this.getGuildConfig(scopeId))!;
  }

  async setAdminRole(guildId: string, roleId: string | null): Promise<GuildConfig> {
    await this.ensureGuildConfig(guildId);
    await this.db
      .prepare('UPDATE guild_configs SET admin_role_id = ?, updated_at = ? WHERE guild_id = ?')
      .bind(roleId, nowIso(), guildId)
      .run();
    return (await this.getGuildConfig(guildId))!;
  }

  async setDevRole(guildId: string, roleId: string | null): Promise<GuildConfig> {
    await this.ensureGuildConfig(guildId);
    await this.db
      .prepare('UPDATE guild_configs SET dev_role_id = ?, updated_at = ? WHERE guild_id = ?')
      .bind(roleId, nowIso(), guildId)
      .run();
    return (await this.getGuildConfig(guildId))!;
  }

  async setGuildGithubToken(guildId: string, tokenEnc: string | null): Promise<GuildConfig> {
    await this.ensureGuildConfig(guildId);
    await this.db
      .prepare('UPDATE guild_configs SET github_token_enc = ?, updated_at = ? WHERE guild_id = ?')
      .bind(tokenEnc, nowIso(), guildId)
      .run();
    return (await this.getGuildConfig(guildId))!;
  }

  async setPollInterval(guildId: string, seconds: number): Promise<GuildConfig> {
    await this.ensureGuildConfig(guildId);
    await this.db
      .prepare(
        'UPDATE guild_configs SET poll_interval_seconds = ?, updated_at = ? WHERE guild_id = ?'
      )
      .bind(seconds, nowIso(), guildId)
      .run();
    return (await this.getGuildConfig(guildId))!;
  }

  async setGuildDeployBranch(guildId: string, branch: string): Promise<GuildConfig> {
    await this.ensureGuildConfig(guildId);
    const now = nowIso();
    await this.db
      .prepare('UPDATE guild_configs SET deploy_branch = ?, updated_at = ? WHERE guild_id = ?')
      .bind(branch, now, guildId)
      .run();
    await this.db
      .prepare(
        `UPDATE notification_rules
         SET branch_mode = 'include', branch_filter = ?, updated_at = ?
         WHERE guild_id = ? AND LOWER(name) = LOWER(?)`
      )
      .bind(branch, now, guildId, DEFAULT_BOT_RULE_NAME)
      .run();
    return (await this.getGuildConfig(guildId))!;
  }

  // --- Deployed Branches ---

  async listDeployedBranches(): Promise<DeployedBranch[]> {
    const res = await this.db
      .prepare('SELECT * FROM deployed_branches ORDER BY updated_at DESC, branch ASC')
      .all<DeployedBranchRow>();
    return res.results.map((r) => ({
      branch: r.branch,
      workerName: r.worker_name,
      workerUrl: r.worker_url,
      commitSha: r.commit_sha,
      updatedAt: r.updated_at
    }));
  }

  async getDeployedBranch(branch: string): Promise<DeployedBranch | null> {
    const row = await this.db
      .prepare('SELECT * FROM deployed_branches WHERE LOWER(branch) = LOWER(?)')
      .bind(branch)
      .first<DeployedBranchRow>();
    if (!row) return null;
    return {
      branch: row.branch,
      workerName: row.worker_name,
      workerUrl: row.worker_url,
      commitSha: row.commit_sha,
      updatedAt: row.updated_at
    };
  }

  async upsertDeployedBranch(entry: {
    branch: string;
    workerName: string;
    workerUrl: string;
    commitSha?: string | null;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO deployed_branches (branch, worker_name, worker_url, commit_sha, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(branch) DO UPDATE SET
           worker_name = excluded.worker_name,
           worker_url = excluded.worker_url,
           commit_sha = excluded.commit_sha,
           updated_at = excluded.updated_at`
      )
      .bind(entry.branch, entry.workerName, entry.workerUrl, entry.commitSha ?? null, nowIso())
      .run();
  }

  async removeDeployedBranch(branch: string): Promise<void> {
    const now = nowIso();
    await this.db
      .prepare('DELETE FROM deployed_branches WHERE LOWER(branch) = LOWER(?)')
      .bind(branch)
      .run();
    await this.db
      .prepare(
        `UPDATE notification_rules
         SET branch_mode = 'include', branch_filter = 'release', updated_at = ?
         WHERE LOWER(name) = LOWER(?)
           AND guild_id IN (SELECT guild_id FROM guild_configs WHERE LOWER(deploy_branch) = LOWER(?))`
      )
      .bind(now, DEFAULT_BOT_RULE_NAME, branch)
      .run();
    await this.db
      .prepare(
        `UPDATE guild_configs SET deploy_branch = 'release', updated_at = ? WHERE LOWER(deploy_branch) = LOWER(?)`
      )
      .bind(now, branch)
      .run();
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

  async addTrackedAccount(
    guildId: string,
    githubLogin: string,
    accountType: AccountType
  ): Promise<TrackedAccount> {
    await this.ensureGuildConfig(guildId);
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO tracked_accounts (guild_id, github_login, account_type, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(guildId, githubLogin, accountType, now)
      .run();
    return (await this.getTrackedAccountByLogin(guildId, githubLogin))!;
  }

  async getTrackedAccountById(id: number): Promise<TrackedAccount | null> {
    const row = await this.db
      .prepare('SELECT * FROM tracked_accounts WHERE id = ?')
      .bind(id)
      .first<TrackedAccountRow>();
    return row ? this.mapAccount(row) : null;
  }

  async getTrackedAccountByLogin(
    guildId: string,
    githubLogin: string
  ): Promise<TrackedAccount | null> {
    const row = await this.db
      .prepare(
        'SELECT * FROM tracked_accounts WHERE guild_id = ? AND LOWER(github_login) = LOWER(?)'
      )
      .bind(guildId, githubLogin)
      .first<TrackedAccountRow>();
    return row ? this.mapAccount(row) : null;
  }

  async listTrackedAccounts(guildId?: string): Promise<TrackedAccount[]> {
    const result = guildId
      ? await this.db
          .prepare('SELECT * FROM tracked_accounts WHERE guild_id = ? ORDER BY github_login ASC')
          .bind(guildId)
          .all<TrackedAccountRow>()
      : await this.db
          .prepare('SELECT * FROM tracked_accounts ORDER BY id ASC')
          .all<TrackedAccountRow>();
    return result.results.map((r) => this.mapAccount(r));
  }

  async removeTrackedAccount(guildId: string, githubLogin: string): Promise<boolean> {
    const res = await this.db
      .prepare('DELETE FROM tracked_accounts WHERE guild_id = ? AND LOWER(github_login) = LOWER(?)')
      .bind(guildId, githubLogin)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async updateAccountPollState(
    accountId: number,
    fields: {
      etag?: string | null;
      lastEventId?: string | null;
      lastPolledAt?: string;
      baselineInitialized?: boolean;
    }
  ): Promise<void> {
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
    await this.db
      .prepare(`UPDATE tracked_accounts SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...values)
      .run();
  }

  // --- Notification Rules ---

  private mapRule(row: NotificationRuleRow): NotificationRule {
    return {
      id: row.id,
      guildId: row.guild_id,
      accountId: row.account_id,
      accountLogin: row.account_login,
      accountScope: row.account_scope ?? 'repos',
      name: row.name,
      repoMode: row.repo_mode,
      repoList: safeJsonArray<string>(row.repo_list),
      events: safeJsonArray<EventType>(row.events),
      branchMode: row.branch_mode ?? 'default',
      branchFilter: row.branch_filter,
      includePrereleases: row.include_prereleases === 1,
      roleIds: safeJsonArray<string>(row.role_ids),
      userIds: safeJsonArray<string>(row.user_ids ?? '[]'),
      pingCooldownMinutes: row.ping_cooldown_minutes ?? 30,
      lastPingAt: row.last_ping_at ?? null,
      messageTemplate: row.message_template,
      embedColor: row.embed_color,
      showPreviews: row.show_previews !== 0,
      imageUrl: row.image_url,
      webhookName: row.webhook_name,
      channelId: row.channel_id,
      webhookId: row.webhook_id,
      webhookTokenEnc: row.webhook_token_enc,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async createRule(input: {
    guildId: string;
    accountId: number;
    accountScope?: AccountScope;
    name: string;
    repoMode: RepoMode;
    repoList: string[];
    events: EventType[];
    branchMode?: BranchMode;
    branchFilter?: string | null;
    includePrereleases?: boolean;
    roleIds?: string[];
    userIds?: string[];
    pingCooldownMinutes?: number;
    messageTemplate?: string | null;
    embedColor?: string | null;
    showPreviews?: boolean;
    imageUrl?: string | null;
    webhookName?: string | null;
    channelId?: string | null;
    webhookId?: string | null;
    webhookTokenEnc?: string | null;
  }): Promise<NotificationRule> {
    const now = nowIso();
    const res = await this.db
      .prepare(
        `INSERT INTO notification_rules (
          guild_id, account_id, account_scope, name, repo_mode, repo_list, events,
          branch_mode, branch_filter, include_prereleases, role_ids, user_ids, ping_cooldown_minutes,
          message_template, embed_color, show_previews, image_url, webhook_name,
          channel_id, webhook_id, webhook_token_enc, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .bind(
        input.guildId,
        input.accountId,
        input.accountScope ?? 'repos',
        input.name,
        input.repoMode,
        JSON.stringify(input.repoList),
        JSON.stringify(input.events),
        input.branchMode ?? 'default',
        input.branchFilter ?? null,
        input.includePrereleases ? 1 : 0,
        JSON.stringify(input.roleIds ?? []),
        JSON.stringify(input.userIds ?? []),
        input.pingCooldownMinutes ?? 30,
        input.messageTemplate ?? null,
        input.embedColor ?? null,
        input.showPreviews === false ? 0 : 1,
        input.imageUrl ?? null,
        input.webhookName ?? null,
        input.channelId ?? null,
        input.webhookId ?? null,
        input.webhookTokenEnc ?? null,
        now,
        now
      )
      .run();
    const rowId = res.meta.last_row_id;
    return (await this.getRuleById(Number(rowId)))!;
  }

  async getRuleById(ruleId: number): Promise<NotificationRule | null> {
    const row = await this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.id = ?`
      )
      .bind(ruleId)
      .first<NotificationRuleRow>();
    return row ? this.mapRule(row) : null;
  }

  async getRuleByName(guildId: string, name: string): Promise<NotificationRule | null> {
    const row = await this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.guild_id = ? AND LOWER(r.name) = LOWER(?)`
      )
      .bind(guildId, name)
      .first<NotificationRuleRow>();
    return row ? this.mapRule(row) : null;
  }

  async listRulesForGuild(guildId: string): Promise<NotificationRule[]> {
    const res = await this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.guild_id = ?
         ORDER BY r.id ASC`
      )
      .bind(guildId)
      .all<NotificationRuleRow>();
    return res.results.map((r) => this.mapRule(r));
  }

  async listRulesForAccount(accountId: number): Promise<NotificationRule[]> {
    const res = await this.db
      .prepare(
        `SELECT r.*, a.github_login AS account_login
         FROM notification_rules r
         JOIN tracked_accounts a ON a.id = r.account_id
         WHERE r.account_id = ?
         ORDER BY r.id ASC`
      )
      .bind(accountId)
      .all<NotificationRuleRow>();
    return res.results.map((r) => this.mapRule(r));
  }

  async updateRule(
    ruleId: number,
    patch: Partial<{
      name: string;
      accountScope: AccountScope;
      repoMode: RepoMode;
      repoList: string[];
      events: EventType[];
      branchMode: BranchMode;
      branchFilter: string | null;
      includePrereleases: boolean;
      roleIds: string[];
      userIds: string[];
      pingCooldownMinutes: number;
      messageTemplate: string | null;
      embedColor: string | null;
      showPreviews: boolean;
      imageUrl: string | null;
      webhookName: string | null;
      channelId: string | null;
      webhookId: string | null;
      webhookTokenEnc: string | null;
      enabled: boolean;
    }>
  ): Promise<NotificationRule | null> {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (patch.name !== undefined) {
      sets.push('name = ?');
      values.push(patch.name);
    }
    if (patch.accountScope !== undefined) {
      sets.push('account_scope = ?');
      values.push(patch.accountScope);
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
    if (patch.branchMode !== undefined) {
      sets.push('branch_mode = ?');
      values.push(patch.branchMode);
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
    if (patch.userIds !== undefined) {
      sets.push('user_ids = ?');
      values.push(JSON.stringify(patch.userIds));
    }
    if (patch.pingCooldownMinutes !== undefined) {
      sets.push('ping_cooldown_minutes = ?');
      values.push(patch.pingCooldownMinutes);
    }
    if (patch.messageTemplate !== undefined) {
      sets.push('message_template = ?');
      values.push(patch.messageTemplate);
    }
    if (patch.embedColor !== undefined) {
      sets.push('embed_color = ?');
      values.push(patch.embedColor);
    }
    if (patch.showPreviews !== undefined) {
      sets.push('show_previews = ?');
      values.push(patch.showPreviews ? 1 : 0);
    }
    if (patch.imageUrl !== undefined) {
      sets.push('image_url = ?');
      values.push(patch.imageUrl);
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

    await this.db
      .prepare(`UPDATE notification_rules SET ${sets.join(', ')} WHERE id = ?`)
      .bind(...values)
      .run();
    return this.getRuleById(ruleId);
  }

  async deleteRule(guildId: string, ruleId: number): Promise<boolean> {
    const res = await this.db
      .prepare('DELETE FROM notification_rules WHERE guild_id = ? AND id = ?')
      .bind(guildId, ruleId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async disableAllRulesForGuild(guildId: string): Promise<number> {
    const res = await this.db
      .prepare(
        'UPDATE notification_rules SET enabled = 0, updated_at = ? WHERE guild_id = ? AND enabled = 1'
      )
      .bind(nowIso(), guildId)
      .run();
    return res.meta.changes ?? 0;
  }

  async recordRulePing(ruleId: number, pingedAt = nowIso()): Promise<void> {
    await this.db
      .prepare('UPDATE notification_rules SET last_ping_at = ? WHERE id = ?')
      .bind(pingedAt, ruleId)
      .run();
  }

  // --- Deduplication ---

  async isItemSeen(guildId: string, accountId: number, itemKey: string): Promise<boolean> {
    const row = await this.db
      .prepare('SELECT 1 AS ok FROM seen_items WHERE guild_id = ? AND account_id = ? AND item_key = ?')
      .bind(guildId, accountId, itemKey)
      .first<{ ok: number }>();
    return row !== null;
  }

  async markItemSeen(guildId: string, accountId: number, itemKey: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO seen_items (guild_id, account_id, item_key, seen_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(guildId, accountId, itemKey, nowIso())
      .run();
  }

  async pruneSeenItems(maxAgeDays = 30): Promise<number> {
    const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    const res = await this.db
      .prepare('DELETE FROM seen_items WHERE seen_at < ?')
      .bind(cutoff)
      .run();
    return res.meta.changes ?? 0;
  }

  // --- Notification History ---

  async recordNotification(entry: {
    guildId: string;
    ruleId: number | null;
    accountLogin: string;
    repoName: string;
    eventType: EventType;
    summary: string;
    url: string | null;
    channelId: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO notification_history (
          guild_id, rule_id, account_login, repo_name, event_type, summary, url, channel_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        entry.guildId,
        entry.ruleId,
        entry.accountLogin,
        entry.repoName,
        entry.eventType,
        redactSecrets(entry.summary),
        entry.url,
        entry.channelId,
        nowIso()
      )
      .run();
  }

  async listNotificationHistory(
    guildId: string,
    options: { page?: number; pageSize?: number; repo?: string; eventType?: EventType } = {}
  ): Promise<PaginatedResult<NotificationHistoryEntry>> {
    const page = Math.max(1, options.page ?? 1);
    const pageSize = Math.min(25, Math.max(1, options.pageSize ?? 8));
    const where: string[] = ['guild_id = ?'];
    const params: unknown[] = [guildId];

    if (options.repo) {
      where.push('LOWER(repo_name) LIKE LOWER(?)');
      params.push(`%${options.repo}%`);
    }
    if (options.eventType) {
      const expanded = expandEventTypeFilter(options.eventType);
      where.push(`event_type IN (${expanded.map(() => '?').join(', ')})`);
      params.push(...expanded);
    }

    const whereSql = where.join(' AND ');
    const countRow = await this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM notification_history WHERE ${whereSql}`)
      .bind(...params)
      .first<{ cnt: number }>();

    const total = countRow?.cnt ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const clampedPage = Math.min(page, totalPages);
    const offset = (clampedPage - 1) * pageSize;

    const rows = await this.db
      .prepare(
        `SELECT * FROM notification_history
         WHERE ${whereSql}
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(...params, pageSize, offset)
      .all<NotificationHistoryRow>();

    return {
      items: rows.results.map((r) => ({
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
      page: clampedPage,
      pageSize,
      totalPages
    };
  }

  // --- Audit Logs ---

  async recordAuditLog(entry: {
    guildId: string;
    userId: string;
    userTag: string;
    action: string;
    details: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO audit_logs (guild_id, user_id, user_tag, action, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        entry.guildId,
        entry.userId,
        entry.userTag,
        entry.action,
        redactSecrets(entry.details),
        nowIso()
      )
      .run();
  }

  async listAuditLogs(
    guildId: string,
    options: { page?: number; pageSize?: number } = {}
  ): Promise<PaginatedResult<AuditLogEntry>> {
    const page = Math.max(1, options.page ?? 1);
    const pageSize = Math.min(25, Math.max(1, options.pageSize ?? 8));

    const countRow = await this.db
      .prepare('SELECT COUNT(*) AS cnt FROM audit_logs WHERE guild_id = ?')
      .bind(guildId)
      .first<{ cnt: number }>();

    const total = countRow?.cnt ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const clampedPage = Math.min(page, totalPages);
    const offset = (clampedPage - 1) * pageSize;

    const rows = await this.db
      .prepare(
        `SELECT * FROM audit_logs
         WHERE guild_id = ?
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(guildId, pageSize, offset)
      .all<AuditLogRow>();

    return {
      items: rows.results.map((r) => ({
        id: r.id,
        guildId: r.guild_id,
        userId: r.user_id,
        userTag: r.user_tag,
        action: r.action,
        details: r.details,
        createdAt: r.created_at
      })),
      total,
      page: clampedPage,
      pageSize,
      totalPages
    };
  }

  async getGlobalStats(nowMs = Date.now()): Promise<GlobalStats> {
    const since24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const [
      serversRow,
      dmUsersRow,
      accountsRow,
      rulesRow,
      notificationsRow,
      notifications24hRow,
      historyRepos,
      includeRules
    ] = await Promise.all([
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM guild_configs WHERE guild_id NOT LIKE 'dm:%'")
        .first<{ cnt: number }>(),
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM guild_configs WHERE guild_id LIKE 'dm:%'")
        .first<{ cnt: number }>(),
      this.db
        .prepare('SELECT COUNT(DISTINCT LOWER(github_login)) AS cnt FROM tracked_accounts')
        .first<{ cnt: number }>(),
      this.db
        .prepare('SELECT COUNT(*) AS cnt FROM notification_rules WHERE enabled = 1')
        .first<{ cnt: number }>(),
      this.db
        .prepare('SELECT COUNT(*) AS cnt FROM notification_history')
        .first<{ cnt: number }>(),
      this.db
        .prepare('SELECT COUNT(*) AS cnt FROM notification_history WHERE sent_at >= ?')
        .bind(since24h)
        .first<{ cnt: number }>(),
      this.db
        .prepare('SELECT DISTINCT LOWER(repo_name) AS repo FROM notification_history')
        .all<{ repo: string }>(),
      this.db
        .prepare(
          `SELECT ta.github_login, nr.repo_list
           FROM notification_rules nr
           INNER JOIN tracked_accounts ta ON ta.id = nr.account_id
           WHERE nr.enabled = 1 AND nr.repo_mode = 'include'`
        )
        .all<{ github_login: string; repo_list: string }>()
    ]);

    const repoSet = new Set<string>();
    for (const row of historyRepos.results) {
      const repo = row.repo?.trim().toLowerCase();
      if (repo) {
        repoSet.add(repo);
      }
    }

    for (const row of includeRules.results) {
      const entries = safeJsonArray<string>(row.repo_list);
      for (const raw of entries) {
        const entry = raw.trim();
        if (!entry || entry.includes('*')) continue;
        const normalized = entry.includes('/') ? entry : `${row.github_login}/${entry}`;
        repoSet.add(normalized.toLowerCase());
      }
    }

    return {
      configuredServers: serversRow?.cnt ?? 0,
      dmUsers: dmUsersRow?.cnt ?? 0,
      trackedAccounts: accountsRow?.cnt ?? 0,
      trackedRepos: repoSet.size,
      activeRules: rulesRow?.cnt ?? 0,
      notificationsSent: notificationsRow?.cnt ?? 0,
      notificationsLast24h: notifications24hRow?.cnt ?? 0
    };
  }

  async enqueuePendingNotification(input: {
    guildId: string;
    ruleId: number | null;
    channelId: string;
    webhookId: string;
    webhookTokenEnc: string;
    payloadJson: string;
    nextRetryAt: string;
    lastError?: string | null;
  }): Promise<number> {
    const now = new Date().toISOString();
    const res = await this.db
      .prepare(
        `INSERT INTO pending_notifications (
           guild_id, rule_id, channel_id, webhook_id, webhook_token_enc,
           payload_json, attempts, next_retry_at, last_error, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      )
      .bind(
        input.guildId,
        input.ruleId,
        input.channelId,
        input.webhookId,
        input.webhookTokenEnc,
        input.payloadJson,
        input.nextRetryAt,
        input.lastError ? redactSecrets(input.lastError).slice(0, 500) : null,
        now
      )
      .run();
    return Number(res.meta.last_row_id ?? 0);
  }

  async listDuePendingNotifications(
    nowIso: string,
    maxAttempts: number,
    limit = 5
  ): Promise<PendingNotificationEntry[]> {
    const rows = await this.db
      .prepare(
        `SELECT id, guild_id, rule_id, channel_id, webhook_id, webhook_token_enc,
                payload_json, attempts, next_retry_at, last_error, created_at
         FROM pending_notifications
         WHERE next_retry_at <= ? AND attempts < ?
         ORDER BY next_retry_at ASC, id ASC
         LIMIT ?`
      )
      .bind(nowIso, maxAttempts, limit)
      .all<{
        id: number;
        guild_id: string;
        rule_id: number | null;
        channel_id: string;
        webhook_id: string;
        webhook_token_enc: string;
        payload_json: string;
        attempts: number;
        next_retry_at: string;
        last_error: string | null;
        created_at: string;
      }>();

    return rows.results.map((r) => ({
      id: r.id,
      guildId: r.guild_id,
      ruleId: r.rule_id,
      channelId: r.channel_id,
      webhookId: r.webhook_id,
      webhookTokenEnc: r.webhook_token_enc,
      payloadJson: r.payload_json,
      attempts: r.attempts,
      nextRetryAt: r.next_retry_at,
      lastError: r.last_error,
      createdAt: r.created_at
    }));
  }

  async markPendingNotificationRetry(
    id: number,
    attempts: number,
    nextRetryAt: string,
    lastError: string
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE pending_notifications
         SET attempts = ?, next_retry_at = ?, last_error = ?
         WHERE id = ?`
      )
      .bind(attempts, nextRetryAt, redactSecrets(lastError).slice(0, 500), id)
      .run();
  }

  async deletePendingNotification(id: number): Promise<void> {
    await this.db.prepare('DELETE FROM pending_notifications WHERE id = ?').bind(id).run();
  }

  async deletePendingNotificationsForGuild(guildId: string): Promise<number> {
    const res = await this.db
      .prepare('DELETE FROM pending_notifications WHERE guild_id = ?')
      .bind(guildId)
      .run();
    return res.meta.changes ?? 0;
  }

  async pruneExhaustedPendingNotifications(maxAttempts: number): Promise<number> {
    const res = await this.db
      .prepare('DELETE FROM pending_notifications WHERE attempts >= ?')
      .bind(maxAttempts)
      .run();
    return res.meta.changes ?? 0;
  }

  async upsertGitHubAppInstallation(input: {
    guildId: string;
    installationId: string;
    accountLogin?: string | null;
    accountType?: AccountType | null;
    installedByUserId?: string | null;
  }): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO github_app_installations (
           guild_id, installation_id, account_login, account_type, installed_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, installation_id) DO UPDATE SET
           account_login = COALESCE(excluded.account_login, github_app_installations.account_login),
           account_type = COALESCE(excluded.account_type, github_app_installations.account_type),
           installed_by_user_id = COALESCE(excluded.installed_by_user_id, github_app_installations.installed_by_user_id),
           updated_at = excluded.updated_at`
      )
      .bind(
        input.guildId,
        input.installationId,
        input.accountLogin ?? null,
        input.accountType ?? null,
        input.installedByUserId ?? null,
        now,
        now
      )
      .run();
  }

  async listGitHubAppInstallationsForGuild(guildId: string): Promise<GitHubAppInstallation[]> {
    const rows = await this.db
      .prepare(
        `SELECT id, guild_id, installation_id, account_login, account_type, installed_by_user_id, created_at, updated_at
         FROM github_app_installations
         WHERE guild_id = ?
         ORDER BY created_at ASC`
      )
      .bind(guildId)
      .all<{
        id: number;
        guild_id: string;
        installation_id: string;
        account_login: string | null;
        account_type: AccountType | null;
        installed_by_user_id: string | null;
        created_at: string;
        updated_at: string;
      }>();

    return rows.results.map((r) => ({
      id: r.id,
      guildId: r.guild_id,
      installationId: r.installation_id,
      accountLogin: r.account_login,
      accountType: r.account_type,
      installedByUserId: r.installed_by_user_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  async listGitHubAppInstallationsByInstallationId(
    installationId: string
  ): Promise<GitHubAppInstallation[]> {
    const rows = await this.db
      .prepare(
        `SELECT id, guild_id, installation_id, account_login, account_type, installed_by_user_id, created_at, updated_at
         FROM github_app_installations
         WHERE installation_id = ?
         ORDER BY id ASC`
      )
      .bind(installationId)
      .all<{
        id: number;
        guild_id: string;
        installation_id: string;
        account_login: string | null;
        account_type: AccountType | null;
        installed_by_user_id: string | null;
        created_at: string;
        updated_at: string;
      }>();

    return rows.results.map((r) => ({
      id: r.id,
      guildId: r.guild_id,
      installationId: r.installation_id,
      accountLogin: r.account_login,
      accountType: r.account_type,
      installedByUserId: r.installed_by_user_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  async hasGitHubAppInstallationForAccount(
    guildId: string,
    accountLogin: string
  ): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS found
         FROM github_app_installations
         WHERE guild_id = ? AND LOWER(account_login) = LOWER(?)
         LIMIT 1`
      )
      .bind(guildId, accountLogin)
      .first<{ found: number }>();
    return Boolean(row);
  }

  async updateGitHubAppInstallationAccount(
    installationId: string,
    accountLogin: string,
    accountType: AccountType
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE github_app_installations
         SET account_login = ?, account_type = ?, updated_at = ?
         WHERE installation_id = ? AND (account_login IS NULL OR account_login = '')`
      )
      .bind(accountLogin, accountType, new Date().toISOString(), installationId)
      .run();
  }

  async deleteGitHubAppInstallationById(installationId: string): Promise<number> {
    const res = await this.db
      .prepare('DELETE FROM github_app_installations WHERE installation_id = ?')
      .bind(installationId)
      .run();
    return res.meta.changes ?? 0;
  }

  // --- Notification Snoozes ---

  private mapSnooze(row: {
    id: number;
    guild_id: string;
    target_type: SnoozeTargetType;
    target_value: string;
    target_label: string;
    mode: SnoozeMode;
    snooze_until: string;
    created_by_user_id: string;
    created_by_tag: string;
    created_at: string;
    updated_at: string;
  }): NotificationSnooze {
    return {
      id: row.id,
      guildId: row.guild_id,
      targetType: row.target_type,
      targetValue: row.target_value,
      targetLabel: row.target_label,
      mode: row.mode,
      snoozeUntil: row.snooze_until,
      createdByUserId: row.created_by_user_id,
      createdByTag: row.created_by_tag,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapSnoozedUpdate(row: {
    id: number;
    guild_id: string;
    rule_id: number;
    account_login: string;
    repo_full_name: string;
    author_login: string;
    update_json: string;
    deliver_after: string;
    created_at: string;
  }): SnoozedUpdateEntry {
    return {
      id: row.id,
      guildId: row.guild_id,
      ruleId: row.rule_id,
      accountLogin: row.account_login,
      repoFullName: row.repo_full_name,
      authorLogin: row.author_login,
      updateJson: row.update_json,
      deliverAfter: row.deliver_after,
      createdAt: row.created_at
    };
  }

  async upsertSnooze(input: {
    guildId: string;
    targetType: SnoozeTargetType;
    targetValue: string;
    targetLabel: string;
    mode: SnoozeMode;
    snoozeUntil: string;
    createdByUserId: string;
    createdByTag: string;
  }): Promise<NotificationSnooze> {
    await this.ensureGuildConfig(input.guildId);
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO notification_snoozes (
           guild_id, target_type, target_value, target_label, mode, snooze_until,
           created_by_user_id, created_by_tag, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, target_type, target_value) DO UPDATE SET
           target_label = excluded.target_label,
           mode = excluded.mode,
           snooze_until = excluded.snooze_until,
           created_by_user_id = excluded.created_by_user_id,
           created_by_tag = excluded.created_by_tag,
           updated_at = excluded.updated_at`
      )
      .bind(
        input.guildId,
        input.targetType,
        input.targetValue,
        input.targetLabel,
        input.mode,
        input.snoozeUntil,
        input.createdByUserId,
        input.createdByTag,
        now,
        now
      )
      .run();

    const row = await this.db
      .prepare(
        `SELECT * FROM notification_snoozes
         WHERE guild_id = ? AND target_type = ? AND target_value = ?`
      )
      .bind(input.guildId, input.targetType, input.targetValue)
      .first<{
        id: number;
        guild_id: string;
        target_type: SnoozeTargetType;
        target_value: string;
        target_label: string;
        mode: SnoozeMode;
        snooze_until: string;
        created_by_user_id: string;
        created_by_tag: string;
        created_at: string;
        updated_at: string;
      }>();
    return this.mapSnooze(row!);
  }

  async listActiveSnoozes(guildId: string, now = nowIso()): Promise<NotificationSnooze[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM notification_snoozes
         WHERE guild_id = ? AND snooze_until > ?
         ORDER BY snooze_until ASC, id ASC`
      )
      .bind(guildId, now)
      .all<{
        id: number;
        guild_id: string;
        target_type: SnoozeTargetType;
        target_value: string;
        target_label: string;
        mode: SnoozeMode;
        snooze_until: string;
        created_by_user_id: string;
        created_by_tag: string;
        created_at: string;
        updated_at: string;
      }>();
    return res.results.map((r) => this.mapSnooze(r));
  }

  async getSnoozeById(guildId: string, id: number): Promise<NotificationSnooze | null> {
    const row = await this.db
      .prepare('SELECT * FROM notification_snoozes WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .first<{
        id: number;
        guild_id: string;
        target_type: SnoozeTargetType;
        target_value: string;
        target_label: string;
        mode: SnoozeMode;
        snooze_until: string;
        created_by_user_id: string;
        created_by_tag: string;
        created_at: string;
        updated_at: string;
      }>();
    return row ? this.mapSnooze(row) : null;
  }

  async deleteSnooze(guildId: string, id: number): Promise<NotificationSnooze | null> {
    const existing = await this.getSnoozeById(guildId, id);
    if (!existing) return null;
    await this.db
      .prepare('DELETE FROM notification_snoozes WHERE guild_id = ? AND id = ?')
      .bind(guildId, id)
      .run();
    return existing;
  }

  async deleteAllSnoozesForGuild(guildId: string): Promise<number> {
    const res = await this.db
      .prepare('DELETE FROM notification_snoozes WHERE guild_id = ?')
      .bind(guildId)
      .run();
    return res.meta.changes ?? 0;
  }

  async pruneExpiredSnoozes(now = nowIso()): Promise<number> {
    const res = await this.db
      .prepare('DELETE FROM notification_snoozes WHERE snooze_until <= ?')
      .bind(now)
      .run();
    return res.meta.changes ?? 0;
  }

  async enqueueSnoozedUpdate(
    input: {
      guildId: string;
      ruleId: number;
      accountLogin: string;
      repoFullName: string;
      authorLogin: string;
      updateJson: string;
      deliverAfter: string;
    },
    maxPerRule = 50
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO snoozed_updates (
           guild_id, rule_id, account_login, repo_full_name, author_login,
           update_json, deliver_after, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        input.guildId,
        input.ruleId,
        input.accountLogin,
        input.repoFullName,
        input.authorLogin,
        input.updateJson,
        input.deliverAfter,
        nowIso()
      )
      .run();

    await this.db
      .prepare(
        `DELETE FROM snoozed_updates
         WHERE rule_id = ? AND id NOT IN (
           SELECT id FROM snoozed_updates
           WHERE rule_id = ?
           ORDER BY id DESC
           LIMIT ?
         )`
      )
      .bind(input.ruleId, input.ruleId, maxPerRule)
      .run();
  }

  async countSnoozedUpdatesForGuild(guildId: string): Promise<number> {
    const row = await this.db
      .prepare('SELECT COUNT(*) AS cnt FROM snoozed_updates WHERE guild_id = ?')
      .bind(guildId)
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }

  async listSnoozedUpdatesForGuild(guildId: string): Promise<SnoozedUpdateEntry[]> {
    const res = await this.db
      .prepare('SELECT * FROM snoozed_updates WHERE guild_id = ? ORDER BY id ASC')
      .bind(guildId)
      .all<{
        id: number;
        guild_id: string;
        rule_id: number;
        account_login: string;
        repo_full_name: string;
        author_login: string;
        update_json: string;
        deliver_after: string;
        created_at: string;
      }>();
    return res.results.map((r) => this.mapSnoozedUpdate(r));
  }

  async listDueSnoozedUpdates(
    now = nowIso(),
    limit = 50,
    guildId?: string
  ): Promise<SnoozedUpdateEntry[]> {
    const query = guildId
      ? `SELECT * FROM snoozed_updates
         WHERE guild_id = ? AND deliver_after <= ?
         ORDER BY deliver_after ASC, id ASC
         LIMIT ?`
      : `SELECT * FROM snoozed_updates
         WHERE deliver_after <= ?
         ORDER BY deliver_after ASC, id ASC
         LIMIT ?`;
    const stmt = guildId
      ? this.db.prepare(query).bind(guildId, now, limit)
      : this.db.prepare(query).bind(now, limit);
    const res = await stmt.all<{
      id: number;
      guild_id: string;
      rule_id: number;
      account_login: string;
      repo_full_name: string;
      author_login: string;
      update_json: string;
      deliver_after: string;
      created_at: string;
    }>();
    return res.results.map((r) => this.mapSnoozedUpdate(r));
  }

  async rescheduleSnoozedUpdate(id: number, deliverAfter: string): Promise<void> {
    await this.db
      .prepare('UPDATE snoozed_updates SET deliver_after = ? WHERE id = ?')
      .bind(deliverAfter, id)
      .run();
  }

  async releaseSnoozedUpdatesByIds(ids: number[], now = nowIso()): Promise<number> {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const res = await this.db
      .prepare(`UPDATE snoozed_updates SET deliver_after = ? WHERE id IN (${placeholders})`)
      .bind(now, ...ids)
      .run();
    return res.meta.changes ?? 0;
  }

  async releaseSnoozedUpdatesForGuild(guildId: string, now = nowIso()): Promise<number> {
    const res = await this.db
      .prepare('UPDATE snoozed_updates SET deliver_after = ? WHERE guild_id = ?')
      .bind(now, guildId)
      .run();
    return res.meta.changes ?? 0;
  }

  async deleteSnoozedUpdatesByIds(ids: number[]): Promise<number> {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const res = await this.db
      .prepare(`DELETE FROM snoozed_updates WHERE id IN (${placeholders})`)
      .bind(...ids)
      .run();
    return res.meta.changes ?? 0;
  }

  async deleteSnoozedUpdatesForGuild(guildId: string): Promise<number> {
    const res = await this.db
      .prepare('DELETE FROM snoozed_updates WHERE guild_id = ?')
      .bind(guildId)
      .run();
    return res.meta.changes ?? 0;
  }

  async listKnownReposForGuild(guildId: string): Promise<string[]> {
    const seen = new Map<string, string>();
    const rules = await this.listRulesForGuild(guildId);
    for (const rule of rules) {
      for (const entry of rule.repoList) {
        const clean = entry.trim();
        if (!clean) continue;
        const full =
          clean.includes('/') || !rule.accountLogin ? clean : `${rule.accountLogin}/${clean}`;
        const key = full.toLowerCase();
        if (!seen.has(key)) seen.set(key, full);
      }
    }

    const histRows = await this.db
      .prepare(
        `SELECT DISTINCT repo_name
         FROM notification_history
         WHERE guild_id = ?
         ORDER BY id DESC
         LIMIT 40`
      )
      .bind(guildId)
      .all<{ repo_name: string }>();
    for (const row of histRows.results) {
      const clean = row.repo_name?.trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.set(clean.toLowerCase(), clean);
      }
    }
    return [...seen.values()];
  }

  async listKnownUsersForGuild(guildId: string): Promise<string[]> {
    const seen = new Map<string, string>();
    const accounts = await this.listTrackedAccounts(guildId);
    for (const acc of accounts) {
      const key = acc.githubLogin.toLowerCase();
      if (!seen.has(key)) seen.set(key, acc.githubLogin);
    }

    const histRows = await this.db
      .prepare(
        `SELECT DISTINCT account_login
         FROM notification_history
         WHERE guild_id = ?
         ORDER BY id DESC
         LIMIT 30`
      )
      .bind(guildId)
      .all<{ account_login: string }>();
    for (const row of histRows.results) {
      const clean = row.account_login?.trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.set(clean.toLowerCase(), clean);
      }
    }
    return [...seen.values()];
  }
}
