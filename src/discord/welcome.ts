import type { BotDatabase } from '../db/database.js';
import type { WorkerEnv } from '../env.js';
import { logger } from '../utils/logger.js';
import { normalizeBotToken } from './api.js';
import { BOT_ICON_RAW_URL, BOT_VERSION, ISSUES_URL, REPO_URL } from './profile.js';
import { ButtonStyle, ComponentType, type APIEmbed } from './types.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

export function buildWelcomeDmPayload(guildName?: string): {
  embeds: APIEmbed[];
  components: unknown[];
} {
  const serverLabel = guildName ? ` to **${guildName}**` : '';
  return {
    embeds: [
      {
        color: 0x5865f2,
        title: 'Thanks for adding GitHub Notification Bot!',
        thumbnail: { url: BOT_ICON_RAW_URL },
        description: [
          `Welcome${serverLabel}! Here is how to get GitHub notifications running in under a minute:`,
          '',
          '**1. Run `/setup`** — Pick your default notification channel and polling interval (default `300s`).',
          '**2. Set a GitHub PAT (Recommended)** — In `/setup`, click **Get GitHub PAT** then **Set GitHub PAT** for 5,000 req/hr (instead of 60 req/hr shared unauthenticated) and private repo support.',
          '**3. Connect or Track GitHub** — Click **Install GitHub App** in `/setup` for instant push webhooks on repos you own, or use **Add GitHub Account** / `/account add` for any public user or org.',
          '**4. Create Rules (`/rule create`)** — Choose which repos, branches, events (`commits`, `releases`, `prs`, `issues`, `workflows`), and role pings to send.',
          '**5. Explore Commands** — Run `/help`, `/status`, `/about`, or `/settings` anytime inside your server.'
        ].join('\n'),
        footer: { text: `GitHub Notification Bot v${BOT_VERSION} • Free & Serverless` }
      }
    ],
    components: [
      {
        type: ComponentType.ACTION_ROW,
        components: [
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'GitHub Repo & Docs',
            url: REPO_URL
          },
          {
            type: ComponentType.BUTTON,
            style: ButtonStyle.LINK,
            label: 'Issues & Feedback',
            url: ISSUES_URL
          }
        ]
      }
    ]
  };
}

/**
 * Looks up the admin who invited the bot via Guild Audit Logs (action_type 28 = BOT_ADD),
 * falling back to the server owner if View Audit Log permission is unavailable.
 */
export async function findGuildBotInviterId(
  botToken: string,
  botClientId: string,
  guildId: string
): Promise<string | null> {
  const headers = {
    Authorization: `Bot ${normalizeBotToken(botToken)}`,
    'Content-Type': 'application/json'
  };

  try {
    const auditRes = await fetch(
      `${DISCORD_API_BASE}/guilds/${encodeURIComponent(guildId)}/audit-logs?action_type=28&limit=5`,
      { headers }
    );
    if (auditRes.ok) {
      const data = (await auditRes.json()) as {
        audit_log_entries?: Array<{ target_id?: string; user_id?: string }>;
      };
      const match = data.audit_log_entries?.find(
        (e) => e.target_id === botClientId && e.user_id
      );
      if (match?.user_id) {
        return match.user_id;
      }
    }
  } catch {
    // Ignore audit log lookup errors and fall back to guild owner
  }

  try {
    const guildRes = await fetch(`${DISCORD_API_BASE}/guilds/${encodeURIComponent(guildId)}`, {
      headers
    });
    if (guildRes.ok) {
      const guild = (await guildRes.json()) as { owner_id?: string };
      if (guild.owner_id) return guild.owner_id;
    }
  } catch {
    // Ignore guild lookup errors
  }

  return null;
}

/**
 * Sends a one-time welcome DM with setup instructions to the admin who invited the bot.
 */
export async function sendWelcomeDmIfNeeded(
  db: BotDatabase,
  env: Pick<WorkerEnv, 'DISCORD_TOKEN' | 'DISCORD_CLIENT_ID'>,
  guildId: string,
  fallbackUserId?: string,
  guildName?: string
): Promise<boolean> {
  const botToken = env.DISCORD_TOKEN?.trim();
  const clientId = env.DISCORD_CLIENT_ID?.trim();
  if (!botToken || !clientId) return false;

  const metaKey = `welcome_dm_sent:${guildId}`;
  if (await db.getMeta(metaKey)) {
    return false;
  }

  const recipientId =
    (await findGuildBotInviterId(botToken, clientId, guildId)) ?? fallbackUserId;
  if (!recipientId) {
    return false;
  }

  const headers = {
    Authorization: `Bot ${normalizeBotToken(botToken)}`,
    'Content-Type': 'application/json'
  };

  try {
    const dmRes = await fetch(`${DISCORD_API_BASE}/users/@me/channels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ recipient_id: recipientId })
    });
    if (!dmRes.ok) {
      logger.warn(`Could not open welcome DM channel for user ${recipientId} (${dmRes.status}).`);
      return false;
    }

    const dmChannel = (await dmRes.json()) as { id?: string };
    if (!dmChannel.id) return false;

    const msgRes = await fetch(`${DISCORD_API_BASE}/channels/${dmChannel.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildWelcomeDmPayload(guildName))
    });

    if (!msgRes.ok) {
      logger.warn(`Could not send welcome DM to user ${recipientId} (${msgRes.status}).`);
      return false;
    }

    await db.setMeta(metaKey, new Date().toISOString());
    return true;
  } catch (error) {
    logger.warn(`Welcome DM failed for guild ${guildId}:`, error);
    return false;
  }
}
