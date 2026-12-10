const WEBHOOK_URL_REGEX =
  /https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+/gi;
const GITHUB_TOKEN_REGEX =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const DISCORD_TOKEN_REGEX =
  /\b[A-Za-z0-9_-]{24,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g;

/**
 * Redacts sensitive tokens and Discord webhook URLs from any string.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(WEBHOOK_URL_REGEX, '[REDACTED_WEBHOOK_URL]')
    .replace(GITHUB_TOKEN_REGEX, '[REDACTED_GITHUB_TOKEN]')
    .replace(DISCORD_TOKEN_REGEX, '[REDACTED_DISCORD_TOKEN]');
}
