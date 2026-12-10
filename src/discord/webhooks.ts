import fs from 'node:fs';
import path from 'node:path';
import {
  ChannelType,
  PermissionsBitField,
  WebhookClient,
  type Client,
  type EmbedBuilder,
  type TextChannel
} from 'discord.js';
import { encryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';

const ICON_PATH = path.resolve(process.cwd(), 'assets', 'bot-icon.png');

function loadBotIconBuffer(): Buffer | undefined {
  try {
    if (fs.existsSync(ICON_PATH)) {
      return fs.readFileSync(ICON_PATH);
    }
  } catch (error) {
    logger.warn('Could not read assets/bot-icon.png for webhook avatar:', error);
  }
  return undefined;
}

export interface EnsuredWebhook {
  webhookId: string;
  webhookTokenEnc: string;
}

/**
 * Verifies an existing webhook or creates a new one in the target text channel.
 * The webhook token is returned AES-256-GCM encrypted and never logged.
 */
export async function ensureChannelWebhook(
  client: Client,
  guildId: string,
  channelId: string,
  encryptionKey: Buffer,
  existingWebhookId?: string | null,
  existingWebhookTokenEnc?: string | null,
  webhookName = 'GitHub Updates'
): Promise<EnsuredWebhook> {
  const guild = await client.guilds.fetch(guildId);
  const channel = await guild.channels.fetch(channelId);

  if (!channel || channel.type !== ChannelType.GuildText) {
    throw new Error(`Channel ${channelId} is not a valid text channel in this server.`);
  }

  const textChannel = channel as TextChannel;
  const me = guild.members.me ?? (await guild.members.fetchMe());
  const perms = textChannel.permissionsFor(me);

  if (!perms?.has(PermissionsBitField.Flags.ManageWebhooks)) {
    throw new Error(
      `Missing "Manage Webhooks" permission in <#${channelId}>. Please grant it to the bot.`
    );
  }

  const webhooks = await textChannel.fetchWebhooks();

  if (existingWebhookId && existingWebhookTokenEnc) {
    const existing = webhooks.get(existingWebhookId);
    if (existing && existing.token) {
      return {
        webhookId: existing.id,
        webhookTokenEnc: existingWebhookTokenEnc
      };
    }
  }

  // Reuse an existing bot-owned webhook in the channel if one exists
  const botOwned = webhooks.find(
    (wh) => wh.owner?.id === client.user?.id && wh.token
  );
  if (botOwned && botOwned.token) {
    return {
      webhookId: botOwned.id,
      webhookTokenEnc: encryptSecret(botOwned.token, encryptionKey)
    };
  }

  const avatar = loadBotIconBuffer();
  const created = await textChannel.createWebhook({
    name: webhookName.slice(0, 80) || 'GitHub Updates',
    avatar,
    reason: 'Auto-created by GitHub Notification Bot'
  });

  if (!created.token) {
    throw new Error('Discord created the webhook without returning a token.');
  }

  return {
    webhookId: created.id,
    webhookTokenEnc: encryptSecret(created.token, encryptionKey)
  };
}

export async function sendWebhookNotification(
  webhookId: string,
  webhookToken: string,
  payload: {
    content?: string;
    embeds: EmbedBuilder[];
    username?: string;
    roleIds?: string[];
  }
): Promise<void> {
  const webhookClient = new WebhookClient({ id: webhookId, token: webhookToken });
  try {
    await webhookClient.send({
      content: payload.content,
      embeds: payload.embeds,
      username: payload.username,
      allowedMentions: {
        roles: payload.roleIds ?? []
      }
    });
  } finally {
    webhookClient.destroy();
  }
}
