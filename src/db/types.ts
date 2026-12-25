export type EventType =
  | 'commits'
  | 'releases'
  | 'prs'
  | 'pr_created'
  | 'pr_comment'
  | 'pr_merged'
  | 'issues'
  | 'issue_created'
  | 'issue_deleted'
  | 'issue_modified'
  | 'issue_comment'
  | 'repos'
  | 'repo_created'
  | 'repo_deleted'
  | 'branches_tags'
  | 'stars_forks'
  | 'workflows';

export const ALL_EVENT_TYPES: readonly EventType[] = [
  'commits',
  'releases',
  'prs',
  'pr_created',
  'pr_comment',
  'pr_merged',
  'issues',
  'issue_created',
  'issue_deleted',
  'issue_modified',
  'issue_comment',
  'repos',
  'repo_created',
  'repo_deleted',
  'branches_tags',
  'stars_forks',
  'workflows'
] as const;

export const EVENT_GROUP_MEMBERS: Partial<Record<EventType, readonly EventType[]>> = {
  issues: ['issue_created', 'issue_deleted', 'issue_modified', 'issue_comment'],
  prs: ['pr_created', 'pr_comment', 'pr_merged'],
  repos: ['repo_created', 'repo_deleted']
};

export function ruleMatchesEventType(
  ruleEvents: readonly EventType[],
  eventType: EventType
): boolean {
  if (ruleEvents.includes(eventType)) return true;
  return ruleEvents.some((e) => EVENT_GROUP_MEMBERS[e]?.includes(eventType) ?? false);
}

export function expandEventTypeFilter(eventType: EventType): EventType[] {
  const members = EVENT_GROUP_MEMBERS[eventType];
  return members ? [eventType, ...members] : [eventType];
}

export type AccountType = 'user' | 'org';
export type AccountScope = 'repos' | 'activity';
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
  deployBranch: string;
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
  accountScope: AccountScope;
  name: string;
  repoMode: RepoMode;
  repoList: string[];
  events: EventType[];
  branchMode: BranchMode;
  branchFilter: string | null;
  includePrereleases: boolean;
  roleIds: string[];
  userIds: string[];
  pingCooldownMinutes: number;
  lastPingAt: string | null;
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

export interface DeployedBranch {
  branch: string;
  workerName: string;
  workerUrl: string;
  commitSha: string | null;
  updatedAt: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface GlobalStats {
  configuredServers: number;
  dmUsers: number;
  trackedAccounts: number;
  trackedRepos: number;
  activeRules: number;
  notificationsSent: number;
  notificationsLast24h: number;
}

export interface PendingNotificationEntry {
  id: number;
  guildId: string;
  ruleId: number | null;
  channelId: string;
  webhookId: string;
  webhookTokenEnc: string;
  payloadJson: string;
  attempts: number;
  nextRetryAt: string;
  lastError: string | null;
  createdAt: string;
}

export interface GitHubAppInstallation {
  id: number;
  guildId: string;
  installationId: string;
  accountLogin: string | null;
  accountType: AccountType | null;
  installedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type SnoozeTargetType = 'rule' | 'repo' | 'user';
export type SnoozeMode = 'queue' | 'ignore';

export interface NotificationSnooze {
  id: number;
  guildId: string;
  targetType: SnoozeTargetType;
  targetValue: string;
  targetLabel: string;
  mode: SnoozeMode;
  snoozeUntil: string;
  createdByUserId: string;
  createdByTag: string;
  createdAt: string;
  updatedAt: string;
}

export interface SnoozedUpdateEntry {
  id: number;
  guildId: string;
  ruleId: number;
  accountLogin: string;
  repoFullName: string;
  authorLogin: string;
  updateJson: string;
  deliverAfter: string;
  createdAt: string;
}
