# Changelog

All notable changes to this project will be documented in this file.

## [0.1.0] - 2026-12-10

### Added
- TypeScript + `discord.js` v14 + SQLite (`better-sqlite3`) bot architecture.
- GitHub API polling client with conditional `ETag` caching, rate-limit tracking, and silent initial baseline sync.
- Support for 8 GitHub event categories: `commits`, `releases`, `prs`, `issues`, `repos`, `branches_tags`, `stars_forks`, and `workflows`.
- Flexible per-server rule engine supporting repository modes (`all`, `include`, `exclude`), branch glob filters, pre-release toggles, role pings, custom message templates, embed colors, and per-rule channel overrides.
- Auto-managed Discord webhooks with encrypted token storage (AES-256-GCM) and automatic `assets/bot-icon.png` avatar synchronization.
- Role-based access control (`Administrator`, `Manage Server`, optional custom Bot Admin role) and non-admin read-only `/settings`, `/rule list`, `/history notifications`, `/history changes`, `/status`, and `/help` commands.
- Secret redaction across logs, audit logs, and command outputs.
- Docker, `docker-compose.yml`, Fly.io (`fly.toml`), Render (`render.yaml`), Railway (`railway.json`), GitHub Actions CI/CD workflow (`.github/workflows/ci-deploy.yml`), and Windows `start.bat` launcher.

### Fixed
- Moved secret checks in `.github/workflows/ci-deploy.yml` `deploy` job to job-level `env:` variables so step `if:` conditions do not reference the `secrets` context directly.
