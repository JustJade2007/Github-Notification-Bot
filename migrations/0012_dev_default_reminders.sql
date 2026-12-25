-- Default click-and-set due-date notification preferences for Developer Mode
ALTER TABLE dev_profiles ADD COLUMN default_due_offsets_json TEXT NOT NULL DEFAULT '["24h"]';
ALTER TABLE dev_profiles ADD COLUMN auto_remind_todos INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dev_profiles ADD COLUMN auto_remind_milestones INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dev_profiles ADD COLUMN auto_remind_issues INTEGER NOT NULL DEFAULT 1;
