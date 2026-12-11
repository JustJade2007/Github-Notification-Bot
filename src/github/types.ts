import type { AccountType, EventType } from '../db/types.js';

export interface ContributorInfo {
  login: string;
  name: string;
  avatarUrl: string;
  profileUrl: string;
}

export interface CommitSummary {
  sha: string;
  message: string;
  authorName: string;
  authorLogin?: string;
  authorAvatarUrl?: string | null;
  url: string;
}

export interface GitHubUpdate {
  itemKey: string;
  eventType: EventType;
  accountLogin: string;
  repoFullName: string;
  repoShortName: string;
  repoUrl: string;
  title: string;
  description: string;
  url: string;
  authorLogin: string;
  authorAvatarUrl: string | null;
  authorUrl: string | null;
  branch: string | null;
  defaultBranch?: string | null;
  tag: string | null;
  isPrerelease: boolean;
  isPrivate?: boolean;
  previewImageUrl?: string | null;
  commits?: CommitSummary[];
  totalCommits?: number;
  compareUrl?: string;
  beforeSha?: string | null;
  headSha?: string | null;
  prNumber?: number;
  issueNumber?: number;
  contributors?: ContributorInfo[];
  metadataFields?: Array<{ name: string; value: string; inline?: boolean }>;
  timestamp: string;
}

export interface RawGitHubEvent {
  id: string;
  type: string;
  public?: boolean;
  actor: {
    login: string;
    avatar_url?: string;
  };
  repo: {
    name: string;
    url?: string;
  };
  payload: Record<string, unknown>;
  created_at: string;
}

export interface RawWorkflowRun {
  id: number;
  name: string;
  run_number: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  head_branch: string | null;
  created_at: string;
  updated_at: string;
  actor?: {
    login: string;
    avatar_url?: string;
    html_url?: string;
  };
  repository?: {
    full_name: string;
    name: string;
    html_url: string;
  };
}

export interface AccountValidationResult {
  login: string;
  accountType: AccountType;
  avatarUrl: string;
  htmlUrl: string;
}

export interface RateLimitStatus {
  limit: number;
  remaining: number;
  resetAt: string | null;
}
