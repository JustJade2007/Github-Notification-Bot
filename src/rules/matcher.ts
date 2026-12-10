import type { NotificationRule } from '../db/types.js';
import type { GitHubUpdate } from '../github/types.js';

function wildcardMatch(value: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const regex = new RegExp(`^${escaped}$`, 'i');
  return regex.test(value);
}

/**
 * Checks whether a branch name matches a comma-separated list of branch patterns
 * (supports `*` wildcards). Returns true if no filter is set or the event has no branch.
 */
export function matchesBranch(branch: string | null, branchFilter: string | null): boolean {
  if (!branchFilter || branchFilter.trim().length === 0) return true;
  if (!branch) return true;

  const patterns = branchFilter
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (patterns.length === 0) return true;

  return patterns.some((pattern) => wildcardMatch(branch, pattern));
}

/**
 * Checks whether a repository matches the rule's repoMode and repoList.
 * Supports matching against both `owner/repo` and short `repo` names, with `*` wildcards.
 */
export function matchesRepo(update: GitHubUpdate, rule: NotificationRule): boolean {
  if (rule.repoMode === 'all') return true;

  const normalizedTargets = rule.repoList.map((r) => r.trim()).filter(Boolean);
  const isMatched = normalizedTargets.some(
    (pattern) =>
      wildcardMatch(update.repoFullName, pattern) || wildcardMatch(update.repoShortName, pattern)
  );

  if (rule.repoMode === 'include') return isMatched;
  if (rule.repoMode === 'exclude') return !isMatched;
  return true;
}

/**
 * Returns all enabled rules that match the incoming GitHubUpdate.
 */
export function matchRules(update: GitHubUpdate, rules: NotificationRule[]): NotificationRule[] {
  return rules.filter((rule) => {
    if (!rule.enabled) return false;
    if (!rule.events.includes(update.eventType)) return false;
    if (!matchesRepo(update, rule)) return false;

    if (update.eventType === 'releases' && update.isPrerelease && !rule.includePrereleases) {
      return false;
    }

    if (
      (update.eventType === 'commits' ||
        update.eventType === 'branches_tags' ||
        update.eventType === 'workflows') &&
      !matchesBranch(update.branch, rule.branchFilter)
    ) {
      return false;
    }

    return true;
  });
}
