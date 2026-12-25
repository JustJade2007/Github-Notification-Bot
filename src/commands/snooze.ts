import type {
  GuildConfig,
  NotificationSnooze,
  SnoozeMode,
  SnoozeTargetType
} from '../db/types.js';
import {
  DM_POLL_INTERVAL_SECONDS,
  hasScopeAdminPermission,
  resolveInteractionScope
} from '../discord/scope.js';
import {
  getDefaultPollInterval,
  getEncryptionKey,
  getPollSubrequestBudget
} from '../env.js';
import { SubrequestBudget } from '../github/client.js';
import { flushDueSnoozedUpdates } from '../github/poller.js';
import {
  SNOOZE_DURATION_PRESETS,
  formatSnoozeDuration,
  formatSnoozeModeLabel,
  normalizeSnoozeTarget,
  parseSnoozeDuration,
  snoozeMatchesUpdate
} from '../rules/snooze.js';
import { logger } from '../utils/logger.js';
import {
  autocompleteResult,
  ephemeralEmbed,
  ephemeralText,
  getActorIdentity,
  getBooleanOption,
  getFocusedOption,
  getStringOption,
  getSubcommandAndOptions,
  type CommandHandler
} from './types.js';

function targetTypeBadge(type: SnoozeTargetType): string {
  if (type === 'rule') return 'Rule';
  if (type === 'repo') return 'Repo';
  return 'User';
}

function formatDiscordRelative(iso: string): { unix: number; text: string } {
  const unix = Math.floor(Date.parse(iso) / 1000);
  return { unix, text: `<t:${unix}:R> (<t:${unix}:f>)` };
}

function parseSnoozeMode(raw: string | null): SnoozeMode | null {
  if (raw === 'queue' || raw === 'ignore') return raw;
  return null;
}

function buildDurationAutocomplete(query: string): Array<{ name: string; value: string }> {
  const q = query.trim().toLowerCase();
  const choices = SNOOZE_DURATION_PRESETS.filter(
    (p) => p.label.toLowerCase().includes(q) || p.value.toLowerCase().includes(q)
  ).map((p) => ({ name: p.label, value: p.value }));

  if (q) {
    const parsedMs = parseSnoozeDuration(q);
    if (parsedMs !== null && !choices.some((c) => c.value.toLowerCase() === q)) {
      choices.unshift({
        name: `Custom (${formatSnoozeDuration(parsedMs)})`,
        value: q
      });
    }
  }

  return choices.slice(0, 25);
}

