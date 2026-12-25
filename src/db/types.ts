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
  devRoleId: string | null;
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

export type TodoStage =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'blocked'
  | 'completed';

export const ALL_TODO_STAGES: readonly TodoStage[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'blocked',
  'completed'
] as const;

export type TodoPriority = 'low' | 'normal' | 'high' | 'urgent';
export type DevVisibility = 'personal' | 'shared';
export type ReminderRepeatMode = 'once' | 'daily' | 'weekly';
export type ReminderStatus = 'pending' | 'sent' | 'snoozed' | 'dismissed';
export type DevNotificationCategory =
  | 'owned_repo_changes'
  | 'issue_pr_updates'
  | 'review_mentions'
  | 'ci_failures'
  | 'security_alerts'
  | 'pr_lifecycle'
  | 'repo_community'
  | 'stale_hygiene'
  | 'daily_digest';

export const ALL_DEV_NOTIFICATION_CATEGORIES: readonly DevNotificationCategory[] = [
  'owned_repo_changes',
  'issue_pr_updates',
  'review_mentions',
  'ci_failures',
  'security_alerts',
  'pr_lifecycle',
  'repo_community',
  'stale_hygiene',
  'daily_digest'
] as const;

export type DueReminderOffset = '0m' | '15m' | '1h' | '24h' | '3d' | '7d';

export const ALL_DUE_REMINDER_OFFSETS: readonly DueReminderOffset[] = [
  '0m',
  '15m',
  '1h',
  '24h',
  '3d',
  '7d'
] as const;

export interface DevProfile {
  userId: string;
  enabled: boolean;
  githubLogin: string | null;
  githubTokenEnc: string | null;
  timezone: string;
  notifyOwnedRepoChanges: boolean;
  notifyIssuePrUpdates: boolean;
  notifyReviewMentions: boolean;
  notifyCiFailures: boolean;
  notifySecurityAlerts: boolean;
  notifyPrLifecycle: boolean;
  notifyRepoCommunity: boolean;
  notifyStaleHygiene: boolean;
  notifyDailyDigest: boolean;
  dailyDigestHour: number;
  lastDigestDate: string | null;
  staleDaysThreshold: number;
  repoPollCursor: number;
  setupCompleted: boolean;
  notificationsEtag: string | null;
  notificationsLastModified: string | null;
  repoEventsEtags: Record<string, string>;
  lastNotificationAt: string | null;
  lastPolledAt: string | null;
  dashboardCacheJson: string | null;
  dashboardCachedAt: string | null;
  dmChannelId: string | null;
  securityScopeMissing: boolean;
  defaultDueOffsets: DueReminderOffset[];
  autoRemindTodos: boolean;
  autoRemindMilestones: boolean;
  autoRemindIssues: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DevServerSettings {
  guildId: string;
  userId: string;
  enabled: boolean;
  defaultChannelId: string | null;
  categoryChannels: Partial<Record<DevNotificationCategory, string>>;
  extraPingUserIds: string[];
  extraPingRoleIds: string[];
  updatedAt: string;
}

export interface DevTodoList {
  id: number;
  ownerUserId: string;
  guildId: string | null;
  visibility: DevVisibility;
  repoFullName: string | null;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevMilestone {
  id: number;
  ownerUserId: string;
  guildId: string | null;
  visibility: DevVisibility;
  repoFullName: string | null;
  githubMilestoneNumber: number | null;
  title: string;
  description: string | null;
  dueAt: string | null;
  state: 'open' | 'closed';
  createdAt: string;
  updatedAt: string;
}

export interface DevTodo {
  id: number;
  listId: number;
  milestoneId: number | null;
  creatorUserId: string;
  assigneeUserId: string | null;
  title: string;
  notes: string | null;
  stage: TodoStage;
  priority: TodoPriority;
  dueAt: string | null;
  linkedRepo: string | null;
  linkedIssueNumber: number | null;
  linkedPrNumber: number | null;
  linkedCommitSha: string | null;
  autoCompleteOnClose: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DevReminder {
  id: number;
  userId: string;
  guildId: string | null;
  channelId: string | null;
  todoId: number | null;
  milestoneId: number | null;
  title: string;
  message: string | null;
  remindAt: string;
  repeatMode: ReminderRepeatMode;
  status: ReminderStatus;
  lastSentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevDashboardRepo {
  nameWithOwner: string;
  url: string;
  isPrivate: boolean;
  defaultBranch: string | null;
  openIssues: number;
  openPrs: number;
  pushedAt?: string | null;
  primaryLanguage?: string | null;
}

export interface DevDashboardWorkItem {
  kind: 'issue' | 'pr';
  number: number;
  title: string;
  url: string;
  repoFullName: string;
  updatedAt: string;
  createdAt?: string | null;
  isDraft?: boolean;
  reviewDecision?: string | null;
  ciState?: string | null;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  commentCount?: number;
  isInProgress?: boolean;
  labels: string[];
  milestoneTitle?: string | null;
  milestoneDueOn?: string | null;
}

export interface DevDashboardGitHubMilestone {
  repoFullName: string;
  number: number;
  title: string;
  url: string;
  dueOn: string | null;
  openIssues: number;
  closedIssues: number;
}

export interface DevDashboardSnapshot {
  login: string;
  fetchedAt: string;
  repos: DevDashboardRepo[];
  assignedIssues: DevDashboardWorkItem[];
  assignedPrs: DevDashboardWorkItem[];
  reviewRequestedPrs: DevDashboardWorkItem[];
  authoredPrs?: DevDashboardWorkItem[];
  activeIssues?: DevDashboardWorkItem[];
  githubMilestones: DevDashboardGitHubMilestone[];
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
