ALTER TABLE guild_configs ADD COLUMN deploy_branch TEXT NOT NULL DEFAULT 'release';

CREATE TABLE IF NOT EXISTS deployed_branches (
  branch TEXT PRIMARY KEY,
  worker_name TEXT NOT NULL,
  worker_url TEXT NOT NULL,
  commit_sha TEXT,
  updated_at TEXT NOT NULL
);
