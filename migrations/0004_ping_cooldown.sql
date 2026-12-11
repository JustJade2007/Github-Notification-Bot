ALTER TABLE notification_rules ADD COLUMN ping_cooldown_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE notification_rules ADD COLUMN last_ping_at TEXT;
