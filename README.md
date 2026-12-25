# GitHub Notification Bot

![GitHub Notification Bot](assets/social-preview.png)

A 100% free, serverless Discord bot (`v1.0.27`) running on **Cloudflare Workers + Cloudflare D1 (SQLite)** with **Discord HTTP Interactions**, **GitHub App instant webhooks**, and a **round-robin Cron Trigger**, deployed automatically via GitHub Actions.

## Features

- **Serverless & Free**: Runs on Cloudflare Workers' free tier with Cloudflare D1 for persistent state and a `*/2 * * * *` Cron Trigger for polling.
- **Multi-Account Tracking**: Track multiple GitHub users or organizations per Discord server.
- **Flexible Rule Engine**:
  - Target all repositories (`all`), an allowlist (`include`), or an exclusion list (`exclude`) with wildcard support.
  - Filter by event type: `commits`, `releases`, `prs` (`pr_created`, `pr_comment`, `pr_merged`), `issues` (`issue_created`, `issue_deleted`, `issue_modified`, `issue_comment`), `repos` (`repo_created`, `repo_deleted`), `branches_tags`, `stars_forks`, `workflows`.
  - Branch glob filtering (`main,release/*`) and pre-release toggles.
  - Custom role pings with customizable per-rule ping cooldown (`ping_cooldown`, default 30 minutes), message templates (`{repo}`, `{account}`, `{event}`, `{branch}`, `{author}`, `{tag}`, `{roles}`, `{url}`), embed colors, and per-rule channel overrides.
- **Auto-Managed Webhooks & Dynamic Bot Profile**: Automatically creates and manages Discord webhooks when a channel (or channel ID) is configured, syncs [assets/bot-icon.png](assets/bot-icon.png), [assets/bot-banner.png](assets/bot-banner.png), and [assets/app-cover.png](assets/app-cover.png) on deploy, and keeps the Discord Application profile (version, active servers, tracked accounts/repos, notifications sent, tags, ToS/Privacy links, and Add App install params) up to date automatically.
- **Optional Live Presence Companion**: Includes [`scripts/presence.mjs`](scripts/presence.mjs) and an anonymous `GET /stats` (and `GET /api/stats`) Worker endpoint to keep the bot online via Discord Gateway, rotate through live server, repository, account, rule, and notification counts, and automatically switch to **Do Not Disturb** (`Maintenance • Updating to v<version>`) before `release` builds begin (while slash commands reply with a 5-minute maintenance notice).
- **Role-Based Permissions & Audit Trail**:
  - Admins (`Administrator`, `Manage Server`, or a custom Bot Admin role) configure channels, accounts, rules, and tokens.
  - Normal users can inspect `/settings`, `/rule list`, `/history notifications`, `/history changes`, and `/status` without ever seeing webhook URLs or tokens.
- **Encrypted Secrets**: Discord webhook tokens and GitHub PATs are encrypted at rest with Web Crypto AES-256-GCM and redacted from all logs and audit entries.

---

## Examples

### Batched Commit Notification (with Role Ping & Thumbnail)
![Batched Commit Notification](assets/examples/commit-notification.jpg)

### `/help` Command
![Help Command](assets/examples/help-command.jpg)

### `/status` Command
![Status Command](assets/examples/status-command.png)

### Interactive Rule Editor (`/rule edit`)
![Interactive Rule Editor](assets/examples/edituiexample.png)

---

## Get Your Free Cloudflare Workers Endpoint & Set Up Discord

