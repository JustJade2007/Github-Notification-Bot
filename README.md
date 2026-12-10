# GitHub Notification Bot

A customizable Discord bot (`v0.1.0`) that polls GitHub accounts (users and organizations) using conditional `ETag` requests and delivers rich, color-coded embedded notifications via auto-managed Discord webhooks.

## Features

- **Multi-Account Tracking**: Track multiple GitHub users or organizations per Discord server.
- **Flexible Rule Engine**:
  - Target all repositories (`all`), an allowlist (`include`), or an exclusion list (`exclude`) with wildcard support.
  - Filter by event type: `commits`, `releases`, `prs`, `issues`, `repos`, `branches_tags`, `stars_forks`, `workflows`.
  - Branch glob filtering (`main,release/*`) and pre-release toggles.
  - Custom role pings, message templates (`{repo}`, `{account}`, `{event}`, `{branch}`, `{author}`, `{tag}`, `{roles}`, `{url}`), embed colors, and per-rule channel overrides.
- **Auto-Managed Webhooks & Custom Bot Icon**: Automatically creates and manages Discord webhooks when a channel (or channel ID) is configured, and syncs `assets/bot-icon.png` to the bot's avatar and webhooks.
- **Role-Based Permissions & Audit Trail**:
  - Admins (`Administrator`, `Manage Server`, or a custom Bot Admin role) configure channels, accounts, rules, and tokens.
  - Normal users can inspect `/settings`, `/rule list`, `/history notifications`, `/history changes`, and `/status` without ever seeing webhook URLs or tokens.
- **Encrypted Secrets**: Discord webhook tokens and GitHub PATs are encrypted at rest with AES-256-GCM and redacted from all logs and audit entries.

---

## Discord Bot Setup & Invite URL

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. Under **Bot**, copy your **Bot Token** (`DISCORD_TOKEN`) and under **OAuth2**, copy your **Client ID** (`DISCORD_CLIENT_ID`).
3. Generate an invite URL under **OAuth2 → URL Generator**:
   - **Scopes**: `bot`, `applications.commands`
   - **Bot Permissions**:
     - `View Channels`
     - `Send Messages`
     - `Embed Links`
     - `Manage Webhooks`
   - Permission integer: `536890368`
   - Example URL format:
     ```
     https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=536890368&scope=bot%20applications.commands
     ```

---

## Quick Start (Local)

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Fill in `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, and a 64-character hex `ENCRYPTION_KEY`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
3. Install, build, and run:
   ```bash
   npm install
   npm run build
   npm start
   ```
   On Windows, you can also double-click `start.bat`.

---

## Deployment via GitHub Actions

The workflow in [`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) automatically:
1. Runs `typecheck`, `lint`, `test`, and `build` on pushes and pull requests.
2. Builds and pushes a Docker image to **GitHub Container Registry** (`ghcr.io/<owner>/<repo>`) on pushes.
3. Optionally triggers deployments when repository secrets are configured:
   - **Railway** (`railway.json`): set `RAILWAY_DEPLOY_HOOK_URL` secret.
   - **Render** (`render.yaml`): set `RENDER_DEPLOY_HOOK_URL` secret.
   - **Fly.io** (`fly.toml`): set `FLY_API_TOKEN` secret.

Ensure your hosting environment mounts persistent storage to `/app/data` so `bot.sqlite` persists across restarts.

---

## Slash Commands

### Admin Commands
- `/setup` — Set default channel (picker or raw `channel_id`), first GitHub account, and optional poll interval.
- `/channel set` — Set the default notification channel and auto-create its webhook.
- `/channel test` — Send a test embed via the configured webhook.
- `/account add | remove` — Add or remove tracked GitHub accounts.
- `/rule create | edit | toggle | delete` — Manage customizable notification rules.
- `/config poll-interval` — Set per-server polling interval (60–3600s).
- `/config admin-role` — *(Administrator only)* Set or clear a custom Bot Admin role.
- `/config github-token` — *(Administrator only)* Store an encrypted server-specific GitHub PAT via modal.

### Everyone Commands
- `/settings` — View current server configuration (tokens and webhook URLs are hidden).
- `/rule list` — View all configured rules.
- `/account list` — View all tracked GitHub accounts.
- `/history notifications` — Paginated history of past GitHub notifications sent.
- `/history changes` — Paginated audit log of admin configuration changes.
- `/status` — View bot version, uptime, last poll cycle, and GitHub API rate limit.
- `/help` — View command reference and template placeholders.
