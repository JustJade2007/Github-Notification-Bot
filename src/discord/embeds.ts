import { EmbedBuilder, type ColorResolvable } from 'discord.js';
import type { EventType, NotificationRule } from '../db/types.js';
import type { GitHubUpdate } from '../github/types.js';

export const EVENT_COLORS: Record<EventType, number> = {
  commits: 0x5865f2, // Discord Blurple
  releases: 0x00d4ff, // Cyan
  prs: 0x2ea44f, // GitHub Green
  issues: 0xf59e0b, // Amber
  repos: 0x8b5cf6, // Violet
  branches_tags: 0x14b8a6, // Teal
  stars_forks: 0xeab308, // Gold
  workflows: 0x6366f1 // Indigo
};

export const EVENT_LABELS: Record<EventType, string> = {
  commits: 'Commits',
  releases: 'Release',
  prs: 'Pull Request',
  issues: 'Issue',
  repos: 'Repository',
  branches_tags: 'Branch / Tag',
  stars_forks: 'Star / Fork',
  workflows: 'GitHub Actions'
};

function parseEmbedColor(hex: string | null, fallback: number): ColorResolvable {
  if (!hex) return fallback;
  const normalized = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(normalized)) {
    return Number.parseInt(normalized, 16);
  }
  return fallback;
}

export function formatRoleMentions(roleIds: string[]): string {
  if (roleIds.length === 0) return '';
  return roleIds.map((id) => `<@&${id}>`).join(' ');
}

export function renderMessageContent(update: GitHubUpdate, rule: NotificationRule): string {
  const roles = formatRoleMentions(rule.roleIds);
  if (!rule.messageTemplate || rule.messageTemplate.trim().length === 0) {
    return roles;
  }

  const replaced = rule.messageTemplate
    .replaceAll('{repo}', update.repoFullName)
    .replaceAll('{account}', update.accountLogin)
    .replaceAll('{event}', EVENT_LABELS[update.eventType])
    .replaceAll('{branch}', update.branch ?? 'N/A')
    .replaceAll('{author}', update.authorLogin)
    .replaceAll('{tag}', update.tag ?? 'N/A')
    .replaceAll('{roles}', roles)
    .replaceAll('{url}', update.url);

  if (roles && !rule.messageTemplate.includes('{roles}')) {
    return `${roles} ${replaced}`.trim();
  }
  return replaced.trim();
}

export function buildUpdateEmbed(update: GitHubUpdate, rule: NotificationRule): EmbedBuilder {
  const color = parseEmbedColor(rule.embedColor, EVENT_COLORS[update.eventType]);
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(update.title.slice(0, 256))
    .setURL(update.url)
    .setAuthor({
      name: `${update.authorLogin} • ${update.repoFullName}`,
      iconURL: update.authorAvatarUrl ?? undefined,
      url: update.authorUrl ?? update.repoUrl
    })
    .setFooter({
      text: `${EVENT_LABELS[update.eventType]} • Rule: ${rule.name}`
    })
    .setTimestamp(new Date(update.timestamp));

  if (update.eventType === 'commits' && update.commits && update.commits.length > 0) {
    const maxShown = 5;
    const shown = update.commits.slice(0, maxShown);
    const lines = shown.map(
      (c) => `[\`${c.sha}\`](${c.url}) ${c.message} — *${c.authorName}*`
    );
    const total = update.totalCommits ?? update.commits.length;
    if (total > maxShown) {
      const remaining = total - maxShown;
      lines.push(
        `… and **${remaining}** more commit${remaining === 1 ? '' : 's'} ([View diff](${update.compareUrl ?? update.url}))`
      );
    }
    embed.setDescription(lines.join('\n').slice(0, 1800));
  } else if (update.description) {
    embed.setDescription(update.description.slice(0, 1000));
  }

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  if (update.branch) {
    fields.push({ name: 'Branch', value: `\`${update.branch}\``, inline: true });
  }
  if (update.metadataFields) {
    for (const f of update.metadataFields) {
      if (f.name === 'Branch' && update.branch) continue;
      fields.push(f);
    }
  }
  if (fields.length > 0) {
    embed.addFields(fields.slice(0, 6));
  }

  return embed;
}
