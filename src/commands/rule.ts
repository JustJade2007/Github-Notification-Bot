import {
  ALL_EVENT_TYPES,
  type AccountScope,
  type BranchMode,
  type EventType,
  type RepoMode
} from '../db/types.js';
import {
  DiscordDmError,
  createDmChannel,
  editInteractionResponse,
  ensureChannelWebhook,
  searchGuildMembers,
  sendDirectMessage,
  sendWebhookNotification
} from '../discord/api.js';
import {
  buildUpdateEmbeds,
  formatPingMentions,
  PRESET_COLORS,
  renderMessageContent,
  resolveColorHex
} from '../discord/embeds.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeAdminPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import { getDefaultPollInterval, getEncryptionKey, getMaxRulesPerGuild } from '../env.js';
import { matchRules } from '../rules/matcher.js';
import { buildSimulatedUpdate, explainRuleMismatch } from '../rules/simulator.js';
import { decryptSecret } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';
import {
  autocompleteResult,
  deferredEphemeral,
  ephemeralEmbed,
  ephemeralText,
  getActorIdentity,
  getBooleanOption,
  getFocusedOption,
  getIntegerOption,
  getStringOption,
  getSubcommandAndOptions,
  type CommandHandler
} from './types.js';
import { ruleToDraft, startRuleBuilder, startRulePicker } from './ui.js';

function parseEventsInput(raw: string): EventType[] {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'all' || trimmed === '*') {
    return [...ALL_EVENT_TYPES];
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const valid = new Set<EventType>();
  for (const part of parts) {
    if ((ALL_EVENT_TYPES as readonly string[]).includes(part)) {
      valid.add(part as EventType);
    } else {
      throw new Error(
        `Unknown event "${part}". Valid events: ${ALL_EVENT_TYPES.join(', ')}, or "all".`
      );
    }
  }
  if (valid.size === 0) {
    throw new Error(`Specify at least one event (${ALL_EVENT_TYPES.join(', ')}, or "all").`);
  }
  return [...valid];
}

export function resolveDefaultRepoMode(
  explicitMode: RepoMode | null,
  repoList: string[]
): RepoMode {
  if (explicitMode) return explicitMode;
  return repoList.length > 0 ? 'include' : 'all';
}

export function resolveDefaultBranchMode(
  explicitMode: BranchMode | null,
  branchFilter: string | null
): BranchMode {
  if (explicitMode) return explicitMode;
  return branchFilter && branchFilter.trim().length > 0 ? 'include' : 'default';
}

