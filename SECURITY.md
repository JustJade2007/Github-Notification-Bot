# Security Policy

## Supported Versions

| Version / Channel | Supported | Notes |
| --- | --- | --- |
| `1.0.x` (`release` branch) | Yes | Primary production Cloudflare Worker (`github-notification-bot`) |
| Beta branch Workers (`github-notification-bot-b-*`) | Preview only | Ephemeral per-branch previews; automatically deleted and reverted to `release` on merge/close/delete |
| `< 0.2.0` | No | Legacy Node.js/Docker architecture removed |

## Reporting a Vulnerability

If you discover a security vulnerability in this repository, please **do not** post sensitive details in public issues or pull requests. Instead, open a private security advisory at:

- `https://github.com/JustJade2007/Github-Notification-Bot/security/advisories/new`

Include steps to reproduce, affected files/commands, and potential impact so it can be investigated and patched promptly.

---

## Security Architecture & Controls

### 1. Request Verification & Safe Diagnostics
- **Ed25519 Signature Verification & Replay Protection** (`src/discord/verify.ts`, `src/worker.ts`): Every incoming Discord HTTP Interaction (`POST`) is verified via Web Crypto (`Ed25519` / `NODE-ED25519`) against `DISCORD_PUBLIC_KEY` using `X-Signature-Ed25519` and `X-Signature-Timestamp`, enforcing 5-minute timestamp freshness to prevent replay attacks. Missing, malformed, stale, or invalid signatures are rejected with `401`.
- **GitHub Webhook HMAC-SHA256 & Signed Install State** (`src/github/webhook.ts`, `src/worker.ts`): Incoming `POST /github/webhook` requests are verified with Web Crypto HMAC-SHA256 (`X-Hub-Signature-256`) using constant-time comparison against `GITHUB_APP_WEBHOOK_SECRET`. The `/github/callback` install flow uses HMAC-signed, 15-minute expiring `state` tokens bound to `guild_id` and `user_id`.
- **Non-Sensitive Health, Stats & Profile Sync** (`GET /`, `GET /health`, `GET /stats`, `GET /api/stats` in `src/worker.ts`, and `syncDiscordProfileIfNeeded` in `src/discord/profile.ts`): `/health` exposes only boolean configuration readiness flags (`publicKeyConfigured`, `tokenConfigured`, `clientIdConfigured`), Ed25519 runtime diagnostics, version, and branch name; `/stats` and `/api/stats` (CORS-enabled for public website embedding) and the automated Discord Application profile sync (which runs only on the `release` branch) expose only anonymous aggregate counts (active servers, DM user count, tracked accounts, tracked repos, active rules, all-time notifications sent, 24-hour message count, anonymous `updating` / `updatingToVersion` deploy-status flags, and `betaAvailable` / `betaBranch` / `betaVersion` branch availability) with no guild IDs, user IDs, usernames, repository names, or secrets.

### 2. Encryption at Rest & Secret Redaction
- **AES-256-GCM Encryption** (`src/utils/crypto.ts`, `src/env.ts`): Server-specific GitHub Personal Access Tokens (`guild_configs.github_token_enc`), Developer Mode personal GitHub PATs (`dev_profiles.github_token_enc`), and Discord webhook tokens (`guild_configs.default_webhook_token_enc`, `notification_rules.webhook_token_enc`) are encrypted in Cloudflare D1 using **Web Crypto AES-256-GCM** with a fresh 12-byte random IV per secret, keyed by `ENCRYPTION_KEY`.
- **Private Secret Collection**: `/config github-token` (`src/commands/config.ts`) and `/setup` (`ui:setup:set_pat` / `ui:setup:clear_pat` / `ui:setup:pat_modal` in `src/commands/ui.ts`, restricted to Discord Administrators in servers or the workspace owner in DMs) collect GitHub PATs inside a private Discord Modal and store only the AES-256-GCM encrypted ciphertext. Personal DM workspaces never fall back to the host `GITHUB_TOKEN` and require the user's own encrypted PAT.
- **Automatic Redaction** (`src/utils/redact.ts`): `redactSecrets()` strips Discord webhook URLs, GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), and Discord bot tokens from application logs, `last_poll_status`, notification history summaries, and audit log entries.
- **No Secret Exposure**: Read-only commands (`/settings`, `/rule list`, `/history notifications`, `/history changes`, `/status`) never display webhook URLs, webhook tokens, or GitHub PATs.

