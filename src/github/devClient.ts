import type {
  DevDashboardGitHubMilestone,
  DevDashboardRepo,
  DevDashboardSnapshot,
  DevDashboardWorkItem
} from '../db/types.js';
import { BOT_VERSION } from '../discord/profile.js';
import { SubrequestBudget } from './client.js';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
const USER_AGENT = `Github-Notification-Bot/${BOT_VERSION}`;

function githubHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra
  };
}

export interface AuthenticatedGitHubUser {
  login: string;
  avatarUrl: string;
  htmlUrl: string;
}

export async function fetchAuthenticatedUser(
  token: string,
  budget?: SubrequestBudget
): Promise<AuthenticatedGitHubUser> {
  budget?.consume(1);
  const res = await fetch(`${GITHUB_API_BASE}/user`, {
    headers: githubHeaders(token)
  });
  if (!res.ok) {
    throw new Error(`GitHub authentication failed (${res.status}). Please check your PAT.`);
  }
  const data = (await res.json()) as {
    login?: string;
    avatar_url?: string;
    html_url?: string;
  };
  if (!data.login) {
    throw new Error('GitHub /user response did not include a login.');
  }
  return {
    login: data.login,
    avatarUrl: data.avatar_url ?? '',
    htmlUrl: data.html_url ?? `https://github.com/${data.login}`
  };
}

const DASHBOARD_GRAPHQL_QUERY = `
query DeveloperDashboard {
  viewer {
    login
    repositories(first: 25, affiliations: [OWNER, COLLABORATOR], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        nameWithOwner
        url
        isPrivate
        pushedAt
        primaryLanguage { name }
        defaultBranchRef { name }
        issues(states: OPEN) { totalCount }
        pullRequests(states: OPEN) { totalCount }
        milestones(first: 5, states: OPEN, orderBy: { field: DUE_DATE, direction: ASC }) {
          nodes {
            number
            title
            url
            dueOn
            openIssues: issues(states: OPEN) { totalCount }
            closedIssues: issues(states: CLOSED) { totalCount }
          }
        }
      }
    }
  }
  assignedIssues: search(query: "is:open is:issue assignee:@me sort:updated-desc", type: ISSUE, first: 25) {
    nodes {
      ... on Issue {
        number
        title
        url
        createdAt
        updatedAt
        comments { totalCount }
        repository { nameWithOwner }
        labels(first: 5) { nodes { name } }
        milestone { title dueOn }
      }
    }
  }
  activeIssues: search(query: "is:open is:issue involves:@me sort:updated-desc", type: ISSUE, first: 25) {
    nodes {
      ... on Issue {
        number
        title
        url
        createdAt
        updatedAt
        comments { totalCount }
        repository { nameWithOwner }
        labels(first: 5) { nodes { name } }
        milestone { title dueOn }
      }
    }
  }
  assignedPrs: search(query: "is:open is:pr assignee:@me sort:updated-desc", type: ISSUE, first: 25) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        createdAt
        updatedAt
        isDraft
        reviewDecision
        mergeable
        comments { totalCount }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        repository { nameWithOwner }
        labels(first: 5) { nodes { name } }
        milestone { title dueOn }
      }
    }
  }
  authoredPrs: search(query: "is:open is:pr author:@me sort:updated-desc", type: ISSUE, first: 25) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        createdAt
        updatedAt
        isDraft
        reviewDecision
        mergeable
        comments { totalCount }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        repository { nameWithOwner }
        labels(first: 5) { nodes { name } }
        milestone { title dueOn }
      }
    }
  }
  reviewRequestedPrs: search(query: "is:open is:pr review-requested:@me sort:updated-desc", type: ISSUE, first: 25) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        createdAt
        updatedAt
        isDraft
        reviewDecision
        mergeable
        comments { totalCount }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        repository { nameWithOwner }
        labels(first: 5) { nodes { name } }
        milestone { title dueOn }
      }
    }
  }
}
`;

interface GraphQlMilestoneNode {
  number: number;
  title: string;
  url: string;
  dueOn: string | null;
  openIssues?: { totalCount: number };
  closedIssues?: { totalCount: number };
}

interface GraphQlRepoNode {
  nameWithOwner: string;
  url: string;
  isPrivate: boolean;
  pushedAt?: string | null;
  primaryLanguage?: { name: string } | null;
  defaultBranchRef?: { name: string } | null;
  issues?: { totalCount: number };
  pullRequests?: { totalCount: number };
  milestones?: { nodes: Array<GraphQlMilestoneNode | null> };
}

