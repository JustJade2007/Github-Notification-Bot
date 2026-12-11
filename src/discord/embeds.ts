import type { EventType, NotificationRule } from '../db/types.js';
import type { ContributorInfo, GitHubUpdate } from '../github/types.js';
import type { APIEmbed, APIEmbedField } from './types.js';

export const EVENT_COLORS: Record<EventType, number> = {
  commits: 0x5865f2, // Discord Blurple
  releases: 0x00d4ff, // Cyan
  prs: 0x2ea44f, // GitHub Green
  pr_created: 0x2ea44f, // GitHub Green
  pr_comment: 0x3b82f6, // Blue
  pr_merged: 0x8b5cf6, // Purple
  issues: 0xf59e0b, // Amber
  issue_created: 0x2ea44f, // Green
  issue_deleted: 0xed4245, // Red
  issue_modified: 0xf59e0b, // Amber
  issue_comment: 0x3b82f6, // Blue
  repos: 0x8b5cf6, // Violet
  repo_created: 0x2ea44f, // Green
  repo_deleted: 0xed4245, // Red
  branches_tags: 0x14b8a6, // Teal
  stars_forks: 0xeab308, // Gold
  workflows: 0x6366f1 // Indigo
};

export const EVENT_LABELS: Record<EventType, string> = {
  commits: 'Commits',
  releases: 'Release',
  prs: 'Pull Request',
  pr_created: 'PR Created',
  pr_comment: 'PR Comment',
  pr_merged: 'PR Merged',
  issues: 'Issue',
  issue_created: 'Issue Created',
  issue_deleted: 'Issue Deleted',
  issue_modified: 'Issue Modified',
  issue_comment: 'Issue Comment',
  repos: 'Repository',
  repo_created: 'Repo Created',
  repo_deleted: 'Repo Deleted',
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

const BADGE_URL_PATTERN =
  /(?:img\.shields\.io|badgen\.net|codecov\.io|coveralls\.io|travis-ci\.|circleci\.com|github\.com\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/badge\.svg|badge\.svg)/i;

/**
 * Extracts the first non-badge HTTPS image URL from Markdown (`![alt](url)`) or HTML (`<img src="url">`).
 */
export function extractFirstImageUrl(markdown: string | null | undefined): string | null {
  if (!markdown) return null;

  const candidates: string[] = [];
  const mdRegex = /!\[[^\]]*\]\((https:\/\/[^\s)]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = mdRegex.exec(markdown)) !== null) {
    if (match[1]) candidates.push(match[1]);
  }

  const htmlRegex = /<img[^>]+src=["'](https:\/\/[^"'\s>]+)["'][^>]*>/gi;
  while ((match = htmlRegex.exec(markdown)) !== null) {
    if (match[1]) candidates.push(match[1]);
  }

  for (const url of candidates) {
    if (!BADGE_URL_PATTERN.test(url)) {
      return url;
    }
  }
  return null;
}

function shortCacheKey(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Builds a GitHub OpenGraph social preview card URL for public repositories
 * on visually rich event types (releases, PRs, issues, repos, stars/forks).
 */
export function buildGitHubPreviewUrl(update: GitHubUpdate): string | null {
  if (update.isPrivate) return null;

  const key = shortCacheKey(update.itemKey);
  if (
    update.eventType === 'prs' ||
    update.eventType === 'pr_created' ||
    update.eventType === 'pr_comment' ||
    update.eventType === 'pr_merged'
  ) {
    const prMatch = /\/pull\/(\d+)/.exec(update.url);
    if (prMatch?.[1]) {
      return `https://opengraph.githubassets.com/${key}/${update.repoFullName}/pull/${prMatch[1]}`;
    }
    return `https://opengraph.githubassets.com/${key}/${update.repoFullName}`;
  }

  if (
    update.eventType === 'issues' ||
    update.eventType === 'issue_created' ||
    update.eventType === 'issue_modified' ||
    update.eventType === 'issue_comment'
  ) {
    const issueMatch = /\/issues\/(\d+)/.exec(update.url);
    if (issueMatch?.[1]) {
      return `https://opengraph.githubassets.com/${key}/${update.repoFullName}/issues/${issueMatch[1]}`;
    }
    return `https://opengraph.githubassets.com/${key}/${update.repoFullName}`;
  }

  if (
    update.eventType === 'releases' ||
    update.eventType === 'repos' ||
    update.eventType === 'repo_created' ||
    update.eventType === 'stars_forks'
  ) {
    return `https://opengraph.githubassets.com/${key}/${update.repoFullName}`;
  }

  return null;
}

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

export function shouldPingRoles(
  rule: Pick<NotificationRule, 'roleIds' | 'pingCooldownMinutes' | 'lastPingAt'>,
  nowMs = Date.now()
): boolean {
  if (rule.roleIds.length === 0) return false;
  if (rule.pingCooldownMinutes <= 0 || !rule.lastPingAt) return true;
  const lastMs = Date.parse(rule.lastPingAt);
  if (Number.isNaN(lastMs)) return true;
  return nowMs - lastMs >= rule.pingCooldownMinutes * 60_000;
}

export function renderMessageContent(
  update: GitHubUpdate,
  rule: NotificationRule,
  suppressRolePings = false
): string {
  const roles = suppressRolePings ? '' : formatRoleMentions(rule.roleIds);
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
    return `${roles} ${replaced}`.replace(/\s{2,}/g, ' ').trim();
  }
  return replaced.replace(/\s{2,}/g, ' ').trim();
}

