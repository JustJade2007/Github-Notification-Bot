import { describe, expect, it } from 'vitest';
import type { NotificationRule } from '../src/db/types.js';
import { sanitizeWebhookName } from '../src/discord/api.js';
import {
  buildGitHubPreviewUrl,
  buildUpdateEmbed,
  buildUpdateEmbeds,
  extractFirstImageUrl,
  formatPingMentions,
  renderMessageContent,
  resolveColorHex,
  shouldPingRoles
} from '../src/discord/embeds.js';
import { mergeRuleUpdates } from '../src/github/poller.js';
import type { GitHubUpdate } from '../src/github/types.js';

const baseRule: NotificationRule = {
  id: 1,
  guildId: '100',
  accountId: 1,
  accountScope: 'repos',
  name: 'releases-rule',
  repoMode: 'all',
  repoList: [],
  events: ['commits', 'releases'],
  branchMode: 'default',
  branchFilter: null,
  includePrereleases: true,
  roleIds: ['999'],
  userIds: [],
  pingCooldownMinutes: 30,
  lastPingAt: null,
  messageTemplate: '{roles} New {event} on {repo} ({tag})',
  embedColor: '#00D4FF',
  showPreviews: true,
  imageUrl: null,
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

  it('merges multiple commit updates for the same repo into one combined update', () => {
    const commits: GitHubUpdate[] = ['1111111', '2222222', '3333333'].map((sha, idx) => ({
      itemKey: `commit:octo/bot:${sha}`,
      eventType: 'commits',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: '1 new commit pushed to bot',
      description: '',
      url: `https://github.com/octo/bot/commit/${sha}`,
      authorLogin: 'octo',
      authorAvatarUrl: null,
      authorUrl: null,
      branch: null,
      tag: null,
      isPrerelease: false,
      commits: [
        {
          sha,
          message: `Commit ${idx + 1}`,
          authorName: 'octo',
          url: `https://github.com/octo/bot/commit/${sha}`
        }
      ],
      totalCommits: 1,
      compareUrl: `https://github.com/octo/bot/commit/${sha}`,
      timestamp: `2026-01-01T00:0${idx}:00Z`
    }));

    const merged = mergeRuleUpdates(commits);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.totalCommits).toBe(3);
    expect(merged[0]?.commits).toHaveLength(3);
    expect(merged[0]?.title).toBe('3 new commits pushed to bot');
  });

  it('extracts screenshots while skipping CI badge URLs', () => {
    const md = [
      '![build](https://img.shields.io/badge/build-passing-brightgreen)',
      '![screenshot](https://user-images.githubusercontent.com/1/preview.png)'
    ].join('\n');
    expect(extractFirstImageUrl(md)).toBe('https://user-images.githubusercontent.com/1/preview.png');
    expect(extractFirstImageUrl('<img src="https://example.com/demo.webp" />')).toBe(
      'https://example.com/demo.webp'
    );
  });

  it('builds OpenGraph preview URLs for public repos and skips private repos and commits', () => {
    const prUpdate: GitHubUpdate = {
      itemKey: 'event:101',
      eventType: 'prs',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: 'PR #7 opened',
      description: '',
      url: 'https://github.com/octo/bot/pull/7',
      authorLogin: 'octo',
      authorAvatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
      authorUrl: null,
      branch: 'main',
      tag: null,
      isPrerelease: false,
      isPrivate: false,
      timestamp: '2026-01-01T00:00:00Z'
    };

    expect(buildGitHubPreviewUrl(prUpdate)).toMatch(
      /^https:\/\/opengraph\.githubassets\.com\/[0-9a-f]{8}\/octo\/bot\/pull\/7$/
    );
    expect(buildGitHubPreviewUrl({ ...prUpdate, isPrivate: true })).toBeNull();
    expect(buildGitHubPreviewUrl({ ...prUpdate, eventType: 'commits' })).toBeNull();

    const embedWithPreview = buildUpdateEmbed(prUpdate, baseRule);
    expect(embedWithPreview.thumbnail?.url).toBe('https://avatars.githubusercontent.com/u/1?v=4');
    expect(embedWithPreview.image?.url).toContain('opengraph.githubassets.com');

    const embedWithCustomBanner = buildUpdateEmbed(prUpdate, {
      ...baseRule,
      imageUrl: 'https://example.com/custom.png'
    });
    expect(embedWithCustomBanner.image?.url).toBe('https://example.com/custom.png');

    const embedNoPreviews = buildUpdateEmbed(prUpdate, { ...baseRule, showPreviews: false });
    expect(embedNoPreviews.image).toBeUndefined();
    expect(embedNoPreviews.thumbnail).toBeUndefined();
  });

  it('shows all contributors and their GitHub PFPs at the bottom of commit and PR embeds', () => {
    const multiContributorPr: GitHubUpdate = {
      itemKey: 'event:555',
      eventType: 'prs',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: 'PR #12 merged: Multi-author feature',
      description: '',
      url: 'https://github.com/octo/bot/pull/12',
      authorLogin: 'alice',
      authorAvatarUrl: 'https://avatars.githubusercontent.com/u/10?v=4',
      authorUrl: 'https://github.com/alice',
      branch: 'main',
      tag: null,
      isPrerelease: false,
      isPrivate: false,
      contributors: [
        {
          login: 'alice',
          name: 'Alice',
          avatarUrl: 'https://avatars.githubusercontent.com/u/10?v=4',
          profileUrl: 'https://github.com/alice'
        },
        {
          login: 'bob',
          name: 'Bob',
          avatarUrl: 'https://avatars.githubusercontent.com/u/20?v=4',
          profileUrl: 'https://github.com/bob'
        }
      ],
      timestamp: '2026-01-01T00:00:00Z'
    };

    const embeds = buildUpdateEmbeds(multiContributorPr, baseRule);
    expect(embeds).toHaveLength(2);
    expect(embeds[0]?.fields?.some((f) => f.name === 'Contributors (2)')).toBe(true);
    expect(embeds[0]?.footer?.icon_url).toBe('https://avatars.githubusercontent.com/u/10?v=4');
    expect(embeds[1]?.author?.name).toBe('Bob (@bob)');
    expect(embeds[1]?.author?.icon_url).toBe('https://avatars.githubusercontent.com/u/20?v=4');
  });

  it('renders granular event labels, PR contributors on pr_merged, and skips OpenGraph on deleted events', () => {
    const prMerged: GitHubUpdate = {
      itemKey: 'event:701',
      eventType: 'pr_merged',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: 'PR #21 merged: Granular events',
      description: '',
      url: 'https://github.com/octo/bot/pull/21',
      authorLogin: 'alice',
      authorAvatarUrl: 'https://avatars.githubusercontent.com/u/10?v=4',
      authorUrl: 'https://github.com/alice',
      branch: 'main',
      tag: null,
      isPrerelease: false,
      isPrivate: false,
      contributors: [
        {
          login: 'alice',
          name: 'Alice',
          avatarUrl: 'https://avatars.githubusercontent.com/u/10?v=4',
          profileUrl: 'https://github.com/alice'
        }
      ],
      timestamp: '2026-01-01T00:00:00Z'
    };

    const mergedEmbed = buildUpdateEmbed(prMerged, baseRule);
    expect(mergedEmbed.footer?.text).toContain('PR Merged');
    expect(mergedEmbed.fields?.some((f) => f.name === 'Contributors (1)')).toBe(true);

    const repoDeleted: GitHubUpdate = {
      ...prMerged,
      itemKey: 'repo_deleted:1',
      eventType: 'repo_deleted',
      branch: null,
      url: 'https://github.com/octo',
      contributors: undefined
    };
    expect(buildGitHubPreviewUrl(repoDeleted)).toBeNull();

    const issueDeleted: GitHubUpdate = {
      ...prMerged,
      itemKey: 'issue_deleted:1',
      eventType: 'issue_deleted',
      branch: null,
      url: 'https://github.com/octo/bot/issues',
      contributors: undefined
    };
    expect(buildGitHubPreviewUrl(issueDeleted)).toBeNull();
  });

  it('enforces per-rule role-ping cooldowns and suppresses role mentions during cooldown', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');

    expect(
      shouldPingRoles({ roleIds: ['999'], pingCooldownMinutes: 30, lastPingAt: null }, now)
    ).toBe(true);
    expect(
      shouldPingRoles(
        { roleIds: ['999'], pingCooldownMinutes: 30, lastPingAt: '2026-12-10T11:45:00Z' },
        now
      )
    ).toBe(false);
    expect(
      shouldPingRoles(
        { roleIds: ['999'], pingCooldownMinutes: 30, lastPingAt: '2026-12-10T11:30:00Z' },
        now
      )
    ).toBe(true);
    expect(
      shouldPingRoles(
        { roleIds: ['999'], pingCooldownMinutes: 0, lastPingAt: '2026-12-10T11:59:00Z' },
        now
      )
    ).toBe(true);

    const update: GitHubUpdate = {
      itemKey: 'event:888',
      eventType: 'releases',
      accountLogin: 'octo',
      repoFullName: 'octo/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octo/bot',
      title: 'Release published',
      description: '',
      url: 'https://github.com/octo/bot/releases',
      authorLogin: 'octo',
      authorAvatarUrl: null,
      authorUrl: null,
      branch: null,
      tag: 'v0.2.0',
      isPrerelease: false,
      timestamp: '2026-12-10T12:00:00Z'
    };

    expect(renderMessageContent(update, baseRule, true)).toBe('New Release on octo/bot (v0.2.0)');
  });

  it('displays repo name and owner PFP when an action is done by github-actions[bot]', () => {
    const update: GitHubUpdate = {
      itemKey: 'release:justjade2007/streamers-overlay:481067201',
      eventType: 'releases',
      accountLogin: 'JustJade2007',
      repoFullName: 'JustJade2007/Streamers-Overlay',
      repoShortName: 'Streamers-Overlay',
      repoUrl: 'https://github.com/JustJade2007/Streamers-Overlay',
      title: 'Release published: Streamers-Overlay v0.1.12',
      description: 'Automated release notes',
      url: 'https://github.com/JustJade2007/Streamers-Overlay/releases/tag/v0.1.12',
      authorLogin: 'github-actions[bot]',
      authorAvatarUrl: 'https://avatars.githubusercontent.com/in/15368?v=4',
      authorUrl: 'https://github.com/apps/github-actions',
      branch: null,
      tag: 'v0.1.12',
      isPrerelease: false,
      timestamp: '2026-12-14T03:28:13Z'
    };

    const embed = buildUpdateEmbed(update, baseRule);
    expect(embed.author?.name).toBe('Streamers-Overlay');
    expect(embed.author?.icon_url).toBe('https://github.com/JustJade2007.png');
    expect(embed.author?.url).toBe('https://github.com/JustJade2007/Streamers-Overlay');
    expect(embed.thumbnail?.url).toBe('https://github.com/JustJade2007.png');

    const templatedRule: NotificationRule = {
      ...baseRule,
      messageTemplate: '{author} released {tag}'
    };
    expect(renderMessageContent(update, templatedRule, true)).toBe(
      'Streamers-Overlay released v0.1.12'
    );
  });

  it('formats user-only, role-only, and mixed pings with {roles}, {users}, and {pings}', () => {
    expect(formatPingMentions(['111'], ['222', '333'])).toBe('<@&111> <@222> <@333>');
    expect(formatPingMentions([], ['222'])).toBe('<@222>');

    expect(shouldPingRoles({ roleIds: [], userIds: ['222'], pingCooldownMinutes: 30, lastPingAt: null })).toBe(true);
    expect(shouldPingRoles({ roleIds: [], userIds: [], pingCooldownMinutes: 30, lastPingAt: null })).toBe(false);

    const update: GitHubUpdate = {
      itemKey: 'push:1',
      eventType: 'commits',
      accountLogin: 'octocat',
      repoFullName: 'octocat/bot',
      repoShortName: 'bot',
      repoUrl: 'https://github.com/octocat/bot',
      title: 'Push',
      description: 'desc',
      url: 'https://github.com/octocat/bot',
      authorLogin: 'octocat',
      authorAvatarUrl: null,
      authorUrl: null,
      branch: 'main',
      tag: null,
      isPrerelease: false,
      timestamp: '2026-12-23T00:00:00Z'
    };

    const userOnlyRule: NotificationRule = {
      ...baseRule,
      roleIds: [],
      userIds: ['222'],
      messageTemplate: null
    };
    expect(renderMessageContent(update, userOnlyRule)).toBe('<@222>');

    const mixedTemplateRule: NotificationRule = {
      ...baseRule,
      roleIds: ['111'],
      userIds: ['222'],
      messageTemplate: '{users} & {roles} -> {pings} in {repo}'
    };
    expect(renderMessageContent(update, mixedTemplateRule)).toBe(
      '<@222> & <@&111> -> <@&111> <@222> in octocat/bot'
    );
  });
});