interface GraphQlWorkNode {
  number?: number;
  title?: string;
  url?: string;
  createdAt?: string | null;
  updatedAt?: string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  comments?: { totalCount: number };
  commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } } | null> };
  repository?: { nameWithOwner: string };
  labels?: { nodes: Array<{ name: string } | null> };
  milestone?: { title: string; dueOn?: string | null } | null;
}

const IN_PROGRESS_LABEL_RE = /in[-_\s]?progress|wip|doing|active/i;

function mapWorkNodes(
  nodes: Array<GraphQlWorkNode | null> | undefined,
  kind: 'issue' | 'pr'
): DevDashboardWorkItem[] {
  const items: DevDashboardWorkItem[] = [];
  for (const n of nodes ?? []) {
    if (!n?.number || !n.title || !n.url || !n.repository?.nameWithOwner) continue;
    const labels = (n.labels?.nodes ?? [])
      .map((l) => l?.name)
      .filter((x): x is string => Boolean(x));
    const ciState = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
    items.push({
      kind,
      number: n.number,
      title: n.title,
      url: n.url,
      repoFullName: n.repository.nameWithOwner,
      createdAt: n.createdAt ?? null,
      updatedAt: n.updatedAt ?? new Date().toISOString(),
      isDraft: n.isDraft,
      reviewDecision: n.reviewDecision ?? null,
      ciState,
      mergeable: n.mergeable ?? null,
      commentCount: n.comments?.totalCount ?? 0,
      isInProgress: labels.some((l) => IN_PROGRESS_LABEL_RE.test(l)),
      labels,
      milestoneTitle: n.milestone?.title ?? null,
      milestoneDueOn: n.milestone?.dueOn ?? null
    });
  }
  return items;
}