export const snoozeCommand: CommandHandler = {
  name: 'snooze',

  async autocomplete(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) return autocompleteResult([]);

    const { options } = getSubcommandAndOptions(interaction);
    const focused = getFocusedOption(options);
    if (!focused) return autocompleteResult([]);
    const query = focused.value.trim().toLowerCase();

    if (focused.name === 'duration') {
      return autocompleteResult(buildDurationAutocomplete(focused.value));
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

    if (focused.name === 'repo') {
      const repos = await ctx.db.listKnownReposForGuild(scope.scopeId);
      const choices = repos
        .filter((r) => r.toLowerCase().includes(query))
        .slice(0, 25)
        .map((r) => ({ name: r, value: r }));
      if (focused.value.trim() && !choices.some((c) => c.value.toLowerCase() === query)) {
        choices.unshift({ name: focused.value.trim(), value: focused.value.trim() });
      }
      return autocompleteResult(choices.slice(0, 25));
    }

    if (focused.name === 'user') {
      const users = await ctx.db.listKnownUsersForGuild(scope.scopeId);
      const choices = users
        .filter((u) => u.toLowerCase().includes(query))
        .slice(0, 25)
        .map((u) => ({ name: u, value: u }));
      if (focused.value.trim() && !choices.some((c) => c.value.toLowerCase() === query)) {
        choices.unshift({ name: focused.value.trim(), value: focused.value.trim() });
      }
      return autocompleteResult(choices.slice(0, 25));
    }

    if (focused.name === 'snooze') {
      const active = await ctx.db.listActiveSnoozes(scope.scopeId);
      return autocompleteResult(
        active
          .filter(
            (s) =>
              s.targetLabel.toLowerCase().includes(query) ||
              s.targetType.toLowerCase().includes(query) ||
              String(s.id) === query
          )
          .slice(0, 25)
          .map((s) => ({
            name: `[${targetTypeBadge(s.targetType)}] ${s.targetLabel} (${s.mode === 'queue' ? 'Queue' : 'Ignore'})`,
            value: String(s.id)
          }))
      );
    }

    return autocompleteResult([]);
  },

  async execute(interaction, ctx) {
    const scope = resolveInteractionScope(interaction);
    if (!scope) {
      return ephemeralText('Unable to determine server or DM user scope.');
    }

    const guildId = scope.scopeId;
    const guildConfig = await ctx.db.ensureGuildConfig(
      guildId,
      scope.isDm ? DM_POLL_INTERVAL_SECONDS : getDefaultPollInterval(ctx.env)
    );
    const { subcommand, options } = getSubcommandAndOptions(interaction);

    if (subcommand === 'list') {
      const active = await ctx.db.listActiveSnoozes(guildId);
      const queuedCount = await ctx.db.countSnoozedUpdatesForGuild(guildId);
      if (active.length === 0) {
        return ephemeralText(
          queuedCount > 0
            ? `No active snoozes right now (${queuedCount} queued update${queuedCount === 1 ? '' : 's'} awaiting the next poll cycle).`
            : 'No active snoozes configured right now.'
        );
      }

      return ephemeralEmbed({
        color: 0x5865f2,
        title: `Active Snoozes (${active.length})`,
        description: active
          .slice(0, 20)
          .map((s) => {
            const rel = formatDiscordRelative(s.snoozeUntil);
            return `• **#${s.id} [${targetTypeBadge(s.targetType)}]** \`${s.targetLabel}\` — **${formatSnoozeModeLabel(s.mode)}** • Ends ${rel.text}`;
          })
          .join('\n'),
        footer: {
          text:
            queuedCount > 0
              ? `${queuedCount} queued update${queuedCount === 1 ? '' : 's'} waiting for snooze end`
              : 'Use /snooze cancel or /snooze clear to end a snooze early'
        }
      });
    }

    if (!hasScopeAdminPermission(interaction, guildConfig)) {
      return ephemeralText(
        'You need Administrator, Manage Server, or the Bot Admin role to manage snoozes.'
      );
    }

    const actor = getActorIdentity(interaction);

    if (subcommand === 'rule' || subcommand === 'repo' || subcommand === 'user') {
      const durationRaw = getStringOption(options, 'duration')?.trim() ?? '';
      const modeRaw = getStringOption(options, 'mode');
      const durationMs = parseSnoozeDuration(durationRaw);
      if (durationMs === null) {
        return ephemeralText(
          'Invalid `duration`. Use formats like `15m`, `1h`, `2h30m`, `1d`, `7d`, or a number of minutes (1 minute to 30 days).'
        );
      }

      const mode = parseSnoozeMode(modeRaw);
      if (!mode) {
        return ephemeralText('Invalid `mode`. Choose `queue` or `ignore`.');
      }

      const snoozeUntil = new Date(Date.now() + durationMs).toISOString();
      const rel = formatDiscordRelative(snoozeUntil);
      const formattedDuration = formatSnoozeDuration(durationMs);

      let targetType: SnoozeTargetType;
      let targetValue: string;
      let targetLabel: string;

      if (subcommand === 'rule') {
        const ruleName = getStringOption(options, 'rule')?.trim();
        if (!ruleName) {
          return ephemeralText('Please specify a `rule` to snooze.');
        }
        const rule = await ctx.db.getRuleByName(guildId, ruleName);
        if (!rule) {
          return ephemeralText(`Rule \`${ruleName}\` was not found.`);
        }
        targetType = 'rule';
        targetValue = String(rule.id);
        targetLabel = rule.name;
      } else if (subcommand === 'repo') {
        const rawRepo = getStringOption(options, 'repo')?.trim();
        if (!rawRepo) {
          return ephemeralText('Please specify a `repo` (e.g. `owner/repo` or `repo`).');
        }
        const normalized = normalizeSnoozeTarget('repo', rawRepo);
        if (!normalized.value) {
          return ephemeralText('Please provide a valid repository name.');
        }
        targetType = 'repo';
        targetValue = normalized.value;
        targetLabel = normalized.label;
      } else {
        const rawUser = getStringOption(options, 'user')?.trim();
        if (!rawUser) {
          return ephemeralText('Please specify a GitHub `user` or organization.');
        }
        const normalized = normalizeSnoozeTarget('user', rawUser);
        if (!normalized.value) {
          return ephemeralText('Please provide a valid GitHub username.');
        }
        targetType = 'user';
        targetValue = normalized.value;
        targetLabel = normalized.label;
      }

      const saved = await ctx.db.upsertSnooze({
        guildId,
        targetType,
        targetValue,
        targetLabel,
        mode,
        snoozeUntil,
        createdByUserId: actor.userId,
        createdByTag: actor.userTag
      });

      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'SNOOZE_SET',
        details: `Snoozed ${targetType} "${targetLabel}" for ${formattedDuration} (${mode}) until ${snoozeUntil}`
      });

      const modeSummary =
        mode === 'queue'
          ? 'Updates during this window will be **queued** and delivered once the snooze ends.'
          : 'Updates during this window will be **ignored** and will not be sent later.';

      return ephemeralEmbed({
        color: 0xf39c12,
        title: `Snooze Enabled — ${targetTypeBadge(targetType)}`,
        description: `**Target:** \`${saved.targetLabel}\`\n**Duration:** ${formattedDuration}\n**Ends:** ${rel.text}\n**Behavior:** ${formatSnoozeModeLabel(mode)}\n\n${modeSummary}`,
        footer: { text: `Snooze #${saved.id} • Use /snooze cancel to end early` }
      });
    }

    if (subcommand === 'cancel') {
      const targetRaw = getStringOption(options, 'snooze')?.trim();
      const discardQueued = getBooleanOption(options, 'discard_queued') ?? false;
      if (!targetRaw) {
        return ephemeralText('Please select a snooze to cancel.');
      }

      const active = await ctx.db.listActiveSnoozes(guildId);
      let match: NotificationSnooze | undefined;
      if (/^\d+$/.test(targetRaw)) {
        const idNum = Number.parseInt(targetRaw, 10);
        match = active.find((s) => s.id === idNum);
      }
      if (!match) {
        const lower = targetRaw.toLowerCase();
        match = active.find(
          (s) =>
            s.targetLabel.toLowerCase() === lower || s.targetValue.toLowerCase() === lower
        );
      }

      if (!match) {
        return ephemeralText(`Active snooze \`${targetRaw}\` was not found.`);
      }

      await ctx.db.deleteSnooze(guildId, match.id);

      const queuedRows = await ctx.db.listSnoozedUpdatesForGuild(guildId);
      const matchingRowIds = queuedRows
        .filter((row) =>
          snoozeMatchesUpdate(
            match,
            { id: row.ruleId },
            {
              accountLogin: row.accountLogin,
              authorLogin: row.authorLogin,
              repoFullName: row.repoFullName,
              repoShortName: row.repoFullName.split('/').pop() ?? row.repoFullName
            }
          )
        )
        .map((row) => row.id);

      let queuedSummary = '';
      if (matchingRowIds.length > 0) {
        if (discardQueued) {
          await ctx.db.deleteSnoozedUpdatesByIds(matchingRowIds);
          queuedSummary = `\nDiscarded **${matchingRowIds.length}** queued update${matchingRowIds.length === 1 ? '' : 's'}.`;
        } else {
          await ctx.db.releaseSnoozedUpdatesByIds(matchingRowIds);
          triggerImmediateSnoozeFlush(ctx, guildId, guildConfig);
          queuedSummary = `\nReleasing **${matchingRowIds.length}** queued update${matchingRowIds.length === 1 ? '' : 's'} now.`;
        }
      }

      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'SNOOZE_CANCELED',
        details: `Canceled ${match.targetType} snooze "${match.targetLabel}"${discardQueued ? ' (discarded queued updates)' : ''}`
      });

      return ephemeralEmbed({
        color: 0x2ecc71,
        title: 'Snooze Canceled',
        description: `Removed **${targetTypeBadge(match.targetType)}** snooze for \`${match.targetLabel}\`.${queuedSummary}`
      });
    }

    if (subcommand === 'clear') {
      const discardQueued = getBooleanOption(options, 'discard_queued') ?? false;
      const clearedCount = await ctx.db.deleteAllSnoozesForGuild(guildId);
      const queuedCount = await ctx.db.countSnoozedUpdatesForGuild(guildId);

      let queuedSummary = '';
      if (queuedCount > 0) {
        if (discardQueued) {
          await ctx.db.deleteSnoozedUpdatesForGuild(guildId);
          queuedSummary = `\nDiscarded **${queuedCount}** queued update${queuedCount === 1 ? '' : 's'}.`;
        } else {
          await ctx.db.releaseSnoozedUpdatesForGuild(guildId);
          triggerImmediateSnoozeFlush(ctx, guildId, guildConfig);
          queuedSummary = `\nReleasing **${queuedCount}** queued update${queuedCount === 1 ? '' : 's'} now.`;
        }
      }

      await ctx.db.recordAuditLog({
        guildId,
        userId: actor.userId,
        userTag: actor.userTag,
        action: 'SNOOZE_CLEARED',
        details: `Cleared ${clearedCount} active snooze(s)${discardQueued ? ' (discarded queued updates)' : ''}`
      });

      if (clearedCount === 0 && queuedCount === 0) {
        return ephemeralText('There were no active snoozes or queued updates to clear.');
      }

      return ephemeralEmbed({
        color: 0x2ecc71,
        title: 'All Snoozes Cleared',
        description: `Cleared **${clearedCount}** active snooze${clearedCount === 1 ? '' : 's'}.${queuedSummary}`
      });
    }

    return ephemeralText('Unknown `/snooze` subcommand.');
  }
};

function triggerImmediateSnoozeFlush(
  ctx: Parameters<CommandHandler['execute']>[1],
  guildId: string,
  guildConfig: GuildConfig
): void {
  ctx.executionCtx.waitUntil(
    (async () => {
      try {
        const encryptionKey = await getEncryptionKey(ctx.env);
        const budget = new SubrequestBudget(getPollSubrequestBudget(ctx.env));
        const errors: string[] = [];
        const runningBranch = (ctx.env.DEPLOY_BRANCH ?? 'release').trim().toLowerCase();
        const guildCache = new Map<string, GuildConfig | null>([[guildId, guildConfig]]);
        await flushDueSnoozedUpdates(
          ctx.db,
          ctx.env,
          encryptionKey,
          budget,
          errors,
          runningBranch,
          guildCache,
          guildId
        );
      } catch (err) {
        logger.warn(`Immediate snooze flush failed for ${guildId}:`, err);
      }
    })()
  );
}
