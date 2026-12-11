import { extractFirstImageUrl } from '../discord/embeds.js';
import type { CommitSummary, GitHubUpdate, RawGitHubEvent, RawWorkflowRun } from './types.js';

function shortRepoName(fullName: string): string {
  const parts = fullName.split('/');
  return parts[parts.length - 1] ?? fullName;
}

function truncateText(text: string | null | undefined, maxLen: number): string {
  if (!text) return '';
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function stripRefsPrefix(ref: string | undefined): string | null {
  if (!ref) return null;
  return ref.replace(/^refs\/(?:heads|tags)\//, '');
}

export function parseGitHubEvent(
  event: RawGitHubEvent,
  accountLogin: string
): GitHubUpdate | null {
  const repoFullName = event.repo?.name ?? `${accountLogin}/unknown`;
  const repoShort = shortRepoName(repoFullName);
  const repoUrl = `https://github.com/${repoFullName}`;
  const authorLogin = event.actor?.login ?? accountLogin;
  const authorAvatarUrl = event.actor?.avatar_url ?? null;
  const authorUrl = authorLogin ? `https://github.com/${authorLogin}` : null;
  const isPrivate = event.public === false;
  const payload = event.payload ?? {};

  switch (event.type) {
    case 'PushEvent': {
      const ref = typeof payload.ref === 'string' ? payload.ref : undefined;
      const branch = stripRefsPrefix(ref) ?? 'unknown';
      const rawCommits = Array.isArray(payload.commits)
        ? (payload.commits as Array<{
            sha?: string;
            message?: string;
            author?: { name?: string };
          }>)
        : [];
      const before = typeof payload.before === 'string' ? payload.before : '';
      const head = typeof payload.head === 'string' ? payload.head : '';
      const size = typeof payload.size === 'number' ? payload.size : rawCommits.length;

      if (size === 0 && rawCommits.length === 0 && !head) return null;

      const commits: CommitSummary[] = rawCommits.map((c) => {
        const sha = (c.sha ?? '').slice(0, 7) || 'commit';
        const firstLine = (c.message ?? 'Commit').split('\n')[0] ?? 'Commit';
        return {
          sha,
          message: truncateText(firstLine, 72),
          authorName: c.author?.name ?? authorLogin,
          url: `${repoUrl}/commit/${c.sha ?? ''}`
        };
      });

      const compareUrl =
        before && head && !/^0+$/.test(before)
          ? `${repoUrl}/compare/${before.slice(0, 7)}...${head.slice(0, 7)}`
          : head
            ? `${repoUrl}/commit/${head}`
            : `${repoUrl}/commits/${encodeURIComponent(branch)}`;

      const count = size || commits.length;
      const title =
        count > 0
          ? `${count} new commit${count === 1 ? '' : 's'} pushed to ${repoShort}:${branch}`
          : `New push to ${repoShort}:${branch}`;

      return {
        itemKey: `event:${event.id}`,
        eventType: 'commits',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title,
        description: '',
        url: compareUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        commits,
        totalCommits: count,
        compareUrl,
        beforeSha: before || null,
        headSha: head || null,
        timestamp: event.created_at
      };
    }

    case 'ReleaseEvent': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (action !== 'published' && action !== 'released') return null;

      const release = payload.release as
        | {
            tag_name?: string;
            name?: string;
            body?: string;
            prerelease?: boolean;
            html_url?: string;
            assets?: Array<{ browser_download_url?: string; content_type?: string }>;
          }
        | undefined;
      if (!release) return null;

      const tag = release.tag_name ?? 'release';
      const releaseTitle = release.name?.trim() || tag;
      const isPrerelease = Boolean(release.prerelease);
      const url = release.html_url ?? `${repoUrl}/releases`;
      const assetImage = release.assets?.find(
        (a) =>
          a.browser_download_url?.startsWith('https://') &&
          (a.content_type?.startsWith('image/') ||
            /\.(?:png|jpe?g|webp|gif)(?:\?|$)/i.test(a.browser_download_url))
      )?.browser_download_url;
      const previewImageUrl = extractFirstImageUrl(release.body) ?? assetImage ?? null;

      return {
        itemKey: `event:${event.id}`,
        eventType: 'releases',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${isPrerelease ? 'Pre-release' : 'Release'} published: ${repoShort} ${releaseTitle}`,
        description: truncateText(release.body, 550),
        url,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag,
        isPrerelease,
        isPrivate,
        previewImageUrl,
        metadataFields: [
          { name: 'Tag', value: `\`${tag}\``, inline: true },
          { name: 'Type', value: isPrerelease ? 'Pre-release' : 'Stable', inline: true }
        ],
        timestamp: event.created_at
      };
    }

    case 'PullRequestEvent': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['opened', 'closed', 'reopened'].includes(action)) return null;

      const pr = payload.pull_request as
        | {
            number?: number;
            title?: string;
            body?: string;
            merged?: boolean;
            merged_at?: string | null;
            html_url?: string;
            head?: { ref?: string };
            base?: { ref?: string };
          }
        | undefined;
      if (!pr) return null;

      const isMerged = action === 'closed' && Boolean(pr.merged || pr.merged_at);
      const finalAction = isMerged ? 'merged' : action;
      const eventType =
        action === 'opened' ? 'pr_created' : isMerged ? 'pr_merged' : 'prs';
      const num = pr.number ?? 0;
      const baseBranch = pr.base?.ref ?? null;
      const headBranch = pr.head?.ref ?? null;

      return {
        itemKey: `event:${event.id}`,
        eventType,
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `PR #${num} ${finalAction}: ${truncateText(pr.title, 120)}`,
        description: truncateText(pr.body, 400),
        url: pr.html_url ?? `${repoUrl}/pulls`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: baseBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        prNumber: pr.number,
        contributors: [
          {
            login: authorLogin,
            name: authorLogin,
            avatarUrl: authorAvatarUrl ?? `https://github.com/${authorLogin}.png`,
            profileUrl: authorUrl ?? `https://github.com/${authorLogin}`
          }
        ],
        previewImageUrl: extractFirstImageUrl(pr.body),
        metadataFields: [
          { name: 'Status', value: finalAction.toUpperCase(), inline: true },
          ...(headBranch && baseBranch
            ? [{ name: 'Branches', value: `\`${headBranch}\` → \`${baseBranch}\``, inline: true }]
            : [])
        ],
        timestamp: event.created_at
      };
    }

    case 'IssueCommentEvent': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (action !== 'created') return null;

      const issue = payload.issue as
        | {
            number?: number;
            title?: string;
            html_url?: string;
            pull_request?: unknown;
          }
        | undefined;
      const comment = payload.comment as
        | {
            body?: string;
            html_url?: string;
          }
        | undefined;
      if (!issue || !comment) return null;

      const num = issue.number ?? 0;
      const isPr = Boolean(issue.pull_request);
      const fallbackUrl = isPr ? `${repoUrl}/pull/${num}` : `${repoUrl}/issues/${num}`;

      return {
        itemKey: `event:${event.id}`,
        eventType: isPr ? 'pr_comment' : 'issue_comment',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: isPr
          ? `Comment on PR #${num}: ${truncateText(issue.title, 100)}`
          : `Comment on Issue #${num}: ${truncateText(issue.title, 100)}`,
        description: truncateText(comment.body, 500),
        url: comment.html_url ?? issue.html_url ?? fallbackUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        prNumber: isPr ? issue.number : undefined,
        issueNumber: isPr ? undefined : issue.number,
        previewImageUrl: extractFirstImageUrl(comment.body),
        metadataFields: [
          { name: 'Type', value: isPr ? 'PR COMMENT' : 'ISSUE COMMENT', inline: true }
        ],
        timestamp: event.created_at
      };
    }

    case 'PullRequestReviewCommentEvent': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (action !== 'created') return null;

      const pr = payload.pull_request as
        | {
            number?: number;
            title?: string;
            html_url?: string;
          }
        | undefined;
      const comment = payload.comment as
        | {
            body?: string;
            html_url?: string;
            path?: string;
          }
        | undefined;
      if (!pr || !comment) return null;

      const num = pr.number ?? 0;

      return {
        itemKey: `event:${event.id}`,
        eventType: 'pr_comment',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Review comment on PR #${num}: ${truncateText(pr.title, 100)}`,
        description: truncateText(comment.body, 500),
        url: comment.html_url ?? pr.html_url ?? `${repoUrl}/pull/${num}`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        prNumber: pr.number,
        previewImageUrl: extractFirstImageUrl(comment.body),
        metadataFields: [
          { name: 'Type', value: 'REVIEW COMMENT', inline: true },
          ...(comment.path ? [{ name: 'File', value: `\`${comment.path}\``, inline: true }] : [])
        ],
        timestamp: event.created_at
      };
    }

    case 'PullRequestReviewEvent': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (action !== 'submitted') return null;

      const pr = payload.pull_request as
        | {
            number?: number;
            title?: string;
            html_url?: string;
          }
        | undefined;
      const review = payload.review as
        | {
            body?: string | null;
            state?: string;
            html_url?: string;
          }
        | undefined;
      if (!pr || !review?.body?.trim()) return null;

      const num = pr.number ?? 0;

      return {
        itemKey: `event:${event.id}`,
        eventType: 'pr_comment',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Review comment on PR #${num}: ${truncateText(pr.title, 100)}`,
        description: truncateText(review.body, 500),
        url: review.html_url ?? pr.html_url ?? `${repoUrl}/pull/${num}`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        prNumber: pr.number,
        previewImageUrl: extractFirstImageUrl(review.body),
        metadataFields: [
          { name: 'Review', value: (review.state ?? 'commented').toUpperCase(), inline: true }
        ],
        timestamp: event.created_at
      };
    }

    case 'IssuesEvent': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      const modifiedActions = [
        'edited',
        'closed',
        'reopened',
        'labeled',
        'unlabeled',
        'assigned',
        'unassigned',
        'locked',
        'unlocked',
        'pinned',
        'unpinned',
        'milestoned',
        'demilestoned',
        'transferred'
      ];
      let eventType: 'issue_created' | 'issue_deleted' | 'issue_modified' | null = null;
      if (action === 'opened') {
        eventType = 'issue_created';
      } else if (action === 'deleted') {
        eventType = 'issue_deleted';
      } else if (modifiedActions.includes(action)) {
        eventType = 'issue_modified';
      }
      if (!eventType) return null;

      const issue = payload.issue as
        | {
            number?: number;
            title?: string;
            body?: string;
            html_url?: string;
            labels?: Array<{ name?: string }>;
          }
        | undefined;
      if (!issue) return null;

      const num = issue.number ?? 0;
      const labels = (issue.labels ?? [])
        .map((l) => l.name)
        .filter((n): n is string => Boolean(n))
        .slice(0, 4);

      return {
        itemKey: `event:${event.id}`,
        eventType,
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Issue #${num} ${action}: ${truncateText(issue.title, 120)}`,
        description: truncateText(issue.body, 400),
        url:
          eventType === 'issue_deleted'
            ? `${repoUrl}/issues`
            : issue.html_url ?? `${repoUrl}/issues`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        issueNumber: issue.number,
        previewImageUrl: eventType === 'issue_deleted' ? null : extractFirstImageUrl(issue.body),
        metadataFields: [
          { name: 'Action', value: action.toUpperCase(), inline: true },
          ...(labels.length > 0
            ? [{ name: 'Labels', value: labels.map((l) => `\`${l}\``).join(', '), inline: true }]
            : [])
        ],
        timestamp: event.created_at
      };
    }

    case 'CreateEvent': {
      const refType = typeof payload.ref_type === 'string' ? payload.ref_type : '';
      const refName = typeof payload.ref === 'string' ? payload.ref : '';

      if (refType === 'repository') {
        return {
          itemKey: `event:${event.id}`,
          eventType: 'repo_created',
          accountLogin,
          repoFullName,
          repoShortName: repoShort,
          repoUrl,
          title: `New repository created: ${repoFullName}`,
          description: truncateText(
            typeof payload.description === 'string' ? payload.description : '',
            350
          ),
          url: repoUrl,
          authorLogin,
          authorAvatarUrl,
          authorUrl,
          branch: null,
          tag: null,
          isPrerelease: false,
          isPrivate,
          timestamp: event.created_at
        };
      }

      if (refType === 'branch' || refType === 'tag') {
        return {
          itemKey: `event:${event.id}`,
          eventType: 'branches_tags',
          accountLogin,
          repoFullName,
          repoShortName: repoShort,
          repoUrl,
          title: `Created ${refType} \`${refName}\` in ${repoShort}`,
          description: '',
          url: `${repoUrl}/tree/${encodeURIComponent(refName)}`,
          authorLogin,
          authorAvatarUrl,
          authorUrl,
          branch: refType === 'branch' ? refName : null,
          tag: refType === 'tag' ? refName : null,
          isPrerelease: false,
          isPrivate,
          timestamp: event.created_at
        };
      }
      return null;
    }

    case 'DeleteEvent': {
      const refType = typeof payload.ref_type === 'string' ? payload.ref_type : '';
      const refName = typeof payload.ref === 'string' ? payload.ref : '';
      if (refType !== 'branch' && refType !== 'tag') return null;

      return {
        itemKey: `event:${event.id}`,
        eventType: 'branches_tags',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Deleted ${refType} \`${refName}\` in ${repoShort}`,
        description: '',
        url: repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: refType === 'branch' ? refName : null,
        tag: refType === 'tag' ? refName : null,
        isPrerelease: false,
        isPrivate,
        timestamp: event.created_at
      };
    }

    case 'PublicEvent': {
      return {
        itemKey: `event:${event.id}`,
        eventType: 'repos',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Repository made public: ${repoFullName}`,
        description: '',
        url: repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: event.created_at
      };
    }

    case 'RepositoryEvent': {
      const action = typeof payload.action === 'string' ? payload.action : 'updated';
      const eventType =
        action === 'created'
          ? 'repo_created'
          : action === 'deleted'
            ? 'repo_deleted'
            : 'repos';
      return {
        itemKey: `event:${event.id}`,
        eventType,
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Repository ${action}: ${repoFullName}`,
        description: '',
        url: eventType === 'repo_deleted' ? `https://github.com/${accountLogin}` : repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: event.created_at
      };
    }

    case 'WatchEvent': {
      return {
        itemKey: `event:${event.id}`,
        eventType: 'stars_forks',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${authorLogin} starred ${repoShort}`,
        description: '',
        url: repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: event.created_at
      };
    }

    case 'ForkEvent': {
      const forkee = payload.forkee as { full_name?: string; html_url?: string } | undefined;
      const forkName = forkee?.full_name ?? 'a new fork';
      return {
        itemKey: `event:${event.id}`,
        eventType: 'stars_forks',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${authorLogin} forked ${repoShort} → ${forkName}`,
        description: '',
        url: forkee?.html_url ?? repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: event.created_at
      };
    }

    default:
      return null;
  }
}