export function resolveContributors(update: GitHubUpdate): ContributorInfo[] {
  const map = new Map<string, ContributorInfo>();
  for (const c of update.contributors ?? []) {
    const key = c.login.toLowerCase();
    if (!map.has(key)) {
      map.set(key, c);
    }
  }

  for (const commit of update.commits ?? []) {
    const login = commit.authorLogin ?? commit.authorName;
    if (!login) continue;
    const key = login.toLowerCase();
    if (!map.has(key)) {
      map.set(key, {
        login,
        name: commit.authorName || login,
        avatarUrl: commit.authorAvatarUrl ?? `https://github.com/${login}.png`,
        profileUrl: `https://github.com/${login}`
      });
    }
  }

  if (map.size === 0 && update.authorLogin) {
    map.set(update.authorLogin.toLowerCase(), {
      login: update.authorLogin,
      name: update.authorLogin,
      avatarUrl: update.authorAvatarUrl ?? `https://github.com/${update.authorLogin}.png`,
      profileUrl: update.authorUrl ?? `https://github.com/${update.authorLogin}`
    });
  }

  return [...map.values()];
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

  const showContributors =
    update.eventType === 'commits' ||
    update.eventType === 'prs' ||
    update.eventType === 'pr_created' ||
    update.eventType === 'pr_merged';
  const contributors = showContributors ? resolveContributors(update) : [];
  if (contributors.length > 0) {
    const listText = contributors
      .map((c) => `[${c.name}](${c.profileUrl})`)
      .join(' • ')
      .slice(0, 1024);
    fields.push({
      name: `Contributors (${contributors.length})`,
      value: listText,
      inline: false
    });
    embed.footer = {
      text: `${EVENT_LABELS[update.eventType]} • Rule: ${rule.name}`,
      icon_url: contributors[0]!.avatarUrl
    };
  }

  if (fields.length > 0) {
    embed.fields = fields.slice(0, 6);
  }

  if (rule.showPreviews !== false) {
    if (update.authorAvatarUrl) {
      embed.thumbnail = { url: update.authorAvatarUrl };
    }

    const previewUrl =
      rule.imageUrl ?? update.previewImageUrl ?? buildGitHubPreviewUrl(update);
    if (previewUrl) {
      embed.image = { url: previewUrl };
    }
  }

  return embed;
}

/**
 * Builds the primary embed plus compact contributor PFP cards at the bottom
 * for PRs and commit updates with multiple contributors.
 */
export function buildUpdateEmbeds(update: GitHubUpdate, rule: NotificationRule): APIEmbed[] {
  const mainEmbed = buildUpdateEmbed(update, rule);
  if (
    update.eventType !== 'commits' &&
    update.eventType !== 'prs' &&
    update.eventType !== 'pr_created' &&
    update.eventType !== 'pr_merged'
  ) {
    return [mainEmbed];
  }

  const contributors = resolveContributors(update);
  if (contributors.length <= 1) {
    return [mainEmbed];
  }

  const color = mainEmbed.color;
  const extraCards: APIEmbed[] = contributors.slice(1, 5).map((c) => ({
    color,
    author: {
      name: c.name === c.login ? c.login : `${c.name} (@${c.login})`,
      icon_url: c.avatarUrl,
      url: c.profileUrl
    }
  }));

  return [mainEmbed, ...extraCards];
}
