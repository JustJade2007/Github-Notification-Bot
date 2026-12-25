-- Developer Mode: per-user developer profiles, server settings, todo lists, milestones, reminders, and notification deduplication
ALTER TABLE guild_configs ADD COLUMN dev_role_id TEXT;

CREATE TABLE IF NOT EXISTS dev_profiles (
  user_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  github_login TEXT,
  github_token_enc TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  notify_owned_repo_changes INTEGER NOT NULL DEFAULT 1,
  notify_issue_pr_updates INTEGER NOT NULL DEFAULT 1,
  notify_review_mentions INTEGER NOT NULL DEFAULT 1,
  notify_ci_failures INTEGER NOT NULL DEFAULT 1,
  notify_security_alerts INTEGER NOT NULL DEFAULT 0,
  notifications_etag TEXT,
  notifications_last_modified TEXT,
  repo_events_etags_json TEXT NOT NULL DEFAULT '{}',
  last_notification_at TEXT,
  last_polled_at TEXT,
  dashboard_cache_json TEXT,
  dashboard_cached_at TEXT,
  dm_channel_id TEXT,
  security_scope_missing INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_server_settings (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  default_channel_id TEXT,
  category_channels_json TEXT NOT NULL DEFAULT '{}',
  extra_ping_user_ids TEXT NOT NULL DEFAULT '[]',
  extra_ping_role_ids TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS dev_todo_lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id TEXT NOT NULL,
  guild_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'personal',
  repo_full_name TEXT,
  name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_milestones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id TEXT NOT NULL,
  guild_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'personal',
  repo_full_name TEXT,
  github_milestone_number INTEGER,
  title TEXT NOT NULL,
  description TEXT,
  due_at TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER NOT NULL REFERENCES dev_todo_lists(id) ON DELETE CASCADE,
  milestone_id INTEGER REFERENCES dev_milestones(id) ON DELETE SET NULL,
  creator_user_id TEXT NOT NULL,
  assignee_user_id TEXT,
  title TEXT NOT NULL,
  notes TEXT,
  stage TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'normal',
  due_at TEXT,
  linked_repo TEXT,
  linked_issue_number INTEGER,
  linked_pr_number INTEGER,
  linked_commit_sha TEXT,
  auto_complete_on_close INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  guild_id TEXT,
  channel_id TEXT,
  todo_id INTEGER REFERENCES dev_todos(id) ON DELETE SET NULL,
  milestone_id INTEGER REFERENCES dev_milestones(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  message TEXT,
  remind_at TEXT NOT NULL,
  repeat_mode TEXT NOT NULL DEFAULT 'once',
  status TEXT NOT NULL DEFAULT 'pending',
  last_sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dev_seen_notifications (
  user_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (user_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_dev_reminders_due ON dev_reminders(status, remind_at);
CREATE INDEX IF NOT EXISTS idx_dev_todos_list_stage ON dev_todos(list_id, stage);
CREATE INDEX IF NOT EXISTS idx_dev_todos_milestone ON dev_todos(milestone_id);
CREATE INDEX IF NOT EXISTS idx_dev_server_settings_guild ON dev_server_settings(guild_id);
CREATE INDEX IF NOT EXISTS idx_dev_seen_notifications_at ON dev_seen_notifications(seen_at);
