# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this repository, please open a private security advisory or contact the repository maintainers directly rather than posting sensitive details in public issues.

## Secret Handling & Data Protection

- **Request Signature Verification**: All incoming Discord HTTP Interaction requests are verified using **Ed25519** (`crypto.subtle`) against `DISCORD_PUBLIC_KEY` (`X-Signature-Ed25519` and `X-Signature-Timestamp`); unsigned or tampered requests are rejected with `401`.
- **Encryption at Rest**: Server-specific GitHub Personal Access Tokens and Discord webhook tokens are encrypted in Cloudflare D1 using **Web Crypto AES-256-GCM** with a 12-byte random IV per secret, keyed by `ENCRYPTION_KEY`.
- **No Secret Exposure**:
  - Slash commands (`/settings`, `/rule list`, `/history`, `/status`) never display webhook URLs, webhook tokens, or GitHub PATs.
  - `/config github-token` collects tokens through a private Discord Modal and stores only the encrypted ciphertext.
  - All application logs and audit log entries are filtered through `redactSecrets()` to strip Discord webhook URLs, GitHub tokens, and Discord bot tokens.
- **Least Privilege**:
  - Normal server members can view read-only settings and history.
  - Only Discord `Administrator`, `Manage Server`, or the configured Bot Admin role can modify channels, tracked accounts, or rules.
  - Only Discord `Administrator` users can assign the Bot Admin role or set/clear the server's GitHub PAT.
- **Production Requirements**:
  - Always set a strong 64-character hex `ENCRYPTION_KEY` via Wrangler secrets or GitHub Actions secrets.
  - Configure any custom domain via the `CLOUDFLARE_CUSTOM_DOMAIN` GitHub Actions secret rather than committing private endpoint URLs to `wrangler.toml`.
  - Never commit `.env`, `.dev.vars`, `.wrangler/`, or `*.sqlite` files (all excluded in `.gitignore`).