export async function fetchDeveloperDashboard(
  token: string,
  budget?: SubrequestBudget
): Promise<DevDashboardSnapshot> {
  budget?.consume(1);
  const res = await fetch(GITHUB_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      ...githubHeaders(token),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query: DASHBOARD_GRAPHQL_QUERY })
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL dashboard request failed (${res.status}).`);
  }

  const json = (await res.json()) as {
    data?: {
      viewer?: {
        login?: string;
        repositories?: { nodes?: Array<GraphQlRepoNode | null> };
      };
      assignedIssues?: { nodes?: Array<GraphQlWorkNode | null> };
      activeIssues?: { nodes?: Array<GraphQlWorkNode | null> };
      assignedPrs?: { nodes?: Array<GraphQlWorkNode | null> };
      authoredPrs?: { nodes?: Array<GraphQlWorkNode | null> };
      reviewRequestedPrs?: { nodes?: Array<GraphQlWorkNode | null> };
    };
    errors?: Array<{ message: string }>;
  };

  if (json.errors?.length && !json.data?.viewer) {
    throw new Error(json.errors[0]?.message ?? 'GitHub GraphQL error');
  }

  const repos: DevDashboardRepo[] = [];
  const githubMilestones: DevDashboardGitHubMilestone[] = [];

  for (const r of json.data?.viewer?.repositories?.nodes ?? []) {
    if (!r) continue;
    repos.push({
      nameWithOwner: r.nameWithOwner,
      url: r.url,
      isPrivate: r.isPrivate,
      defaultBranch: r.defaultBranchRef?.name ?? null,
      openIssues: r.issues?.totalCount ?? 0,
      openPrs: r.pullRequests?.totalCount ?? 0,
      pushedAt: r.pushedAt ?? null,
      primaryLanguage: r.primaryLanguage?.name ?? null
    });
    for (const m of r.milestones?.nodes ?? []) {
      if (!m) continue;
      githubMilestones.push({
        repoFullName: r.nameWithOwner,
        number: m.number,
        title: m.title,
        url: m.url,
        dueOn: m.dueOn ?? null,
        openIssues: m.openIssues?.totalCount ?? 0,
        closedIssues: m.closedIssues?.totalCount ?? 0
      });
    }
  }

  return {
    login: json.data?.viewer?.login ?? '',
    fetchedAt: new Date().toISOString(),
    repos,
    assignedIssues: mapWorkNodes(json.data?.assignedIssues?.nodes, 'issue'),
    activeIssues: mapWorkNodes(json.data?.activeIssues?.nodes, 'issue'),
    assignedPrs: mapWorkNodes(json.data?.assignedPrs?.nodes, 'pr'),
    authoredPrs: mapWorkNodes(json.data?.authoredPrs?.nodes, 'pr'),
    reviewRequestedPrs: mapWorkNodes(json.data?.reviewRequestedPrs?.nodes, 'pr'),
    githubMilestones
  };
}

export interface GitHubNotificationItem {
  id: string;
  reason: string;
  unread: boolean;
  updated_at: string;
  subject: {
    title: string;
    url: string | null;
    type: string;
  };
  repository: {
    full_name: string;
    html_url: string;
    owner?: { login?: string };
  };
}

export interface DevNotificationsFetchResult {
  notModified: boolean;
  etag: string | null;
  lastModified: string | null;
  notifications: GitHubNotificationItem[];
}

export async function fetchDeveloperNotifications(
  token: string,
  etag?: string | null,
  lastModified?: string | null,
  budget?: SubrequestBudget
): Promise<DevNotificationsFetchResult> {
  budget?.consume(1);
  const headers = githubHeaders(token);
  if (etag) headers['If-None-Match'] = etag;
  if (lastModified) headers['If-Modified-Since'] = lastModified;

  const res = await fetch(`${GITHUB_API_BASE}/notifications?all=false&per_page=30`, {
    headers
  });

  if (res.status === 304) {
    return {
      notModified: true,
      etag: res.headers.get('etag') ?? etag ?? null,
      lastModified: res.headers.get('last-modified') ?? lastModified ?? null,
      notifications: []
    };
  }

  if (!res.ok) {
    throw new Error(`GitHub notifications API returned ${res.status}`);
  }

  const notifications = (await res.json()) as GitHubNotificationItem[];
  return {
    notModified: false,
    etag: res.headers.get('etag'),
    lastModified: res.headers.get('last-modified'),
    notifications: Array.isArray(notifications) ? notifications : []
  };
}

export interface ExternalRepoEventItem {
  id: string;
  type: string;
  category: 'owned_repo_changes' | 'repo_community';
  actorLogin: string;
  repoFullName: string;
  createdAt: string;
  summary: string;
  url: string;
  closedKind?: 'issue' | 'pr';
  closedNumber?: number;
}

function sliceRoundRobin(repos: string[], startIndex: number, maxCount: number): {
  slice: string[];
  nextCursor: number;
} {
  if (repos.length === 0) return { slice: [], nextCursor: 0 };
  const total = repos.length;
  const count = Math.min(total, maxCount);
  const offset = ((startIndex % total) + total) % total;
  const slice: string[] = [];
  for (let i = 0; i < count; i += 1) {
    slice.push(repos[(offset + i) % total]!);
  }
  return { slice, nextCursor: (offset + count) % total };
}

export async function fetchOwnedRepoExternalEvents(
  token: string,
  selfLogin: string,
  repoFullNames: string[],
  etagMap: Record<string, string>,
  budget?: SubrequestBudget,
  startIndex = 0
): Promise<{
  events: ExternalRepoEventItem[];
  updatedEtags: Record<string, string>;
  nextCursor: number;
}> {
  const updatedEtags = { ...etagMap };
  const events: ExternalRepoEventItem[] = [];
  const selfLower = selfLogin.trim().toLowerCase();
  const { slice, nextCursor } = sliceRoundRobin(repoFullNames, startIndex, 5);

  for (const repo of slice) {
    if (budget && !budget.hasRemaining(2)) break;
    budget?.consume(1);

    const headers = githubHeaders(token);
    if (etagMap[repo]) {
      headers['If-None-Match'] = etagMap[repo]!;
    }

    const res = await fetch(`${GITHUB_API_BASE}/repos/${repo}/events?per_page=15`, {
      headers
    });
    if (res.status === 304) continue;
    if (!res.ok) continue;

    const newEtag = res.headers.get('etag');
    if (newEtag) updatedEtags[repo] = newEtag;

    const raw = (await res.json()) as Array<{
      id: string;
      type: string;
      created_at: string;
      actor?: { login?: string };
      payload?: {
        action?: string;
        ref?: string;
        ref_type?: string;
        commits?: Array<{ message?: string }>;
        issue?: { number?: number; title?: string; html_url?: string };
        pull_request?: { number?: number; title?: string; html_url?: string; merged?: boolean };
        review?: { state?: string; html_url?: string };
        comment?: { html_url?: string; body?: string; commit_id?: string };
        release?: { tag_name?: string; name?: string; html_url?: string };
        forkee?: { full_name?: string; html_url?: string };
      };
    }>;

    for (const ev of Array.isArray(raw) ? raw : []) {
      const actorLogin = ev.actor?.login ?? '';
      if (!actorLogin || actorLogin.toLowerCase() === selfLower) {
        continue;
      }

      if (ev.type === 'PushEvent') {
        const branch = ev.payload?.ref?.replace('refs/heads/', '') ?? 'default';
        const count = ev.payload?.commits?.length ?? 0;
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} pushed ${count || 'new'} commit(s) to ${repo}:${branch}`,
          url: `https://github.com/${repo}/commits/${encodeURIComponent(branch)}`
        });
      } else if (ev.type === 'IssuesEvent' && ev.payload?.issue?.number) {
        const action = ev.payload.action ?? 'updated';
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} ${action} issue #${ev.payload.issue.number}: ${ev.payload.issue.title ?? ''}`,
          url: ev.payload.issue.html_url ?? `https://github.com/${repo}/issues/${ev.payload.issue.number}`,
          closedKind: action === 'closed' ? 'issue' : undefined,
          closedNumber: action === 'closed' ? ev.payload.issue.number : undefined
        });
      } else if (ev.type === 'PullRequestEvent' && ev.payload?.pull_request?.number) {
        const action = ev.payload.action ?? 'updated';
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} ${action} PR #${ev.payload.pull_request.number}: ${ev.payload.pull_request.title ?? ''}`,
          url: ev.payload.pull_request.html_url ?? `https://github.com/${repo}/pull/${ev.payload.pull_request.number}`,
          closedKind: action === 'closed' ? 'pr' : undefined,
          closedNumber: action === 'closed' ? ev.payload.pull_request.number : undefined
        });
      } else if (ev.type === 'IssueCommentEvent' && ev.payload?.issue?.number) {
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} commented on #${ev.payload.issue.number}: ${ev.payload.issue.title ?? ''}`,
          url: ev.payload.comment?.html_url ?? ev.payload.issue.html_url ?? `https://github.com/${repo}`
        });
      } else if (ev.type === 'PullRequestReviewEvent' && ev.payload?.pull_request?.number) {
        const state = (ev.payload.review?.state ?? 'reviewed').toLowerCase().replace(/_/g, ' ');
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} reviewed PR #${ev.payload.pull_request.number} (${state}): ${ev.payload.pull_request.title ?? ''}`,
          url:
            ev.payload.review?.html_url ??
            ev.payload.pull_request.html_url ??
            `https://github.com/${repo}/pull/${ev.payload.pull_request.number}`
        });
      } else if (ev.type === 'PullRequestReviewCommentEvent' && ev.payload?.pull_request?.number) {
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} commented on PR #${ev.payload.pull_request.number} diff`,
          url:
            ev.payload.comment?.html_url ??
            ev.payload.pull_request.html_url ??
            `https://github.com/${repo}/pull/${ev.payload.pull_request.number}`
        });
      } else if (ev.type === 'CommitCommentEvent') {
        const sha = ev.payload?.comment?.commit_id?.slice(0, 7) ?? 'commit';
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'owned_repo_changes',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} commented on commit ${sha}`,
          url: ev.payload?.comment?.html_url ?? `https://github.com/${repo}`
        });
      } else if (ev.type === 'ReleaseEvent' && ev.payload?.release) {
        const tag = ev.payload.release.tag_name ?? ev.payload.release.name ?? 'release';
        const action = ev.payload.action ?? 'published';
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'repo_community',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} ${action} release \`${tag}\` in ${repo}`,
          url: ev.payload.release.html_url ?? `https://github.com/${repo}/releases`
        });
      } else if (ev.type === 'ForkEvent') {
        const forkName = ev.payload?.forkee?.full_name ?? '';
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'repo_community',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} forked ${repo}${forkName ? ` → \`${forkName}\`` : ''}`,
          url: ev.payload?.forkee?.html_url ?? `https://github.com/${repo}/forks`
        });
      } else if (ev.type === 'CreateEvent' && ev.payload?.ref_type) {
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'repo_community',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} created ${ev.payload.ref_type} \`${ev.payload.ref ?? ''}\` in ${repo}`,
          url: `https://github.com/${repo}`
        });
      } else if (ev.type === 'DeleteEvent' && ev.payload?.ref_type) {
        events.push({
          id: ev.id,
          type: ev.type,
          category: 'repo_community',
          actorLogin,
          repoFullName: repo,
          createdAt: ev.created_at,
          summary: `${actorLogin} deleted ${ev.payload.ref_type} \`${ev.payload.ref ?? ''}\` in ${repo}`,
          url: `https://github.com/${repo}`
        });
      }
    }
  }

  return { events, updatedEtags, nextCursor };
}

