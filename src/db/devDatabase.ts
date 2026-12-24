import type {
  DevDashboardSnapshot,
  DevMilestone,
  DevNotificationCategory,
  DevProfile,
  DevReminder,
  DevServerSettings,
  DevTodo,
  DevTodoList,
  DevVisibility,
  DueReminderOffset,
  ReminderRepeatMode,
  ReminderStatus,
  TodoPriority,
  TodoStage
} from './types.js';

interface DevProfileRow {
  user_id: string;
  enabled: number;
  github_login: string | null;
  github_token_enc: string | null;
  timezone: string;
  notify_owned_repo_changes: number;
  notify_issue_pr_updates: number;
  notify_review_mentions: number;
  notify_ci_failures: number;
  notify_security_alerts: number;
  notify_pr_lifecycle?: number;
  notify_stale_hygiene?: number;
  notify_daily_digest?: number;
  notify_repo_community?: number;
  daily_digest_hour?: number;
  last_digest_date?: string | null;
  stale_days_threshold?: number;
  repo_poll_cursor?: number;
  setup_completed?: number;
  notifications_etag: string | null;
  notifications_last_modified: string | null;
  repo_events_etags_json: string;
  last_notification_at: string | null;
  last_polled_at: string | null;
  dashboard_cache_json: string | null;
  dashboard_cached_at: string | null;
  dm_channel_id: string | null;
  security_scope_missing: number;
  default_due_offsets_json?: string;
  auto_remind_todos?: number;
  auto_remind_milestones?: number;
  auto_remind_issues?: number;
  created_at: string;
  updated_at: string;
}

interface DevServerSettingsRow {
  guild_id: string;
  user_id: string;
  enabled: number;
  default_channel_id: string | null;
  category_channels_json: string;
  extra_ping_user_ids: string;
  extra_ping_role_ids: string;
  updated_at: string;
}

interface DevTodoListRow {
  id: number;
  owner_user_id: string;
  guild_id: string | null;
  visibility: DevVisibility;
  repo_full_name: string | null;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

interface DevMilestoneRow {
  id: number;
  owner_user_id: string;
  guild_id: string | null;
  visibility: DevVisibility;
  repo_full_name: string | null;
  github_milestone_number: number | null;
  title: string;
  description: string | null;
  due_at: string | null;
  state: 'open' | 'closed';
  created_at: string;
  updated_at: string;
}

interface DevTodoRow {
  id: number;
  list_id: number;
  milestone_id: number | null;
  creator_user_id: string;
  assignee_user_id: string | null;
  title: string;
  notes: string | null;
  stage: TodoStage;
  priority: TodoPriority;
  due_at: string | null;
  linked_repo: string | null;
  linked_issue_number: number | null;
  linked_pr_number: number | null;
  linked_commit_sha: string | null;
  auto_complete_on_close: number;
  created_at: string;
  updated_at: string;
}

interface DevReminderRow {
  id: number;
  user_id: string;
  guild_id: string | null;
  channel_id: string | null;
  todo_id: number | null;
  milestone_id: number | null;
  title: string;
  message: string | null;
  remind_at: string;
  repeat_mode: ReminderRepeatMode;
  status: ReminderStatus;
  last_sent_at: string | null;
  created_at: string;
  updated_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeJsonObject<T extends object>(raw: string | null | undefined): T {
  if (!raw) return {} as T;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as T)
      : ({} as T);
  } catch {
    return {} as T;
  }
}

function safeJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export class DevDatabase {
  constructor(private readonly db: D1Database) {}

  private mapProfile(row: DevProfileRow): DevProfile {
    return {
      userId: row.user_id,
      enabled: row.enabled === 1,
      githubLogin: row.github_login,
      githubTokenEnc: row.github_token_enc,
      timezone: row.timezone || 'UTC',
      notifyOwnedRepoChanges: row.notify_owned_repo_changes === 1,
      notifyIssuePrUpdates: row.notify_issue_pr_updates === 1,
      notifyReviewMentions: row.notify_review_mentions === 1,
      notifyCiFailures: row.notify_ci_failures === 1,
      notifySecurityAlerts: row.notify_security_alerts === 1,
      notifyPrLifecycle: (row.notify_pr_lifecycle ?? 0) === 1,
      notifyRepoCommunity: (row.notify_repo_community ?? 0) === 1,
      notifyStaleHygiene: (row.notify_stale_hygiene ?? 0) === 1,
      notifyDailyDigest: (row.notify_daily_digest ?? 0) === 1,
      dailyDigestHour: row.daily_digest_hour ?? 9,
      lastDigestDate: row.last_digest_date ?? null,
      staleDaysThreshold: row.stale_days_threshold ?? 7,
      repoPollCursor: row.repo_poll_cursor ?? 0,
      setupCompleted: (row.setup_completed ?? 0) === 1,
      notificationsEtag: row.notifications_etag,
      notificationsLastModified: row.notifications_last_modified,
      repoEventsEtags: safeJsonObject<Record<string, string>>(row.repo_events_etags_json),
      lastNotificationAt: row.last_notification_at,
      lastPolledAt: row.last_polled_at,
      dashboardCacheJson: row.dashboard_cache_json,
      dashboardCachedAt: row.dashboard_cached_at,
      dmChannelId: row.dm_channel_id,
      securityScopeMissing: row.security_scope_missing === 1,
      defaultDueOffsets: row.default_due_offsets_json
        ? safeJsonArray<DueReminderOffset>(row.default_due_offsets_json)
        : [],
      autoRemindTodos: (row.auto_remind_todos ?? 0) === 1,
      autoRemindMilestones: (row.auto_remind_milestones ?? 0) === 1,
      autoRemindIssues: (row.auto_remind_issues ?? 0) === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapServerSettings(row: DevServerSettingsRow): DevServerSettings {
    return {
      guildId: row.guild_id,
      userId: row.user_id,
      enabled: row.enabled === 1,
      defaultChannelId: row.default_channel_id,
      categoryChannels: safeJsonObject<Partial<Record<DevNotificationCategory, string>>>(
        row.category_channels_json
      ),
      extraPingUserIds: safeJsonArray<string>(row.extra_ping_user_ids),
      extraPingRoleIds: safeJsonArray<string>(row.extra_ping_role_ids),
      updatedAt: row.updated_at
    };
  }

  private mapTodoList(row: DevTodoListRow): DevTodoList {
    return {
      id: row.id,
      ownerUserId: row.owner_user_id,
      guildId: row.guild_id,
      visibility: row.visibility,
      repoFullName: row.repo_full_name,
      name: row.name,
      description: row.description,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapMilestone(row: DevMilestoneRow): DevMilestone {
    return {
      id: row.id,
      ownerUserId: row.owner_user_id,
      guildId: row.guild_id,
      visibility: row.visibility,
      repoFullName: row.repo_full_name,
      githubMilestoneNumber: row.github_milestone_number,
      title: row.title,
      description: row.description,
      dueAt: row.due_at,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapTodo(row: DevTodoRow): DevTodo {
    return {
      id: row.id,
      listId: row.list_id,
      milestoneId: row.milestone_id,
      creatorUserId: row.creator_user_id,
      assigneeUserId: row.assignee_user_id,
      title: row.title,
      notes: row.notes,
      stage: row.stage,
      priority: row.priority,
      dueAt: row.due_at,
      linkedRepo: row.linked_repo,
      linkedIssueNumber: row.linked_issue_number,
      linkedPrNumber: row.linked_pr_number,
      linkedCommitSha: row.linked_commit_sha,
      autoCompleteOnClose: row.auto_complete_on_close === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapReminder(row: DevReminderRow): DevReminder {
    return {
      id: row.id,
      userId: row.user_id,
      guildId: row.guild_id,
      channelId: row.channel_id,
      todoId: row.todo_id,
      milestoneId: row.milestone_id,
      title: row.title,
      message: row.message,
      remindAt: row.remind_at,
      repeatMode: row.repeat_mode,
      status: row.status,
      lastSentAt: row.last_sent_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  // --- Profiles ---

  async getProfile(userId: string): Promise<DevProfile | null> {
    const row = await this.db
      .prepare('SELECT * FROM dev_profiles WHERE user_id = ?')
      .bind(userId)
      .first<DevProfileRow>();
    return row ? this.mapProfile(row) : null;
  }

  async ensureProfile(userId: string, enabled = true): Promise<DevProfile> {
    const existing = await this.getProfile(userId);
    if (existing) return existing;
    const now = nowIso();
    await this.db
      .prepare(
        `INSERT INTO dev_profiles (
           user_id, enabled,
           notify_owned_repo_changes, notify_issue_pr_updates, notify_review_mentions,
           notify_ci_failures, notify_security_alerts,
           notify_pr_lifecycle, notify_stale_hygiene, notify_daily_digest, notify_repo_community,
           default_due_offsets_json, auto_remind_todos, auto_remind_milestones, auto_remind_issues,
           setup_completed, created_at, updated_at
         )
         VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, '[]', 0, 0, 0, 0, ?, ?)
         ON CONFLICT(user_id) DO NOTHING`
      )
      .bind(userId, enabled ? 1 : 0, now, now)
      .run();
    return (await this.getProfile(userId))!;
  }

  async upsertProfile(
    userId: string,
    patch: {
      enabled?: boolean;
      githubLogin?: string | null;
      githubTokenEnc?: string | null;
      timezone?: string;
      notifyOwnedRepoChanges?: boolean;
      notifyIssuePrUpdates?: boolean;
      notifyReviewMentions?: boolean;
      notifyCiFailures?: boolean;
      notifySecurityAlerts?: boolean;
      notifyPrLifecycle?: boolean;
      notifyRepoCommunity?: boolean;
      notifyStaleHygiene?: boolean;
      notifyDailyDigest?: boolean;
      dailyDigestHour?: number;
      lastDigestDate?: string | null;
      staleDaysThreshold?: number;
      repoPollCursor?: number;
      setupCompleted?: boolean;
      dmChannelId?: string | null;
      securityScopeMissing?: boolean;
      defaultDueOffsets?: DueReminderOffset[];
      autoRemindTodos?: boolean;
      autoRemindMilestones?: boolean;
      autoRemindIssues?: boolean;
    }
  ): Promise<DevProfile> {
    const current = await this.ensureProfile(userId, patch.enabled ?? true);
    const now = nowIso();
    await this.db
      .prepare(
        `UPDATE dev_profiles
         SET enabled = ?,
             github_login = ?,
             github_token_enc = ?,
             timezone = ?,
             notify_owned_repo_changes = ?,
             notify_issue_pr_updates = ?,
             notify_review_mentions = ?,
             notify_ci_failures = ?,
             notify_security_alerts = ?,
             notify_pr_lifecycle = ?,
             notify_repo_community = ?,
             notify_stale_hygiene = ?,
             notify_daily_digest = ?,
             daily_digest_hour = ?,
             last_digest_date = ?,
             stale_days_threshold = ?,
             repo_poll_cursor = ?,
             setup_completed = ?,
             dm_channel_id = ?,
             security_scope_missing = ?,
             default_due_offsets_json = ?,
             auto_remind_todos = ?,
             auto_remind_milestones = ?,
             auto_remind_issues = ?,
             updated_at = ?
         WHERE user_id = ?`
      )
      .bind(
        (patch.enabled ?? current.enabled) ? 1 : 0,
        patch.githubLogin !== undefined ? patch.githubLogin : current.githubLogin,
        patch.githubTokenEnc !== undefined ? patch.githubTokenEnc : current.githubTokenEnc,
        patch.timezone ?? current.timezone,
        (patch.notifyOwnedRepoChanges ?? current.notifyOwnedRepoChanges) ? 1 : 0,
        (patch.notifyIssuePrUpdates ?? current.notifyIssuePrUpdates) ? 1 : 0,
        (patch.notifyReviewMentions ?? current.notifyReviewMentions) ? 1 : 0,
        (patch.notifyCiFailures ?? current.notifyCiFailures) ? 1 : 0,
        (patch.notifySecurityAlerts ?? current.notifySecurityAlerts) ? 1 : 0,
        (patch.notifyPrLifecycle ?? current.notifyPrLifecycle) ? 1 : 0,
        (patch.notifyRepoCommunity ?? current.notifyRepoCommunity) ? 1 : 0,
        (patch.notifyStaleHygiene ?? current.notifyStaleHygiene) ? 1 : 0,
        (patch.notifyDailyDigest ?? current.notifyDailyDigest) ? 1 : 0,
        patch.dailyDigestHour ?? current.dailyDigestHour,
        patch.lastDigestDate !== undefined ? patch.lastDigestDate : current.lastDigestDate,
        patch.staleDaysThreshold ?? current.staleDaysThreshold,
        patch.repoPollCursor ?? current.repoPollCursor,
        (patch.setupCompleted ?? current.setupCompleted) ? 1 : 0,
        patch.dmChannelId !== undefined ? patch.dmChannelId : current.dmChannelId,
        (patch.securityScopeMissing ?? current.securityScopeMissing) ? 1 : 0,
        JSON.stringify(patch.defaultDueOffsets ?? current.defaultDueOffsets),
        (patch.autoRemindTodos ?? current.autoRemindTodos) ? 1 : 0,
        (patch.autoRemindMilestones ?? current.autoRemindMilestones) ? 1 : 0,
        (patch.autoRemindIssues ?? current.autoRemindIssues) ? 1 : 0,
        now,
        userId
      )
      .run();
    return (await this.getProfile(userId))!;
  }

  async listAllEnabledProfiles(): Promise<DevProfile[]> {
    const res = await this.db
      .prepare('SELECT * FROM dev_profiles WHERE enabled = 1 ORDER BY user_id ASC')
      .all<DevProfileRow>();
    return res.results.map((r) => this.mapProfile(r));
  }

  async listEnabledProfiles(): Promise<DevProfile[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM dev_profiles
         WHERE enabled = 1 AND github_token_enc IS NOT NULL
         ORDER BY COALESCE(last_polled_at, '') ASC`
      )
      .all<DevProfileRow>();
    return res.results.map((r) => this.mapProfile(r));
  }

  async updateDashboardCache(userId: string, snapshot: DevDashboardSnapshot | null): Promise<void> {
    await this.ensureProfile(userId);
    const now = nowIso();
    await this.db
      .prepare(
        `UPDATE dev_profiles
         SET dashboard_cache_json = ?, dashboard_cached_at = ?, updated_at = ?
         WHERE user_id = ?`
      )
      .bind(snapshot ? JSON.stringify(snapshot) : null, snapshot ? now : null, now, userId)
      .run();
  }

  async updatePollState(
    userId: string,
    patch: {
      notificationsEtag?: string | null;
      notificationsLastModified?: string | null;
      repoEventsEtags?: Record<string, string>;
      lastNotificationAt?: string | null;
      lastPolledAt?: string | null;
      securityScopeMissing?: boolean;
      lastDigestDate?: string | null;
      repoPollCursor?: number;
    }
  ): Promise<void> {
    const current = await this.getProfile(userId);
    if (!current) return;
    await this.db
      .prepare(
        `UPDATE dev_profiles
         SET notifications_etag = ?,
             notifications_last_modified = ?,
             repo_events_etags_json = ?,
             last_notification_at = ?,
             last_polled_at = ?,
             security_scope_missing = ?,
             last_digest_date = ?,
             repo_poll_cursor = ?,
             updated_at = ?
         WHERE user_id = ?`
      )
      .bind(
        patch.notificationsEtag !== undefined
          ? patch.notificationsEtag
          : current.notificationsEtag,
        patch.notificationsLastModified !== undefined
          ? patch.notificationsLastModified
          : current.notificationsLastModified,
        JSON.stringify(patch.repoEventsEtags ?? current.repoEventsEtags),
        patch.lastNotificationAt !== undefined
          ? patch.lastNotificationAt
          : current.lastNotificationAt,
        patch.lastPolledAt !== undefined ? patch.lastPolledAt : current.lastPolledAt,
        (patch.securityScopeMissing ?? current.securityScopeMissing) ? 1 : 0,
        patch.lastDigestDate !== undefined ? patch.lastDigestDate : current.lastDigestDate,
        patch.repoPollCursor !== undefined ? patch.repoPollCursor : current.repoPollCursor,
        nowIso(),
        userId
      )
      .run();
  }

  // --- Server Settings ---

  async getServerSettings(guildId: string, userId: string): Promise<DevServerSettings | null> {
    const row = await this.db
      .prepare('SELECT * FROM dev_server_settings WHERE guild_id = ? AND user_id = ?')
      .bind(guildId, userId)
      .first<DevServerSettingsRow>();
    return row ? this.mapServerSettings(row) : null;
  }

  async upsertServerSettings(
    guildId: string,
    userId: string,
    patch: {
      enabled?: boolean;
      defaultChannelId?: string | null;
      categoryChannels?: Partial<Record<DevNotificationCategory, string>>;
      extraPingUserIds?: string[];
      extraPingRoleIds?: string[];
    }
  ): Promise<DevServerSettings> {
    const current = await this.getServerSettings(guildId, userId);
    const now = nowIso();
    const enabled = patch.enabled ?? current?.enabled ?? true;
    const defaultChannelId =
      patch.defaultChannelId !== undefined
        ? patch.defaultChannelId
        : (current?.defaultChannelId ?? null);
    const categoryChannels = patch.categoryChannels ?? current?.categoryChannels ?? {};
    const extraPingUserIds = patch.extraPingUserIds ?? current?.extraPingUserIds ?? [];
    const extraPingRoleIds = patch.extraPingRoleIds ?? current?.extraPingRoleIds ?? [];

    await this.db
      .prepare(
        `INSERT INTO dev_server_settings (
           guild_id, user_id, enabled, default_channel_id,
           category_channels_json, extra_ping_user_ids, extra_ping_role_ids, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, user_id) DO UPDATE SET
           enabled = excluded.enabled,
           default_channel_id = excluded.default_channel_id,
           category_channels_json = excluded.category_channels_json,
           extra_ping_user_ids = excluded.extra_ping_user_ids,
           extra_ping_role_ids = excluded.extra_ping_role_ids,
           updated_at = excluded.updated_at`
      )
      .bind(
        guildId,
        userId,
        enabled ? 1 : 0,
        defaultChannelId,
        JSON.stringify(categoryChannels),
        JSON.stringify([...new Set(extraPingUserIds)]),
        JSON.stringify([...new Set(extraPingRoleIds)]),
        now
      )
      .run();

    return (await this.getServerSettings(guildId, userId))!;
  }

  async listServerSettingsForGuild(guildId: string): Promise<DevServerSettings[]> {
    const res = await this.db
      .prepare('SELECT * FROM dev_server_settings WHERE guild_id = ? ORDER BY updated_at DESC')
      .bind(guildId)
      .all<DevServerSettingsRow>();
    return res.results.map((r) => this.mapServerSettings(r));
  }

  async listServerSettingsForUser(userId: string): Promise<DevServerSettings[]> {
    const res = await this.db
      .prepare(
        'SELECT * FROM dev_server_settings WHERE user_id = ? AND enabled = 1 ORDER BY updated_at DESC'
      )
      .bind(userId)
      .all<DevServerSettingsRow>();
    return res.results.map((r) => this.mapServerSettings(r));
  }

  // --- Todo Lists ---

  async createTodoList(input: {
    ownerUserId: string;
    guildId: string | null;
    visibility: DevVisibility;
    repoFullName?: string | null;
    name: string;
    description?: string | null;
  }): Promise<DevTodoList> {
    const now = nowIso();
    const res = await this.db
      .prepare(
        `INSERT INTO dev_todo_lists (
           owner_user_id, guild_id, visibility, repo_full_name, name, description, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`
      )
      .bind(
        input.ownerUserId,
        input.guildId,
        input.visibility,
        input.repoFullName?.trim() || null,
        input.name.trim(),
        input.description?.trim() || null,
        now,
        now
      )
      .first<DevTodoListRow>();
    return this.mapTodoList(res!);
  }

  async getTodoList(id: number): Promise<DevTodoList | null> {
    const row = await this.db
      .prepare('SELECT * FROM dev_todo_lists WHERE id = ?')
      .bind(id)
      .first<DevTodoListRow>();
    return row ? this.mapTodoList(row) : null;
  }

  async listAccessibleTodoLists(userId: string, guildId: string | null): Promise<DevTodoList[]> {
    const res = guildId
      ? await this.db
          .prepare(
            `SELECT * FROM dev_todo_lists
             WHERE owner_user_id = ? OR (guild_id = ? AND visibility = 'shared')
             ORDER BY visibility ASC, COALESCE(repo_full_name, '') ASC, name ASC`
          )
          .bind(userId, guildId)
          .all<DevTodoListRow>()
      : await this.db
          .prepare(
            `SELECT * FROM dev_todo_lists
             WHERE owner_user_id = ?
             ORDER BY COALESCE(repo_full_name, '') ASC, name ASC`
          )
          .bind(userId)
          .all<DevTodoListRow>();
    return res.results.map((r) => this.mapTodoList(r));
  }

  async deleteTodoList(id: number): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM dev_todo_lists WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  // --- Milestones ---

  async createMilestone(input: {
    ownerUserId: string;
    guildId: string | null;
    visibility: DevVisibility;
    repoFullName?: string | null;
    githubMilestoneNumber?: number | null;
    title: string;
    description?: string | null;
    dueAt?: string | null;
  }): Promise<DevMilestone> {
    const now = nowIso();
    const res = await this.db
      .prepare(
        `INSERT INTO dev_milestones (
           owner_user_id, guild_id, visibility, repo_full_name, github_milestone_number,
           title, description, due_at, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
         RETURNING *`
      )
      .bind(
        input.ownerUserId,
        input.guildId,
        input.visibility,
        input.repoFullName?.trim() || null,
        input.githubMilestoneNumber ?? null,
        input.title.trim(),
        input.description?.trim() || null,
        input.dueAt ?? null,
        now,
        now
      )
      .first<DevMilestoneRow>();
    return this.mapMilestone(res!);
  }

  async getMilestone(id: number): Promise<DevMilestone | null> {
    const row = await this.db
      .prepare('SELECT * FROM dev_milestones WHERE id = ?')
      .bind(id)
      .first<DevMilestoneRow>();
    return row ? this.mapMilestone(row) : null;
  }

  async listAccessibleMilestones(userId: string, guildId: string | null): Promise<DevMilestone[]> {
    const res = guildId
      ? await this.db
          .prepare(
            `SELECT * FROM dev_milestones
             WHERE owner_user_id = ? OR (guild_id = ? AND visibility = 'shared')
             ORDER BY state ASC, COALESCE(due_at, '9999') ASC, id DESC`
          )
          .bind(userId, guildId)
          .all<DevMilestoneRow>()
      : await this.db
          .prepare(
            `SELECT * FROM dev_milestones
             WHERE owner_user_id = ?
             ORDER BY state ASC, COALESCE(due_at, '9999') ASC, id DESC`
          )
          .bind(userId)
          .all<DevMilestoneRow>();
    return res.results.map((r) => this.mapMilestone(r));
  }

  async updateMilestone(
    id: number,
    patch: {
      title?: string;
      description?: string | null;
      dueAt?: string | null;
      state?: 'open' | 'closed';
    }
  ): Promise<DevMilestone | null> {
    const current = await this.getMilestone(id);
    if (!current) return null;
    await this.db
      .prepare(
        `UPDATE dev_milestones
         SET title = ?, description = ?, due_at = ?, state = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(
        patch.title?.trim() || current.title,
        patch.description !== undefined ? patch.description : current.description,
        patch.dueAt !== undefined ? patch.dueAt : current.dueAt,
        patch.state ?? current.state,
        nowIso(),
        id
      )
      .run();
    return this.getMilestone(id);
  }

  async deleteMilestone(id: number): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM dev_milestones WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  // --- Todos ---

  async createTodo(input: {
    listId: number;
    milestoneId?: number | null;
    creatorUserId: string;
    assigneeUserId?: string | null;
    title: string;
    notes?: string | null;
    stage?: TodoStage;
    priority?: TodoPriority;
    dueAt?: string | null;
    linkedRepo?: string | null;
    linkedIssueNumber?: number | null;
    linkedPrNumber?: number | null;
    linkedCommitSha?: string | null;
    autoCompleteOnClose?: boolean;
  }): Promise<DevTodo> {
    const now = nowIso();
    const res = await this.db
      .prepare(
        `INSERT INTO dev_todos (
           list_id, milestone_id, creator_user_id, assignee_user_id, title, notes,
           stage, priority, due_at, linked_repo, linked_issue_number, linked_pr_number,
           linked_commit_sha, auto_complete_on_close, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`
      )
      .bind(
        input.listId,
        input.milestoneId ?? null,
        input.creatorUserId,
        input.assigneeUserId ?? input.creatorUserId,
        input.title.trim(),
        input.notes?.trim() || null,
        input.stage ?? 'todo',
        input.priority ?? 'normal',
        input.dueAt ?? null,
        input.linkedRepo?.trim() || null,
        input.linkedIssueNumber ?? null,
        input.linkedPrNumber ?? null,
        input.linkedCommitSha?.trim() || null,
        input.autoCompleteOnClose ? 1 : 0,
        now,
        now
      )
      .first<DevTodoRow>();
    return this.mapTodo(res!);
  }

  async getTodo(id: number): Promise<DevTodo | null> {
    const row = await this.db
      .prepare('SELECT * FROM dev_todos WHERE id = ?')
      .bind(id)
      .first<DevTodoRow>();
    return row ? this.mapTodo(row) : null;
  }

  async listTodosByList(listId: number): Promise<DevTodo[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM dev_todos
         WHERE list_id = ?
         ORDER BY CASE stage
           WHEN 'in_progress' THEN 1
           WHEN 'in_review' THEN 2
           WHEN 'blocked' THEN 3
           WHEN 'todo' THEN 4
           WHEN 'backlog' THEN 5
           ELSE 6
         END, id DESC`
      )
      .bind(listId)
      .all<DevTodoRow>();
    return res.results.map((r) => this.mapTodo(r));
  }

  async listPendingTodosForUser(userId: string, guildId: string | null): Promise<DevTodo[]> {
    const res = guildId
      ? await this.db
          .prepare(
            `SELECT t.* FROM dev_todos t
             INNER JOIN dev_todo_lists l ON l.id = t.list_id
             WHERE t.stage != 'completed'
               AND (l.owner_user_id = ? OR (l.guild_id = ? AND l.visibility = 'shared'))
             ORDER BY CASE t.priority
               WHEN 'urgent' THEN 1
               WHEN 'high' THEN 2
               WHEN 'normal' THEN 3
               ELSE 4
             END, COALESCE(t.due_at, '9999') ASC, t.id DESC`
          )
          .bind(userId, guildId)
          .all<DevTodoRow>()
      : await this.db
          .prepare(
            `SELECT t.* FROM dev_todos t
             INNER JOIN dev_todo_lists l ON l.id = t.list_id
             WHERE t.stage != 'completed' AND l.owner_user_id = ?
             ORDER BY CASE t.priority
               WHEN 'urgent' THEN 1
               WHEN 'high' THEN 2
               WHEN 'normal' THEN 3
               ELSE 4
             END, COALESCE(t.due_at, '9999') ASC, t.id DESC`
          )
          .bind(userId)
          .all<DevTodoRow>();
    return res.results.map((r) => this.mapTodo(r));
  }

  async listTodosByMilestone(milestoneId: number): Promise<DevTodo[]> {
    const res = await this.db
      .prepare('SELECT * FROM dev_todos WHERE milestone_id = ? ORDER BY id DESC')
      .bind(milestoneId)
      .all<DevTodoRow>();
    return res.results.map((r) => this.mapTodo(r));
  }

  async updateTodo(
    id: number,
    patch: {
      milestoneId?: number | null;
      title?: string;
      notes?: string | null;
      stage?: TodoStage;
      priority?: TodoPriority;
      dueAt?: string | null;
      linkedRepo?: string | null;
      linkedIssueNumber?: number | null;
      linkedPrNumber?: number | null;
      linkedCommitSha?: string | null;
      autoCompleteOnClose?: boolean;
    }
  ): Promise<DevTodo | null> {
    const current = await this.getTodo(id);
    if (!current) return null;
    await this.db
      .prepare(
        `UPDATE dev_todos
         SET milestone_id = ?,
             title = ?,
             notes = ?,
             stage = ?,
             priority = ?,
             due_at = ?,
             linked_repo = ?,
             linked_issue_number = ?,
             linked_pr_number = ?,
             linked_commit_sha = ?,
             auto_complete_on_close = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .bind(
        patch.milestoneId !== undefined ? patch.milestoneId : current.milestoneId,
        patch.title?.trim() || current.title,
        patch.notes !== undefined ? patch.notes : current.notes,
        patch.stage ?? current.stage,
        patch.priority ?? current.priority,
        patch.dueAt !== undefined ? patch.dueAt : current.dueAt,
        patch.linkedRepo !== undefined ? patch.linkedRepo : current.linkedRepo,
        patch.linkedIssueNumber !== undefined ? patch.linkedIssueNumber : current.linkedIssueNumber,
        patch.linkedPrNumber !== undefined ? patch.linkedPrNumber : current.linkedPrNumber,
        patch.linkedCommitSha !== undefined ? patch.linkedCommitSha : current.linkedCommitSha,
        (patch.autoCompleteOnClose ?? current.autoCompleteOnClose) ? 1 : 0,
        nowIso(),
        id
      )
      .run();
    return this.getTodo(id);
  }

  async deleteTodo(id: number): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM dev_todos WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async autoCompleteTodosByLink(
    userId: string,
    repoFullName: string,
    number: number,
    kind: 'issue' | 'pr'
  ): Promise<number> {
    const column = kind === 'pr' ? 'linked_pr_number' : 'linked_issue_number';
    const res = await this.db
      .prepare(
        `UPDATE dev_todos
         SET stage = 'completed', updated_at = ?
         WHERE stage != 'completed'
           AND auto_complete_on_close = 1
           AND LOWER(COALESCE(linked_repo, '')) = LOWER(?)
           AND ${column} = ?
           AND (
             creator_user_id = ?
             OR assignee_user_id = ?
             OR list_id IN (SELECT id FROM dev_todo_lists WHERE owner_user_id = ?)
           )`
      )
      .bind(nowIso(), repoFullName.trim(), number, userId, userId, userId)
      .run();
    return res.meta.changes ?? 0;
  }

  // --- Reminders ---

  async createReminder(input: {
    userId: string;
    guildId?: string | null;
    channelId?: string | null;
    todoId?: number | null;
    milestoneId?: number | null;
    title: string;
    message?: string | null;
    remindAt: string;
    repeatMode?: ReminderRepeatMode;
  }): Promise<DevReminder> {
    const now = nowIso();
    const res = await this.db
      .prepare(
        `INSERT INTO dev_reminders (
           user_id, guild_id, channel_id, todo_id, milestone_id, title, message,
           remind_at, repeat_mode, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
         RETURNING *`
      )
      .bind(
        input.userId,
        input.guildId ?? null,
        input.channelId ?? null,
        input.todoId ?? null,
        input.milestoneId ?? null,
        input.title.trim(),
        input.message?.trim() || null,
        input.remindAt,
        input.repeatMode ?? 'once',
        now,
        now
      )
      .first<DevReminderRow>();
    return this.mapReminder(res!);
  }

  async getReminder(id: number): Promise<DevReminder | null> {
    const row = await this.db
      .prepare('SELECT * FROM dev_reminders WHERE id = ?')
      .bind(id)
      .first<DevReminderRow>();
    return row ? this.mapReminder(row) : null;
  }

  async listRemindersForUser(userId: string, guildId?: string | null): Promise<DevReminder[]> {
    const res = guildId
      ? await this.db
          .prepare(
            `SELECT * FROM dev_reminders
             WHERE user_id = ? AND (guild_id IS NULL OR guild_id = ?)
             ORDER BY CASE status WHEN 'pending' THEN 1 WHEN 'snoozed' THEN 2 ELSE 3 END, remind_at ASC`
          )
          .bind(userId, guildId)
          .all<DevReminderRow>()
      : await this.db
          .prepare(
            `SELECT * FROM dev_reminders
             WHERE user_id = ?
             ORDER BY CASE status WHEN 'pending' THEN 1 WHEN 'snoozed' THEN 2 ELSE 3 END, remind_at ASC`
          )
          .bind(userId)
          .all<DevReminderRow>();
    return res.results.map((r) => this.mapReminder(r));
  }

  async listDueReminders(
    nowTimestamp: string,
    limit = 15,
    filter?: { userId?: string; guildId?: string }
  ): Promise<DevReminder[]> {
    if (filter?.userId) {
      const res = await this.db
        .prepare(
          `SELECT * FROM dev_reminders
           WHERE status IN ('pending', 'snoozed') AND remind_at <= ? AND user_id = ?
           ORDER BY remind_at ASC
           LIMIT ?`
        )
        .bind(nowTimestamp, filter.userId, limit)
        .all<DevReminderRow>();
      return res.results.map((r) => this.mapReminder(r));
    }
    if (filter?.guildId) {
      const res = await this.db
        .prepare(
          `SELECT * FROM dev_reminders
           WHERE status IN ('pending', 'snoozed') AND remind_at <= ? AND guild_id = ?
           ORDER BY remind_at ASC
           LIMIT ?`
        )
        .bind(nowTimestamp, filter.guildId, limit)
        .all<DevReminderRow>();
      return res.results.map((r) => this.mapReminder(r));
    }
    const res = await this.db
      .prepare(
        `SELECT * FROM dev_reminders
         WHERE status IN ('pending', 'snoozed') AND remind_at <= ?
         ORDER BY remind_at ASC
         LIMIT ?`
      )
      .bind(nowTimestamp, limit)
      .all<DevReminderRow>();
    return res.results.map((r) => this.mapReminder(r));
  }

  async updateReminder(
    id: number,
    patch: {
      remindAt?: string;
      status?: ReminderStatus;
      lastSentAt?: string | null;
      channelId?: string | null;
      repeatMode?: ReminderRepeatMode;
    }
  ): Promise<DevReminder | null> {
    const current = await this.getReminder(id);
    if (!current) return null;
    await this.db
      .prepare(
        `UPDATE dev_reminders
         SET remind_at = ?, status = ?, last_sent_at = ?, channel_id = ?, repeat_mode = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(
        patch.remindAt ?? current.remindAt,
        patch.status ?? current.status,
        patch.lastSentAt !== undefined ? patch.lastSentAt : current.lastSentAt,
        patch.channelId !== undefined ? patch.channelId : current.channelId,
        patch.repeatMode ?? current.repeatMode,
        nowIso(),
        id
      )
      .run();
    return this.getReminder(id);
  }

  async deleteReminder(id: number): Promise<boolean> {
    const res = await this.db.prepare('DELETE FROM dev_reminders WHERE id = ?').bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  // --- Seen Notifications ---

  async hasSeenNotification(userId: string, dedupeKey: string): Promise<boolean> {
    const row = await this.db
      .prepare('SELECT 1 AS found FROM dev_seen_notifications WHERE user_id = ? AND dedupe_key = ?')
      .bind(userId, dedupeKey)
      .first<{ found: number }>();
    return Boolean(row?.found);
  }

  async markSeenNotification(userId: string, dedupeKey: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO dev_seen_notifications (user_id, dedupe_key, seen_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, dedupe_key) DO NOTHING`
      )
      .bind(userId, dedupeKey, nowIso())
      .run();
  }

  async pruneOldSeenNotifications(olderThanIso: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM dev_seen_notifications WHERE seen_at < ?')
      .bind(olderThanIso)
      .run();
  }
}
