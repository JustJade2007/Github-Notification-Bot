ALTER TABLE notification_rules ADD COLUMN show_previews INTEGER NOT NULL DEFAULT 1;
ALTER TABLE notification_rules ADD COLUMN image_url TEXT;
