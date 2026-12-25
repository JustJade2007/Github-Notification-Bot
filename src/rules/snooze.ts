import type {
  NotificationRule,
  NotificationSnooze,
  SnoozeMode,
  SnoozeTargetType
} from '../db/types.js';
import type { GitHubUpdate } from '../github/types.js';

export const MIN_SNOOZE_MS = 60_000;
export const MAX_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

export const SNOOZE_DURATION_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '15 minutes', value: '15m' },
  { label: '30 minutes', value: '30m' },
  { label: '1 hour', value: '1h' },
  { label: '2 hours', value: '2h' },
  { label: '4 hours', value: '4h' },
  { label: '8 hours', value: '8h' },
  { label: '12 hours', value: '12h' },
  { label: '24 hours (1 day)', value: '24h' },
  { label: '3 days', value: '3d' },
  { label: '7 days (1 week)', value: '7d' }
];

const UNIT_MS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  wk: 604_800_000,
  wks: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000
};

/**
 * Parses durations such as `15m`, `1h30m`, `2h 15m`, `3d`, `1w`, or a plain integer (minutes).
 * Returns null if invalid or outside [1 minute, 30 days].
 */
export function parseSnoozeDuration(raw: string): number | null {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;

  if (/^\d+$/.test(cleaned)) {
    const mins = Number.parseInt(cleaned, 10);
    if (!Number.isFinite(mins) || mins <= 0) return null;
    const ms = mins * 60_000;
    return ms >= MIN_SNOOZE_MS && ms <= MAX_SNOOZE_MS ? ms : null;
  }

  const tokenRe = /(\d+)\s*([a-z]+)/g;
  let totalMs = 0;
  let consumedLen = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(cleaned)) !== null) {
    const between = cleaned.slice(consumedLen, match.index);
    if (between.trim().length > 0) return null;
    const amount = Number.parseInt(match[1]!, 10);
    const unit = match[2]!;
    const mult = UNIT_MS[unit];
    if (!mult || !Number.isFinite(amount) || amount <= 0) return null;
    totalMs += amount * mult;
    consumedLen = match.index + match[0].length;
  }

  if (consumedLen === 0 || cleaned.slice(consumedLen).trim().length > 0) {
    return null;
  }

  if (totalMs < MIN_SNOOZE_MS || totalMs > MAX_SNOOZE_MS) {
    return null;
  }
  return totalMs;
}

export function formatSnoozeDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  return parts.join(' ') || '1m';
}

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

export function normalizeSnoozeTarget(
  targetType: SnoozeTargetType,
  rawValue: string
): { value: string; label: string } {
  let cleaned = rawValue.trim();
  if (targetType === 'repo') {
    cleaned = cleaned.replace(/^https?:\/\/github\.com\//i, '').replace(/^\/+|\/+$/g, '');
    return { value: cleaned.toLowerCase(), label: cleaned };
  }
  if (targetType === 'user') {
    cleaned = cleaned
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/^@+/, '')
      .replace(/\/.*$/, '')
      .trim();
    return { value: cleaned.toLowerCase(), label: cleaned };
  }
  return { value: cleaned, label: cleaned };
}

export function snoozeMatchesUpdate(
  snooze: Pick<NotificationSnooze, 'targetType' | 'targetValue'>,
  rule: Pick<NotificationRule, 'id'>,
  update: Pick<GitHubUpdate, 'accountLogin' | 'authorLogin' | 'repoFullName' | 'repoShortName'>
): boolean {
  if (snooze.targetType === 'rule') {
    return snooze.targetValue === String(rule.id);
  }
  if (snooze.targetType === 'repo') {
    return (
      wildcardMatch(update.repoFullName, snooze.targetValue) ||
      wildcardMatch(update.repoShortName, snooze.targetValue)
    );
  }
  const target = snooze.targetValue.toLowerCase();
  const repoOwner = (update.repoFullName.split('/')[0] ?? '').toLowerCase();
  return (
    update.accountLogin.toLowerCase() === target ||
    update.authorLogin.toLowerCase() === target ||
    repoOwner === target
  );
}

export type SnoozeEvaluation =
  | { action: 'dispatch' }
  | { action: 'ignore'; snooze: NotificationSnooze }
  | { action: 'queue'; deliverAfter: string; snooze: NotificationSnooze };

export function evaluateSnoozesForUpdate(
  snoozes: readonly NotificationSnooze[],
  rule: Pick<NotificationRule, 'id'>,
  update: Pick<GitHubUpdate, 'accountLogin' | 'authorLogin' | 'repoFullName' | 'repoShortName'>,
  nowMs = Date.now()
): SnoozeEvaluation {
  const matching = snoozes.filter((s) => {
    const untilMs = Date.parse(s.snoozeUntil);
    return !Number.isNaN(untilMs) && untilMs > nowMs && snoozeMatchesUpdate(s, rule, update);
  });

  if (matching.length === 0) {
    return { action: 'dispatch' };
  }

  const ignoreSnooze = matching.find((s) => s.mode === 'ignore');
  if (ignoreSnooze) {
    return { action: 'ignore', snooze: ignoreSnooze };
  }

  let latestSnooze = matching[0]!;
  let latestMs = Date.parse(latestSnooze.snoozeUntil);
  for (const s of matching.slice(1)) {
    const ms = Date.parse(s.snoozeUntil);
    if (ms > latestMs) {
      latestMs = ms;
      latestSnooze = s;
    }
  }

  return {
    action: 'queue',
    deliverAfter: latestSnooze.snoozeUntil,
    snooze: latestSnooze
  };
}

export function formatSnoozeModeLabel(mode: SnoozeMode): string {
  return mode === 'queue' ? 'Queue & deliver at end' : 'Ignore during snooze';
}
