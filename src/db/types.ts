export type EventType =
  | 'commits'
  | 'releases'
  | 'prs'
  | 'issues'
  | 'repos'
  | 'branches_tags'
  | 'stars_forks'
  | 'workflows';

export const ALL_EVENT_TYPES: readonly EventType[] = [
  'commits',
  'releases',
  'prs',
  'issues',
  'repos',
  'branches_tags',
  'stars_forks',
  'workflows'
] as const;

export type AccountType = 'user' | 'org';
export type RepoMode = 'all' | 'include' | 'exclude';
export type BranchMode = 'default' | 'all' | 'include' | 'exclude';

export interface GuildConfig {
  guildId: string;
  defaultChannelId: string | null;
  defaultWebhookId: string | null;
  defaultWebhookTokenEnc: string | null;
  adminRoleId: string | null;
  githubTokenEnc: string | null;
  pollIntervalSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface TrackedAccount {
  id: number;
  guildId: string;
  githubLogin: string;
  accountType: AccountType;
  lastEventId: string | null;
  etag: string | null;
  lastPolledAt: string | null;
  baselineInitialized: boolean;
  createdAt: string;
}

export interface NotificationRule {
  id: number;
  guildId: string;
  accountId: number;
  accountLogin?: string;
  name: string;
  repoMode: RepoMode;
  repoList: string[];
  events: EventType[];
  branchMode: BranchMode;
  branchFilter: string | null;
  includePrereleases: boolean;
  roleIds: string[];
  messageTemplate: string | null;
  embedColor: string | null;
  showPreviews: boolean;
  imageUrl: string | null;
  webhookName: string | null;
  channelId: string | null;
  webhookId: string | null;
  webhookTokenEnc: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationHistoryEntry {
  id: number;
  guildId: string;
  ruleId: number | null;
  accountLogin: string;
  repoName: string;
  eventType: EventType;
  summary: string;
  url: string | null;
  channelId: string;
  sentAt: string;
}

export interface AuditLogEntry {
  id: number;
  guildId: string;
  userId: string;
  userTag: string;
  action: string;
  details: string;
  createdAt: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}
