CREATE TABLE IF NOT EXISTS pending_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  rule_id INTEGER,
  channel_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL,
  webhook_token_enc TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (guild_id) REFERENCES guild_configs(guild_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pending_notifications_due
  ON pending_notifications (next_retry_at, attempts);
