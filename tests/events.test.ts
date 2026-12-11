import { describe, expect, it } from 'vitest';
import { parseGitHubEvent } from '../src/github/events.js';

describe('parseGitHubEvent', () => {
  it('parses slim PushEvent payloads that omit commits and size', () => {
    const parsed = parseGitHubEvent(
      {
        id: '29749485984',
        type: 'PushEvent',
        actor: { login: 'JustJade2007' },
        repo: { name: 'JustJade2007/Test-Repo' },
        payload: {
          repository_id: 1491797408,
          push_id: 54125273049,
          ref: 'refs/heads/main',
          before: '1ace2240fddc51fc21c36bb88ce9032f9cc1686a',
          head: '9e2d32563d5a8203ecc5bc27b17510cceb6e1473'
        },
        created_at: '2026-12-10T21:26:24Z'
      },
      'JustJade2007'
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.eventType).toBe('commits');
    expect(parsed?.branch).toBe('main');
    expect(parsed?.beforeSha).toBe('1ace2240fddc51fc21c36bb88ce9032f9cc1686a');
    expect(parsed?.headSha).toBe('9e2d32563d5a8203ecc5bc27b17510cceb6e1473');
    expect(parsed?.compareUrl).toBe(
      'https://github.com/JustJade2007/Test-Repo/compare/1ace224...9e2d325'
    );
  });

  it('parses granular issue events: created, deleted, modified, and comments', () => {
    const created = parseGitHubEvent(
      {
        id: '101',
        type: 'IssuesEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'opened',
          issue: { number: 7, title: 'Bug report', body: 'Broken', html_url: 'https://github.com/octo/app/issues/7' }
        },
        created_at: '2026-12-10T22:00:00Z'
      },
      'octo'
    );
    expect(created?.eventType).toBe('issue_created');
    expect(created?.issueNumber).toBe(7);

    const deleted = parseGitHubEvent(
      {
        id: '102',
        type: 'IssuesEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'deleted',
          issue: { number: 7, title: 'Bug report', html_url: 'https://github.com/octo/app/issues/7' }
        },
        created_at: '2026-12-10T22:01:00Z'
      },
      'octo'
    );
    expect(deleted?.eventType).toBe('issue_deleted');
    expect(deleted?.url).toBe('https://github.com/octo/app/issues');

    const modified = parseGitHubEvent(
      {
        id: '103',
        type: 'IssuesEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'edited',
          issue: { number: 7, title: 'Updated bug report', body: 'Details', html_url: 'https://github.com/octo/app/issues/7' }
        },
        created_at: '2026-12-10T22:02:00Z'
      },
      'octo'
    );
    expect(modified?.eventType).toBe('issue_modified');

    const comment = parseGitHubEvent(
      {
        id: '104',
        type: 'IssueCommentEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'created',
          issue: { number: 7, title: 'Updated bug report', html_url: 'https://github.com/octo/app/issues/7' },
          comment: { body: 'I can reproduce this.', html_url: 'https://github.com/octo/app/issues/7#issuecomment-1' }
        },
        created_at: '2026-12-10T22:03:00Z'
      },
      'octo'
    );
    expect(comment?.eventType).toBe('issue_comment');
    expect(comment?.issueNumber).toBe(7);
    expect(comment?.description).toContain('reproduce');
  });

  it('parses granular PR events: created, comments, and merged', () => {
    const prCreated = parseGitHubEvent(
      {
        id: '201',
        type: 'PullRequestEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'opened',
          pull_request: {
            number: 15,
            title: 'Add feature',
            body: 'PR body',
            html_url: 'https://github.com/octo/app/pull/15',
            head: { ref: 'feat' },
            base: { ref: 'main' }
          }
        },
        created_at: '2026-12-10T22:00:00Z'
      },
      'octo'
    );
    expect(prCreated?.eventType).toBe('pr_created');
    expect(prCreated?.prNumber).toBe(15);

    const prMerged = parseGitHubEvent(
      {
        id: '202',
        type: 'PullRequestEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'closed',
          pull_request: {
            number: 15,
            title: 'Add feature',
            merged: true,
            html_url: 'https://github.com/octo/app/pull/15',
            head: { ref: 'feat' },
            base: { ref: 'main' }
          }
        },
        created_at: '2026-12-10T22:05:00Z'
      },
      'octo'
    );
    expect(prMerged?.eventType).toBe('pr_merged');

    const prIssueComment = parseGitHubEvent(
      {
        id: '203',
        type: 'IssueCommentEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'created',
          issue: {
            number: 15,
            title: 'Add feature',
            pull_request: { url: 'https://api.github.com/repos/octo/app/pulls/15' },
            html_url: 'https://github.com/octo/app/pull/15'
          },
          comment: { body: 'LGTM!', html_url: 'https://github.com/octo/app/pull/15#issuecomment-2' }
        },
        created_at: '2026-12-10T22:06:00Z'
      },
      'octo'
    );
    expect(prIssueComment?.eventType).toBe('pr_comment');
    expect(prIssueComment?.prNumber).toBe(15);

    const prReviewComment = parseGitHubEvent(
      {
        id: '204',
        type: 'PullRequestReviewCommentEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'created',
          pull_request: { number: 15, title: 'Add feature', html_url: 'https://github.com/octo/app/pull/15' },
          comment: { body: 'Nit: rename variable', path: 'src/index.ts', html_url: 'https://github.com/octo/app/pull/15#discussion_r1' }
        },
        created_at: '2026-12-10T22:07:00Z'
      },
      'octo'
    );
    expect(prReviewComment?.eventType).toBe('pr_comment');
    expect(prReviewComment?.metadataFields?.some((f) => f.name === 'File')).toBe(true);

    const prReview = parseGitHubEvent(
      {
        id: '205',
        type: 'PullRequestReviewEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/app' },
        payload: {
          action: 'submitted',
          pull_request: { number: 15, title: 'Add feature', html_url: 'https://github.com/octo/app/pull/15' },
          review: { body: 'Approved with minor note', state: 'approved', html_url: 'https://github.com/octo/app/pull/15#pullrequestreview-1' }
        },
        created_at: '2026-12-10T22:08:00Z'
      },
      'octo'
    );
    expect(prReview?.eventType).toBe('pr_comment');
  });

  it('parses repo_created and repo_deleted events', () => {
    const repoCreated = parseGitHubEvent(
      {
        id: '301',
        type: 'CreateEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/new-repo' },
        payload: { ref_type: 'repository', description: 'Brand new repo' },
        created_at: '2026-12-10T22:10:00Z'
      },
      'octo'
    );
    expect(repoCreated?.eventType).toBe('repo_created');

    const repoDeleted = parseGitHubEvent(
      {
        id: '302',
        type: 'RepositoryEvent',
        actor: { login: 'octo' },
        repo: { name: 'octo/old-repo' },
        payload: { action: 'deleted' },
        created_at: '2026-12-10T22:11:00Z'
      },
      'octo'
    );
    expect(repoDeleted?.eventType).toBe('repo_deleted');
    expect(repoDeleted?.url).toBe('https://github.com/octo');
  });
});