1. **Create a free Cloudflare account & Workers subdomain**:
   - Sign up at [dash.cloudflare.com](https://dash.cloudflare.com/) (free tier includes 100,000 requests/day, D1 SQLite, and Cron Triggers).
   - Go to **Workers & Pages → Overview** and register your free `<your-subdomain>.workers.dev` subdomain.
   - Copy your **Account ID** (`CLOUDFLARE_ACCOUNT_ID`) from the Cloudflare dashboard sidebar, and create an API token (`CLOUDFLARE_API_TOKEN`) under **My Profile → API Tokens** using the **Edit Cloudflare Workers** template (include **D1: Edit** permission).
2. **Create a Discord Application**:
   - Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
   - Copy:
     - **Public Key** (`DISCORD_PUBLIC_KEY`) from **General Information**
     - **Application / Client ID** (`DISCORD_CLIENT_ID`) from **General Information**
     - **Bot Token** (`DISCORD_TOKEN`) from **Bot**
3. **Deploy the Worker** (via GitHub Actions or `npm run deploy`) to get your live endpoint URL:
   ```
   https://github-notification-bot.<your-subdomain>.workers.dev
   ```
   *(Optional: if you own a domain on Cloudflare and want to use it without committing it to `wrangler.toml`, set `CLOUDFLARE_CUSTOM_DOMAIN` in your GitHub Actions secrets.)*
4. **Verify in Discord**:
   - In the Discord Developer Portal under **General Information → Interactions Endpoint URL**, paste:
     ```
     https://github-notification-bot.<your-subdomain>.workers.dev/interactions
     ```
   - Click **Save Changes** (Discord will verify the Ed25519 signature automatically).
5. **Invite the bot to your server**:
   - **Scopes**: `bot`, `applications.commands`
   - **Bot Permissions**: `View Channels`, `Send Messages`, `Embed Links`, `Manage Webhooks` (`536890368`)
   - URL format:
     ```
     https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&permissions=536890368&scope=bot%20applications.commands
     ```

---

## GitHub Actions Deployment (Cloudflare Workers)

[`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) automatically:
1. Runs `typecheck`, `lint`, `test`, and `npm run build` (`wrangler deploy --dry-run --outdir dist`).
2. **Per-Server Branch Workers & Fluid Cleanup**:
   - Pushes to `release` deploy the main `production` Worker (handling slash command registration, cron polling, and optional `CLOUDFLARE_CUSTOM_DOMAIN`).
   - Pushes to any other branch (e.g. `beta-test`) automatically deploy a dedicated branch Worker (`github-notification-bot-b-<branch>`) and register it in D1 (`deployed_branches`).
   - Discord server Administrators can switch their server to any deployed branch using `/config branch` (with live autocomplete), or reset back to `release`.
   - When a branch is merged into `release`, closed in a PR, or deleted, GitHub Actions deletes its branch Worker and automatically reverts all servers on that branch back to `release`.

### Required GitHub Repository Secrets
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_CUSTOM_DOMAIN` *(optional: binds a private custom domain at deploy time without committing it to `wrangler.toml`)*
- `DISCORD_TOKEN` *(or `DISCORD_BOT_TOKEN`)*
- `DISCORD_CLIENT_ID` *(or `DISCORD_APPLICATION_ID`)*
- `DISCORD_PUBLIC_KEY`
- `ENCRYPTION_KEY` *(recommended: 64-char hex key via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
- `GH_PAT` *(optional host-level fallback GitHub Personal Access Token — for public multi-server hosting, use a **public-only** token with no private repository scope)*
- `GH_APP_SLUG` *(optional: enables the **Connect GitHub (Instant)** button in `/setup` for 1–3s push webhooks)*
- `GH_APP_WEBHOOK_SECRET` *(optional: HMAC-SHA256 secret for `POST /github/webhook`)*
- `GH_APP_ID` & `GH_APP_PRIVATE_KEY` *(optional: auto-detects and adds the installed GitHub account during `/github/callback`)*

---

## Local Development

1. Copy [.env.example](.env.example) to `.dev.vars` (for `wrangler dev`) and `.env` (for `npm run register-commands`), then fill in your Discord credentials and `ENCRYPTION_KEY`.
2. Run:
   ```bash
   npm install
   npm run db:migrate:local
   npm run dev
   ```
   On Windows, you can also run `start.bat`.
3. Register slash commands and sync the bot avatar:
   ```bash
   npm run register-commands
   ```

---

## Slash Commands

### Admin Commands
- `/setup` — Open the interactive setup UI (channel picker, poll interval, GitHub PAT creation/configuration, GitHub App instant webhook installation, add account, refresh, and create rule) or pass arguments directly.
- `/channel set | test` — Set default notification channel (auto-creates webhook) or send a test embed.
- `/account add | remove` — Add or remove tracked GitHub accounts.
- `/rule create | edit | toggle | delete | test` — Launch the interactive tabbed Rule Builder/Editor (when run without arguments) or pass CLI flags directly (including `account_scope` to choose between tracking the user's repos including others' edits, or only the user's own edits across any repo).
- `/snooze rule | repo | user | cancel | clear` — Temporarily snooze notifications for a specific rule, or for a repository or GitHub user across the whole server, choosing either to **queue** updates and deliver them when the snooze ends or **ignore** updates during the snooze window.
- `/config poll-interval` — Set per-server polling interval (120–3600s).
- `/config admin-role` — *(Administrator only)* Set or clear a custom Bot Admin role.
- `/config github-token` — *(Administrator only)* Store an encrypted server-specific GitHub PAT via modal.
- `/config branch` — *(Administrator only)* Switch this server between `release` and any currently deployed beta branch.
- `/poll` — Manually trigger an immediate GitHub poll cycle.

### Everyone Commands
- `/settings` — View current server configuration (tokens and webhook URLs are hidden).
- `/rule list` — View all configured rules.
- `/snooze list` — View active snoozes and queued update counts.
- `/account list` — View all tracked GitHub accounts.
- `/history notifications` — Paginated history of past GitHub notifications sent.
- `/history changes` — Paginated audit log of admin configuration changes.
- `/status` — View bot version, runtime, last poll cycle, and GitHub API rate limit.
- `/about` — View the full bot profile, live global stats, banner, and GitHub/invite link buttons.
- `/help [topic]` — View commands, event types, visible repositories, templates, preset colors, and permissions.
- `/changelog [version]` — View recent updates or a specific version from `CHANGELOG.md`.
- `/feedback` — Open the repository's GitHub Issues page to submit bug reports or feature requests.
- `/report issue` — Open the GitHub Issues page to report a bug.
- `/credit` — View the creator's GitHub profile, repository link, and license.

---

## Public Website Stats API (`GET /stats` / `GET /api/stats`)

The Worker exposes an anonymous, CORS-enabled (`Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=60`) JSON endpoint at both `/stats` and `/api/stats` so you can display live bot metrics on your website:

```json
{
  "status": "ok",
  "version": "1.0.11",
  "servers": 14,
  "messagesLast24h": 42,
  "updating": false,
  "updatingToVersion": null,
  "configuredServers": 12,
  "trackedAccounts": 18,
  "trackedRepos": 35,
  "activeRules": 24,
  "notificationsSent": 1250,
  "notificationsLast24h": 42,
  "updatedAt": "2026-12-19T08:00:00.000Z"
}
```

- `servers` — Total Discord servers using the bot (maximum of Discord's cached `approximate_guild_count` and `configuredServers` in D1, cached for 5 minutes).
- `messagesLast24h` (and `notificationsLast24h`) — Number of notifications posted in the past 24 hours.
- `notificationsSent` — Total all-time notifications posted.
- `updating` / `updatingToVersion` — `true` and the target release version while a `release` CI build & deploy is running (`Cache-Control: no-store`, auto-expires after 15 minutes).

### Website Embed Example

```html
<div>
  <span id="bot-servers">—</span> servers •
  <span id="bot-messages-24h">—</span> messages (24h)
</div>
<script>
  fetch('https://github-notification-bot.<your-subdomain>.workers.dev/api/stats')
    .then((res) => res.json())
    .then((data) => {
      document.getElementById('bot-servers').textContent = data.servers.toLocaleString();
      document.getElementById('bot-messages-24h').textContent = data.messagesLast24h.toLocaleString();
    })
    .catch(console.error);
</script>
```

---

## License & Security

- **License**: Licensed under the **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** license — see [LICENSE](LICENSE). You are free to copy and use this project with proper attribution, provided it is not used for any commercial or monetary gain.
- **Security Policy**: See [SECURITY.md](SECURITY.md) for vulnerability reporting, encryption at rest, RBAC, and deployment security details.