function parseCsvList(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseRoleIds(primaryRoleId: string | null, extraRolesRaw: string | null): string[] {
  const ids = new Set<string>();
  if (primaryRoleId) ids.add(primaryRoleId);
  if (extraRolesRaw) {
    for (const token of extraRolesRaw.split(/[\s,]+/)) {
      const cleaned = token.replace(/[<@&>]/g, '').trim();
      if (/^\d{17,22}$/.test(cleaned)) {
        ids.add(cleaned);
      }
    }
  }
  return [...ids];
}

async function resolveUserIds(
  primaryUserId: string | null,
  extraUsersRaw: string | null,
  botToken: string,
  guildId: string
): Promise<string[]> {
  const ids = new Set<string>();
  if (primaryUserId) ids.add(primaryUserId);
  if (!extraUsersRaw) return [...ids];

  const tokens = extraUsersRaw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  for (const rawToken of tokens) {
    const strippedMention = rawToken.replace(/^<@!?(\d{17,22})>$/, '$1').trim();
    if (/^\d{17,22}$/.test(strippedMention)) {
      ids.add(strippedMention);
      continue;
    }

    const query = rawToken.replace(/^@/, '').trim();
    if (!query) continue;

    const members = await searchGuildMembers(botToken, guildId, query, 5);
    if (members.length === 0) continue;

    const lower = query.toLowerCase();
    const exactMatch = members.find((m) => {
      const username = m.user?.username?.toLowerCase();
      const globalName = m.user?.global_name?.toLowerCase();
      const nick = m.nick?.toLowerCase();
      return username === lower || globalName === lower || nick === lower;
    });

    const chosen = exactMatch ?? (members.length === 1 ? members[0] : undefined);
    if (chosen?.user?.id) {
      ids.add(chosen.user.id);
    }
  }

  return [...ids];
}

export const ruleCommand: CommandHandler = {
  name: 'rule',
  async autocomplete(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) return autocompleteResult([]);
    const { options } = getSubcommandAndOptions(interaction);
    const focused = getFocusedOption(options);
    if (!focused) return autocompleteResult([]);
    const query = focused.value.toLowerCase();

    if (focused.name === 'account') {
      const accounts = await ctx.db.listTrackedAccounts(scope.scopeId);
      return autocompleteResult(
        accounts
          .filter((a) => a.githubLogin.toLowerCase().includes(query))
          .slice(0, 25)
          .map((a) => ({ name: a.githubLogin, value: a.githubLogin }))
      );
    }

    if (focused.name === 'rule') {
      const rules = await ctx.db.listRulesForGuild(scope.scopeId);
      return autocompleteResult(
        rules
          .filter((r) => r.name.toLowerCase().includes(query))
          .slice(0, 25)
          .map((r) => ({
            name: `${r.name} (${r.accountLogin ?? r.accountId}) [${r.enabled ? 'ON' : 'OFF'}]`,
            value: r.name
          }))
      );
    }

    if (focused.name === 'color') {
      const choices = Object.entries(PRESET_COLORS)
        .filter(
          ([key, val]) =>
            key.includes(query) ||
            val.label.toLowerCase().includes(query) ||
            val.hex.toLowerCase().includes(query)
        )
        .map(([_key, val]) => ({
          name: `${val.label} (${val.hex})`,
          value: val.hex
        }));

      const customHex = resolveColorHex(focused.value);
      if (customHex && !choices.some((c) => c.value === customHex)) {
        choices.unshift({ name: `Custom (${customHex})`, value: customHex });
      }
      return autocompleteResult(choices.slice(0, 25));
    }

    return autocompleteResult([]);
  },

  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const guildId = scope.scopeId;
    const isDm = scope.isDm;
    const guildConfig = await ctx.db.ensureGuildConfig(
      guildId,
      isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );
    const { subcommand, options } = getSubcommandAndOptions(interaction);

    if (subcommand === 'list') {
      const rules = await ctx.db.listRulesForGuild(guildId);
      if (rules.length === 0) {
        return ephemeralText('No notification rules configured yet.');
      }
      const activeSnoozes = await ctx.db.listActiveSnoozes(guildId);
      const ruleSnoozeMap = new Map(
        activeSnoozes
          .filter((s) => s.targetType === 'rule')
          .map((s) => [s.targetValue, s])
      );

      return ephemeralEmbed({
        color: 0x5865f2,
        title: `Notification Rules (${rules.length})`,
        description: rules
          .slice(0, 15)
          .map((r) => {
            const status = r.enabled ? 'Enabled' : 'Disabled';
            const snooze = ruleSnoozeMap.get(String(r.id));
            const snoozeBadge = snooze
              ? ` • Snoozed (${snooze.mode === 'queue' ? 'Queue' : 'Ignore'} until <t:${Math.floor(Date.parse(snooze.snoozeUntil) / 1000)}:R>)`
              : '';
            const targetChannel = r.channelId ?? guildConfig.defaultChannelId;
            const channelText = isDm
              ? 'Direct Messages'
              : targetChannel
                ? `<#${targetChannel}>`
                : 'No channel';
            const repoText =
              r.repoMode === 'all'
                ? 'All repos'
                : `${r.repoMode}: ${r.repoList.join(', ') || 'none'}`;
            const pingsText = formatPingMentions(r.roleIds, r.userIds ?? []) || 'None';
            const branchText =
              r.branchMode === 'default'
                ? 'primary branch'
                : r.branchMode === 'all'
                  ? 'all branches'
                  : `${r.branchMode}: \`${r.branchFilter ?? 'none'}\``;
            const cooldownText =
              r.pingCooldownMinutes > 0 ? `${r.pingCooldownMinutes}m` : 'Off';
            const scopeText =
              r.accountScope === 'activity' ? "user's edits" : "user's repos";
            const deliveryLine = isDm
              ? `Delivery: ${channelText} • Branches: ${branchText}`
              : `Channel: ${channelText} • Pings: ${pingsText} (Cooldown: ${cooldownText}) • Branches: ${branchText}`;
            return [
              `**${r.name}** [${status}${snoozeBadge}] — Account: \`${r.accountLogin ?? r.accountId}\` (${scopeText})`,
              `Events: \`${r.events.join(', ')}\` • Repos: ${repoText}`,
              deliveryLine
            ].join('\n');
          })
          .join('\n\n')
      });
    }

    if (!hasScopeAdminPermission(interaction, guildConfig)) {
      return ephemeralText(
        'You need Administrator, Manage Server, or the Bot Admin role to modify rules.'
      );
    }

    if (subcommand === 'create') {
      const nameOpt = (getStringOption(options, 'name') ?? '').trim();
      const accountOpt = (getStringOption(options, 'account') ?? '').trim();
      const eventsOpt = (getStringOption(options, 'events') ?? '').trim();

      if (!nameOpt || !accountOpt || !eventsOpt) {
        const repoList = parseCsvList(getStringOption(options, 'repos'));
        const explicitRepoMode = getStringOption(options, 'repo_mode') as RepoMode | null;
        const branchFilter = getStringOption(options, 'branch_filter')?.trim() || null;
        const explicitBranchMode = getStringOption(options, 'branch_mode') as BranchMode | null;
        const rawColor = getStringOption(options, 'color')?.trim() || null;
        const pickedChannel = getStringOption(options, 'channel');
        const rawChannelId = getStringOption(options, 'channel_id')?.trim() || null;
        const channelId =
          pickedChannel ?? (rawChannelId && /^\d{17,22}$/.test(rawChannelId) ? rawChannelId : null);

        let parsedEvents: EventType[] = ['commits'];
        if (eventsOpt) {
          try {
            parsedEvents = parseEventsInput(eventsOpt);
          } catch {
            parsedEvents = ['commits'];
          }
        }

        const accountScope =
          (getStringOption(options, 'account_scope') as AccountScope | null) ?? 'repos';
        return startRuleBuilder(interaction, ctx, {
          mode: 'create',
          name: nameOpt,
          accountLogin: accountOpt,
          accountScope,
          events: parsedEvents,
          repoMode: resolveDefaultRepoMode(explicitRepoMode, repoList),
          repoList,
          branchMode: resolveDefaultBranchMode(explicitBranchMode, branchFilter),
          branchFilter,
          includePrereleases: getBooleanOption(options, 'include_prereleases') ?? false,
          roleIds: isDm
            ? []
            : parseRoleIds(
                getStringOption(options, 'role'),
                getStringOption(options, 'extra_roles')
              ),
          userIds: isDm
            ? []
            : await resolveUserIds(
                getStringOption(options, 'user'),
                getStringOption(options, 'extra_users'),
                ctx.env.DISCORD_TOKEN,
                guildId
              ),
          pingCooldownMinutes: isDm ? 0 : (getIntegerOption(options, 'ping_cooldown') ?? 30),
          channelId: isDm ? null : channelId,
          embedColor: rawColor ? resolveColorHex(rawColor) : null,
          showPreviews: getBooleanOption(options, 'show_previews') ?? true,
          messageTemplate: getStringOption(options, 'message_template')?.trim() || null,
          webhookName: isDm ? null : getStringOption(options, 'webhook_name')?.trim() || null,
          imageUrl: getStringOption(options, 'image_url')?.trim() || null,
          enabled: true
        });
      }
    }

    if (subcommand === 'edit') {
      const ruleNameOpt = (getStringOption(options, 'rule') ?? '').trim();
      if (!ruleNameOpt) {
        return startRulePicker(interaction, ctx);
      }

      const hasEditField = options.some((o) => o.name !== 'rule');
      if (!hasEditField) {
        const existingRule = await ctx.db.getRuleByName(guildId, ruleNameOpt);
        if (!existingRule) {
          return ephemeralText(`Rule \`${ruleNameOpt}\` was not found.`);
        }
        return startRuleBuilder(interaction, ctx, ruleToDraft(existingRule));
      }
    }

    ctx.executionCtx.waitUntil(
      (async () => {
        try {
          const actor = getActorIdentity(interaction);

          if (subcommand === 'create') {
            const name = (getStringOption(options, 'name') ?? '').trim();
            const accountLogin = (getStringOption(options, 'account') ?? '').trim();
            const accountScope =
              (getStringOption(options, 'account_scope') as AccountScope | null) ?? 'repos';
            const eventsRaw = getStringOption(options, 'events') ?? '';
            const repoList = parseCsvList(getStringOption(options, 'repos'));
            const explicitRepoMode = getStringOption(options, 'repo_mode') as RepoMode | null;
            const repoMode = resolveDefaultRepoMode(explicitRepoMode, repoList);
            const branchFilter = getStringOption(options, 'branch_filter')?.trim() || null;
            const explicitBranchMode = getStringOption(options, 'branch_mode') as BranchMode | null;
            const branchMode = resolveDefaultBranchMode(explicitBranchMode, branchFilter);
            const includePrereleases = getBooleanOption(options, 'include_prereleases') ?? false;
            const roleId = getStringOption(options, 'role');
            const extraRoles = getStringOption(options, 'extra_roles');
            const roleIds = isDm ? [] : parseRoleIds(roleId, extraRoles);
            const userIdOpt = getStringOption(options, 'user');
            const extraUsers = getStringOption(options, 'extra_users');
            const userIds = isDm
              ? []
              : await resolveUserIds(userIdOpt, extraUsers, ctx.env.DISCORD_TOKEN, guildId);
            const pingCooldownMinutes = isDm ? 0 : (getIntegerOption(options, 'ping_cooldown') ?? 30);
            const messageTemplate = getStringOption(options, 'message_template')?.trim() || null;
            const rawColor = getStringOption(options, 'color')?.trim() || null;
            let embedColor: string | null = null;
            if (rawColor) {
              embedColor = resolveColorHex(rawColor);
              if (!embedColor) {
                await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                  content: `Invalid color \`${rawColor}\`. Choose a preset (${Object.keys(PRESET_COLORS).join(', ')}) or a 6-digit hex code like \`#5865F2\`.`
                });
                return;
              }
            }
            const pickedChannel = getStringOption(options, 'channel');
            const rawChannelId = getStringOption(options, 'channel_id')?.trim() || null;
            const webhookName = isDm ? null : getStringOption(options, 'webhook_name')?.trim() || null;
            const showPreviews = getBooleanOption(options, 'show_previews') ?? true;
            const rawImageUrl = getStringOption(options, 'image_url')?.trim() || null;
            if (rawImageUrl && !rawImageUrl.startsWith('https://')) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: 'Invalid `image_url`: it must start with `https://`.'
              });
              return;
            }

            if (await ctx.db.getRuleByName(guildId, name)) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `A rule named \`${name}\` already exists.`
              });
              return;
            }

            const maxRules = getMaxRulesPerGuild(ctx.env);
            const currentRules = await ctx.db.listRulesForGuild(guildId);
            if (currentRules.length >= maxRules) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `This server has reached the maximum of **${maxRules}** notification rules. Delete an unused rule with \`/rule delete\` first.`
              });
              return;
            }

            const account = await ctx.db.getTrackedAccountByLogin(guildId, accountLogin);
            if (!account) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `GitHub account \`${accountLogin}\` is not tracked. Add it first with \`/account add\`.`
              });
              return;
            }

            if (repoMode !== 'all' && repoList.length === 0) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `When \`repo_mode\` is \`${repoMode}\`, you must specify \`repos\`.`
              });
              return;
            }

            if ((branchMode === 'include' || branchMode === 'exclude') && !branchFilter) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `When \`branch_mode\` is \`${branchMode}\`, you must specify \`branch_filter\`.`
              });
              return;
            }

            const events = parseEventsInput(eventsRaw);

            let overrideChannelId: string | null = null;
            let overrideWebhookId: string | null = null;
            let overrideWebhookTokenEnc: string | null = null;

            if (!isDm) {
              if (pickedChannel) {
                overrideChannelId = pickedChannel;
              } else if (rawChannelId && /^\d{17,22}$/.test(rawChannelId)) {
                overrideChannelId = rawChannelId;
              }
            }

            if (overrideChannelId) {
              const encryptionKey = await getEncryptionKey(ctx.env);
              const ensured = await ensureChannelWebhook(
                ctx.env.DISCORD_TOKEN,
                ctx.env.DISCORD_CLIENT_ID,
                guildId,
                overrideChannelId,
                encryptionKey,
                null,
                null,
                webhookName ?? 'GitHub Updates'
              );
              overrideWebhookId = ensured.webhookId;
              overrideWebhookTokenEnc = ensured.webhookTokenEnc;
            }

            const created = await ctx.db.createRule({
              guildId,
              accountId: account.id,
              accountScope,
              name,
              repoMode,
              repoList,
              events,
              branchMode,
              branchFilter,
              includePrereleases,
              roleIds,
              userIds,
              pingCooldownMinutes,
              messageTemplate,
              embedColor,
              showPreviews,
              imageUrl: rawImageUrl,
              webhookName,
              channelId: overrideChannelId,
              webhookId: overrideWebhookId,
              webhookTokenEnc: overrideWebhookTokenEnc
            });

            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'RULE_CREATED',
              details: `Created rule "${created.name}" for ${account.githubLogin} (${events.join(', ')})`
            });

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Created rule **${created.name}** for \`${account.githubLogin}\` tracking \`${events.join(', ')}\`.`
            });
            return;
          }

          const ruleName = (getStringOption(options, 'rule') ?? '').trim();
          const existing = await ctx.db.getRuleByName(guildId, ruleName);
          if (!existing) {
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Rule \`${ruleName}\` was not found.`
            });
            return;
          }

          if (subcommand === 'toggle') {
            const updated = (await ctx.db.updateRule(existing.id, {
              enabled: !existing.enabled
            }))!;
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'RULE_TOGGLED',
              details: `${updated.enabled ? 'Enabled' : 'Disabled'} rule "${updated.name}"`
            });
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Rule **${updated.name}** is now **${updated.enabled ? 'Enabled' : 'Disabled'}**.`
            });
            return;
          }

          if (subcommand === 'delete') {
            await ctx.db.deleteRule(guildId, existing.id);
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'RULE_DELETED',
              details: `Deleted rule "${existing.name}"`
            });
            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Deleted rule **${existing.name}**.`
            });
            return;
          }

          if (subcommand === 'test') {
            const eventType = getStringOption(options, 'event') as EventType | null;
            if (!eventType || !(ALL_EVENT_TYPES as readonly string[]).includes(eventType)) {
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `Please choose a valid \`event\` (${ALL_EVENT_TYPES.join(', ')}).`
              });
              return;
            }

            const accountLogin = existing.accountLogin ?? 'github';
            const repoInput =
              getStringOption(options, 'repo')?.trim() ||
              (existing.repoMode === 'include' ? existing.repoList[0] : null) ||
              'sample-repo';
            const branchInput = getStringOption(options, 'branch')?.trim() || null;
            const prerelease = getBooleanOption(options, 'prerelease') ?? false;
            const sendToChannel = getBooleanOption(options, 'send') ?? false;

            const encryptionKey = await getEncryptionKey(ctx.env);
            const ghToken = guildConfig.githubTokenEnc
              ? await decryptSecret(guildConfig.githubTokenEnc, encryptionKey)
              : isDm
                ? undefined
                : ctx.env.GITHUB_TOKEN?.trim() || undefined;

            const fullRepo = repoInput.includes('/') ? repoInput : `${accountLogin}/${repoInput}`;
            const defaultBranch =
              (await ctx.github.fetchRepoDefaultBranch(fullRepo, ghToken).catch(() => null)) ??
              'main';

            const simulated = buildSimulatedUpdate({
              accountLogin,
              repoInput,
              eventType,
              branch: branchInput ?? defaultBranch,
              defaultBranch,
              isPrerelease: prerelease
            });

            const matched = matchRules(simulated, [existing]);
            if (matched.length === 0) {
              const reasons = explainRuleMismatch(simulated, existing);
              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: [
                  `**Result: NO MATCH** for rule **${existing.name}**`,
                  `Simulated: \`${eventType}\` on \`${simulated.repoFullName}\`${simulated.branch ? ` (branch \`${simulated.branch}\`, primary \`${defaultBranch}\`)` : ''}`,
                  '',
                  ...reasons.map((r) => `• ${r}`)
                ].join('\n')
              });
              return;
            }

            const embeds = buildUpdateEmbeds(simulated, existing);
            const messageContent = renderMessageContent(simulated, existing, isDm);

            if (sendToChannel) {
              if (isDm) {
                let dmChannelId = guildConfig.defaultChannelId;
                if (!dmChannelId) {
                  dmChannelId = await createDmChannel(ctx.env.DISCORD_TOKEN, scope.userId);
                  await ctx.db.setDefaultDmChannel(guildId, dmChannelId);
                }
                try {
                  await sendDirectMessage(ctx.env.DISCORD_TOKEN, dmChannelId, {
                    content: messageContent || undefined,
                    embeds
                  });
                } catch (err) {
                  if (err instanceof DiscordDmError && err.status === 403) {
                    await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                      content:
                        '**Result: MATCHED**, but Discord returned 403 (DMs closed or bot blocked). Enable DMs from server members in your Discord privacy settings.'
                    });
                    return;
                  }
                  throw err;
                }
                await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                  content: '**Result: MATCHED** — Simulated notification sent to your DMs.'
                });
                return;
              }

              const targetChannelId = existing.channelId ?? guildConfig.defaultChannelId;
              if (!targetChannelId) {
                await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                  content:
                    '**Result: MATCHED**, but no channel is configured on this rule or server (`/channel set`).'
                });
                return;
              }

              const ensured = existing.channelId
                ? await ensureChannelWebhook(
                    ctx.env.DISCORD_TOKEN,
                    ctx.env.DISCORD_CLIENT_ID,
                    guildId,
                    existing.channelId,
                    encryptionKey,
                    existing.webhookId,
                    existing.webhookTokenEnc,
                    existing.webhookName ?? 'GitHub Updates'
                  )
                : await ensureChannelWebhook(
                    ctx.env.DISCORD_TOKEN,
                    ctx.env.DISCORD_CLIENT_ID,
                    guildId,
                    targetChannelId,
                    encryptionKey,
                    guildConfig.defaultWebhookId,
                    guildConfig.defaultWebhookTokenEnc,
                    existing.webhookName ?? 'GitHub Updates'
                  );

              const webhookToken = await decryptSecret(ensured.webhookTokenEnc, encryptionKey);
              await sendWebhookNotification(ensured.webhookId, webhookToken, {
                content: messageContent || undefined,
                embeds,
                username: existing.webhookName ?? undefined,
                roleIds: existing.roleIds,
                userIds: existing.userIds ?? []
              });

              await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                content: `**Result: MATCHED** — Simulated notification sent to <#${targetChannelId}>.`
              });
              return;
            }

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `**Result: MATCHED** for rule **${existing.name}**${messageContent ? `\nMessage: ${messageContent}` : ''}\n*(Preview only — pass \`send:true\` to post to the channel.)*`,
              embeds
            });
            return;
          }

          if (subcommand === 'edit') {
            const accountScope = getStringOption(options, 'account_scope') as AccountScope | null;
            const eventsRaw = getStringOption(options, 'events');
            const repoMode = getStringOption(options, 'repo_mode') as RepoMode | null;
            const reposRaw = getStringOption(options, 'repos');
            const branchMode = getStringOption(options, 'branch_mode') as BranchMode | null;
            const branchFilterRaw = getStringOption(options, 'branch_filter');
            const includePrereleases = getBooleanOption(options, 'include_prereleases');
            const roleId = getStringOption(options, 'role');
            const extraRolesRaw = getStringOption(options, 'extra_roles');
            const userIdOpt = getStringOption(options, 'user');
            const extraUsersRaw = getStringOption(options, 'extra_users');
            const pingCooldown = getIntegerOption(options, 'ping_cooldown');
            const templateRaw = getStringOption(options, 'message_template');
            const colorRaw = getStringOption(options, 'color');
            const showPreviews = getBooleanOption(options, 'show_previews');
            const imageUrlRaw = getStringOption(options, 'image_url');

            const patch: Parameters<typeof ctx.db.updateRule>[1] = {};
            if (accountScope) patch.accountScope = accountScope;
            if (eventsRaw) patch.events = parseEventsInput(eventsRaw);
            if (repoMode) patch.repoMode = repoMode;
            if (reposRaw !== null) {
              const cleaned = reposRaw.trim().toLowerCase() === 'none' ? [] : parseCsvList(reposRaw);
              patch.repoList = cleaned;
              if (!repoMode) {
                if (cleaned.length > 0 && existing.repoMode === 'all') {
                  patch.repoMode = 'include';
                } else if (cleaned.length === 0 && existing.repoMode !== 'all') {
                  patch.repoMode = 'all';
                }
              }
            }
            if (branchMode) patch.branchMode = branchMode;
            if (branchFilterRaw !== null) {
              const cleanedBranch =
                branchFilterRaw.trim().toLowerCase() === 'none' ? null : branchFilterRaw.trim();
              patch.branchFilter = cleanedBranch;
              if (!branchMode) {
                if (cleanedBranch && (existing.branchMode === 'default' || existing.branchMode === 'all')) {
                  patch.branchMode = 'include';
                } else if (!cleanedBranch && (existing.branchMode === 'include' || existing.branchMode === 'exclude')) {
                  patch.branchMode = 'default';
                }
              }
            }
            if (includePrereleases !== null) patch.includePrereleases = includePrereleases;
            if (!isDm) {
              if (extraRolesRaw?.trim().toLowerCase() === 'none') {
                patch.roleIds = [];
              } else if (roleId || extraRolesRaw !== null) {
                patch.roleIds = parseRoleIds(roleId, extraRolesRaw);
              }
              if (extraUsersRaw?.trim().toLowerCase() === 'none') {
                patch.userIds = [];
              } else if (userIdOpt || extraUsersRaw !== null) {
                patch.userIds = await resolveUserIds(
                  userIdOpt,
                  extraUsersRaw,
                  ctx.env.DISCORD_TOKEN,
                  guildId
                );
              }
              if (pingCooldown !== null) patch.pingCooldownMinutes = pingCooldown;
            }
            if (templateRaw !== null) {
              patch.messageTemplate =
                templateRaw.trim().toLowerCase() === 'none' ? null : templateRaw.trim();
            }
            if (colorRaw !== null) {
              if (colorRaw.trim().toLowerCase() === 'none') {
                patch.embedColor = null;
              } else {
                const resolved = resolveColorHex(colorRaw);
                if (!resolved) {
                  await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                    content: `Invalid color \`${colorRaw}\`. Choose a preset (${Object.keys(PRESET_COLORS).join(', ')}) or a 6-digit hex code like \`#5865F2\`.`
                  });
                  return;
                }
                patch.embedColor = resolved;
              }
            }
            if (showPreviews !== null) patch.showPreviews = showPreviews;
            if (imageUrlRaw !== null) {
              const trimmedImg = imageUrlRaw.trim();
              if (trimmedImg.toLowerCase() === 'none') {
                patch.imageUrl = null;
              } else if (!trimmedImg.startsWith('https://')) {
                await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
                  content: 'Invalid `image_url`: it must start with `https://` (or `"none"` to clear).'
                });
                return;
              } else {
                patch.imageUrl = trimmedImg;
              }
            }

            const updated = (await ctx.db.updateRule(existing.id, patch))!;
            await ctx.db.recordAuditLog({
              guildId,
              userId: actor.userId,
              userTag: actor.userTag,
              action: 'RULE_EDITED',
              details: `Edited rule "${updated.name}" (${Object.keys(patch).join(', ') || 'no changes'})`
            });

            await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
              content: `Updated rule **${updated.name}**.`
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unexpected error.';
          logger.error('Rule command failed:', error);
          await editInteractionResponse(ctx.env.DISCORD_CLIENT_ID, interaction.token, {
            content: `Error: ${msg}`
          });
        }
      })()
    );

    return deferredEphemeral();
  }
};
