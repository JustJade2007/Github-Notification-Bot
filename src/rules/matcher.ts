import { ruleMatchesEventType, type BranchMode, type NotificationRule } from '../db/types.js';
import type { GitHubUpdate } from '../github/types.js';

function wildcardMatch(value: string, pattern: string): boolean {
  const v = value.toLowerCase();
  const p = pattern.toLowerCase();
  let vi = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (vi < v.length) {
    if (pi < p.length && p[pi] === v[vi]) {
      vi += 1;
      pi += 1;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = vi;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      vi = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '*') {
    pi += 1;
  }
  return pi === p.length;
}

/**
 * Checks whether a branch name matches the rule's branchMode and branchFilter.
 * - `default`: matches only the repository's primary/default branch.
 * - `all`: matches every branch.
 * - `include`: matches comma-separated branch patterns (supports `*` wildcards).
 * - `exclude`: matches any branch NOT matching the comma-separated patterns.
 */
export function matchesBranch(
  branch: string | null,
  branchFilter: string | null,
  branchMode: BranchMode = 'default',
  defaultBranch?: string | null
): boolean {
  if (branchMode === 'all') return true;
  if (!branch) return true;

  if (branchMode === 'default') {
    if (!defaultBranch) return true;
    return branch.toLowerCase() === defaultBranch.toLowerCase();
  }

  if (!branchFilter || branchFilter.trim().length === 0) return true;
  const patterns = branchFilter
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (patterns.length === 0) return true;

  const isMatched = patterns.some((pattern) => wildcardMatch(branch, pattern));
  if (branchMode === 'exclude') return !isMatched;
  return isMatched;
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
 * Checks whether an update matches the rule's accountScope:
 * - `repos`: event occurred in a repository owned by the tracked account (including other contributors/bots).
 * - `activity`: event was authored/triggered by the tracked account (including on other people's repositories).
 */
export function matchesAccountScope(update: GitHubUpdate, rule: NotificationRule): boolean {
  if (rule.accountScope === 'activity') {
    return update.authorLogin.toLowerCase() === update.accountLogin.toLowerCase();
  }
  const repoOwner = update.repoFullName.split('/')[0] ?? '';
  return repoOwner.toLowerCase() === update.accountLogin.toLowerCase();
}

/**
 * Returns all enabled rules that match the incoming GitHubUpdate.
 */
export function matchRules(update: GitHubUpdate, rules: NotificationRule[]): NotificationRule[] {
  return rules.filter((rule) => {
    if (!rule.enabled) return false;
    if (!ruleMatchesEventType(rule.events, update.eventType)) return false;
    if (!matchesAccountScope(update, rule)) return false;
    if (!matchesRepo(update, rule)) return false;

    if (update.eventType === 'releases' && update.isPrerelease && !rule.includePrereleases) {
      return false;
    }

    if (
      (update.eventType === 'commits' ||
        update.eventType === 'branches_tags' ||
        update.eventType === 'workflows') &&
      !matchesBranch(update.branch, rule.branchFilter, rule.branchMode, update.defaultBranch)
    ) {
      return false;
    }

    return true;
  });
}
