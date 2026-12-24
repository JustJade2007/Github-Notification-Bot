import type { BotDatabase } from '../db/database.js';
import type { WorkerEnv } from '../env.js';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import { isBotInGuild, normalizeBotToken } from './api.js';
import { BOT_ICON_RAW_URL, BOT_VERSION, ISSUES_URL } from './profile.js';
import { getDmUserId, isDmScope } from './scope.js';
import { ButtonStyle, ComponentType } from './types.js';
import { findGuildBotInviterId } from './welcome.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
export const DEFAULT_ERROR_DM_COOLDOWN_MS = 30 * 60 * 1000;
export const SETUP_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export async function recordLastGuildAdmin(
  db: BotDatabase,
  guildId: string,
  userId: string
): Promise<void> {
  const cleanUserId = userId.trim();
  if (!guildId || !cleanUserId) return;

  const key = `last_admin_user_id:${guildId}`;
  const existing = await db.getMeta(key);
  if (existing !== cleanUserId) {
    await db.setMeta(key, cleanUserId);
  }
}

export async function resolveGuildAdminRecipient(
  db: BotDatabase,
  botToken: string,
  clientId: string,
  guildId: string
): Promise<string | null> {
  if (isDmScope(guildId)) {
    return getDmUserId(guildId);
  }
  const lastAdminId = await db.getMeta(`last_admin_user_id:${guildId}`);
  if (lastAdminId?.trim()) {
    return lastAdminId.trim();
  }
  return findGuildBotInviterId(botToken, clientId, guildId);
}

export interface NotifyGuildAdminErrorInput {
  guildId: string;
  context: string;
  errorMessage: string;
  dedupeKey?: string;
  cooldownMs?: number;
  nowMs?: number;
  title?: string;
  description?: string;
  nextSteps?: string[];
  color?: number;
}

/**
 * Sends a throttled, secret-redacted error alert DM to the server's last interacting
 * Bot Admin (or the admin who invited the bot / server owner). Never throws.
 */
export async function notifyGuildAdminOfError(
  db: BotDatabase,
  env: Pick<WorkerEnv, 'DISCORD_TOKEN' | 'DISCORD_CLIENT_ID'>,
  input: NotifyGuildAdminErrorInput
): Promise<boolean> {
  const botToken = env.DISCORD_TOKEN?.trim();
  const clientId = env.DISCORD_CLIENT_ID?.trim();
  if (!botToken || !clientId || !input.guildId) {
    return false;
  }

  const nowMs = input.nowMs ?? Date.now();
  const cooldownMs = input.cooldownMs ?? DEFAULT_ERROR_DM_COOLDOWN_MS;
  const dedupeKey = (input.dedupeKey ?? input.context).toLowerCase().replace(/[^a-z0-9:_-]/g, '_').slice(0, 80);
  const metaKey = `error_dm_at:${input.guildId}:${dedupeKey}`;

  try {
    const lastSentRaw = await db.getMeta(metaKey);
    const lastSentMs = lastSentRaw ? Date.parse(lastSentRaw) : Number.NaN;
    if (!Number.isNaN(lastSentMs) && nowMs - lastSentMs < cooldownMs) {
      return false;
    }

    if (!isDmScope(input.guildId)) {
      const inGuild = await isBotInGuild(botToken, input.guildId);
      if (inGuild === false) {
        await db.disableAllRulesForGuild(input.guildId);
        await db.deletePendingNotificationsForGuild(input.guildId);
        logger.info(
          `Bot is no longer in guild ${input.guildId}; disabled all rules, cleared pending notifications, and suppressed error DM.`
        );
        return false;
      }
    }

    const recipientId = await resolveGuildAdminRecipient(db, botToken, clientId, input.guildId);
    if (!recipientId) {
      return false;
    }

    const safeContext = redactSecrets(input.context).slice(0, 256);
    const safeError = redactSecrets(input.errorMessage).slice(0, 1000);
    const title = (input.title ?? 'GitHub Notification Bot — Error Alert').slice(0, 256);
    const description = (
      input.description ??
      'An error occurred while running an action or delivering a notification in your server.'
    ).slice(0, 2000);
    const nextSteps =
      input.nextSteps && input.nextSteps.length > 0
        ? input.nextSteps
        : [
            '• Check channel & webhook permissions with `/settings` or `/channel set`',
            '• Check GitHub token & rate limit with `/status` or `/config github-token`',
            '• If the issue persists, please report it using the button below'
          ];

    const headers = {
      Authorization: `Bot ${normalizeBotToken(botToken)}`,
      'Content-Type': 'application/json'
    };

    const dmRes = await fetch(`${DISCORD_API_BASE}/users/@me/channels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ recipient_id: recipientId })
    });
    if (!dmRes.ok) {
      logger.warn(`Could not open error-alert DM channel for user ${recipientId} (${dmRes.status}).`);
      return false;
    }

    const dmChannel = (await dmRes.json()) as { id?: string };
    if (!dmChannel.id) return false;

    const msgRes = await fetch(`${DISCORD_API_BASE}/channels/${dmChannel.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        embeds: [
          {
            color: input.color ?? 0xe74c3c,
            title,
            thumbnail: { url: BOT_ICON_RAW_URL },
            description,
            fields: [
              { name: 'Action / Context', value: safeContext || 'Unknown action', inline: false },
              {
                name: 'Error Details',
                value: `\`\`\`\n${safeError || 'Unknown error'}\n\`\`\``,
                inline: false
              },
              {
                name: 'Suggested Next Steps',
                value: nextSteps.join('\n').slice(0, 1024),
                inline: false
              }
            ],
            footer: { text: `GitHub Notification Bot v${BOT_VERSION} • Guild ${input.guildId}` },
            timestamp: new Date(nowMs).toISOString()
          }
        ],
        components: [
          {
            type: ComponentType.ACTION_ROW,
            components: [
              {
                type: ComponentType.BUTTON,
                style: ButtonStyle.LINK,
                label: 'Issues & Feedback',
                url: ISSUES_URL
              }
            ]
          }
        ]
      })
    });

    if (!msgRes.ok) {
      logger.warn(`Could not send error-alert DM to user ${recipientId} (${msgRes.status}).`);
      return false;
    }

    await db.setMeta(metaKey, new Date(nowMs).toISOString());
    return true;
  } catch (error) {
    logger.warn(`Error-alert DM failed for guild ${input.guildId}:`, error);
    return false;
  }
}

/**
 * Sends a throttled setup-warning DM (amber, 6h default cooldown) to the server's
 * admin when required configuration (channel, GitHub PAT, or active rules) is missing.
 */
export async function notifyGuildAdminOfMissingSetup(
  db: BotDatabase,
  env: Pick<WorkerEnv, 'DISCORD_TOKEN' | 'DISCORD_CLIENT_ID'>,
  input: Omit<NotifyGuildAdminErrorInput, 'color' | 'title' | 'description'>
): Promise<boolean> {
  return notifyGuildAdminOfError(db, env, {
    ...input,
    color: 0xf39c12,
    title: 'GitHub Notification Bot — Setup Alert',
    description:
      'Your server is missing part of its configuration, which is preventing GitHub notifications from being fetched or delivered.',
    cooldownMs: input.cooldownMs ?? SETUP_ALERT_COOLDOWN_MS
  });
}
