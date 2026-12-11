import { describe, expect, it } from 'vitest';
import type { NotificationRule } from '../src/db/types.js';
import { sanitizeWebhookName } from '../src/discord/api.js';
import { buildUpdateEmbed, renderMessageContent, resolveColorHex } from '../src/discord/embeds.js';
import type { GitHubUpdate } from '../src/github/types.js';

const baseRule: NotificationRule = {
  id: 1,
  guildId: '100',
  accountId: 1,
  name: 'releases-rule',
  repoMode: 'all',
  repoList: [],
  events: ['commits', 'releases'],
  branchFilter: null,
  includePrereleases: true,
  roleIds: ['999'],
  messageTemplate: '{roles} New {event} on {repo} ({tag})',
  embedColor: '#00D4FF',
  webhookName: null,
  channelId: null,
  webhookId: null,
  webhookTokenEnc: null,
  enabled: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z'
};

describe('embeds & templates', () => {
  it('renders custom message templates with placeholders', () => {
    const update: GitHubUpdate = {
      itemKey: 'event:42',
      eventType: 'releases',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: 'Release published: bot v0.2.0',
      description: 'Initial release notes.',
      url: 'https://github.com/octo/bot/releases/tag/v0.2.0',
      authorLogin: 'octo',
      authorAvatarUrl: null,
      authorUrl: null,
      branch: null,
      tag: 'v0.2.0',
      isPrerelease: false,
      timestamp: '2026-01-01T00:00:00Z'
    };

    const content = renderMessageContent(update, baseRule);
    expect(content).toBe('<@&999> New Release on octo/bot (v0.2.0)');
  });

  it('caps commit list in embed description and adds compare link', () => {
    const commits = Array.from({ length: 8 }, (_, idx) => ({
      sha: `abc000${idx}`,
      message: `Commit message ${idx}`,
      authorName: 'Dev',
      url: `https://github.com/octo/bot/commit/abc000${idx}`
    }));

    const update: GitHubUpdate = {
      itemKey: 'event:99',
      eventType: 'commits',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: '8 new commits pushed to bot:main',
      description: '',
      url: 'https://github.com/octo/bot/compare/111...222',
      authorLogin: 'octo',
      authorAvatarUrl: null,
      authorUrl: null,
      branch: 'main',
      tag: null,
      isPrerelease: false,
      commits,
      totalCommits: 8,
      compareUrl: 'https://github.com/octo/bot/compare/111...222',
      timestamp: '2026-01-01T00:00:00Z'
    };

    const embed = buildUpdateEmbed(update, baseRule);
    expect(embed.description).toContain('… and **3** more commits');
    expect(embed.color).toBe(0x00d4ff);
  });

  it('sanitizes forbidden Discord webhook usernames', () => {
    expect(sanitizeWebhookName('Discord Bot Updates')).toBe('Bot Updates');
    expect(sanitizeWebhookName('Discord', 'GitHub Updates')).toBe('GitHub Updates');
    expect(sanitizeWebhookName('Clyde Bot')).toBe('Bot');
  });

  it('resolves preset color names and hex codes', () => {
    expect(resolveColorHex('cyan')).toBe('#00D4FF');
    expect(resolveColorHex('RED')).toBe('#ED4245');
    expect(resolveColorHex('12ab34')).toBe('#12AB34');
    expect(resolveColorHex('#5865f2')).toBe('#5865F2');
    expect(resolveColorHex('not-a-color')).toBeNull();
  });
});
