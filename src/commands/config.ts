import { isBotAdmin, isStrictAdmin } from '../discord/permissions.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeStrictAdminPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import { InteractionResponseType } from '../discord/types.js';
import { getDefaultPollInterval, getEncryptionKey } from '../env.js';
import { encryptSecret } from '../utils/crypto.js';
import {
  autocompleteResult,
  ephemeralText,
  getActorIdentity,
  getBooleanOption,
  getFocusedOption,
  getIntegerOption,
  getStringOption,
  getSubcommandAndOptions,
  jsonResponse,
  type CommandHandler
} from './types.js';

export const GITHUB_TOKEN_MODAL_ID = 'config_github_token_modal';
const GITHUB_TOKEN_INPUT_ID = 'github_pat_input';

export const configCommand: CommandHandler = {
  name: 'config',
  async autocomplete(interaction, ctx) {
    const { subcommand, options } = getSubcommandAndOptions(interaction);
    const focused = getFocusedOption(options);
    if (subcommand !== 'branch' || !focused || focused.name !== 'branch') {
      return autocompleteResult([]);
    }

    const query = focused.value.toLowerCase();
    const deployed = await ctx.db.listDeployedBranches();
    const choices: Array<{ name: string; value: string }> = [
      { name: 'release (default stable)', value: 'release' },
      ...deployed
        .filter((b) => b.branch.toLowerCase() !== 'release')
        .map((b) => ({
          name: `${b.branch} (beta preview)`,
          value: b.branch
        }))
    ];

    return autocompleteResult(
      choices.filter((c) => c.name.toLowerCase().includes(query)).slice(0, 25)
    );
  },

  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const scopeId = scope.scopeId;
    const guildConfig = await ctx.db.ensureGuildConfig(
      scopeId,
      scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );
    const { subcommand, options } = getSubcommandAndOptions(interaction);
    const actor = getActorIdentity(interaction);

    if (scope.isDm) {
      if (subcommand === 'branch') {
        const requested = getStringOption(options, 'branch')?.trim();
        const deployed = await ctx.db.listDeployedBranches();
        const available = [
          'release',
          ...deployed.map((b) => b.branch).filter((b) => b !== 'release')
        ];

        if (!requested) {
          return ephemeralText(
            `Your DM bot branch: \`${guildConfig.deployBranch}\`\nAvailable branches: ${available.map((b) => `\`${b}\``).join(', ')}`
          );
        }

        if (requested.toLowerCase() === 'release') {
          await ctx.db.setGuildDeployBranch(scopeId, 'release');
          await ctx.db.recordAuditLog({
            guildId: scopeId,
            userId: actor.userId,
            userTag: actor.userTag,
            action: 'DEPLOY_BRANCH_UPDATED',
            details: 'Switched DM bot branch to release'
          });
          return ephemeralText('Your DM bot branch set to **`release`** (default stable).');
        }

        const target = await ctx.db.getDeployedBranch(requested);
        if (!target) {
          return ephemeralText(
            `Branch \`${requested}\` is not currently deployed.\nAvailable branches: ${available.map((b) => `\`${b}\``).join(', ')}`
          );
        }

        await ctx.db.setGuildDeployBranch(scopeId, target.branch);
        await ctx.db.recordAuditLog({
          guildId: scopeId,
          userId: actor.userId,
          userTag: actor.userTag,
          action: 'DEPLOY_BRANCH_UPDATED',
          details: `Switched DM bot branch to ${target.branch}`
        });

        return ephemeralText(
          `Your DM bot branch set to **\`${target.branch}\`**. It will automatically revert to \`release\` when that branch is merged or deleted.`
        );
      }

      if (subcommand === 'poll-interval') {
        return ephemeralText(
          'Personal DM polling is fixed at **10 minutes (600 seconds)** to protect rate limits.'
        );
      }

      if (subcommand === 'admin-role') {
        return ephemeralText('Bot Admin roles only apply in Discord servers.');
      }

      if (subcommand === 'dev-role') {
        return ephemeralText('Developer roles only apply in Discord servers.');
      }

      if (subcommand === 'github-token') {
        const clear = getBooleanOption(options, 'clear') ?? false;
        if (clear) {
          await ctx.db.setGuildGithubToken(scopeId, null);
          await ctx.db.recordAuditLog({
            guildId: scopeId,
            userId: actor.userId,
            userTag: actor.userTag,
            action: 'GITHUB_TOKEN_CLEARED',
            details: 'Cleared personal DM GitHub Personal Access Token'
          });
          return ephemeralText(
            'Cleared your stored GitHub PAT. Note: DM polling is paused until you set a personal GitHub PAT again.'
          );
        }

        return jsonResponse({
          type: InteractionResponseType.MODAL,
          data: {
            custom_id: GITHUB_TOKEN_MODAL_ID,
            title: 'Configure Personal GitHub PAT',
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 4,
                    custom_id: GITHUB_TOKEN_INPUT_ID,
                    label: 'GitHub PAT (encrypted at rest, never shown)',
                    style: 1,
                    placeholder: 'ghp_... or github_pat_...',
                    required: true
                  }
                ]
              }
            ]
          }
        });
      }

      return ephemeralText('Unknown config subcommand.');
    }

    const guildId = scopeId;

    if (subcommand === 'poll-interval') {
      if (!isBotAdmin(interaction.member, guildConfig)) {
        return ephemeralText(
          'You need Administrator, Manage Server, or the Bot Admin role to change poll interval.'
        );
      }

      const seconds = getIntegerOption(options, 'seconds');
      if (!seconds) {
        return ephemeralText('Please provide a valid `seconds` value (120-3600).');
      }

      await ctx.db.setPollInterval(guildId, seconds);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'POLL_INTERVAL_UPDATED',
        details: `Set poll interval to ${seconds}s`
      });

      return ephemeralText(`Polling interval updated to **${seconds} seconds**.`);
    }

    if (subcommand === 'dev-role') {
      if (!isStrictAdmin(interaction.member)) {
        return ephemeralText(
          'Only a Discord **Administrator** can manage the Developer Role.'
        );
      }
      const clear = getBooleanOption(options, 'clear') ?? false;
      const roleId = clear ? null : (getStringOption(options, 'role') ?? null);
      await ctx.db.setDevRole(guildId, roleId);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'DEV_ROLE_UPDATED',
        details: roleId ? `Set Developer role to ${roleId}` : 'Cleared Developer role'
      });

      return ephemeralText(
        roleId
          ? `Developer Role set to <@&${roleId}>. Members with this role can now use \`/dev\` in this server (without gaining rule/admin permissions).`
          : 'Cleared Developer Role. Only Server Admins can use `/dev` in this server until a Developer Role is set.'
      );
    }

    if (!isStrictAdmin(interaction.member)) {
      return ephemeralText(
        'Only a Discord **Administrator** can manage the Bot Admin role or GitHub token.'
      );
    }

    if (subcommand === 'admin-role') {
      const roleId = getStringOption(options, 'role');
      await ctx.db.setAdminRole(guildId, roleId ?? null);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'ADMIN_ROLE_UPDATED',
        details: roleId ? `Set Bot Admin role to ${roleId}` : 'Cleared Bot Admin role'
      });

      return ephemeralText(
        roleId ? `Bot Admin role set to <@&${roleId}>.` : 'Cleared custom Bot Admin role.'
      );
    }

    if (subcommand === 'github-token') {
      const clear = getBooleanOption(options, 'clear') ?? false;
      if (clear) {
        await ctx.db.setGuildGithubToken(guildId, null);
        await ctx.db.recordAuditLog({
          guildId,
          userId: actor.userId,
          userTag: actor.userTag,
          action: 'GITHUB_TOKEN_CLEARED',
          details: 'Cleared server GitHub Personal Access Token'
        });
        return ephemeralText('Cleared the stored GitHub token for this server.');
      }

      return jsonResponse({
        type: InteractionResponseType.MODAL,
        data: {
          custom_id: GITHUB_TOKEN_MODAL_ID,
          title: 'Configure GitHub Personal Access Token',
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: GITHUB_TOKEN_INPUT_ID,
                  label: 'GitHub PAT (encrypted at rest, never shown)',
                  style: 1,
                  placeholder: 'ghp_... or github_pat_...',
                  required: true
                }
              ]
            }
          ]
        }
      });
    }

    if (subcommand === 'branch') {
      const requested = getStringOption(options, 'branch')?.trim();
      const deployed = await ctx.db.listDeployedBranches();
      const available = ['release', ...deployed.map((b) => b.branch).filter((b) => b !== 'release')];

      if (!requested) {
        return ephemeralText(
          `Current server bot branch: \`${guildConfig.deployBranch}\`\nAvailable branches: ${available.map((b) => `\`${b}\``).join(', ')}`
        );
      }

      if (requested.toLowerCase() === 'release') {
        await ctx.db.setGuildDeployBranch(guildId, 'release');
        await ctx.db.recordAuditLog({
          guildId,
          userId: actor.userId,
          userTag: actor.userTag,
          action: 'DEPLOY_BRANCH_UPDATED',
          details: 'Switched server bot branch to release'
        });
        return ephemeralText('Server bot branch set to **`release`** (default stable).');
      }

      const target = await ctx.db.getDeployedBranch(requested);
      if (!target) {
        return ephemeralText(
          `Branch \`${requested}\` is not currently deployed.\nAvailable branches: ${available.map((b) => `\`${b}\``).join(', ')}`
        );
      }

      await ctx.db.setGuildDeployBranch(guildId, target.branch);
      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'DEPLOY_BRANCH_UPDATED',
        details: `Switched server bot branch to ${target.branch}`
      });

      return ephemeralText(
        `Server bot branch set to **\`${target.branch}\`**. It will automatically revert to \`release\` when that branch is merged or deleted.`
      );
    }

    return ephemeralText('Unknown config subcommand.');
  },

  async handleModal(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope || interaction.data?.custom_id !== GITHUB_TOKEN_MODAL_ID) {
      return ephemeralText('Invalid modal submission.');
    }

    if (!hasScopeStrictAdminPermission(interaction)) {
      return ephemeralText('Only a Discord Administrator can set the GitHub token.');
    }

    const tokenValue = interaction.data?.components
      ?.flatMap((row) => row.components)
      .find((c) => c.custom_id === GITHUB_TOKEN_INPUT_ID)
      ?.value?.trim();

    if (!tokenValue) {
      return ephemeralText('Token cannot be empty.');
    }

    const encryptionKey = await getEncryptionKey(ctx.env);
    const encrypted = await encryptSecret(tokenValue, encryptionKey);
    await ctx.db.ensureGuildConfig(
      scope.scopeId,
      scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );
    await ctx.db.setGuildGithubToken(scope.scopeId, encrypted);

    const actor = getActorIdentity(interaction);
    await ctx.db.recordAuditLog({
      guildId: scope.scopeId,
      userId: actor.userId,
      userTag: actor.userTag,
      action: 'GITHUB_TOKEN_SET',
      details: scope.isDm
        ? 'Updated personal DM GitHub Personal Access Token (value redacted)'
        : 'Updated server GitHub Personal Access Token (value redacted)'
    });

    return ephemeralText(
      'GitHub token encrypted and saved securely. It will never be displayed in any command or log.'
    );
  }
};
