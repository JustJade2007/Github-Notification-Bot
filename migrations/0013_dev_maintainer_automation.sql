-- Automated repo maintainer notifications & first-time setup walkthrough state
ALTER TABLE dev_profiles ADD COLUMN notify_pr_lifecycle INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dev_profiles ADD COLUMN notify_stale_hygiene INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dev_profiles ADD COLUMN notify_daily_digest INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dev_profiles ADD COLUMN notify_repo_community INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dev_profiles ADD COLUMN daily_digest_hour INTEGER NOT NULL DEFAULT 9;
ALTER TABLE dev_profiles ADD COLUMN last_digest_date TEXT;
ALTER TABLE dev_profiles ADD COLUMN stale_days_threshold INTEGER NOT NULL DEFAULT 7;
ALTER TABLE dev_profiles ADD COLUMN repo_poll_cursor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dev_profiles ADD COLUMN setup_completed INTEGER NOT NULL DEFAULT 0;
