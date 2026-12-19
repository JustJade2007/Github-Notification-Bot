CREATE TABLE IF NOT EXISTS github_app_installations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  account_login TEXT,
  account_type TEXT,
  installed_by_user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (guild_id) REFERENCES guild_configs(guild_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_github_app_installations_guild_inst
  ON github_app_installations (guild_id, installation_id);

CREATE INDEX IF NOT EXISTS idx_github_app_installations_inst
  ON github_app_installations (installation_id);

CREATE INDEX IF NOT EXISTS idx_github_app_installations_login
  ON github_app_installations (LOWER(account_login));
