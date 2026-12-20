import type { AccountType } from '../db/types.js';
import { BOT_VERSION } from '../discord/profile.js';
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
const USER_AGENT = `Github-Notification-Bot/${BOT_VERSION}`;

export class SubrequestBudgetExceededError extends Error {
  constructor(
    readonly used: number,
    readonly limit: number
  ) {
    super(`Subrequest budget reached (${used}/${limit}).`);
    this.name = 'SubrequestBudgetExceededError';
  }
}

export class SubrequestBudget {
  private count = 0;

  constructor(readonly limit: number) {}

  get used(): number {
    return this.count;
  }

  remaining(): number {
    return Math.max(0, this.limit - this.count);
  }

  hasRemaining(needed = 1): boolean {
    return this.count + needed <= this.limit;
  }

  consume(count = 1): void {
    if (this.count + count > this.limit) {
      throw new SubrequestBudgetExceededError(this.count, this.limit);
    }
    this.count += count;
  }
}

interface CachedGitHubResponse {
  status: number;
  bodyText: string;
  etag: string | null;
}

function hashTokenScope(token?: string): string {
  if (!token) return 'anon';
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `tok:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function isRateLimitResponse(res: Response): boolean {
  return (
    res.status === 429 ||
    res.headers.get('x-ratelimit-remaining') === '0' ||
    Boolean(res.headers.get('retry-after'))
  );
}

async function formatGitHubEventsError(
  res: Response,
  login: string,
  hasToken: boolean
): Promise<string> {
  const rawText = await res.text().catch(() => '');
  let message = '';
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as { message?: unknown };
      if (typeof parsed?.message === 'string') {
        message = parsed.message.trim();
      }
    } catch {
      message = rawText.trim();
    }
  }

  const rateLimited = isRateLimitResponse(res) || /rate limit/i.test(message);
  if (rateLimited) {
    const resetHeader = res.headers.get('x-ratelimit-reset');
    const resetSec = resetHeader ? Number.parseInt(resetHeader, 10) : Number.NaN;
    const resetPart =
      Number.isFinite(resetSec) && resetSec > 0
        ? `, resets at ${new Date(resetSec * 1000).toISOString().slice(11, 16)} UTC`
        : '';

    if (!hasToken) {
      return `GitHub events API returned ${res.status} (unauthenticated rate limit exceeded${resetPart}) for ${login}. Configure a GitHub token with /config github-token or host GH_PAT for 5,000 req/hr.`;
    }
    return `GitHub events API returned ${res.status} (API rate limit exceeded${resetPart}) for ${login}.`;
  }

  if (message) {
    return `GitHub events API returned ${res.status} for ${login}: ${message.slice(0, 180)}`;
  }
  return `GitHub events API returned ${res.status} for ${login}`;
}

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

export interface AccountRepoRecord {
  id: number;
  fullName: string;
  name: string;
  htmlUrl: string;
  description: string;
  isPrivate: boolean;
  createdAt: string;
}

export interface RepoIssueRecord {
  number: number;
  title: string;
  state: string;
  body: string;
  labels: string[];
  htmlUrl: string;
  updatedAt: string;
  userLogin: string;
  userAvatarUrl: string | null;
  userUrl: string | null;
}

export interface RepoReleaseRecord {
  id: number;
  tagName: string;
  name: string;
  body: string;
  prerelease: boolean;
  htmlUrl: string;
  publishedAt: string;
  authorLogin: string;
  authorAvatarUrl: string | null;
  authorUrl: string | null;
  assetImageUrl: string | null;
}

export class GitHubClient {
  private rateLimit: RateLimitStatus = {
    limit: 60,
    remaining: 60,
    resetAt: null
  };
  private hasLiveRateLimit = false;
  private activeBudget: SubrequestBudget | null = null;
  private cycleCache: Map<string, CachedGitHubResponse> | null = null;

  beginCycle(budget?: SubrequestBudget): void {
    this.activeBudget = budget ?? null;
    this.cycleCache = new Map();
  }

  endCycle(): void {
    this.activeBudget = null;
    this.cycleCache = null;
  }

  hasObservedRateLimit(): boolean {
    return this.hasLiveRateLimit;
  }

  getRateLimitStatus(): RateLimitStatus {
    return { ...this.rateLimit };
  }

  /**
   * Queries GitHub's free `/rate_limit` endpoint for the given token (or unauthenticated)
   * without consuming core API quota.
   */
  async fetchRateLimit(token?: string): Promise<RateLimitStatus | null> {
    try {
      const res = await fetch(`${GITHUB_API_BASE}/rate_limit`, {
        headers: this.buildHeaders(token)
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        resources?: { core?: { limit?: number; remaining?: number; reset?: number } };
        rate?: { limit?: number; remaining?: number; reset?: number };
      };
      const core = data.resources?.core ?? data.rate;
      if (!core || typeof core.limit !== 'number' || typeof core.remaining !== 'number') {
        return null;
      }
      return {
        limit: core.limit,
        remaining: core.remaining,
        resetAt: typeof core.reset === 'number' ? new Date(core.reset * 1000).toISOString() : null
      };
    } catch {
      return null;
    }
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
      this.hasLiveRateLimit = true;
    }
    if (remaining !== null && !Number.isNaN(Number(remaining))) {
      this.rateLimit.remaining = Number(remaining);
      this.hasLiveRateLimit = true;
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
    const scope = hashTokenScope(token);
    const cacheKey = `${scope}|${url}`;
    const etagCacheKey = etag ? `${cacheKey}|${etag}` : null;

    if (this.cycleCache) {
      const cachedOk = this.cycleCache.get(cacheKey);
      if (cachedOk) {
        if (etag && cachedOk.etag && etag === cachedOk.etag) {
          return new Response(null, {
            status: 304,
            headers: { etag: cachedOk.etag }
          });
        }
        return new Response(cachedOk.bodyText, {
          status: cachedOk.status,
          headers: cachedOk.etag ? { etag: cachedOk.etag } : {}
        });
      }
      if (etagCacheKey) {
        const cached304 = this.cycleCache.get(etagCacheKey);
        if (cached304) {
          return new Response(null, {
            status: 304,
            headers: cached304.etag ? { etag: cached304.etag } : {}
          });
        }
      }
    }

    this.activeBudget?.consume(1);
    let res = await fetch(url, { headers: this.buildHeaders(token, etag) });
    this.updateRateLimit(res.headers);

    if (res.status === 401 && token) {
      logger.warn('GitHub API returned 401 with configured token; retrying unauthenticated.');
      this.activeBudget?.consume(1);
      res = await fetch(url, { headers: this.buildHeaders(undefined, etag) });
      this.updateRateLimit(res.headers);
    }

    if (this.cycleCache) {
      const resEtag = res.headers.get('etag');
      if (res.status === 200) {
        const bodyText = await res.text();
        this.cycleCache.set(cacheKey, { status: 200, bodyText, etag: resEtag });
        return new Response(bodyText, {
          status: 200,
          headers: resEtag ? { etag: resEtag } : {}
        });
      }
      if (res.status === 304 && etagCacheKey) {
        this.cycleCache.set(etagCacheKey, { status: 304, bodyText: '', etag: resEtag ?? etag ?? null });
      }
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

    let usedToken = Boolean(token);
    let res = await this.fetchWithAuthFallback(endpoint, token, etag);
    if (!res.ok && res.status !== 304 && accountType === 'user' && token) {
      if (!isRateLimitResponse(res)) {
        const publicEndpoint = `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/events/public?per_page=50`;
        if (res.status === 403) {
          // Fine-grained PATs may lack access to private user events (/events) while still
          // retaining their 5,000 req/hr authenticated quota on /events/public.
          res = await this.fetchWithAuthFallback(publicEndpoint, token, etag);
        } else {
          usedToken = false;
          res = await this.fetchWithAuthFallback(publicEndpoint, undefined, etag);
        }
      }
    }

    if (res.status === 304) {
      return {
        notModified: true,
        etag: etag ?? null,
        events: []
      };
    }

    if (!res.ok) {
      throw new Error(await formatGitHubEventsError(res, login, usedToken));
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
    if (accountType === 'user' && token) {
      const authEndpoint = `${GITHUB_API_BASE}/user/repos?affiliation=owner&sort=pushed&per_page=20`;
      const authRes = await this.fetchWithAuthFallback(authEndpoint, token);
      if (authRes.ok) {
        const authRepos = (await authRes.json()) as Array<{
          full_name?: string;
          owner?: { login?: string };
        }>;
        const owned = authRepos
          .filter(
            (r) =>
              Boolean(r.full_name) &&
              r.owner?.login?.toLowerCase() === login.toLowerCase()
          )
          .map((r) => r.full_name!);
        if (owned.length > 0) {
          return owned;
        }
      }
    }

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

  async fetchRepoEvents(repoFullName: string, token?: string): Promise<RawGitHubEvent[]> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/events?per_page=30`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) {
      return [];
    }
    return (await res.json()) as RawGitHubEvent[];
  }

  async fetchRepoReleases(repoFullName: string, token?: string): Promise<RepoReleaseRecord[]> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/releases?per_page=5`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) {
      return [];
    }

    const data = (await res.json()) as Array<{
      id?: number;
      tag_name?: string;
      name?: string | null;
      body?: string | null;
      draft?: boolean;
      prerelease?: boolean;
      html_url?: string;
      created_at?: string;
      published_at?: string | null;
      author?: { login?: string; avatar_url?: string; html_url?: string };
      assets?: Array<{ browser_download_url?: string; content_type?: string }>;
    }>;

    return data
      .filter((r) => Boolean(r.id) && !r.draft)
      .map((r) => {
        const tagName = r.tag_name ?? 'release';
        const assetImageUrl =
          r.assets?.find(
            (a) =>
              a.browser_download_url?.startsWith('https://') &&
              (a.content_type?.startsWith('image/') ||
                /\.(?:png|jpe?g|webp|gif)(?:\?|$)/i.test(a.browser_download_url))
          )?.browser_download_url ?? null;
        return {
          id: r.id!,
          tagName,
          name: r.name?.trim() || tagName,
          body: r.body ?? '',
          prerelease: Boolean(r.prerelease),
          htmlUrl: r.html_url ?? `https://github.com/${repoFullName}/releases`,
          publishedAt: r.published_at ?? r.created_at ?? new Date().toISOString(),
          authorLogin: r.author?.login ?? repoFullName.split('/')[0] ?? 'unknown',
          authorAvatarUrl: r.author?.avatar_url ?? null,
          authorUrl: r.author?.html_url ?? null,
          assetImageUrl
        };
      });
  }

  async fetchAccountRepoDetails(
    login: string,
    accountType: AccountType,
    token?: string
  ): Promise<AccountRepoRecord[]> {
    const endpoint =
      accountType === 'org'
        ? `${GITHUB_API_BASE}/orgs/${encodeURIComponent(login)}/repos?sort=created&direction=desc&per_page=100`
        : `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/repos?type=owner&sort=created&direction=desc&per_page=100`;

    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) {
      throw new Error(`GitHub repos API returned ${res.status} for ${login}`);
    }

    const repos = (await res.json()) as Array<{
      id?: number;
      full_name?: string;
      name?: string;
      html_url?: string;
      description?: string | null;
      private?: boolean;
      created_at?: string;
    }>;

    return repos
      .filter((r) => Boolean(r.id && r.full_name && r.name))
      .map((r) => ({
        id: r.id!,
        fullName: r.full_name!,
        name: r.name!,
        htmlUrl: r.html_url ?? `https://github.com/${r.full_name!}`,
        description: r.description ?? '',
        isPrivate: Boolean(r.private),
        createdAt: r.created_at ?? new Date().toISOString()
      }));
  }

  async fetchRepoIssues(repoFullName: string, token?: string): Promise<RepoIssueRecord[]> {
    const endpoint = `${GITHUB_API_BASE}/repos/${repoFullName}/issues?state=all&sort=updated&direction=desc&per_page=30`;
    const res = await this.fetchWithAuthFallback(endpoint, token);
    if (!res.ok) {
      throw new Error(
        `GitHub issues API returned ${res.status} for ${repoFullName} (rate remaining: ${this.rateLimit.remaining}/${this.rateLimit.limit})`
      );
    }

    const data = (await res.json()) as Array<{
      number?: number;
      title?: string;
      state?: string;
      body?: string | null;
      html_url?: string;
      updated_at?: string;
      pull_request?: unknown;
      labels?: Array<{ name?: string }>;
      user?: { login?: string; avatar_url?: string; html_url?: string };
    }>;

    return data
      .filter((item) => Boolean(item.number) && !item.pull_request)
      .map((item) => ({
        number: item.number!,
        title: item.title ?? '',
        state: item.state ?? 'open',
        body: item.body ?? '',
        labels: (item.labels ?? [])
          .map((l) => l.name)
          .filter((n): n is string => Boolean(n)),
        htmlUrl: item.html_url ?? `https://github.com/${repoFullName}/issues/${item.number!}`,
        updatedAt: item.updated_at ?? new Date().toISOString(),
        userLogin: item.user?.login ?? 'unknown',
        userAvatarUrl: item.user?.avatar_url ?? null,
        userUrl: item.user?.html_url ?? null
      }));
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
    if (res.status === 404 || res.status === 409) {
      return [];
    }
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
    if (res.status === 404 || res.status === 409) {
      return [];
    }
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
