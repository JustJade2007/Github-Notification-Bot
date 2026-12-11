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