export interface FailedWorkflowAlert {
  id: string;
  repoFullName: string;
  name: string;
  branch: string;
  url: string;
  createdAt: string;
}

export async function fetchFailedWorkflowRuns(
  token: string,
  repoFullNames: string[],
  sinceIso: string | null,
  budget?: SubrequestBudget
): Promise<FailedWorkflowAlert[]> {
  const alerts: FailedWorkflowAlert[] = [];
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;

  for (const repo of repoFullNames.slice(0, 3)) {
    if (budget && !budget.hasRemaining(2)) break;
    budget?.consume(1);

    const res = await fetch(
      `${GITHUB_API_BASE}/repos/${repo}/actions/runs?status=failure&per_page=5`,
      { headers: githubHeaders(token) }
    );
    if (!res.ok) continue;

    const data = (await res.json()) as {
      workflow_runs?: Array<{
        id: number;
        name?: string;
        head_branch?: string;
        html_url?: string;
        updated_at?: string;
      }>;
    };

    for (const run of data.workflow_runs ?? []) {
      const ts = run.updated_at ? Date.parse(run.updated_at) : 0;
      if (sinceMs && ts && ts <= sinceMs) continue;
      alerts.push({
        id: String(run.id),
        repoFullName: repo,
        name: run.name ?? 'Workflow',
        branch: run.head_branch ?? 'default',
        url: run.html_url ?? `https://github.com/${repo}/actions`,
        createdAt: run.updated_at ?? new Date().toISOString()
      });
    }
  }

  return alerts;
}