export function parseWorkflowRun(
  run: RawWorkflowRun,
  accountLogin: string,
  repoFullName: string
): GitHubUpdate {
  const repoShort = shortRepoName(repoFullName);
  const repoUrl = `https://github.com/${repoFullName}`;
  const conclusion = run.conclusion ?? run.status ?? 'completed';
  const authorLogin = run.actor?.login ?? accountLogin;

  return {
    itemKey: `workflow:${run.id}:${conclusion}`,
    eventType: 'workflows',
    accountLogin,
    repoFullName,
    repoShortName: repoShort,
    repoUrl,
    title: `Workflow "${run.name}" #${run.run_number} ${conclusion} in ${repoShort}`,
    description: '',
    url: run.html_url,
    authorLogin,
    authorAvatarUrl: run.actor?.avatar_url ?? null,
    authorUrl: run.actor?.html_url ?? `https://github.com/${authorLogin}`,
    branch: run.head_branch,
    tag: null,
    isPrerelease: false,
    metadataFields: [
      { name: 'Conclusion', value: conclusion.toUpperCase(), inline: true },
      ...(run.head_branch ? [{ name: 'Branch', value: `\`${run.head_branch}\``, inline: true }] : [])
    ],
    timestamp: run.updated_at || run.created_at
  };
}
