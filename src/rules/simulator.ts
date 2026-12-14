import { ruleMatchesEventType, type EventType, type NotificationRule } from '../db/types.js';
import type { GitHubUpdate } from '../github/types.js';
import { matchesAccountScope, matchesBranch, matchesRepo } from './matcher.js';

export function buildSimulatedUpdate(params: {
  accountLogin: string;
  repoInput?: string | null;
  eventType: EventType;
  branch?: string | null;
  defaultBranch?: string | null;
  isPrerelease?: boolean;
}): GitHubUpdate {
  const cleanRepo = params.repoInput?.trim() || 'sample-repo';
  const repoFullName = cleanRepo.includes('/')
    ? cleanRepo
    : `${params.accountLogin}/${cleanRepo}`;
  const repoShortName = repoFullName.split('/').pop() ?? repoFullName;
  const repoUrl = `https://github.com/${repoFullName}`;
  const branch = params.branch?.trim() || 'main';
  const now = new Date().toISOString();

  const base: Omit<GitHubUpdate, 'title' | 'description' | 'url' | 'tag' | 'isPrerelease'> = {
    itemKey: `sim:${params.eventType}:${Date.now()}`,
    eventType: params.eventType,
    accountLogin: params.accountLogin,
    repoFullName,
    repoShortName,
    repoUrl,
    authorLogin: params.accountLogin,
    authorAvatarUrl: `https://github.com/${params.accountLogin}.png`,
    authorUrl: `https://github.com/${params.accountLogin}`,
    branch:
      params.eventType === 'commits' ||
      params.eventType === 'prs' ||
      params.eventType === 'pr_created' ||
      params.eventType === 'pr_merged' ||
      params.eventType === 'branches_tags' ||
      params.eventType === 'workflows'
        ? branch
        : null,
    defaultBranch: params.defaultBranch ?? 'main',
    isPrivate: false,
    timestamp: now
  };

  switch (params.eventType) {
    case 'commits':
      return {
        ...base,
        title: `[TEST] 1 new commit pushed to ${repoShortName}:${branch}`,
        description: '',
        url: `${repoUrl}/commit/0000000`,
        tag: null,
        isPrerelease: false,
        commits: [
          {
            sha: 'abc1234',
            message: 'Simulated commit update for rule verification',
            authorName: params.accountLogin,
            authorLogin: params.accountLogin,
            authorAvatarUrl: `https://github.com/${params.accountLogin}.png`,
            url: `${repoUrl}/commit/abc1234`
          }
        ],
        contributors: [
          {
            login: params.accountLogin,
            name: params.accountLogin,
            avatarUrl: `https://github.com/${params.accountLogin}.png`,
            profileUrl: `https://github.com/${params.accountLogin}`
          }
        ],
        totalCommits: 1,
        compareUrl: `${repoUrl}/commit/abc1234`
      };

    case 'releases':
      return {
        ...base,
        title: `[TEST] ${params.isPrerelease ? 'Pre-release' : 'Release'} published: ${repoShortName} v0.1.0`,
        description: 'Simulated release notes for rule testing.',
        url: `${repoUrl}/releases`,
        tag: 'v0.1.0',
        isPrerelease: Boolean(params.isPrerelease),
        metadataFields: [
          { name: 'Tag', value: '`v0.1.0`', inline: true },
          { name: 'Type', value: params.isPrerelease ? 'Pre-release' : 'Stable', inline: true }
        ]
      };

    case 'prs':
    case 'pr_created':
      return {
        ...base,
        title: `[TEST] PR #42 opened: Simulated pull request into ${branch}`,
        description: 'Simulated pull request description.',
        url: `${repoUrl}/pull/42`,
        tag: null,
        isPrerelease: false,
        prNumber: 42,
        contributors: [
          {
            login: params.accountLogin,
            name: params.accountLogin,
            avatarUrl: `https://github.com/${params.accountLogin}.png`,
            profileUrl: `https://github.com/${params.accountLogin}`
          }
        ],
        metadataFields: [
          { name: 'Status', value: 'OPENED', inline: true },
          { name: 'Branches', value: `\`feature/test\` → \`${branch}\``, inline: true }
        ]
      };

    case 'pr_comment':
      return {
        ...base,
        title: '[TEST] Comment on PR #42: Simulated pull request into main',
        description: 'Looks good to me! Tested locally.',
        url: `${repoUrl}/pull/42#issuecomment-1`,
        tag: null,
        isPrerelease: false,
        prNumber: 42,
        metadataFields: [{ name: 'Type', value: 'PR COMMENT', inline: true }]
      };

    case 'pr_merged':
      return {
        ...base,
        title: `[TEST] PR #42 merged: Simulated pull request into ${branch}`,
        description: 'Simulated merged pull request description.',
        url: `${repoUrl}/pull/42`,
        tag: null,
        isPrerelease: false,
        prNumber: 42,
        contributors: [
          {
            login: params.accountLogin,
            name: params.accountLogin,
            avatarUrl: `https://github.com/${params.accountLogin}.png`,
            profileUrl: `https://github.com/${params.accountLogin}`
          }
        ],
        metadataFields: [
          { name: 'Status', value: 'MERGED', inline: true },
          { name: 'Branches', value: `\`feature/test\` → \`${branch}\``, inline: true }
        ]
      };

    case 'issues':
    case 'issue_created':
      return {
        ...base,
        title: '[TEST] Issue #12 opened: Simulated issue report',
        description: 'Simulated issue description for rule testing.',
        url: `${repoUrl}/issues/12`,
        tag: null,
        isPrerelease: false,
        issueNumber: 12,
        metadataFields: [{ name: 'Action', value: 'OPENED', inline: true }]
      };

    case 'issue_deleted':
      return {
        ...base,
        title: '[TEST] Issue #12 deleted: Simulated issue report',
        description: '',
        url: `${repoUrl}/issues`,
        tag: null,
        isPrerelease: false,
        issueNumber: 12,
        metadataFields: [{ name: 'Action', value: 'DELETED', inline: true }]
      };

    case 'issue_modified':
      return {
        ...base,
        title: '[TEST] Issue #12 modified: Simulated issue report',
        description: 'Updated issue description for rule testing.',
        url: `${repoUrl}/issues/12`,
        tag: null,
        isPrerelease: false,
        issueNumber: 12,
        metadataFields: [
          { name: 'Action', value: 'EDITED', inline: true },
          { name: 'Changed', value: 'Title, Description', inline: true }
        ]
      };

    case 'issue_comment':
      return {
        ...base,
        title: '[TEST] Comment on Issue #12: Simulated issue report',
        description: 'Simulated comment on the issue.',
        url: `${repoUrl}/issues/12#issuecomment-1`,
        tag: null,
        isPrerelease: false,
        issueNumber: 12,
        metadataFields: [{ name: 'Type', value: 'ISSUE COMMENT', inline: true }]
      };

    case 'repos':
    case 'repo_created':
      return {
        ...base,
        title: `[TEST] New repository created: ${repoFullName}`,
        description: 'Simulated repository creation event.',
        url: repoUrl,
        tag: null,
        isPrerelease: false,
        metadataFields: [{ name: 'Action', value: 'CREATED', inline: true }]
      };

    case 'repo_deleted':
      return {
        ...base,
        title: `[TEST] Repository deleted: ${repoFullName}`,
        description: '',
        url: `https://github.com/${params.accountLogin}`,
        tag: null,
        isPrerelease: false,
        metadataFields: [{ name: 'Action', value: 'DELETED', inline: true }]
      };

    case 'branches_tags':
      return {
        ...base,
        title: `[TEST] Created branch \`${branch}\` in ${repoShortName}`,
        description: '',
        url: `${repoUrl}/tree/${encodeURIComponent(branch)}`,
        tag: null,
        isPrerelease: false
      };

    case 'stars_forks':
      return {
        ...base,
        title: `[TEST] ${params.accountLogin} starred ${repoShortName}`,
        description: '',
        url: repoUrl,
        tag: null,
        isPrerelease: false
      };

    case 'workflows':
      return {
        ...base,
        title: `[TEST] Workflow "CI & Deploy" #10 success in ${repoShortName}`,
        description: '',
        url: `${repoUrl}/actions`,
        tag: null,
        isPrerelease: false,
        metadataFields: [
          { name: 'Conclusion', value: 'SUCCESS', inline: true },
          { name: 'Branch', value: `\`${branch}\``, inline: true }
        ]
      };
  }
}