export interface DependabotAlertItem {
  id: string;
  repoFullName: string;
  packageName: string;
  severity: string;
  url: string;
  createdAt: string;
}

export async function fetchDependabotAlerts(
  token: string,
  repoFullNames: string[],
  budget?: SubrequestBudget
): Promise<{ scopeMissing: boolean; alerts: DependabotAlertItem[] }> {
  const alerts: DependabotAlertItem[] = [];
  let scopeMissing = false;

  for (const repo of repoFullNames.slice(0, 3)) {
    if (budget && !budget.hasRemaining(2)) break;
    budget?.consume(1);

    const res = await fetch(
      `${GITHUB_API_BASE}/repos/${repo}/dependabot/alerts?state=open&per_page=5`,
      { headers: githubHeaders(token) }
    );
    if (res.status === 403 || res.status === 401) {
      scopeMissing = true;
      break;
    }
    if (!res.ok) continue;

    const raw = (await res.json()) as Array<{
      number: number;
      html_url?: string;
      created_at?: string;
      security_advisory?: { severity?: string };
      dependency?: { package?: { name?: string } };
    }>;

    for (const a of Array.isArray(raw) ? raw : []) {
      alerts.push({
        id: `${repo}#${a.number}`,
        repoFullName: repo,
        packageName: a.dependency?.package?.name ?? 'dependency',
        severity: a.security_advisory?.severity ?? 'unknown',
        url: a.html_url ?? `https://github.com/${repo}/security/dependabot`,
        createdAt: a.created_at ?? new Date().toISOString()
      });
    }
  }

  return { scopeMissing, alerts };
}

export interface SecretScanningAlertItem {
  id: string;
  repoFullName: string;
  secretType: string;
  url: string;
  createdAt: string;
}

export async function fetchSecretScanningAlerts(
  token: string,
  repoFullNames: string[],
  budget?: SubrequestBudget,
  startIndex = 0
): Promise<SecretScanningAlertItem[]> {
  const alerts: SecretScanningAlertItem[] = [];
  const { slice } = sliceRoundRobin(repoFullNames, startIndex, 3);

  for (const repo of slice) {
    if (budget && !budget.hasRemaining(2)) break;
    budget?.consume(1);

    const res = await fetch(
      `${GITHUB_API_BASE}/repos/${repo}/secret-scanning/alerts?state=open&per_page=5`,
      { headers: githubHeaders(token) }
    );
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      continue;
    }
    if (!res.ok) continue;

    const raw = (await res.json()) as Array<{
      number: number;
      secret_type_display_name?: string;
      secret_type?: string;
      html_url?: string;
      created_at?: string;
    }>;

    for (const a of Array.isArray(raw) ? raw : []) {
      alerts.push({
        id: `${repo}#${a.number}`,
        repoFullName: repo,
        secretType: a.secret_type_display_name ?? a.secret_type ?? 'Exposed Secret',
        url: a.html_url ?? `https://github.com/${repo}/security/secret-scanning`,
        createdAt: a.created_at ?? new Date().toISOString()
      });
    }
  }

  return alerts;
}
