import type { AccountType } from '../db/types.js';
import { logger } from '../utils/logger.js';
import type {
  AccountValidationResult,
  CommitSummary,
  ContributorInfo,
  RateLimitStatus,
  RawGitHubEvent,
  RawWorkflowRun
} from './types.js';

const GITHUB_API_BASE = 'https://api.github.com';
const USER_AGENT = 'Github-Notification-Bot/0.2.14';

export interface EventsFetchResult {
  notModified: boolean;
  etag: string | null;
  events: RawGitHubEvent[];
}

export interface PushCommitsResult {
  commits: CommitSummary[];
  totalCommits: number;
  compareUrl: string;
  contributors: ContributorInfo[];
}

export interface RepoCommitRecord {
  sha: string;
  shortSha: string;
  message: string;
  authorName: string;
  authorLogin: string;
  authorAvatarUrl: string | null;
  authorUrl: string | null;
  url: string;
  timestamp: string;
}

export interface RepoBranchRecord {
  name: string;
  headSha: string;
}

export class GitHubClient {
  private rateLimit: RateLimitStatus = {
    limit: 60,
    remaining: 60,
    resetAt: null
  };

  getRateLimitStatus(): RateLimitStatus {
    return { ...this.rateLimit };
  }

  private buildHeaders(token?: string, etag?: string | null): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (etag) {
      headers['If-None-Match'] = etag;
    }
    return headers;
  }

  private updateRateLimit(headers: Headers): void {
    const limit = headers.get('x-ratelimit-limit');
    const remaining = headers.get('x-ratelimit-remaining');
    const reset = headers.get('x-ratelimit-reset');

    if (limit !== null && !Number.isNaN(Number(limit))) {
      this.rateLimit.limit = Number(limit);
    }
    if (remaining !== null && !Number.isNaN(Number(remaining))) {
      this.rateLimit.remaining = Number(remaining);
    }
    if (reset !== null && !Number.isNaN(Number(reset))) {
      this.rateLimit.resetAt = new Date(Number(reset) * 1000).toISOString();
    }
  }

  private async fetchWithAuthFallback(
    url: string,
    token?: string,
    etag?: string | null
  ): Promise<Response> {
    const res = await fetch(url, { headers: this.buildHeaders(token, etag) });
    this.updateRateLimit(res.headers);

    if (res.status === 401 && token) {
      logger.warn('GitHub API returned 401 with configured token; retrying unauthenticated.');
      const retry = await fetch(url, { headers: this.buildHeaders(undefined, etag) });
      this.updateRateLimit(retry.headers);
      return retry;
    }

    return res;
  }

  async validateAccount(login: string, token?: string): Promise<AccountValidationResult> {
    const cleanLogin = login.trim();
    const res = await this.fetchWithAuthFallback(
      `${GITHUB_API_BASE}/users/${encodeURIComponent(cleanLogin)}`,
      token
    );

    if (res.status === 404) {
      throw new Error(`GitHub account "${cleanLogin}" was not found.`);
    }
    if (!res.ok) {
      throw new Error(`GitHub API error (${res.status}) while validating "${cleanLogin}".`);
    }

    const data = (await res.json()) as {
      login: string;
      type: string;
      avatar_url: string;
      html_url: string;
    };

    const accountType: AccountType = data.type?.toLowerCase() === 'organization' ? 'org' : 'user';
    return {
      login: data.login,
      accountType,
      avatarUrl: data.avatar_url,
      htmlUrl: data.html_url
    };
  }

  async fetchAccountEvents(
    login: string,
    accountType: AccountType,
    etag?: string | null,
    token?: string
  ): Promise<EventsFetchResult> {
    const endpoint =
      accountType === 'org'
        ? `${GITHUB_API_BASE}/orgs/${encodeURIComponent(login)}/events?per_page=50`
        : token
          ? `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/events?per_page=50`
          : `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/events/public?per_page=50`;

    let res = await this.fetchWithAuthFallback(endpoint, token, etag);
    // If authenticated /users/{login}/events failed with 401 and retried unauthenticated,
    // /events requires auth for private events; fall back to /events/public if needed.
    if (!res.ok && res.status !== 304 && accountType === 'user' && token) {
      res = await this.fetchWithAuthFallback(
        `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/events/public?per_page=50`,
        undefined,
        etag
      );
    }

    if (res.status === 304) {
      return {
        notModified: true,
        etag: etag ?? null,
        events: []
      };
    }

    if (!res.ok) {
      throw new Error(`GitHub events API returned ${res.status} for ${login}`);
    }

    const events = (await res.json()) as RawGitHubEvent[];
    return {
      notModified: false,
      etag: res.headers.get('etag'),
      events
    };
  }

  async fetchPushCommits(
    repoFullName: string,
    beforeSha: string | null | undefined,
    headSha: string,
    token?: string
  ): Promise<PushCommitsResult | null> {
    const repoUrl = `https://github.com/${repoFullName}`;
    const hasValidBefore = Boolean(beforeSha && !/^0+$/.test(beforeSha));

    if (hasValidBefore) {
      const compareEndpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/compare/${beforeSha}...${headSha}`;
      const res = await this.fetchWithAuthFallback(compareEndpoint, token);
      if (res.ok) {
        const data = (await res.json()) as {
          html_url?: string;
          total_commits?: number;
          commits?: Array<{
            sha?: string;
            html_url?: string;
            commit?: {
              message?: string;
              author?: { name?: string };
            };
            author?: { login?: string; avatar_url?: string; html_url?: string };
          }>;
        };

        const raw = data.commits ?? [];
        const contributorsMap = new Map<string, ContributorInfo>();
        const commits: CommitSummary[] = raw.map((c) => {
          const fullSha = c.sha ?? '';
          const firstLine = (c.commit?.message ?? 'Commit').split('\n')[0] ?? 'Commit';
          const authorName = c.commit?.author?.name ?? c.author?.login ?? 'unknown';
          const authorLogin = c.author?.login ?? authorName;
          const avatarUrl = c.author?.avatar_url ?? `https://github.com/${authorLogin}.png`;
          const profileUrl = c.author?.html_url ?? `https://github.com/${authorLogin}`;
          const key = authorLogin.toLowerCase();
          if (!contributorsMap.has(key)) {
            contributorsMap.set(key, {
              login: authorLogin,
              name: authorName,
              avatarUrl,
              profileUrl
            });
          }
          return {
            sha: fullSha.slice(0, 7) || 'commit',
            message: firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine,
            authorName,
            authorLogin,
            authorAvatarUrl: avatarUrl,
            url: c.html_url ?? `${repoUrl}/commit/${fullSha}`
          };
        });

        return {
          commits,
          totalCommits: data.total_commits ?? commits.length,
          compareUrl: data.html_url ?? `${repoUrl}/compare/${beforeSha!.slice(0, 7)}...${headSha.slice(0, 7)}`,
          contributors: [...contributorsMap.values()]
        };
      }
    }

    const singleEndpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/commits/${headSha}`;
    const res = await this.fetchWithAuthFallback(singleEndpoint, token);
    if (!res.ok) return null;

    const data = (await res.json()) as {
      sha?: string;
      html_url?: string;
      commit?: {
        message?: string;
        author?: { name?: string };
      };
      author?: { login?: string; avatar_url?: string; html_url?: string };
    };
    const fullSha = data.sha ?? headSha;
    const firstLine = (data.commit?.message ?? 'Commit').split('\n')[0] ?? 'Commit';
    const authorName = data.commit?.author?.name ?? data.author?.login ?? 'unknown';
    const authorLogin = data.author?.login ?? authorName;
    const avatarUrl = data.author?.avatar_url ?? `https://github.com/${authorLogin}.png`;
    const profileUrl = data.author?.html_url ?? `https://github.com/${authorLogin}`;
    return {
      commits: [
        {
          sha: fullSha.slice(0, 7) || 'commit',
          message: firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine,
          authorName,
          authorLogin,
          authorAvatarUrl: avatarUrl,
          url: data.html_url ?? `${repoUrl}/commit/${fullSha}`
        }
      ],
      totalCommits: 1,
      compareUrl: data.html_url ?? `${repoUrl}/commit/${fullSha}`,
      contributors: [
        {
          login: authorLogin,
          name: authorName,
          avatarUrl,
          profileUrl
        }
      ]
    };
  }

  async fetchPullRequestContributors(
    repoFullName: string,
    prNumber: number,
    token?: string
  ): Promise<ContributorInfo[]> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/pulls/${prNumber}/commits?per_page=50`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) return [];

    const data = (await res.json()) as Array<{
      commit?: { author?: { name?: string } };
      author?: { login?: string; avatar_url?: string; html_url?: string };
    }>;

    const map = new Map<string, ContributorInfo>();
    for (const c of data) {
      const login = c.author?.login ?? c.commit?.author?.name;
      if (!login) continue;
      const key = login.toLowerCase();
      if (map.has(key)) continue;
      map.set(key, {
        login,
        name: c.commit?.author?.name ?? login,
        avatarUrl: c.author?.avatar_url ?? `https://github.com/${login}.png`,
        profileUrl: c.author?.html_url ?? `https://github.com/${login}`
      });
    }
    return [...map.values()];
  }

  async fetchAccountRepos(
    login: string,
    accountType: AccountType,
    token?: string
  ): Promise<string[]> {
    const endpoint =
      accountType === 'org'
        ? `${GITHUB_API_BASE}/orgs/${encodeURIComponent(login)}/repos?sort=pushed&per_page=20`
        : `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/repos?sort=pushed&per_page=20`;

    const res = await this.fetchWithAuthFallback(endpoint, token);

    if (!res.ok) {
      throw new Error(`GitHub repos API returned ${res.status} for ${login}`);
    }

    const repos = (await res.json()) as Array<{ full_name: string }>;
    return repos.map((r) => r.full_name);
  }

  async fetchRepoWorkflowRuns(
    repoFullName: string,
    token?: string
  ): Promise<RawWorkflowRun[]> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/actions/runs?status=completed&per_page=10`;
    const res = await this.fetchWithAuthFallback(endpoint, token);

    if (!res.ok) {
      return [];
    }

    const data = (await res.json()) as { workflow_runs?: RawWorkflowRun[] };
    return data.workflow_runs ?? [];
  }

  async fetchRepoDefaultBranch(
    repoFullName: string,
    token?: string
  ): Promise<string | null> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) return null;
    const data = (await res.json()) as { default_branch?: string };
    return data.default_branch ?? null;
  }

  async fetchRepoBranches(
    repoFullName: string,
    token?: string
  ): Promise<RepoBranchRecord[]> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/branches?per_page=20`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) {
      throw new Error(
        `GitHub branches API returned ${res.status} for ${repoFullName} (rate remaining: ${this.rateLimit.remaining}/${this.rateLimit.limit})`
      );
    }
    const data = (await res.json()) as Array<{
      name?: string;
      commit?: { sha?: string };
    }>;
    return data
      .filter((b) => Boolean(b.name && b.commit?.sha))
      .map((b) => ({ name: b.name!, headSha: b.commit!.sha! }));
  }

  async fetchRecentRepoCommits(
    repoFullName: string,
    token?: string,
    branch?: string | null
  ): Promise<RepoCommitRecord[]> {
    const shaQuery = branch ? `&sha=${encodeURIComponent(branch)}` : '';
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/commits?per_page=5${shaQuery}`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) {
      throw new Error(
        `GitHub commits API returned ${res.status} for ${repoFullName} (rate remaining: ${this.rateLimit.remaining}/${this.rateLimit.limit})`
      );
    }

    const data = (await res.json()) as Array<{
      sha?: string;
      html_url?: string;
      commit?: {
        message?: string;
        author?: { name?: string; date?: string };
      };
      author?: { login?: string; avatar_url?: string; html_url?: string };
    }>;

    return data
      .filter((c) => Boolean(c.sha))
      .map((c) => {
        const sha = c.sha!;
        const firstLine = (c.commit?.message ?? 'Commit').split('\n')[0] ?? 'Commit';
        const authorLogin = c.author?.login ?? c.commit?.author?.name ?? 'unknown';
        return {
          sha,
          shortSha: sha.slice(0, 7),
          message: firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine,
          authorName: c.commit?.author?.name ?? authorLogin,
          authorLogin,
          authorAvatarUrl: c.author?.avatar_url ?? null,
          authorUrl: c.author?.html_url ?? null,
          url: c.html_url ?? `https://github.com/${repoFullName}/commit/${sha}`,
          timestamp: c.commit?.author?.date ?? new Date().toISOString()
        };
      });
  }
}