export function explainRuleMismatch(update: GitHubUpdate, rule: NotificationRule): string[] {
  const reasons: string[] = [];

  if (!rule.enabled) {
    reasons.push('Rule is currently **Disabled** (enable it with `/rule toggle`).');
  }
  if (!ruleMatchesEventType(rule.events, update.eventType)) {
    reasons.push(
      `Event \`${update.eventType}\` is not in rule events (\`${rule.events.join(', ')}\`).`
    );
  }
  if (!matchesAccountScope(update, rule)) {
    if (rule.accountScope === 'activity') {
      reasons.push(
        `Author \`${update.authorLogin}\` does not match tracked account \`${update.accountLogin}\` (\`account_scope: activity\`).`
      );
    } else {
      reasons.push(
        `Repository \`${update.repoFullName}\` is not owned by \`${update.accountLogin}\` (\`account_scope: repos\`).`
      );
    }
  }
  if (!matchesRepo(update, rule)) {
    reasons.push(
      `Repository \`${update.repoFullName}\` did not pass \`repo_mode: ${rule.repoMode}\` (${rule.repoList.join(', ') || 'none'}).`
    );
  }
  if (update.eventType === 'releases' && update.isPrerelease && !rule.includePrereleases) {
    reasons.push('Pre-releases are excluded (`include_prereleases: false`).');
  }
  if (
    (update.eventType === 'commits' ||
      update.eventType === 'branches_tags' ||
      update.eventType === 'workflows') &&
    !matchesBranch(update.branch, rule.branchFilter, rule.branchMode, update.defaultBranch)
  ) {
    if (rule.branchMode === 'default') {
      reasons.push(
        `Branch \`${update.branch}\` is not the repository's primary branch (\`${update.defaultBranch ?? 'unknown'}\`).`
      );
    } else {
      reasons.push(
        `Branch \`${update.branch}\` did not pass \`branch_mode: ${rule.branchMode}\` (\`${rule.branchFilter ?? 'none'}\`).`
      );
    }
  }

  return reasons;
}
