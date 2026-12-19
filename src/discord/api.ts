import { WEBHOOK_ICON_DATA_URI } from '../assets/webhookIcon.js';
import { encryptSecret } from '../utils/crypto.js';
import type { APICommandDefinition, APIEmbed } from './types.js';

const DISCORD_API_BASE = 'https://discord.com/api/v10';

/**
 * Sanitizes a webhook username so it complies with Discord's restrictions
 * (forbids substrings like "discord" and "clyde", length 1-80).
 */
export function sanitizeWebhookName(
  name: string | undefined,
  fallback?: string
): string | undefined {
  if (!name) return fallback;
  const cleaned = name
    .replace(/\b(?:discord|clyde|everyone|here)\b/gi, '')
    .replace(/discord|clyde/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (cleaned.length < 2) {
    return fallback;
  }
  return cleaned;
}

interface DiscordWebhookRecord {
  id: string;
  token?: string;
  name?: string;
  user?: { id: string };
}

interface DiscordChannelRecord {
  id: string;
  type: number;
  guild_id?: string;
}

function authHeaders(botToken: string): Record<string, string> {
  return {
    Authorization: `Bot ${botToken}`,
    'Content-Type': 'application/json'
  };
}

export async function registerGlobalCommands(
  botToken: string,
  clientId: string,
  commands: APICommandDefinition[]
): Promise<void> {
  const res = await fetch(`${DISCORD_API_BASE}/applications/${clientId}/commands`, {
    method: 'PUT',
    headers: authHeaders(botToken),
    body: JSON.stringify(commands)
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to register commands (${res.status}): ${text}`);
  }
}

export interface DiscordApplicationInfo {
  id: string;
  name?: string;
  description?: string;
  approximate_guild_count?: number;
  approximate_user_install_count?: number;
}

export interface ApplicationProfilePatch {
  description?: string;
  tags?: string[];
  terms_of_service_url?: string;
  privacy_policy_url?: string;
  install_params?: {
    scopes: string[];
    permissions: string;
  };
  icon?: string;
  cover_image?: string;
}

export async function fetchCurrentApplication(
  botToken: string
): Promise<DiscordApplicationInfo | null> {
  try {
    const res = await fetch(`${DISCORD_API_BASE}/applications/@me`, {
      headers: authHeaders(botToken)
    });
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as DiscordApplicationInfo;
  } catch {
    return null;
  }
}

export async function updateBotUserProfile(
  botToken: string,
  payload: { avatar?: string; banner?: string }
): Promise<void> {
  const res = await fetch(`${DISCORD_API_BASE}/users/@me`, {
    method: 'PATCH',
    headers: authHeaders(botToken),
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to update bot user profile (${res.status}): ${text}`);
  }
}

export async function updateBotAvatar(botToken: string, dataUri: string): Promise<void> {
  await updateBotUserProfile(botToken, { avatar: dataUri });
}

export async function updateApplicationProfile(
  botToken: string,
  payload: ApplicationProfilePatch
): Promise<void> {
  const res = await fetch(`${DISCORD_API_BASE}/applications/@me`, {
    method: 'PATCH',
    headers: authHeaders(botToken),
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to update application profile (${res.status}): ${text}`);
  }
}

export async function editInteractionResponse(
  clientId: string,
  interactionToken: string,
  payload: { content?: string; embeds?: APIEmbed[]; components?: unknown[] }
): Promise<void> {
  const res = await fetch(
    `${DISCORD_API_BASE}/webhooks/${clientId}/${interactionToken}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to edit interaction response (${res.status}): ${text}`);
  }
}

export interface EnsuredWebhook {
  webhookId: string;
  webhookTokenEnc: string;
}

/**
 * Validates that the target channel is a GuildText channel in the given guild,
 * then reuses an existing bot-owned webhook or creates a new one with the bot icon.
 */
export async function ensureChannelWebhook(
  botToken: string,
  botClientId: string,
  guildId: string,
  channelId: string,
  encryptionKey: CryptoKey,
  existingWebhookId?: string | null,
  existingWebhookTokenEnc?: string | null,
  webhookName = 'GitHub Updates'
): Promise<EnsuredWebhook> {
  const channelRes = await fetch(`${DISCORD_API_BASE}/channels/${channelId}`, {
    headers: authHeaders(botToken)
  });
  if (!channelRes.ok) {
    throw new Error(`Channel ${channelId} could not be accessed (${channelRes.status}).`);
  }

  const channel = (await channelRes.json()) as DiscordChannelRecord;
  if (channel.guild_id !== guildId || channel.type !== 0) {
    throw new Error(`Channel ${channelId} is not a valid text channel in this server.`);
  }

  const listRes = await fetch(`${DISCORD_API_BASE}/channels/${channelId}/webhooks`, {
    headers: authHeaders(botToken)
  });
  if (listRes.status === 403) {
    throw new Error(
      `Missing "Manage Webhooks" permission in <#${channelId}>. Please grant it to the bot.`
    );
  }
  if (!listRes.ok) {
    throw new Error(`Failed to list webhooks for <#${channelId}> (${listRes.status}).`);
  }

  const webhooks = (await listRes.json()) as DiscordWebhookRecord[];

  if (existingWebhookId && existingWebhookTokenEnc) {
    const existing = webhooks.find((w) => w.id === existingWebhookId && w.token);
    if (existing) {
      return {
        webhookId: existing.id,
        webhookTokenEnc: existingWebhookTokenEnc
      };
    }
  }

  const botOwned = webhooks.find((w) => w.user?.id === botClientId && w.token);
  if (botOwned && botOwned.token) {
    return {
      webhookId: botOwned.id,
      webhookTokenEnc: await encryptSecret(botOwned.token, encryptionKey)
    };
  }

  const createRes = await fetch(`${DISCORD_API_BASE}/channels/${channelId}/webhooks`, {
    method: 'POST',
    headers: {
      ...authHeaders(botToken),
      'X-Audit-Log-Reason': 'Auto-created by GitHub Notification Bot'
    },
    body: JSON.stringify({
      name: sanitizeWebhookName(webhookName, 'GitHub Updates') ?? 'GitHub Updates',
      avatar: WEBHOOK_ICON_DATA_URI
    })
  });

  if (createRes.status === 403) {
    throw new Error(
      `Missing "Manage Webhooks" permission in <#${channelId}>. Please grant it to the bot.`
    );
  }
  if (!createRes.ok) {
    const text = await createRes.text();
    throw new Error(`Failed to create webhook in <#${channelId}> (${createRes.status}): ${text}`);
  }

  const created = (await createRes.json()) as DiscordWebhookRecord;
  if (!created.token) {
    throw new Error('Discord created the webhook without returning a token.');
  }

  return {
    webhookId: created.id,
    webhookTokenEnc: await encryptSecret(created.token, encryptionKey)
  };
}

export async function sendWebhookNotification(
  webhookId: string,
  webhookToken: string,
  payload: {
    content?: string;
    embeds: APIEmbed[];
    username?: string;
    roleIds?: string[];
  }
): Promise<void> {
  const res = await fetch(`${DISCORD_API_BASE}/webhooks/${webhookId}/${webhookToken}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: payload.content,
      embeds: payload.embeds,
      username: sanitizeWebhookName(payload.username),
      allowed_mentions: {
        roles: payload.roleIds ?? []
      }
    })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Webhook send failed (${res.status}): ${text}`);
  }
}
