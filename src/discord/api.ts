import { WEBHOOK_ICON_DATA_URI } from '../assets/webhookIcon.js';
import { encryptSecret } from '../utils/crypto.js';
import {
  computeChannelPermissions,
  type DiscordPermissionOverwrite,
  type DiscordRolePermissions
} from './permissions.js';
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

export function normalizeBotToken(botToken: string): string {
  return botToken.trim().replace(/^Bot\s+/i, '');
}

function authHeaders(botToken: string): Record<string, string> {
  return {
    Authorization: `Bot ${normalizeBotToken(botToken)}`,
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

let activeDeployBranch: string | null = null;

export function setActiveDeployBranch(branch?: string | null): void {
  activeDeployBranch = branch?.trim() || null;
}

export function formatBetaWipNotice(branch?: string | null): string | null {
  const b = branch?.trim();
  if (!b || b === 'release') return null;
  return `*P.S. You are on the \`${b}\` branch — features here are a work in progress (WIP).*`;
}

export function appendBetaWipToPayload(
  payload: { content?: string; embeds?: APIEmbed[] },
  branch: string | null | undefined = activeDeployBranch
): void {
  const notice = formatBetaWipNotice(branch);
  if (!notice) return;
  const current = payload.content ?? '';
  if (current.includes('work in progress (WIP)')) return;
  const next = current ? `${current}\n\n${notice}` : notice;
  if (next.length <= 2000) {
    payload.content = next;
  } else {
    const maxPrefix = Math.max(0, 2000 - notice.length - 5);
    payload.content = `${current.slice(0, maxPrefix)}…\n\n${notice}`;
  }
}

export async function editInteractionResponse(
  clientId: string,
  interactionToken: string,
  payload: { content?: string; embeds?: APIEmbed[]; components?: unknown[] }
): Promise<void> {
  const bodyPayload = { ...payload };
  appendBetaWipToPayload(bodyPayload);

  const res = await fetch(
    `${DISCORD_API_BASE}/webhooks/${clientId}/${interactionToken}/messages/@original`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload)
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

export class DiscordWebhookError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'DiscordWebhookError';
  }
}

export interface WebhookNotificationPayload {
  content?: string;
  embeds: APIEmbed[];
  username?: string;
  roleIds?: string[];
  userIds?: string[];
}

export interface SendWebhookOptions {
  maxRetries?: number;
  onSubrequest?: () => void;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_SLEEP = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const MAX_INLINE_RETRY_WAIT_MS = 3000;

function parseRetryAfterMs(res: Response, bodyText: string): number | undefined {
  const header = res.headers.get('retry-after');
  if (header) {
    const num = Number(header);
    if (!Number.isNaN(num) && num >= 0) {
      return Math.ceil(num * 1000);
    }
  }
  try {
    const parsed = JSON.parse(bodyText) as { retry_after?: number };
    if (typeof parsed.retry_after === 'number' && parsed.retry_after >= 0) {
      return Math.ceil(parsed.retry_after * 1000);
    }
  } catch {
    // ignore non-JSON body
  }
  return undefined;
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
  webhookName = 'GitHub Updates',
  onSubrequest?: () => void
): Promise<EnsuredWebhook> {
  onSubrequest?.();
  const channelRes = await fetch(`${DISCORD_API_BASE}/channels/${channelId}`, {
    headers: authHeaders(botToken)
  });
  if (channelRes.status === 401) {
    throw new Error(
      `Discord rejected DISCORD_TOKEN (401 Unauthorized) while accessing channel ${channelId}. Verify the DISCORD_TOKEN secret in GitHub Actions / Cloudflare Workers.`
    );
  }
  if (!channelRes.ok) {
    throw new Error(`Channel ${channelId} could not be accessed (${channelRes.status}).`);
  }

  const channel = (await channelRes.json()) as DiscordChannelRecord;
  if (channel.guild_id !== guildId || channel.type !== 0) {
    throw new Error(`Channel ${channelId} is not a valid text channel in this server.`);
  }

  onSubrequest?.();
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

  onSubrequest?.();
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
  payload: WebhookNotificationPayload,
  options?: SendWebhookOptions
): Promise<void> {
  const maxRetries = options?.maxRetries ?? 2;
  const sleep = options?.sleep ?? DEFAULT_SLEEP;
  const body = JSON.stringify({
    content: payload.content,
    embeds: payload.embeds,
    username: sanitizeWebhookName(payload.username),
    allowed_mentions: {
      roles: payload.roleIds ?? [],
      users: payload.userIds ?? []
    }
  });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    options?.onSubrequest?.();
    const res = await fetch(`${DISCORD_API_BASE}/webhooks/${webhookId}/${webhookToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });

    if (res.ok) {
      return;
    }

    const text = await res.text();
    const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res, text) : undefined;
    const isTransient = res.status === 429 || res.status >= 500;

    if (!isTransient || attempt === maxRetries) {
      throw new DiscordWebhookError(
        `Webhook send failed (${res.status}): ${text}`,
        res.status,
        retryAfterMs
      );
    }

    const backoffMs =
      res.status === 429 && retryAfterMs !== undefined
        ? Math.min(MAX_INLINE_RETRY_WAIT_MS, Math.max(100, retryAfterMs))
        : Math.min(MAX_INLINE_RETRY_WAIT_MS, 400 * Math.pow(2.5, attempt));
    await sleep(backoffMs);
  }
}

export class DiscordDmError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'DiscordDmError';
  }
}

function parseDiscordErrorCode(bodyText: string): number | undefined {
  try {
    const parsed = JSON.parse(bodyText) as { code?: number };
    return typeof parsed.code === 'number' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

export async function createDmChannel(
  botToken: string,
  userId: string,
  onSubrequest?: () => void
): Promise<string> {
  onSubrequest?.();
  const res = await fetch(`${DISCORD_API_BASE}/users/@me/channels`, {
    method: 'POST',
    headers: authHeaders(botToken),
    body: JSON.stringify({ recipient_id: userId })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new DiscordDmError(
      `Failed to open DM channel (${res.status}): ${text}`,
      res.status,
      parseDiscordErrorCode(text),
      res.status === 429 ? parseRetryAfterMs(res, text) : undefined
    );
  }

  const channel = (await res.json()) as { id?: string };
  if (!channel.id) {
    throw new DiscordDmError('Discord created a DM channel without returning an id.', 500);
  }
  return channel.id;
}

export async function sendDirectMessage(
  botToken: string,
  channelId: string,
  payload: {
    content?: string;
    embeds?: APIEmbed[];
    components?: unknown[];
    allowed_mentions?: { parse?: string[]; users?: string[]; roles?: string[] };
  },
  options?: SendWebhookOptions
): Promise<void> {
  const maxRetries = options?.maxRetries ?? 2;
  const sleep = options?.sleep ?? DEFAULT_SLEEP;
  const body = JSON.stringify({
    content: payload.content,
    embeds: payload.embeds,
    components: payload.components,
    allowed_mentions: payload.allowed_mentions
  });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    options?.onSubrequest?.();
    const res = await fetch(`${DISCORD_API_BASE}/channels/${channelId}/messages`, {
      method: 'POST',
      headers: authHeaders(botToken),
      body
    });

    if (res.ok) {
      return;
    }

    const text = await res.text();
    const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res, text) : undefined;
    const isTransient = res.status === 429 || res.status >= 500;

    if (!isTransient || attempt === maxRetries) {
      throw new DiscordDmError(
        `DM send failed (${res.status}): ${text}`,
        res.status,
        parseDiscordErrorCode(text),
        retryAfterMs
      );
    }

    const backoffMs =
      res.status === 429 && retryAfterMs !== undefined
        ? Math.min(MAX_INLINE_RETRY_WAIT_MS, Math.max(100, retryAfterMs))
        : Math.min(MAX_INLINE_RETRY_WAIT_MS, 400 * Math.pow(2.5, attempt));
    await sleep(backoffMs);
  }
}

export async function sendChannelMessage(
  botToken: string,
  channelId: string,
  payload: {
    content?: string;
    embeds?: APIEmbed[];
    components?: unknown[];
    allowed_mentions?: { parse?: string[]; users?: string[]; roles?: string[] };
  },
  options?: SendWebhookOptions
): Promise<void> {
  await sendDirectMessage(botToken, channelId, payload, options);
}

export async function verifyUserCanChatInChannel(params: {
  botToken: string;
  guildId: string;
  channelId: string;
  userId: string;
  memberRoles: string[];
  memberPermissions?: string;
}): Promise<{ allowed: boolean; reason?: string }> {
  const channelRes = await fetch(`${DISCORD_API_BASE}/channels/${params.channelId}`, {
    headers: authHeaders(params.botToken)
  });
  if (!channelRes.ok) {
    return {
      allowed: false,
      reason: `Could not verify permissions for <#${params.channelId}> (Discord returned ${channelRes.status}).`
    };
  }

  const channel = (await channelRes.json()) as {
    id: string;
    type: number;
    guild_id?: string;
    permission_overwrites?: DiscordPermissionOverwrite[];
  };
  if (channel.guild_id !== params.guildId) {
    return {
      allowed: false,
      reason: `<#${params.channelId}> does not belong to this server.`
    };
  }
  if (channel.type !== 0 && channel.type !== 5) {
    return {
      allowed: false,
      reason: `<#${params.channelId}> is not a text or announcement channel.`
    };
  }

  const rolesRes = await fetch(`${DISCORD_API_BASE}/guilds/${params.guildId}/roles`, {
    headers: authHeaders(params.botToken)
  });
  if (!rolesRes.ok) {
    return {
      allowed: false,
      reason: `Could not load server roles to verify chat permissions (Discord returned ${rolesRes.status}).`
    };
  }
  const guildRoles = (await rolesRes.json()) as DiscordRolePermissions[];
  const perm = computeChannelPermissions({
    guildId: params.guildId,
    userId: params.userId,
    memberRoles: params.memberRoles,
    memberPermissions: params.memberPermissions,
    guildRoles,
    overwrites: channel.permission_overwrites ?? []
  });

  if (!perm.canView || !perm.canSend) {
    return {
      allowed: false,
      reason: `You do not have permission to view and send messages in <#${params.channelId}>.`
    };
  }

  return { allowed: true };
}

export async function isBotInGuild(
  botToken: string,
  guildId: string,
  onSubrequest?: () => void
): Promise<boolean | null> {
  const cleanToken = botToken?.trim();
  if (!cleanToken || !guildId) {
    return null;
  }

  try {
    onSubrequest?.();
    const res = await fetch(`${DISCORD_API_BASE}/guilds/${guildId}`, {
      headers: authHeaders(cleanToken)
    });
    if (res.ok) {
      return true;
    }
    if (res.status === 403 || res.status === 404) {
      return false;
    }
    return null;
  } catch {
    return null;
  }
}

export interface DiscordGuildMemberSearchResult {
  user?: {
    id: string;
    username: string;
    global_name?: string | null;
  };
  nick?: string | null;
}

export async function searchGuildMembers(
  botToken: string,
  guildId: string,
  query: string,
  limit = 5
): Promise<DiscordGuildMemberSearchResult[]> {
  const cleanQuery = query.trim();
  if (!botToken?.trim() || !guildId || !cleanQuery) {
    return [];
  }

  try {
    const res = await fetch(
      `${DISCORD_API_BASE}/guilds/${guildId}/members/search?query=${encodeURIComponent(cleanQuery)}&limit=${limit}`,
      { headers: authHeaders(botToken) }
    );
    if (!res.ok) {
      return [];
    }
    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as DiscordGuildMemberSearchResult[]) : [];
  } catch {
    return [];
  }
}
