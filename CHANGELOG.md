# Changelog

All notable changes to this project will be documented in this file.

## [1.0.16] - 2026-12-24

### Added
- **Rule, Repository & User Notification Snoozing** (`migrations/0014_snoozes.sql`, `src/rules/snooze.ts`, `src/commands/snooze.ts`, `src/discord/dispatch.ts`, `src/github/poller.ts`):
  - Added `/snooze rule`, `/snooze repo`, and `/snooze user` for Bot Admins to snooze notifications for a specific rule or across the whole server for a repository (supports `owner/repo`, short name, or `*` wildcards) or GitHub user/organization for any duration (`15m`, `1h`, `2h30m`, `1d`, `7d`, etc., 1 minute to 30 days).
  - Supports two snooze modes: **Queue & deliver at end** (`queue`, holds matching updates in D1 and delivers them merged once the snooze expires) and **Ignore during snooze** (`ignore`, drops matching updates during the snooze window).
  - Added `/snooze list` (available to all users), `/snooze cancel`, and `/snooze clear` (with optional `discard_queued` flag to either release queued updates immediately or discard them).
  - Updated `/rule list`, `/settings`, and `/help` to surface active snoozes and `/snooze` usage.

## [1.0.26] - 2026-12-24

### Fixed

- **Direct Commit Polling Starvation Across Multi-Account Servers** (`src/github/poller.ts`, `tests/poller.test.ts`):
  - Cap per-account repo polling when multiple due accounts are waiting so a single `repo_mode: "all"` / `"exclude"` account cannot exhaust the entire per-run Cloudflare Worker subrequest budget.
  - When an account's direct-commit polling is deferred due to low subrequests (with 0 notifications sent), `last_polled_at` is no longer advanced so the deferred account stays at the front of the round-robin queue on the next 2-minute cron tick.
- **Server Count Analytics Dropping on Removal** (`src/discord/profile.ts`, `src/worker.ts`, `src/commands/info.ts`, `scripts/presence.mjs`):
  - Replaced `Math.max(discordGuildCount, stats.configuredServers)` with `resolveActiveServerCount()` so `/stats`, `/api/stats`, `/about`, and Discord Application profile sync use Discord's live `approximate_guild_count` and only fall back to `configuredServers` when Discord's API is unavailable.
  - Updated `scripts/presence.mjs` to track live Gateway `GUILD_DELETE` events and prefer `discordGuilds` / `data.servers`.

## [1.0.25] - 2026-12-24

### Added

- **Automated Repo Maintainer Notifications & First-Time `/dev setup` Walkthrough** (`migrations/0013_dev_maintainer_automation.sql`, `src/github/devClient.ts`, `src/github/devPoller.ts`, `src/commands/dev.ts`, `src/commands/devUi.ts`):
  - **All-OFF Default + Guided First-Time Walkthrough**: New Developer Mode profiles start with all 9 automated notification categories and auto due-date alerts **OFF** by default, launching a 3-step `/dev setup` walkthrough (1. GitHub PAT, Timezone & Channel; 2. 9-Category Maintainer Alert Picker with `Enable All Recommended` / `Turn All Off`; 3. Due-Date Lead Times, Auto-Remind Targets & Daily Digest Hour).
  - **PR Lifecycle Alerts** (`pr_lifecycle`): Automatic alerts for PRs ready to merge (`APPROVED` + passing CI + mergeable), merge conflicts (`CONFLICTING`), and changes requested — powered by a 30-minute background GraphQL refresh (0 extra REST calls).
  - **Extended Repo & Community Events** (`owned_repo_changes` & `repo_community`): Round-robin ETag-cached polling for PR code reviews, inline review comments, commit comments, releases, forks, and branch/tag creations/deletions (excluding your own actions).
  - **Secret Scanning Alerts** (`security_alerts`): Polls GitHub Secret Scanning open alerts alongside Dependabot alerts (graceful `403`/`404` skip).
  - **Stale & Overdue Hygiene** (`stale_hygiene`): Weekly deduplicated nudges for PRs awaiting your review >= 48 hours and stale open PRs >= 7 days.
  - **Daily Maintainer Digest** (`daily_digest`): Once-daily morning briefing in your configured timezone summarizing ready PRs, conflicts, pending reviews, in-progress issues, and due/overdue todos (skipped when 0 actionable items).
  - **Silent First-Run Baseline**: Scheduled first poll quietly records baseline state/ETags so activating Developer Mode never floods you with historical alerts.

## [1.0.24] - 2026-12-23

### Added

