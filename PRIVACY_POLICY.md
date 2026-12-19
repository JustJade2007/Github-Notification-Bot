# Privacy Policy

**Effective Date:** December 19, 2026

This Privacy Policy explains what data **GitHub Notification Bot** (the "Bot") collects, how it is stored and used, and how you can manage or delete it.

## 1. Overview & No Message Content Reading
- The Bot does **not** request Discord Privileged Gateway Intents (Presence, Server Members, or Message Content).
- The Bot does **not** read, log, or store general Discord server messages. It only processes explicit slash commands, interactive components/modals, and configured GitHub webhook/polling events.

## 2. Data We Collect & Store
All persistent configuration data is stored in **Cloudflare D1**:

- **Discord Identifiers:**
  - Server (`guild_id`), notification channel (`channel_id`), role (`role_id`, `admin_role_id`), and Discord webhook IDs.
  - Invoking Bot Admin user ID and username tag (`user_id`, `user_tag`) recorded in server audit logs and used for one-time setup welcome DMs and throttled admin error DM alerts.
- **Encrypted Secrets:**
  - Discord webhook tokens and optional server-provided GitHub Personal Access Tokens (PATs) are encrypted at rest using **Web Crypto AES-256-GCM** (`ENCRYPTION_KEY`) and are never displayed in commands or logs.
- **GitHub Configuration & Event Metadata:**
  - Tracked GitHub account logins/types, optional GitHub App `installation_id`s, notification rules (repository filters, branch filters, event selections, embed customization), deduplication keys (`seen_items`), and recent notification summaries (`notification_history`).
- **Anonymous Aggregate Statistics:**
  - The public `GET /stats` endpoint and the Bot's automated Discord Application profile description expose only anonymous aggregate counts (configured servers, tracked accounts, tracked repositories, active rules, and notifications sent) with no server IDs, usernames, repository names, or secrets.

## 3. How Data Is Used & Shared
- Stored data is used solely to authenticate requests, poll or receive GitHub updates, match your server's notification rules, and deliver embeds to your configured Discord channels.
- We do **not** sell, rent, or use your data for advertising or profiling.
- Data is processed only through **Cloudflare** (Workers & D1), **GitHub** (API / App webhooks), and **Discord** (Interactions & Webhooks) as required to operate the Bot.

## 4. Security Controls
- **Encryption at Rest:** Webhook tokens and GitHub PATs are encrypted with AES-256-GCM using a unique 12-byte random IV per secret.
- **Request Verification:** Discord interactions are verified with Ed25519 + 5-minute replay protection; GitHub webhooks are verified with HMAC-SHA256 (`X-Hub-Signature-256`).
- **Secret Redaction & Private Repo Privacy:** Tokens and webhook URLs are automatically redacted from logs, status messages, and error DMs. Private repository notifications suppress GitHub OpenGraph preview images.
- See [SECURITY.md](./SECURITY.md) for full technical details and vulnerability reporting.

## 5. Data Retention & Deletion
- Deduplication markers (`seen_items`) are automatically pruned after **30 days**.
- Server administrators can remove rules, tracked accounts, or stored GitHub PATs at any time using `/rule delete`, `/account remove`, or `/config github-token`.
- To request complete deletion of all stored configuration and history for a Discord server, open an issue at `https://github.com/JustJade2007/Github-Notification-Bot/issues` or a private security advisory at `https://github.com/JustJade2007/Github-Notification-Bot/security/advisories/new` with your `guild_id`.

## 6. Changes & Contact
- We may update this Privacy Policy as the Bot evolves; the latest version is always published in this repository's `release` branch.
- For privacy questions or data deletion requests, contact us via GitHub Issues:
  `https://github.com/JustJade2007/Github-Notification-Bot/issues`