### 3. Role-Based Access Control (RBAC) & Interactive UI Security
- **Three-Tier Permissions** (`src/discord/permissions.ts`):
  - **Everyone**: Read-only commands (`/settings`, `/rule list`, `/snooze list`, `/account list`, `/history`, `/status`, `/about`, Refresh buttons, `/help`, `/changelog`, `/feedback`, `/credit`).
  - **Bot Developers** (`dev_role_id` or Bot Admin in servers; any user in DMs): `/dev setup`, `/dev dashboard`, `/dev todo`, `/dev reminder`, `/dev settings`, and developer-scoped `/poll`. Cannot create/edit server rules or configure other users to be pinged.
  - **Bot Admins** (Discord `Administrator`, `Manage Server`, or configured `admin_role_id`): `/setup`, `/channel`, `/account add|remove`, `/rule create|edit|toggle|delete|test`, `/snooze rule|repo|user|cancel|clear`, `/config poll-interval`, `/poll`, admin interactive UI components/modals, and managing extra developer pings.
  - **Strict Administrators** (Discord `Administrator` permission only): `/config admin-role`, `/config dev-role`, `/config github-token`, and `/config branch`.
- **Session-Bound Interactive UI** (`src/commands/ui.ts`): Interactive `/rule create` and `/rule edit` sessions (`ui_session:<sid>` in `bot_meta`) are bound to both `guildId` and `userId` with a 30-minute expiration TTL and verified against Bot Admin permissions on every component or modal interaction.

### 4. SQL Safety, Mention Controls & Privacy
- **Parameterized D1 Queries** (`src/db/database.ts`): All Cloudflare D1 queries use prepared statements with `.bind(...)` parameters to prevent SQL injection.
- **Controlled Mentions & Webhook Safety** (`src/discord/api.ts`, `src/discord/embeds.ts`):
  - `sendWebhookNotification()` restricts `allowed_mentions` strictly to configured `roleIds` and `userIds` (never `@everyone` or `@here`) and enforces per-rule `ping_cooldown_minutes` (default `30` minutes) to prevent mention spam.
  - `sanitizeWebhookName()` strips Discord-restricted substrings (`discord`, `clyde`, `everyone`, `here`) and enforces length limits.
  - Custom rule banner URLs (`image_url`) are validated to require `https://`.
- **Private Repository Privacy** (`src/discord/embeds.ts`): `buildGitHubPreviewUrl()` suppresses GitHub OpenGraph social preview URLs when `update.isPrivate` is `true` and omits previews for deleted repositories/issues.

### 5. Multi-Branch Worker Routing & CI/CD Isolation
- **Safe Branch Routing** (`src/worker.ts`):
  - Forwarded interactions include `X-Routed-Branch` to prevent routing loops.
  - `/config branch` is always handled directly on the `release` entry Worker so a faulty beta branch cannot lock out server Administrators.
  - If a target branch Worker is missing or returns an error, the entry Worker logs a warning and falls back to `release`.
- **CI/CD Secret & Branch Controls** (`.github/workflows/ci-deploy.yml`):
  - Pull request workflows run only the `ci` job (`typecheck`, `lint`, `test`, `build`) without exposing deployment secrets or deploying Workers.
  - Non-`release` branch Workers (`github-notification-bot-b-<slug>`) run without cron triggers to avoid duplicate polling and are automatically deleted (with affected servers reverted to `release`) when merged, closed, or deleted.
  - Ephemeral GitHub Actions `GITHUB_TOKEN` is never synced as the Worker's `GITHUB_TOKEN` secret; only an explicit `GH_PAT` secret is synced when configured.
  - Custom domains are injected at deploy time via `CLOUDFLARE_CUSTOM_DOMAIN` rather than committed to `wrangler.toml`.

---

## Operator & Deployment Requirements

- Always configure a strong 64-character hex `ENCRYPTION_KEY` in Cloudflare Worker secrets / GitHub Actions secrets (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
- Use a fine-grained, least-privilege `GH_PAT` (read-only repo/events access for polling, or **Variables: Read and write** only if needed for workflow automation).
- **Multi-Tenant Isolation & Quotas**: `/poll` is strictly scoped to the invoking server's tracked accounts with a 3-minute per-guild cooldown, and per-guild quotas (`MAX_ACCOUNTS_PER_GUILD` / `MAX_RULES_PER_GUILD`) prevent one server from starving shared Cloudflare Workers Free resources.
- **Public-Only Shared Host Token**: If you configure a host-level `GH_PAT` / `GITHUB_TOKEN` for public multi-server hosting, use a fine-grained **public-only** token with zero private repository access so servers without their own PAT can never read host-owned private repositories.
- **Admin Error & Setup DM Alerts**: `notifyGuildAdminOfError()` and `notifyGuildAdminOfMissingSetup()` (`src/discord/errorNotifier.ts`) run `redactSecrets()` on all error context and messages before DMing the last interacting Bot Admin (or inviting admin / server owner) and enforce per-server/context cooldowns (30 minutes for errors, 6 hours for setup alerts).
- **Welcome DM Lookup**: `sendWelcomeDmIfNeeded()` (`src/discord/welcome.ts`) only reads the `BOT_ADD` (`action_type=28`) audit log entry or `owner_id` once per server to send setup instructions and never logs or persists user DM contents.
- Never commit `.env`, `.dev.vars`, `.wrangler/`, `.keys/`, `*.key`, or `*.sqlite` files (all excluded in `.gitignore`).
