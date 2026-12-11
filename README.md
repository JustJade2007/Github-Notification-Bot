# GitHub Notification Bot

A 100% free, serverless Discord bot (`v0.2.20`) running on **Cloudflare Workers + Cloudflare D1 (SQLite)** with **Discord HTTP Interactions** and a **2-minute Cron Trigger**, deployed automatically via GitHub Actions.

## Features

- **Serverless & Free**: Runs on Cloudflare Workers' free tier with Cloudflare D1 for persistent state and a `*/2 * * * *` Cron Trigger for polling.
- **Multi-Account Tracking**: Track multiple GitHub users or organizations per Discord server.
- **Flexible Rule Engine**:
  - Target all repositories (`all`), an allowlist (`include`), or an exclusion list (`exclude`) with wildcard support.
  - Filter by event type: `commits`, `releases`, `prs` (`pr_created`, `pr_comment`, `pr_merged`), `issues` (`issue_created`, `issue_deleted`, `issue_modified`, `issue_comment`), `repos` (`repo_created`, `repo_deleted`), `branches_tags`, `stars_forks`, `workflows`.
  - Branch glob filtering (`main,release/*`) and pre-release toggles.
  - Custom role pings with customizable per-rule ping cooldown (`ping_cooldown`, default 30 minutes), message templates (`{repo}`, `{account}`, `{event}`, `{branch}`, `{author}`, `{tag}`, `{roles}`, `{url}`), embed colors, and per-rule channel overrides.
- **Auto-Managed Webhooks & Custom Bot Icon**: Automatically creates and manages Discord webhooks when a channel (or channel ID) is configured, and syncs [assets/bot-icon.png](assets/bot-icon.png) to the bot's avatar and webhooks.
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
2. By default, deployments only run on pushes to `release`. To deploy from another existing branch:
   - Open **Actions → CI & Deploy (Cloudflare Workers) → Run workflow**, pick any existing branch from the **Use workflow from** dropdown, and check **Allow deploying from a non-release branch** (`allow_beta_deploy`).
   - This deploys that branch to the `beta` GitHub environment and sets the `ACTIVE_DEPLOY_BRANCH` repository variable (when `GH_PAT` has **Variables: Read and write** permission) so subsequent pushes to that branch also deploy.
   - As soon as that beta branch is merged into `release` (via PR or push to `release`), `ACTIVE_DEPLOY_BRANCH` automatically resets back to `release` (or you can reset it manually via **Run workflow → `reset_to_release`**).

### Required GitHub Repository Secrets
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_CUSTOM_DOMAIN` *(optional: binds a private custom domain at deploy time without committing it to `wrangler.toml`)*
- `DISCORD_TOKEN` *(or `DISCORD_BOT_TOKEN`)*
- `DISCORD_CLIENT_ID` *(or `DISCORD_APPLICATION_ID`)*
- `DISCORD_PUBLIC_KEY`
- `ENCRYPTION_KEY` *(recommended: 64-char hex key via `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
- `GH_PAT` *(optional host-level fallback GitHub Personal Access Token)*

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
- `/setup` — Open the interactive setup UI (channel picker, poll interval, add account, create rule) or pass arguments directly.
- `/channel set | test` — Set default notification channel (auto-creates webhook) or send a test embed.
- `/account add | remove` — Add or remove tracked GitHub accounts.
- `/rule create | edit | toggle | delete | test` — Launch the interactive tabbed Rule Builder/Editor (when run without arguments) or pass CLI flags directly.
- `/config poll-interval` — Set per-server polling interval (120–3600s).
- `/config admin-role` — *(Administrator only)* Set or clear a custom Bot Admin role.
- `/config github-token` — *(Administrator only)* Store an encrypted server-specific GitHub PAT via modal.
- `/poll` — Manually trigger an immediate GitHub poll cycle.

### Everyone Commands
- `/settings` — View current server configuration (tokens and webhook URLs are hidden).
- `/rule list` — View all configured rules.
- `/account list` — View all tracked GitHub accounts.
- `/history notifications` — Paginated history of past GitHub notifications sent.
- `/history changes` — Paginated audit log of admin configuration changes.
- `/status` — View bot version, runtime, last poll cycle, and GitHub API rate limit.
- `/help [topic]` — View commands, event types, visible repositories, templates, preset colors, and permissions.
- `/changelog [version]` — View recent updates or a specific version from `CHANGELOG.md`.
- `/feedback` — Open the repository's GitHub Issues page to submit bug reports or feature requests.
- `/credit` — View the creator's GitHub profile, repository link, and license.

---

## License

Licensed under the **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** license — see [LICENSE](LICENSE). You are free to copy and use this project with proper attribution, provided it is not used for any commercial or monetary gain.
