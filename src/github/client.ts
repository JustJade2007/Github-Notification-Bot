import type { AccountType } from '../db/types.js';
import type {
  AccountValidationResult,
  RateLimitStatus,
  RawGitHubEvent,
  RawWorkflowRun
} from './types.js';

const GITHUB_API_BASE = 'https://api.github.com';
const USER_AGENT = 'Github-Notification-Bot/0.1.0';

export interface EventsFetchResult {
  notModified: boolean;
  etag: string | null;
  events: RawGitHubEvent[];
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

  async validateAccount(login: string, token?: string): Promise<AccountValidationResult> {
    const cleanLogin = login.trim();
    const res = await fetch(`${GITHUB_API_BASE}/users/${encodeURIComponent(cleanLogin)}`, {
      headers: this.buildHeaders(token)
    });
    this.updateRateLimit(res.headers);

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

    const res = await fetch(endpoint, {
      headers: this.buildHeaders(token, etag)
    });
    this.updateRateLimit(res.headers);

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

  async fetchAccountRepos(
    login: string,
    accountType: AccountType,
    token?: string
  ): Promise<string[]> {
    const endpoint =
      accountType === 'org'
        ? `${GITHUB_API_BASE}/orgs/${encodeURIComponent(login)}/repos?sort=pushed&per_page=20`
        : `${GITHUB_API_BASE}/users/${encodeURIComponent(login)}/repos?sort=pushed&per_page=20`;

    const res = await fetch(endpoint, {
      headers: this.buildHeaders(token)
    });
    this.updateRateLimit(res.headers);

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
    const res = await fetch(endpoint, {
      headers: this.buildHeaders(token)
    });
    this.updateRateLimit(res.headers);

    if (!res.ok) {
      return [];
    }

    const data = (await res.json()) as { workflow_runs?: RawWorkflowRun[] };
    return data.workflow_runs ?? [];
  }
}
