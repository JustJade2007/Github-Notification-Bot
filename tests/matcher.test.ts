import { describe, expect, it } from 'vitest';
import { resolveDefaultBranchMode, resolveDefaultRepoMode } from '../src/commands/rule.js';
import type { NotificationRule } from '../src/db/types.js';
import type { GitHubUpdate } from '../src/github/types.js';
import { matchesBranch, matchRules } from '../src/rules/matcher.js';
import { buildSimulatedUpdate, explainRuleMismatch } from '../src/rules/simulator.js';

function makeRule(overrides: Partial<NotificationRule> = {}): NotificationRule {
  return {
    id: 1,
    guildId: '100',
    accountId: 1,
    accountScope: 'repos',
    name: 'default',
    repoMode: 'all',
    repoList: [],
    events: ['commits', 'releases'],
    branchMode: 'all',
    branchFilter: null,
    includePrereleases: false,
    roleIds: [],
    userIds: [],
    pingCooldownMinutes: 30,
    lastPingAt: null,
    messageTemplate: null,
    embedColor: null,
    showPreviews: true,
    imageUrl: null,
    webhookName: null,
    channelId: null,
    webhookId: null,
    webhookTokenEnc: null,
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

function makeUpdate(overrides: Partial<GitHubUpdate> = {}): GitHubUpdate {
  return {
    itemKey: 'event:1',
    eventType: 'commits',
    accountLogin: 'octo',
    repoFullName: 'octo/app',
    repoShortName: 'app',
    repoUrl: 'https://github.com/octo/app',
    title: '1 new commit pushed to app:main',
    description: '',
    url: 'https://github.com/octo/app',
    authorLogin: 'octo',
    authorAvatarUrl: null,
    authorUrl: null,
    branch: 'main',
    tag: null,
    isPrerelease: false,
    timestamp: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

describe('rule matcher', () => {
  it('matches branch globs accurately', () => {
    expect(matchesBranch('main', 'main,release/*', 'include')).toBe(true);
    expect(matchesBranch('release/v1.2', 'main,release/*', 'include')).toBe(true);
    expect(matchesBranch('feature/test', 'main,release/*', 'include')).toBe(false);
    expect(matchesBranch('feature/test', 'main,release/*', 'exclude')).toBe(true);
    expect(matchesBranch('main', 'main,release/*', 'exclude')).toBe(false);
    expect(matchesBranch('release', null, 'default', 'release')).toBe(true);
    expect(matchesBranch('beta-test', null, 'default', 'release')).toBe(false);
    expect(matchesBranch('feature/test', null, 'all')).toBe(true);
  });

  it('respects repo include and exclude modes', () => {
    const update = makeUpdate({ repoFullName: 'octo/app', repoShortName: 'app' });

    expect(matchRules(update, [makeRule({ repoMode: 'include', repoList: ['app'] })])).toHaveLength(
      1
    );
    expect(
      matchRules(update, [makeRule({ repoMode: 'include', repoList: ['other'] })])
    ).toHaveLength(0);
    expect(matchRules(update, [makeRule({ repoMode: 'exclude', repoList: ['app'] })])).toHaveLength(
      0
    );
    expect(
      matchRules(update, [makeRule({ repoMode: 'exclude', repoList: ['other'] })])
    ).toHaveLength(1);
  });

  it('filters out pre-releases unless includePrereleases is true', () => {
    const prerelease = makeUpdate({
      eventType: 'releases',
      branch: null,
      tag: 'v1.0.0-beta.1',
      isPrerelease: true
    });

    expect(matchRules(prerelease, [makeRule({ includePrereleases: false })])).toHaveLength(0);
    expect(matchRules(prerelease, [makeRule({ includePrereleases: true })])).toHaveLength(1);
  });

  it('skips disabled rules', () => {
    const update = makeUpdate();
    expect(matchRules(update, [makeRule({ enabled: false })])).toHaveLength(0);
  });

  it('defaults repo_mode and branch_mode appropriately', () => {
    expect(resolveDefaultRepoMode(null, ['Test-Repo'])).toBe('include');
    expect(resolveDefaultRepoMode(null, [])).toBe('all');
    expect(resolveDefaultRepoMode('exclude', ['Test-Repo'])).toBe('exclude');

    expect(resolveDefaultBranchMode(null, null)).toBe('default');
    expect(resolveDefaultBranchMode(null, 'beta-test')).toBe('include');
    expect(resolveDefaultBranchMode('all', null)).toBe('all');
    expect(resolveDefaultBranchMode('exclude', 'docs/*')).toBe('exclude');
  });

  it('simulates updates and explains rule mismatches accurately', () => {
    const sim = buildSimulatedUpdate({
      accountLogin: 'JustJade2007',
      repoInput: 'Github-Notification-Bot',
      eventType: 'commits',
      branch: 'beta-test',
      defaultBranch: 'release'
    });

    expect(sim.title).toContain('[TEST]');
    expect(sim.branch).toBe('beta-test');

    const primaryOnlyRule = makeRule({
      repoMode: 'include',
      repoList: ['Github-Notification-Bot'],
      branchMode: 'default'
    });

    expect(matchRules(sim, [primaryOnlyRule])).toHaveLength(0);
    const reasons = explainRuleMismatch(sim, primaryOnlyRule);
    expect(reasons[0]).toContain('primary branch (`release`)');
  });

  it('matches granular events independently while preserving umbrella compatibility', () => {
    const issueCreatedRule = makeRule({ events: ['issue_created'] });
    const umbrellaIssueRule = makeRule({ events: ['issues'] });
    const umbrellaPrRule = makeRule({ events: ['prs'] });
    const umbrellaRepoRule = makeRule({ events: ['repos'] });

    const issueCreated = makeUpdate({ eventType: 'issue_created', branch: null });
    const issueComment = makeUpdate({ eventType: 'issue_comment', branch: null });
    const prMerged = makeUpdate({ eventType: 'pr_merged', branch: 'main' });
    const repoDeleted = makeUpdate({ eventType: 'repo_deleted', branch: null });

    expect(matchRules(issueCreated, [issueCreatedRule])).toHaveLength(1);
    expect(matchRules(issueComment, [issueCreatedRule])).toHaveLength(0);
    expect(matchRules(issueCreated, [umbrellaIssueRule])).toHaveLength(1);
    expect(matchRules(issueComment, [umbrellaIssueRule])).toHaveLength(1);
    expect(matchRules(prMerged, [umbrellaPrRule])).toHaveLength(1);
    expect(matchRules(repoDeleted, [umbrellaRepoRule])).toHaveLength(1);
  });

  it('simulates new granular event types cleanly', () => {
    const simIssueComment = buildSimulatedUpdate({
      accountLogin: 'octo',
      repoInput: 'app',
      eventType: 'issue_comment'
    });
    expect(simIssueComment.eventType).toBe('issue_comment');
    expect(simIssueComment.issueNumber).toBe(12);

    const simPrMerged = buildSimulatedUpdate({
      accountLogin: 'octo',
      repoInput: 'app',
      eventType: 'pr_merged',
      branch: 'main'
    });
    expect(simPrMerged.eventType).toBe('pr_merged');
    expect(simPrMerged.branch).toBe('main');

    const simRepoDeleted = buildSimulatedUpdate({
      accountLogin: 'octo',
      repoInput: 'app',
      eventType: 'repo_deleted'
    });
    expect(simRepoDeleted.eventType).toBe('repo_deleted');
    expect(simRepoDeleted.url).toBe('https://github.com/octo');
  });

  it('distinguishes accountScope "repos" vs "activity"', () => {
    const reposRule = makeRule({ accountScope: 'repos', events: ['releases'] });
    const activityRule = makeRule({ accountScope: 'activity', events: ['releases'] });

    const botReleaseOnOwnedRepo = makeUpdate({
      eventType: 'releases',
      accountLogin: 'octo',
      repoFullName: 'octo/app',
      authorLogin: 'github-actions[bot]',
      branch: null
    });
    expect(matchRules(botReleaseOnOwnedRepo, [reposRule])).toHaveLength(1);
    expect(matchRules(botReleaseOnOwnedRepo, [activityRule])).toHaveLength(0);
    expect(explainRuleMismatch(botReleaseOnOwnedRepo, activityRule)[0]).toContain(
      'account_scope: activity'
    );

    const userActivityOnExternalRepo = makeUpdate({
      eventType: 'releases',
      accountLogin: 'octo',
      repoFullName: 'other/lib',
      repoShortName: 'lib',
      authorLogin: 'octo',
      branch: null
    });
    expect(matchRules(userActivityOnExternalRepo, [reposRule])).toHaveLength(0);
    expect(matchRules(userActivityOnExternalRepo, [activityRule])).toHaveLength(1);
    expect(explainRuleMismatch(userActivityOnExternalRepo, reposRule)[0]).toContain(
      'account_scope: repos'
    );
  });
});
