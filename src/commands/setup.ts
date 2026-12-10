import {
  ChannelType,
  EmbedBuilder,
  GuildMember,
  MessageFlags,
  SlashCommandBuilder
} from 'discord.js';
import { isBotAdmin } from '../discord/permissions.js';
import { ensureChannelWebhook, sendWebhookNotification } from '../discord/webhooks.js';
import { decryptSecret } from '../utils/crypto.js';
import type { SlashCommandModule } from './types.js';

function resolveChannelId(
  pickedChannelId: string | null,
  rawChannelId: string | null
): string | null {
  if (pickedChannelId) return pickedChannelId;
  if (rawChannelId && /^\d{17,22}$/.test(rawChannelId.trim())) {
    return rawChannelId.trim();
  }
  return null;
}

export const setupCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Quickly configure default notification channel and first GitHub account')
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Text channel to send notifications to')
        .addChannelTypes(ChannelType.GuildText)
    )
    .addStringOption((opt) =>
      opt
        .setName('channel_id')
        .setDescription('Raw Discord channel ID (alternative to channel picker)')
    )
    .addStringOption((opt) =>
      opt
        .setName('github_account')
        .setDescription('GitHub username or organization to track')
    )
    .addIntegerOption((opt) =>
      opt
        .setName('poll_interval')
        .setDescription('Polling interval in seconds (60-3600)')
        .setMinValue(60)
        .setMaxValue(3600)
    )
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const guildConfig = ctx.db.ensureGuildConfig(
      interaction.guildId,
      ctx.config.pollIntervalSeconds
    );
    const member = interaction.member as GuildMember | null;
    if (!isBotAdmin(member, guildConfig)) {
      await interaction.reply({
        content: 'You need Administrator, Manage Server, or the Bot Admin role to run `/setup`.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const picked = interaction.options.getChannel('channel');
    const rawId = interaction.options.getString('channel_id');
    const channelId = resolveChannelId(picked?.id ?? null, rawId);
    const githubLogin = interaction.options.getString('github_account')?.trim();
    const pollInterval = interaction.options.getInteger('poll_interval');

    if (!channelId && !githubLogin && !pollInterval) {
      await interaction.reply({
        content: 'Provide at least a `channel` (or `channel_id`), `github_account`, or `poll_interval`.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const summaryLines: string[] = [];

    if (channelId) {
      const ensured = await ensureChannelWebhook(
        ctx.client,
        interaction.guildId,
        channelId,
        ctx.config.encryptionKey,
        guildConfig.defaultWebhookId,
        guildConfig.defaultWebhookTokenEnc
      );
      ctx.db.setDefaultChannelWebhook(
        interaction.guildId,
        channelId,
        ensured.webhookId,
        ensured.webhookTokenEnc
      );
      summaryLines.push(`• Default channel set to <#${channelId}> (webhook auto-configured).`);
    }

    if (pollInterval) {
      ctx.db.setPollInterval(interaction.guildId, pollInterval);
      summaryLines.push(`• Poll interval set to **${pollInterval}s**.`);
    }

    if (githubLogin) {
      const existing = ctx.db.getTrackedAccountByLogin(interaction.guildId, githubLogin);
      if (existing) {
        summaryLines.push(`• GitHub account \`${existing.githubLogin}\` is already tracked.`);
      } else {
        const token = guildConfig.githubTokenEnc
          ? decryptSecret(guildConfig.githubTokenEnc, ctx.config.encryptionKey)
          : ctx.config.githubToken;
        const validated = await ctx.github.validateAccount(githubLogin, token);
        ctx.db.addTrackedAccount(interaction.guildId, validated.login, validated.accountType);
        summaryLines.push(
          `• Added GitHub ${validated.accountType} \`${validated.login}\` (baseline will sync silently on next poll).`
        );
      }
    }

    ctx.db.recordAuditLog({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      userTag: interaction.user.tag,
      action: 'SETUP_UPDATED',
      details: summaryLines.join(' ')
    });

    await interaction.editReply({
      content: `**Setup Updated**\n${summaryLines.join('\n')}\n\nNext: use \`/rule create\` to choose which events, repos, and role pings to send.`
    });
  }
};

export const channelCommand: SlashCommandModule = {
  data: new SlashCommandBuilder()
    .setName('channel')
    .setDescription('Manage the default notification channel and webhook')
    .addSubcommand((sub) =>
      sub
        .setName('set')
        .setDescription('Set the default notification channel (auto-creates a webhook)')
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Text channel')
            .addChannelTypes(ChannelType.GuildText)
        )
        .addStringOption((opt) =>
          opt.setName('channel_id').setDescription('Raw Discord channel ID')
        )
    )
    .addSubcommand((sub) =>
      sub.setName('test').setDescription('Send a test embed via the configured webhook')
    )
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used inside a Discord server.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const guildConfig = ctx.db.ensureGuildConfig(
      interaction.guildId,
      ctx.config.pollIntervalSeconds
    );
    const member = interaction.member as GuildMember | null;
    if (!isBotAdmin(member, guildConfig)) {
      await interaction.reply({
        content: 'You need Administrator, Manage Server, or the Bot Admin role to manage channels.',
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    const sub = interaction.options.getSubcommand();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (sub === 'set') {
      const picked = interaction.options.getChannel('channel');
      const rawId = interaction.options.getString('channel_id');
      const channelId = resolveChannelId(picked?.id ?? null, rawId);

      if (!channelId) {
        await interaction.editReply({
          content: 'Please provide a valid `channel` or numeric `channel_id`.'
        });
        return;
      }

      const ensured = await ensureChannelWebhook(
        ctx.client,
        interaction.guildId,
        channelId,
        ctx.config.encryptionKey,
        guildConfig.defaultWebhookId,
        guildConfig.defaultWebhookTokenEnc
      );
      ctx.db.setDefaultChannelWebhook(
        interaction.guildId,
        channelId,
        ensured.webhookId,
        ensured.webhookTokenEnc
      );

      ctx.db.recordAuditLog({
        guildId: interaction.guildId,
        userId: interaction.user.id,
        userTag: interaction.user.tag,
        action: 'CHANNEL_SET',
        details: `Set default notification channel to <#${channelId}>`
      });

      await interaction.editReply({
        content: `Default notification channel set to <#${channelId}>. Webhook is ready.`
      });
      return;
    }

    if (sub === 'test') {
      if (!guildConfig.defaultChannelId) {
        await interaction.editReply({
          content: 'No default channel is configured yet. Run `/channel set` first.'
        });
        return;
      }

      const ensured = await ensureChannelWebhook(
        ctx.client,
        interaction.guildId,
        guildConfig.defaultChannelId,
        ctx.config.encryptionKey,
        guildConfig.defaultWebhookId,
        guildConfig.defaultWebhookTokenEnc
      );

      if (
        ensured.webhookId !== guildConfig.defaultWebhookId ||
        ensured.webhookTokenEnc !== guildConfig.defaultWebhookTokenEnc
      ) {
        ctx.db.setDefaultChannelWebhook(
          interaction.guildId,
          guildConfig.defaultChannelId,
          ensured.webhookId,
          ensured.webhookTokenEnc
        );
      }

      const token = decryptSecret(ensured.webhookTokenEnc, ctx.config.encryptionKey);
      const testEmbed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Webhook Test Successful')
        .setDescription('GitHub Notification Bot is connected and ready to deliver embeds here.')
        .setTimestamp(new Date());

      await sendWebhookNotification(ensured.webhookId, token, {
        embeds: [testEmbed]
      });

      await interaction.editReply({
        content: `Test notification sent to <#${guildConfig.defaultChannelId}>.`
      });
    }
  }
};
