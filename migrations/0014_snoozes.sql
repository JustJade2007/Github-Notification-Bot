CREATE TABLE IF NOT EXISTS notification_snoozes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('rule', 'repo', 'user')),
  target_value TEXT NOT NULL,
  target_label TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('queue', 'ignore')),
  snooze_until TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  created_by_tag TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (guild_id, target_type, target_value),
  FOREIGN KEY (guild_id) REFERENCES guild_configs(guild_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_notification_snoozes_guild_until
  ON notification_snoozes (guild_id, snooze_until);

CREATE TABLE IF NOT EXISTS snoozed_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  rule_id INTEGER NOT NULL,
  account_login TEXT NOT NULL,
  repo_full_name TEXT NOT NULL,
  author_login TEXT NOT NULL,
  update_json TEXT NOT NULL,
  deliver_after TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (guild_id) REFERENCES guild_configs(guild_id) ON DELETE CASCADE,
  FOREIGN KEY (rule_id) REFERENCES notification_rules(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_snoozed_updates_due
  ON snoozed_updates (deliver_after, guild_id);

CREATE INDEX IF NOT EXISTS idx_snoozed_updates_rule
  ON snoozed_updates (rule_id);