- **Interactive Dropdowns & Suggested Options for Add Todo Item** (`src/commands/devUi.ts`, `tests/developer-mode.test.ts`):
  - Replaced the direct 4-text-box **Add Todo** modal with an interactive ephemeral **Add Todo Picker** featuring dropdowns for Priority (`Low`, `Normal`, `High`, `Urgent`), Due Date presets (`No due date`, `+3h`, `Tomorrow 9am`, `+2d`, `+3d`, `+7d`, `+14d`, `Custom`), Suggested GitHub Issues/PRs (sorted with the list's repository first, plus `Custom link / commit SHA`), and Bot Milestones, plus a 1-click `AutoClose: ON/OFF` toggle and `Manual Form...` fallback.
  - Clicking **Enter Title & Create** opens a compact modal asking only for the Task Title (plus any selected custom Due Date or GitHub Link).

## [1.0.23] - 2026-12-23

### Added

- **Beta Build Updating Notice** (`.github/workflows/ci-deploy.yml`, `src/db/database.ts`, `src/worker.ts`):
  - Scoped `deploy_updating_version:<branch>` and `deploy_updating_since:<branch>` in D1 for non-`release` branch builds.
  - Commands invoked on a `BETA` Worker while `BETA` is building/deploying return an ephemeral updating notice (with target version and `/config branch release` hint), without altering `/stats` or the bot's Discord presence status.

## [1.0.22] - 2026-12-23

### Added

- **Richer Developer Dashboard** (`src/github/devClient.ts`, `src/commands/devUi.ts`, `src/db/types.ts`):
  - Added `authoredPrs` (active PRs opened by you), `activeIssues` (open issues involving you, flagging `in progress`/`wip` labels), CI check-rollup badges (`✅`/`❌`/`⏳`), review decision status, comment counts, and repo language + last-pushed timestamps to the single GraphQL dashboard query.
  - Added live summary fields (`Pending Tasks`, `Active PRs`, `Issues & Reminders`) plus Active PR and In-Progress Issue previews to the Dashboard overview tab, and new `Active / Authored PRs` and `In-Progress Issues` filters on the `PRs & Issues` tab.

## [1.0.21] - 2026-12-23

### Added

- **Visible Repository Dropdown for New Todo List** (`src/commands/devUi.ts`, `tests/developer-mode.test.ts`):
  - Clicking **New List** in `/dev todo` now opens a dropdown populated with **General (No repository)** and the developer's visible GitHub repositories (plus a 1-click Personal/Shared visibility toggle in servers and a `Type Repo Manually...` fallback), then prompts only for the list name.

## [1.0.20] - 2026-12-23

### Added

- **Click-and-Set Default Due-Date Alerts & 1-Click Quick Reminders** (`migrations/0012_dev_default_reminders.sql`, `src/commands/devUi.ts`, `src/github/devPoller.ts`, `src/github/devClient.ts`):
  - Added click-and-set multi-select dropdowns in `/dev reminder` for default due-date lead times (`At due time`, `15m`, `1h`, `24h`, `3d`, `7d`) and auto-remind targets (`Todos with due dates`, `Milestones with due dates`, `Assigned GitHub Issues & PRs`).
  - Replaced multi-field reminder modals on Todos and Dashboard Issues/PRs with a **1-Click Quick Reminder** preset picker (`+15m`, `+1h`, `+3h`, `Tomorrow 9am`, `1h/24h before due`, plus optional `Custom...`).
  - Extended `DeveloperPoller` to automatically fire deduplicated due-date alerts for todos, milestones, and assigned GitHub issues/PRs with milestone due dates.

## [1.0.19] - 2026-12-23

### Fixed

- **Add Todo Foreign-Key Validation** (`src/commands/devUi.ts`, `tests/developer-mode.test.ts`):
  - Validated `listId` and `ms:<id>` milestone references in `dev:modal:new_todo:` before inserting into D1, preventing `FOREIGN KEY constraint failed` errors when an uncreated milestone number (e.g. `ms:1` from the placeholder) is entered.

## [1.0.18] - 2026-12-23

### Fixed

- **Developer Mode Modal Label Length** (`src/commands/devUi.ts`, `tests/developer-mode.test.ts`):
  - Shortened text-input labels in the `Add Todo Item`, `Create Todo List`, and `Set Reminder for Todo` modals to stay within Discord's 45-character limit (moving format hints into `placeholder`), fixing the `"didn't respond in time"` error when clicking `Add Todo`.
  - Added automated modal schema validation across all 7 Developer Mode modals.

## [1.0.17] - 2026-12-23

### Fixed

- **GitHub GraphQL Dashboard Milestone Ordering** (`src/github/devClient.ts`):
  - Fixed `MilestoneOrderField` enum value from `DUE_ON` to `DUE_DATE` in `DASHBOARD_GRAPHQL_QUERY`.

## [1.0.16] - 2026-12-23

### Fixed

- **Developer Mode PAT Modal Timeout & Error Handling** (`src/commands/devUi.ts`, `tests/developer-mode.test.ts`):
  - Deferred `dev:modal:pat` immediately (`deferredEphemeral()`) and moved GitHub `/user` verification + PAT encryption into `executionCtx.waitUntil()`, preventing Discord's 3-second modal submission timeout.
  - Wrapped both `dev:modal:pat` and `dev:setup:import_dm_pat` in error handling so invalid/expired PATs return a clear error message instead of Discord's generic `"Something went wrong. Try again."`.

## [1.0.15] - 2026-12-23

### Fixed

- **Developer Mode Discord Component Validation** (`src/commands/devUi.ts`, `tests/developer-mode.test.ts`):
  - Removed the duplicate `dev:nav:dash:tasks` button in `/dev setup` (`buildDevSetupPanel`) that caused Discord to reject the interaction response.
  - Enforced Discord's 5-action-row limit across `buildDevTodoPanel` and `buildDevSettingsPanel` (Admin ping management view).

## [1.0.14] - 2026-12-23

### Added

- **Developer Mode (`BETA`)** (`migrations/0011_developer_mode.sql`, `src/db/devDatabase.ts`, `src/github/devClient.ts`, `src/github/devPoller.ts`, `src/commands/dev.ts`, `src/commands/devUi.ts`):
  - **Developer Dashboard (`/dev dashboard`)**: 4-tab interactive UI (`Pending Tasks`, `PRs & Issues` with type/repo filters, `Repos`, `Milestones`) powered by a single D1-cached (10-minute TTL) GitHub GraphQL query plus a manual Refresh button.
  - **Todo Lists & Hybrid Milestones (`/dev todo`)**: Personal and Server-Shared todo lists (repository-scoped or General), 6 built-in stages (`Backlog`, `Todo`, `In Progress`, `In Review`, `Blocked`, `Completed`), GitHub commit/PR/issue/milestone linking with optional auto-complete on PR/issue close, and combined GitHub + bot-local milestone progress tracking.
  - **Reminders & Due Dates (`/dev reminder`)**: Standalone or todo/milestone-linked reminders supporting timezone-aware absolute timestamps, relative presets (`+2h`, `24h before due`), `once`/`daily`/`weekly` recurrence, and interactive `Snooze` / `Dismiss` buttons.
  - **Personal Account Notifications**: ETag-cached polling for owned repo changes by others (excluding self), issue/PR updates by others, review requests & `@mentions`, failed CI workflows, and Dependabot security alerts (gracefully skipped if PAT lacks scope).
  - **DM Startup & Server Developer Role Controls**: Added **Enable Developer Mode** to the DM `/setup` startup panel, `/config dev-role` for Server Admins, Discord channel-chat permission verification (`VIEW_CHANNEL` + `SEND_MESSAGES`) before saving server channels, automatic self-pings with DM fallback, and Admin-only management of extra developer pings.

## [1.0.13] - 2026-12-23

### Fixed

- **Stop Error DM Spam After Bot Removal** (`src/discord/api.ts`, `src/discord/errorNotifier.ts`, `src/discord/dispatch.ts`, `src/github/poller.ts`, `src/db/database.ts`):
  - Added `isBotInGuild()` (`GET /guilds/{id}`) verification when channel/webhook delivery or admin error notification fails for a server.
  - When Discord confirms the bot is no longer in the server (`403`/`404`), the bot automatically disables all rules for that server, clears its queued `pending_notifications`, and suppresses repeated error DMs (while leaving rules untouched on transient Discord `5xx` errors).

## [1.0.12] - 2026-12-23

### Added

- **Developer Mode Slash Command Registration** (`src/commands/definitions.ts`, `src/commands/dev.ts`, `src/commands/config.ts`, `src/commands/registry.ts`):
  - Registered `/dev` (`setup`, `dashboard`, `todo`, `reminder`, `settings`) and `/config dev-role` globally so users on the `BETA` branch can invoke Developer Mode commands immediately, while `release` directs users to `/config branch BETA`.

## [1.0.11] - 2026-12-23

### Added

- **Beta Availability in Presence Activity Loop** (`src/worker.ts`, `scripts/presence.mjs`, `.github/workflows/ci-deploy.yml`):
  - Exposed `betaAvailable`, `betaBranch`, and `betaVersion` on `GET /stats` and `GET /api/stats` (reading `deployed_branches` + `deployed_branch_version:<branch>` in `bot_meta`, with `/health` fallback).
  - Updated CI branch registration/cleanup to store and remove `deployed_branch_version:<branch>` in `bot_meta`.
  - Added a rotating custom activity in `scripts/presence.mjs` (`Beta v<version> available • /config branch <branch>`) whenever a beta branch is actively deployed.

## [1.0.10] - 2026-12-23

### Added

- **Per-Rule Discord User Pings & Mixed User/Role Mentions** (`migrations/0010_rule_user_pings.sql`, `src/discord/embeds.ts`, `src/discord/api.ts`, `src/commands/rule.ts`, `src/commands/ui.ts`):
  - Added `user_ids` support to `notification_rules`, enabling server rules to ping specific Discord users (via `/rule create` / `/rule edit` `user` picker or `extra_users` supporting `@mentions`, user IDs, or typed usernames like `JustJade07` via Discord Guild Member Search), multiple users, roles, or any mix of users and roles.
  - Replaced the Role-only select in the interactive Rule Builder (`Style` tab) with a `MENTIONABLE_SELECT` (`ui:rule:<sid>:pings`) supporting both users and roles.
  - Added `{users}` and `{pings}` message template placeholders and restricted webhook `allowed_mentions` strictly to the rule's configured `roleIds` and `userIds`.

## [1.0.9] - 2026-12-19

### Added

- **Personal DM Notification Rules (BETA)** (`src/discord/api.ts`, `src/discord/dispatch.ts`, `src/github/poller.ts`, `src/commands/*.ts`):
  - Adapted `/setup`, `/account`, `/rule`, `/config`, `/poll`, `/channel`, `/settings`, `/history`, `/status`, and `/help` to work directly inside Bot DMs (`dm:<userId>` scope), hiding server-only controls (channels, webhooks, role pings, admin roles) while preserving full filtering and embed customization.
  - Added Discord Bot DM delivery (`createDmChannel`, `sendDirectMessage`) with automatic rule pausing (`disableAllRulesForGuild`) when Discord returns `403` (DMs closed or bot blocked), plus `pending_notifications` retry support via `__dm__`.
  - Enforced personal GitHub PAT requirement (no fallback to host `GITHUB_TOKEN`) and a fixed **10-minute (600s)** polling interval for DM workspaces.
  - Excluded DM workspaces from server counts in `/stats` (`servers`, `configuredServers`), exposed `dmUsers`, and included DM notifications in `messagesLast24h` and `notificationsSent`.

### Fixed

- **Non-`release` Branch Deploy Workflow** (`.github/workflows/ci-deploy.yml`):
  - Updated `deploy` job `if:` condition to include `always() && needs.ci.result == 'success'` so `BETA` and feature branches still deploy when `mark-release-updating` is skipped.

## [1.0.8] - 2026-12-19

### Added

- **DM Branch Selection & Routing Support** (`src/discord/scope.ts`, `src/commands/definitions.ts`, `src/commands/config.ts`, `src/worker.ts`):
  - Enabled Discord Bot DM command contexts (`contexts: [0, 1]`) so users can run `/config branch` directly in DMs with the bot.
  - Added DM workspace scoping (`dm:<userId>`) and Worker interaction forwarding so DM users who opt into a beta branch (e.g. `/config branch BETA`) are routed to that branch Worker.
  - Excluded `dm:%` workspaces from `configuredServers` in `BotDatabase.getGlobalStats()` (exposed separately as `dmUsers`) and guarded `release` polling against DM workspaces.

### Fixed

- **Non-`release` Branch Deploy Workflow** (`.github/workflows/ci-deploy.yml`):
  - Updated `deploy` job `if:` condition to include `always() && needs.ci.result == 'success'` so `BETA` and feature branches still deploy when `mark-release-updating` is skipped.

## [1.0.7] - 2026-12-19

### Fixed

- **Graceful `404`/`409` Handling in Repo Commit & Branch Polling** (`src/github/client.ts`):
  - Treated HTTP `404` (missing branch or deleted/inaccessible repo) and `409` (empty repository) in `fetchRecentRepoCommits()` and `fetchRepoBranches()` as `[]` instead of throwing errors that triggered false-positive Admin Error Alert DMs.

## [1.0.6] - 2026-12-19

### Added

- **Full Maintenance Mode During Release Builds & Deploys** (`src/worker.ts`, `scripts/presence.mjs`, `.github/workflows/ci-deploy.yml`):
  - Gated the `ci` build/test job behind `mark-release-updating` (with a 20s wait after setting the D1 flag) so Discord presence switches to **Do Not Disturb** (`Maintenance • Updating to v<version>`) before building starts.
  - Intercepted all non-PING Discord interactions on `release` during maintenance with an ephemeral **Under Maintenance** embed asking users to try again in about **5 minutes**.

## [1.0.5] - 2026-12-19

### Added

- **Proactive Admin Setup Alert DMs** (`src/discord/errorNotifier.ts`, `src/github/poller.ts`, `src/discord/welcome.ts`):
  - Added `notifyGuildAdminOfMissingSetup()` (amber `Setup Alert` DM with a 6-hour per-guild/issue cooldown) to automatically alert the server admin when a tracked server is missing a notification channel, has no active notification rules, or hits the 60 req/hr unauthenticated GitHub rate limit without a PAT configured.
  - Added supplemental polling error DM alerts when a configured PAT hits an error, and updated the Welcome DM (`buildWelcomeDmPayload`) to highlight `/setup` → **Get GitHub PAT** / **Set GitHub PAT** and **Install GitHub App**.

## [1.0.4] - 2026-12-19

### Added

- **GitHub PAT & GitHub App Controls in `/setup`** (`src/commands/ui.ts`):
  - Added **Set / Update GitHub PAT**, **Clear PAT**, **Get GitHub PAT** (direct link to create a fine-grained PAT on GitHub), **Install GitHub App** (when `GITHUB_APP_SLUG` is configured), and **Refresh** buttons to the `/setup` interactive panel, along with live `GitHub Token (PAT)` and `GitHub App (Instant Updates)` status fields.
  - Added the `ui:setup:pat_modal` flow (restricted to Discord Administrators, encrypted at rest with AES-256-GCM) and preserved `panelOpts` across all `/setup` component and modal updates.

## [1.0.3] - 2026-12-19

### Added

- **Release Update Presence (`Do Not Disturb`)** (`src/db/database.ts`, `src/worker.ts`, `scripts/presence.mjs`, `.github/workflows/ci-deploy.yml`):
  - Marked `deploy_updating_version` and `deploy_updating_since` in D1 `bot_meta` during `release` CI builds and deployments (with automatic cleanup on deploy completion, CI failure, and a 15-minute safety TTL).
  - Exposed `updating` and `updatingToVersion` on `GET /stats` and `GET /api/stats` (with `Cache-Control: no-store` while updating).
  - Updated `scripts/presence.mjs` (15s default stats refresh) to switch the bot's Discord Gateway status to `dnd` (Do Not Disturb) with custom activity `Updating to v<version>` while a release update is in progress.

## [1.0.2] - 2026-12-19

### Fixed

- **GitHub Events API `403` Handling & Authenticated Fallback** (`src/github/client.ts`):
  - Preserved the configured GitHub token when `/users/{login}/events` returns a non-rate-limit `403` (e.g. fine-grained PAT scope restrictions) and falls back to `/users/{login}/events/public`, preventing unnecessary drops to Cloudflare Workers' shared 60 req/hr unauthenticated IP quota.
  - Skipped redundant unauthenticated retries when `403`/`429` is already a rate-limit response, and included the GitHub API error reason and UTC reset time (`x-ratelimit-reset`) in `fetchAccountEvents()` error alerts.

## [1.0.1] - 2026-12-19

### Added

- **Public Website Stats API (`GET /stats` and `GET /api/stats`)** (`src/worker.ts`, `src/db/database.ts`, `src/discord/profile.ts`):
  - Added `servers` (maximum of cached Discord `approximate_guild_count` and `configuredServers`), `messagesLast24h` / `notificationsLast24h` (rolling 24-hour count from `notification_history`), and `updatedAt` to the stats JSON response.
  - Added `Access-Control-Allow-Origin: *`, `OPTIONS` preflight (`204`), and `Cache-Control: public, max-age=60` headers for direct browser embedding on external websites.
  - Added 5-minute D1 caching (`getCachedDiscordGuildCount`) for Discord's `/applications/@me` guild count and `migrations/0009_notification_history_sent_at_idx.sql` (`idx_history_sent_at`) for fast 24-hour queries.
  - Added **Messages (24h)** to `/about` (`src/commands/info.ts`).

## [1.0.0] - 2026-12-19

Major milestone release summarizing all features, reliability improvements, and security hardening since `v0.2.28`.

### Summary of Changes Since `0.2.28`

- **GitHub App & Instant Push Webhooks**:
  - Added `POST /github/webhook` (Web Crypto HMAC-SHA256 verified) and `GET /github/callback` (HMAC-signed 15-minute `state` tokens), plus D1 `github_app_installations` mapping (`migrations/0008_github_app_installations.sql`).
  - Added the **Connect GitHub (Instant)** flow in `/setup` and cross-source `seen_items` deduplication between instant webhooks and polling.
- **Multi-Tenant Safety & Cloudflare Free-Tier Optimizations**:
  - Scoped `/poll` to the invoking server with a 3-minute per-guild cooldown and enforced per-server quotas (`MAX_ACCOUNTS_PER_GUILD`, `MAX_RULES_PER_GUILD`).
  - Added `SubrequestBudget` with `DISPATCH_RESERVE` (6), oldest-first round-robin account polling, and per-cycle GitHub GET deduplication (`beginCycle`/`endCycle`) so supplemental polls never starve rule matching or Discord dispatch.
  - Added cached Discord webhook delivery with automatic `404` self-healing, inline `429`/`5xx` retries, and D1 `pending_notifications` queue (`migrations/0007_pending_notifications.sql`).
- **Polling Reliability & Multi-Branch Scoping**:
  - Scoped automatic cron polling to each Worker's `DEPLOY_BRANCH` and enabled cron triggers on beta branch Workers.
  - Added `account_scope` (`repos` vs `activity`), direct repo events/releases/commits polling, branch-scoped commit deduplication (`commit:<repo>:<branch>:<sha>`), 1-hour stale event cutoffs, live `/rate_limit` checks in `/status`, and `github-actions[bot]` repo-owner attribution.
- **Discord Application Profile, Presence & Onboarding**:
  - Added `/about`, `/report issue`, `GET /stats`, automated Discord Application profile syncing (`src/discord/profile.ts`) with custom icon/banner/cover assets, and `scripts/presence.mjs` Gateway companion.
  - Added one-time Welcome DMs (`src/discord/welcome.ts`) and throttled, secret-redacted Admin Error DM alerts (`src/discord/errorNotifier.ts`).
- **Security, Legal & CI/CD**:
  - Enforced 5-minute Ed25519 replay protection, linear-time glob matching, strict `ENCRYPTION_KEY` in production, RBAC hardening on `/history changes`, `/help`, and `/status`, and CodeQL SSRF/timer fixes in `scripts/presence.mjs`.
  - Added `TERMS_OF_SERVICE.md` and `PRIVACY_POLICY.md` (and linked them in `src/discord/profile.ts`), upgraded GitHub Actions to Node 24 (`v5`), and added `.github/workflows/sync-beta.yml`.

## [0.2.41] - 2026-12-19

### Fixed

- **Subrequest Budget Reserve & Supplemental Poll Guards** (`src/github/poller.ts`):
  - Reserved `DISPATCH_RESERVE` (6) subrequests during `pollAccount()` so supplemental repo/release/workflow/issue/commit fetches stop gracefully before exhausting the cycle subrequest budget, ensuring rule matching, Discord webhook dispatch, and `last_polled_at` updates always complete.
  - Scoped `workflows` supplemental polling via `resolveTargetReposForEvents()` instead of unconditionally polling all 10 account repositories.

## [0.2.40] - 2026-12-19

### Security

- **Ed25519 Replay Protection & Error Redaction**: Enforced 5-minute timestamp freshness and strict key/signature byte lengths in `verifyDiscordRequest()` (`src/discord/verify.ts`), and returned generic error responses to Discord users while keeping full details server-side / in redacted Admin Error DMs (`src/worker.ts`).
- **Authorization & Info Disclosure Fixes** (`src/commands/info.ts`): Restricted `/history changes` and `/help topic:repos` (capped to 3 accounts) to Bot Admins, and prevented `/status` from exposing global account counts outside a server.
- **ReDoS & Crypto Hardening**: Replaced regex-based `wildcardMatch()` (`src/rules/matcher.ts`) with a linear-time glob matcher, and required `ENCRYPTION_KEY` in production (`release`) deployments (`src/env.ts`).
- **CI/CD Hardening** (`.github/workflows/ci-deploy.yml`, `.github/workflows/sync-beta.yml`): Added explicit `permissions: { contents: read }`, eliminated shell interpolation of branch names via `env: TARGET_BRANCH`, and upgraded `actions/checkout` and `actions/setup-node` to `v5` (Node 24).

### Fixed

- Added `normalizeBotToken()` (`src/discord/api.ts`, `src/discord/welcome.ts`, `src/discord/errorNotifier.ts`) to strip accidental whitespace or duplicate `Bot` prefixes from `DISCORD_TOKEN` and improved `401` diagnostic messages in `ensureChannelWebhook()`.

## [0.2.39] - 2026-12-19

### Changed

- Scoped `GitHubPoller.runPollCycle()` (`src/github/poller.ts`) to only poll servers whose `deploy_branch` matches the running Worker's `DEPLOY_BRANCH` (and kept `pruneSeenItems()`, `drainPendingNotifications()`, and global `bot_meta` status writes on `release`).
- Enabled the 2-minute cron trigger on non-`release` branch Workers in [`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) so servers switched to `BETA` via `/config branch` receive automatic scheduled updates from the `BETA` Worker without affecting `release` servers.

## [0.2.38] - 2026-12-19

### Fixed

- Removed the blanket poller skip for accounts with a GitHub App installation (`src/github/poller.ts`) so repositories not included in a partial GitHub App installation (or before webhooks are live on `release`) still receive reliable fallback polling, while cross-source `seen_items` deduplication prevents double-posting.
- Scoped webhook commit cross-source deduplication keys by branch (`commit:<repo>:<branch>:<sha>`) in `src/github/webhook.ts` so pushing the same commit SHA to both `BETA` and `release` does not suppress notifications for the second branch.

## [0.2.37] - 2026-12-19

### Added

- **Admin Error Tracking & DM Alerts** (`src/discord/errorNotifier.ts`, `src/worker.ts`, `src/discord/dispatch.ts`, `src/github/poller.ts`):
  - Tracks the most recent interacting Bot Admin per server (`last_admin_user_id:<guildId>`) and falls back to the inviting admin (`BOT_ADD` audit log) or server owner.
  - Sends a secret-redacted DM alert embed with error context and next steps when a command, rule notification dispatch, queued retry, or account poll fails, throttled by a 30-minute per-guild/context cooldown.

## [0.2.36] - 2026-12-19

### Added

- Added [`.github/workflows/sync-beta.yml`](.github/workflows/sync-beta.yml) to automatically merge pushes from `release` into `BETA` so the beta branch stays up to date.
- Added a one-time Welcome DM (`src/discord/welcome.ts`, `src/worker.ts`, `scripts/presence.mjs`) sent to the inviting admin (via `BOT_ADD` audit log lookup or guild owner fallback) with quick-start setup steps.
- Added a work-in-progress (WIP) P.S. footer notice on bot responses and webhook notifications when a server is running on a non-`release` beta branch.

### Fixed

- Fixed `/status` showing `60 / 60` even when a server or host GitHub PAT is configured by querying GitHub's free `/rate_limit` endpoint live with the server's active token (`src/github/client.ts`, `src/commands/info.ts`), and prevented uninitialized cycles from overwriting `github_rate_limit` in `bot_meta`.
- Fixed `/changelog` (`src/utils/changelog.ts`, `src/commands/info.ts`) to fetch `CHANGELOG.md` from the server's selected `/config branch` (e.g. `BETA`) before falling back to `release`.
- Fixed pushes to `BETA` (and other non-default branches) not sending commit notifications by increasing `DIRECT_COMMIT_MAX_AGE_MS` to 60 minutes, scoping commit deduplication keys by branch (`commit:<repo>:<branch>:<sha>`), not poisoning `PushEvent`s with stale direct-commit markers, and ensuring explicit `include` branches are always polled.

### Changed

- Updated `scripts/presence.mjs` to display the current bot version (`v0.2.36`) in its rotating Gateway activities.

## [0.2.35] - 2026-12-19

### Added

- **GitHub App Integration & Instant Push Webhooks (Phase 2)**:
  - Added D1 migration `migrations/0008_github_app_installations.sql` and `BotDatabase` installation helpers to link GitHub App `installation_id`s to Discord servers.
  - Added `src/github/webhook.ts` with Web Crypto HMAC-SHA256 `X-Hub-Signature-256` verification, signed 15-minute `state` tokens for `/github/callback`, optional RS256 JWT installation lookup (`GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`), webhook-to-`GitHubUpdate` parsing, and cross-source deduplication.
  - Added `POST /github/webhook` (returns `200 OK` immediately and dispatches in `executionCtx.waitUntil`) and `GET /github/callback` routes to `src/worker.ts`.
  - Added a **Connect GitHub (Instant)** button in `/setup` (`src/commands/ui.ts`, `src/commands/setup.ts`) when `GITHUB_APP_SLUG` is configured.
  - Extracted shared `dispatchRuleBatch()` into `src/discord/dispatch.ts` so both instant webhooks and the round-robin poller share cached webhook delivery, `404` self-healing, `429`/`5xx` retries, and the `pending_notifications` queue.
  - Updated `GitHubPoller` to skip routine polling for accounts already covered by an active GitHub App installation while keeping polling active for third-party public repos.

## [0.2.34] - 2026-12-19

### Added

- **Multi-Tenant Safety & Cloudflare Free-Tier Optimizations (Phase 1)**:
  - Scoped `/poll` (`src/commands/setup.ts`) strictly to the invoking server's tracked accounts with a 3-minute per-guild cooldown.
  - Added per-server quotas (`MAX_ACCOUNTS_PER_GUILD`, default `5`; `MAX_RULES_PER_GUILD`, default `10`) enforced in `/account add`, `/setup`, `/rule create`, and the interactive UI.
  - Added `SubrequestBudget` (`POLL_SUBREQUEST_BUDGET`, default `38`) and oldest-`last_polled_at` round-robin scheduling in `src/github/poller.ts` so cron cycles stop cleanly before hitting Cloudflare Workers Free's 50-subrequest limit.
  - Added per-cycle GitHub GET deduplication (`GitHubClient.beginCycle` / `endCycle`) so shared public targets (such as the seeded `JustJade2007/Github-Notification-Bot` rule) are fetched once per cycle across all servers.
  - Added `DiscordWebhookError`, inline retries for HTTP `429` (`Retry-After`) and `5xx` in `sendWebhookNotification()`, and D1 migration `migrations/0007_pending_notifications.sql` to queue and retry failed deliveries (up to 5 attempts with exponential backoff) during subsequent cron runs.

### Changed

- `dispatchRuleBatch()` now sends directly to cached webhook credentials and only calls `ensureChannelWebhook()` when missing or when Discord returns `404` (Unknown Webhook).
- Skipped redundant `repo_snapshot` and `issue_snapshot` `bot_meta` writes when snapshot content is unchanged, scheduled `pruneSeenItems()` once every 24 hours, and updated the default new-server poll interval from `120s` to `300s`.

## [0.2.33] - 2026-12-18

### Added

- Added [`src/discord/profile.ts`](src/discord/profile.ts) to centralize `BOT_VERSION` (`0.2.33`) and build the full Discord Application profile (dynamic `<= 400`-char About Me with live stats and clickable GitHub links, 5 category tags, Terms of Service & Privacy Policy URLs, and `install_params` for the built-in **Add App** button).
- Added [`assets/bot-banner.png`](assets/bot-banner.png) (5:2 Discord profile banner) and [`assets/app-cover.png`](assets/app-cover.png) (16:9 Discord App cover image) matching [`assets/bot-icon.png`](assets/bot-icon.png).
- Added throttled automatic Discord Application profile syncing (`syncDiscordProfileIfNeeded`) to the `release` Worker cron (`src/worker.ts`) and full asset/metadata syncing to `npm run register-commands` (`src/scripts/registerCommands.ts`).
- Added `/about` (`src/commands/info.ts`, `src/commands/definitions.ts`, `src/commands/registry.ts`) with live global stats, bot icon & banner, an interactive **Refresh** button, and two rows of link buttons (GitHub Repo, Add to Server, Changelog, Issues & Feedback, Creator Profile, Releases, License, and Security & Privacy).

## [0.2.32] - 2026-12-18

### Added

- Added an anonymous `GET /stats` endpoint (`BotDatabase.getGlobalStats()`) to the Cloudflare Worker reporting aggregate counts for configured servers, tracked GitHub accounts, tracked repositories, active rules, and notifications sent.
- Added [`scripts/presence.mjs`](scripts/presence.mjs), a zero-dependency Discord Gateway presence companion that keeps the bot online and rotates through live stat-dependent activities (servers, repos, accounts, active rules, notifications sent, and `/help`).

## [0.2.31] - 2026-12-13

### Changed

- When a GitHub Actions / workflow bot (`github-actions[bot]` or `github-actions`) performs an action such as publishing a release, notification embeds, thumbnails, contributor cards, and `{author}` templates now display the repository name and the repository owner's profile picture instead of the bot's name and avatar.

## [0.2.30] - 2026-12-13

### Added

- Added `account_scope` to notification rules (`repos`: track the user's repositories including edits/releases by collaborators and bots like `github-actions[bot]`; `activity`: track the user's own edits/activity across any repository), defaulting all existing and new rules to `repos`. Exposed via `/rule create`, `/rule edit`, `/rule list`, and the interactive Rule Builder UI.
- Added direct `/repos/{owner}/{repo}/events` and `/repos/{owner}/{repo}/releases` polling for `repos`-scoped rules, with cross-source tag deduplication (`release_tag:<repo>:<tag>`) so releases published by `github-actions[bot]` or collaborators are reliably detected without duplicates.
- Updated `fetchAccountRepos` to query `/user/repos?affiliation=owner` when an authenticated token is configured so private owned repositories are included in direct polling.

### Fixed

- Removed the non-monotonic numeric `lastEventId` filter that could skip newer `ReleaseEvent`, `IssuesEvent`, and `PullRequestEvent` items whose GitHub event IDs are smaller than earlier `PushEvent` / `CreateEvent` IDs.

## [0.2.29] - 2026-12-11

### Fixed

- Prevented old/stale GitHub Events API and workflow run notifications by enforcing a 1-hour max-age cutoff (`EVENT_UPDATE_MAX_AGE_MS`) and silently marking older events as seen.
- Added cross-source deduplication so delayed `PushEvent`s are skipped when their `headSha` was already recorded by direct commit polling.
- Filtered incoming GitHub Events API items against `account.lastEventId` (with monotonic `maxEventId` tracking) so previously processed or older event IDs are ignored.

## [0.2.28] - 2026-12-11

### Added

- Added a 1280×640px social preview banner (`assets/social-preview.png`) representing the Discord bot and embedded it in `README.md`.

## [0.2.27] - 2026-12-11

### Changed

- Updated `/status` to display the server's configured `Server Branch` from `guild_configs.deploy_branch` (alongside the running Worker branch if different).

## [0.2.26] - 2026-12-11

### Fixed

- Fixed a bash quoting syntax error in `.github/workflows/ci-deploy.yml` (`Clean up merged or deleted branches from D1 on release push`) by passing the D1 query results via `ROWS_JSON` into a single-quoted `node --input-type=module` heredoc and using `execFileSync` argument arrays instead of nested `execSync` shell strings.

### Changed

- Added the interactive `/rule edit` UI screenshot to `README.md` and organized example screenshots under `assets/examples/`.

## [0.2.25] - 2026-12-10

### Changed

- Expanded `SECURITY.md` with a comprehensive security policy covering supported versions, Ed25519 request verification, AES-256-GCM encryption at rest, secret redaction, RBAC, session-bound interactive UI controls, SQL/mention safety, and multi-branch Worker routing & CI/CD isolation.

## [0.2.24] - 2026-12-10

### Added

- Added an interactive **Refresh** button to the `/status` embed so users can update the poll cycle, status, and GitHub rate limit in place without re-running `/status`.

## [0.2.23] - 2026-12-10

### Changed

- Automatically syncs each server's default `Bot Release Updates` rule (when it still exists) to match the server's selected `/config branch`, and reverts its `branch_filter` back to `release` when the beta branch is merged, closed, or deleted.

## [0.2.22] - 2026-12-10

### Added

- **Per-Server Branch Selection & Dynamic Branch Worker Routing**:
  - Added `/config branch` (Administrator only) with live autocomplete so each Discord server can independently switch between `release` and any currently deployed beta branch.
  - Added D1 migration `migrations/0005_guild_branch.sql` (`guild_configs.deploy_branch` and `deployed_branches` table).
  - Updated `src/worker.ts` to route guild interactions to each server's selected branch Worker (while keeping `/config branch` handled safely on `release`) and automatically fall back to `release` if a branch is removed.
  - Updated `.github/workflows/ci-deploy.yml` to deploy non-`release` branches as dedicated branch Workers (`github-notification-bot-b-<branch>`), register them in D1, and automatically delete the branch Worker and revert servers to `release` when a branch is merged, closed, or deleted.

## [0.2.22] - 2026-12-10

### Added

- **Per-Server Branch Selection & Dynamic Branch Worker Routing**:
  - Added `/config branch` (Administrator only) with live autocomplete so each Discord server can independently switch between `release` and any currently deployed beta branch.
  - Added D1 migration `migrations/0005_guild_branch.sql` (`guild_configs.deploy_branch` and `deployed_branches` table).
  - Updated `src/worker.ts` to route guild interactions to each server's selected branch Worker (while keeping `/config branch` handled safely on `release`) and automatically fall back to `release` if a branch is removed.
  - Updated `.github/workflows/ci-deploy.yml` to deploy non-`release` branches as dedicated branch Workers (`github-notification-bot-b-<branch>`), register them in D1, and automatically delete the branch Worker and revert servers to `release` when a branch is merged, closed, or deleted.

## [0.2.21] - 2026-12-10

### Changed

- Updated the default `Bot Release Updates` rule created for brand-new servers to track `commits`, `pr_created`, and `pr_merged` on the `release` branch of `JustJade2007/Github-Notification-Bot`.

## [0.2.20] - 2026-12-10

### Changed

- Updated `.github/workflows/ci-deploy.yml` with a **Beta Branch Deployment Gate**:
  - Automatic deployments are restricted to the `release` branch (`production` environment) by default.
  - Admins can deploy any existing branch via **Actions → Run workflow** using GitHub's native branch selector with `allow_beta_deploy` checked (`beta` environment), which sets `ACTIVE_DEPLOY_BRANCH`.
  - Merging the active beta branch into `release` (or running `reset_to_release`) automatically resets `ACTIVE_DEPLOY_BRANCH` back to `release`.

## [0.2.20] - 2026-12-10

### Changed

- Updated `.github/workflows/ci-deploy.yml` with a **Beta Branch Deployment Gate**:
  - Automatic deployments are restricted to the `release` branch (`production` environment) by default.
  - Admins can deploy any existing branch via **Actions → Run workflow** using GitHub's native branch selector with `allow_beta_deploy` checked (`beta` environment), which sets `ACTIVE_DEPLOY_BRANCH`.
  - Merging the active beta branch into `release` (or running `reset_to_release`) automatically resets `ACTIVE_DEPLOY_BRANCH` back to `release`.

## [0.2.19] - 2026-12-10

### Added

- Per-rule **Role-Ping Cooldown** (`ping_cooldown`, default **30 minutes**, customizable `0–1440` minutes via `/rule create`, `/rule edit`, and the interactive Rule Builder UI, with D1 migration `migrations/0004_ping_cooldown.sql`).
- When multiple updates match the same rule within the cooldown window, notification embeds are still delivered without re-pinging the configured roles.

## [0.2.18] - 2026-12-10

### Added

- Added official **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** `LICENSE` file.
- Added `/credit` slash command (available to everyone) linking to `@JustJade2007`, the `JustJade2007/Github-Notification-Bot` repository, and the CC BY-NC 4.0 license.

## [0.2.18] - 2026-12-10

### Added

- Added official **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** `LICENSE` file.
- Added `/credit` slash command (available to everyone) linking to `@JustJade2007`, the `JustJade2007/Github-Notification-Bot` repository, and the CC BY-NC 4.0 license.

## [0.2.17] - 2026-12-10

### Added

- **Interactive Discord UI** for `/setup`, `/rule create`, and `/rule edit` when invoked with no arguments (or partial arguments):
  - `/setup` opens an interactive panel with a Discord Channel picker, Poll Interval selector, **Add GitHub Account** modal, and **Create a Rule →** shortcut.
  - `/rule create` opens a tabbed **Rule Builder** (`Basics & Events`, `Repos & Branches`, `Pings & Style`) with a multi-select event checklist (all 17 event types), live GitHub repository multi-select, Role & Channel pickers, preset color selector, pre-release/preview toggles, and **Name & Text** / **Wildcards & Branches** modals.
  - `/rule edit` (with no arguments) opens a **Rule Picker** dropdown and loads the selected rule into the tabbed editor with **Save**, **Enable/Disable**, and **Delete** (with confirmation).
  - Passing full arguments directly to `/setup`, `/rule create`, or `/rule edit` continues to work as a one-shot command.

## [0.2.16] - 2026-12-10

### Added

- Granular event types for **Issues** (`issue_created`, `issue_deleted`, `issue_modified`, `issue_comment`), **Pull Requests** (`pr_created`, `pr_comment`, `pr_merged`), and **Account Repositories** (`repo_created`, `repo_deleted`), selectable individually in `/rule create`, `/rule edit`, `/rule test`, and `/history notifications`.
- Preserved backward compatibility for existing umbrella event categories (`issues`, `prs`, `repos`), which automatically match their respective granular sub-events.
- Added `PullRequestReviewCommentEvent`, `PullRequestReviewEvent`, and `IssueCommentEvent` parsing in `src/github/events.ts`.
- Added lightweight D1 snapshot diffing in `GitHubPoller` (`fetchAccountRepoDetails` and `fetchRepoIssues`) to reliably detect repository creations/deletions and issue edits/deletions even when GitHub's Events API omits them.

## [0.2.15] - 2026-12-10

### Added

- Added `/changelog` slash command (available to everyone) that fetches and formats `CHANGELOG.md` from the repository, with an optional `version` filter and a direct link button to the full file on GitHub.
- Added Discord notification and command example screenshots to `README.md` (`assets/examples/`).
- Removed hardcoded personal endpoint URL from `wrangler.toml` and `README.md`; added optional `CLOUDFLARE_CUSTOM_DOMAIN` secret injection in `.github/workflows/ci-deploy.yml` and step-by-step instructions for obtaining a free Cloudflare Workers endpoint.

## [0.2.14] - 2026-12-10

### Added

- Added `/feedback` slash command (available to everyone) with direct link buttons to the repository's GitHub Issues page (`/issues` and `/issues/new/choose`).

## [0.2.14] - 2026-12-10

### Added

- Added `/feedback` slash command (available to everyone) with direct link buttons to the repository's GitHub Issues page (`/issues` and `/issues/new/choose`).

## [0.2.13] - 2026-12-10

### Added

- Contributor attribution and GitHub profile pictures (PFPs) at the bottom of **Pull Request** and **Commit** notification embeds:
  - Hydrates all commit authors on Pull Requests (`fetchPullRequestContributors`) and Push comparisons (`fetchPushCommits`), and merges contributors across batched commit updates.
  - Displays a `Contributors (N)` field with clickable GitHub profile links, sets the footer icon to the lead contributor's GitHub PFP, and appends compact contributor PFP cards when multiple contributors are present.

## [0.2.13] - 2026-12-10

### Added

- Contributor attribution and GitHub profile pictures (PFPs) at the bottom of **Pull Request** and **Commit** notification embeds:
  - Hydrates all commit authors on Pull Requests (`fetchPullRequestContributors`) and Push comparisons (`fetchPushCommits`), and merges contributors across batched commit updates.
  - Displays a `Contributors (N)` field with clickable GitHub profile links, sets the footer icon to the lead contributor's GitHub PFP, and appends compact contributor PFP cards when multiple contributors are present.

## [0.2.12] - 2026-12-10

### Added

- Admin `/rule test` command to simulate any GitHub event (`commits`, `releases`, `prs`, `issues`, `repos`, `branches_tags`, `stars_forks`, `workflows`) on a hypothetical repository/branch, explain exact mismatch reasons if filtered out, preview the rendered embed ephemerally, or optionally send it to the rule's channel (`send: true`).

## [0.2.12] - 2026-12-10

### Added

- Admin `/rule test` command to simulate any GitHub event (`commits`, `releases`, `prs`, `issues`, `repos`, `branches_tags`, `stars_forks`, `workflows`) on a hypothetical repository/branch, explain exact mismatch reasons if filtered out, preview the rendered embed ephemerally, or optionally send it to the rule's channel (`send: true`).

## [0.2.11] - 2026-12-10

### Added

- Automatically creates a default `Bot Release Updates` rule (tracking commits to the `release` branch of `JustJade2007/Github-Notification-Bot`) when a brand-new Discord server initializes for the first time, without modifying any existing servers.

## [0.2.10] - 2026-12-10

### Added

- Added `branch_mode` (`default` = primary/default branch only, `all` = all branches, `include` = only listed branches, `exclude` = all except listed branches) to `/rule create` and `/rule edit` (with D1 migration `migrations/0003_branch_mode.sql`).
- Added multi-branch direct commit polling (`fetchRepoBranches` + `fetchRepoDefaultBranch`) so rules tracking `all`, `include`, or `exclude` branches detect commits on non-default branches (such as `beta-test`) immediately while keeping `0` extra `/commits` calls when branch heads haven't changed.

## [0.2.9] - 2026-12-10

### Added

- Rich repository image previews and author thumbnails on notification embeds:
  - Extracts non-badge screenshots from release notes, release image assets, pull requests, and issue bodies.
  - Generates GitHub OpenGraph social preview cards for public repositories on releases, PRs, issues, repo events, and stars/forks.
  - Added per-rule `show_previews` toggle and custom `image_url` banner support on `/rule create` and `/rule edit` (with D1 migration `migrations/0002_rule_previews.sql`).

## [0.2.8] - 2026-12-10

### Added

- Topic-based `/help` options: `Overview & Commands`, `Event Types & Filters`, `Visible Repositories` (live list of visible repos for each tracked account), `Message Templates & Placeholders`, `Preset Embed Colors`, and `Permissions & Security`.

## [0.2.8] - 2026-12-10

### Added

- Topic-based `/help` options: `Overview & Commands`, `Event Types & Filters`, `Visible Repositories` (live list of visible repos for each tracked account), `Message Templates & Placeholders`, `Preset Embed Colors`, and `Permissions & Security`.

## [0.2.7] - 2026-12-10

### Changed

- Batched multiple updates matching the same rule within a poll cycle into a single Discord webhook message (and merged multiple commits on the same repository/branch into a single combined embed).

## [0.2.6] - 2026-12-10

### Added

- Added preset embed color names (`blurple`, `cyan`, `green`, `red`, `orange`, `amber`, `yellow`, `purple`, `pink`, `teal`, `blue`, `white`, `dark`) with Discord slash-command autocomplete on `/rule create` and `/rule edit` alongside custom hex codes.

## [0.2.5] - 2026-12-10

### Changed

- `/rule create` and `/rule edit` now automatically default `repo_mode` to `include` when `repos` is provided without an explicit mode, and `all` when both are empty.

## [0.2.4] - 2026-12-10

### Fixed

- Added `sanitizeWebhookName()` in `src/discord/api.ts` to strip Discord-forbidden webhook username words (`discord`, `clyde`, `everyone`, `here`), preventing `400 Invalid Form Body (code 50035)` errors when a rule's `webhook_name` contains them.

## [0.2.3] - 2026-12-10

### Added

- Secret-redacted per-account poll diagnostics, webhook dispatch errors, and GitHub rate-limit reporting in `/poll` and `/status` (`last_poll_status`).
- Error propagation in `fetchRecentRepoCommits` when GitHub returns non-2xx responses (such as `403` rate limits).

## [0.2.2] - 2026-12-10

### Added

- Direct repository commit polling in `GitHubPoller` (`fetchRecentRepoCommits`) for explicit `include` rules and recently pushed repos so commits on new repositories are detected immediately even when GitHub's Events API lags or omits them.
- Admin `/poll` slash command to trigger an immediate poll cycle on demand and report accounts checked, notifications sent, and poll status.

## [0.2.1] - 2026-12-10

### Fixed

- Stopped `.github/workflows/ci-deploy.yml` from uploading the ephemeral GitHub Actions `secrets.GITHUB_TOKEN` to Cloudflare Workers (now uses optional `GH_PAT` and deletes any stale `GITHUB_TOKEN` secret when unset).
- Updated `parseGitHubEvent` and `GitHubPoller` to handle slim GitHub `PushEvent` payloads (which omit `commits` and `size`) by hydrating commit details via the GitHub Compare/Commit API before building embeds.
- Added automatic unauthenticated `401` retry fallback in `GitHubClient` and `Poll Status` reporting in `/status`.

## [0.2.0] - 2026-12-10

### Changed

- Migrated from an always-on Node.js/Docker process to a **Cloudflare Workers** serverless architecture (`wrangler.toml`) with zero runtime npm dependencies.
- Replaced `discord.js` gateway client with **Discord HTTP Interactions** (`Ed25519` Web Crypto signature verification + Discord REST API v10).
- Replaced local `better-sqlite3` runtime storage with **Cloudflare D1** and SQL migrations (`migrations/0001_init.sql`).
- Replaced Node `node:crypto` runtime encryption with **Web Crypto API (`crypto.subtle`)** AES-256-GCM.
- Replaced `setInterval` polling with Cloudflare Workers **Cron Trigger** (`*/2 * * * *`).
- Updated `.github/workflows/ci-deploy.yml` to provision/migrate D1, deploy via `wrangler deploy`, sync Worker secrets, and register global slash commands using `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- Updated `start.bat` to apply local D1 migrations and launch `wrangler dev`.
- Configured custom domain route support in `wrangler.toml`.

### Removed

- Removed Docker and PaaS hosting files (`Dockerfile`, `docker-compose.yml`, `fly.toml`, `render.yaml`, `railway.json`) and legacy Node gateway entrypoint.

### Fixed

- Added `NODE-ED25519` fallback in `src/discord/verify.ts` for Cloudflare Workers Ed25519 signature verification, safe secret-readiness flags on `GET /health`, and per-secret conditional syncing in `.github/workflows/ci-deploy.yml`.
- Supported `DISCORD_BOT_TOKEN` and `DISCORD_APPLICATION_ID` as fallback GitHub Actions secret names in `.github/workflows/ci-deploy.yml`.
- Added safe Ed25519 key/runtime diagnostics (`ed25519`) to `GET /health` without exposing any secret values.

## [0.1.0] - 2026-12-10

### Added

- Initial Discord GitHub Notification Bot with multi-account polling, flexible rule engine, auto-managed webhooks, AES-256-GCM secret encryption, role-based permissions, and audit/notification history.

### Fixed

- Moved secret checks in `.github/workflows/ci-deploy.yml` `deploy` job to job-level `env:` variables so step `if:` conditions do not reference the `secrets` context directly.
