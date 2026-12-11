import type { EventType, NotificationRule } from '../db/types.js';
import type { GitHubUpdate } from '../github/types.js';
import type { APIEmbed, APIEmbedField } from './types.js';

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

export const PRESET_COLORS: Record<string, { label: string; hex: string }> = {
  blurple: { label: 'Blurple', hex: '#5865F2' },
  cyan: { label: 'Cyan', hex: '#00D4FF' },
  green: { label: 'Green', hex: '#2EA44F' },
  red: { label: 'Red', hex: '#ED4245' },
  orange: { label: 'Orange', hex: '#F97316' },
  amber: { label: 'Amber', hex: '#F59E0B' },
  yellow: { label: 'Yellow', hex: '#EAB308' },
  purple: { label: 'Purple', hex: '#8B5CF6' },
  pink: { label: 'Pink', hex: '#EC4899' },
  teal: { label: 'Teal', hex: '#14B8A6' },
  blue: { label: 'Blue', hex: '#3B82F6' },
  white: { label: 'White', hex: '#F8FAFC' },
  dark: { label: 'Dark', hex: '#1E293B' }
};

/**
 * Resolves a preset color name (e.g. "cyan") or hex string ("#5865F2" / "5865F2")
 * into a normalized "#RRGGBB" hex string, or returns null if invalid.
 */
export function resolveColorHex(input: string | null): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const preset = PRESET_COLORS[trimmed.toLowerCase()];
  if (preset) return preset.hex;

  const normalized = trimmed.replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(normalized)) {
    return `#${normalized.toUpperCase()}`;
  }
  return null;
}

function parseEmbedColor(hexOrPreset: string | null, fallback: number): number {
  const resolved = resolveColorHex(hexOrPreset);
  if (resolved) {
    return Number.parseInt(resolved.slice(1), 16);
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

export function buildUpdateEmbed(update: GitHubUpdate, rule: NotificationRule): APIEmbed {
  const color = parseEmbedColor(rule.embedColor, EVENT_COLORS[update.eventType]);
  const embed: APIEmbed = {
    color,
    title: update.title.slice(0, 256),
    url: update.url,
    author: {
      name: `${update.authorLogin} • ${update.repoFullName}`,
      icon_url: update.authorAvatarUrl ?? undefined,
      url: update.authorUrl ?? update.repoUrl
    },
    footer: {
      text: `${EVENT_LABELS[update.eventType]} • Rule: ${rule.name}`
    },
    timestamp: new Date(update.timestamp).toISOString()
  };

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
    embed.description = lines.join('\n').slice(0, 1800);
  } else if (update.description) {
    embed.description = update.description.slice(0, 1000);
  }

  const fields: APIEmbedField[] = [];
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
    embed.fields = fields.slice(0, 6);
  }

  return embed;
}
