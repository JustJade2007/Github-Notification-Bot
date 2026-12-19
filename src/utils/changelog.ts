import { BOT_VERSION } from '../discord/profile.js';

export interface ChangelogEntry {
  version: string;
  date: string;
  body: string;
}

const REPO_SLUG = 'JustJade2007/Github-Notification-Bot';

/**
 * Parses Keep-a-Changelog formatted markdown (`## [x.y.z] - YYYY-MM-DD`) into structured entries.
 */
export function parseChangelog(markdown: string): ChangelogEntry[] {
  const lines = markdown.split(/\r?\n/);
  const entries: ChangelogEntry[] = [];
  let current: { version: string; date: string; lines: string[] } | null = null;

  const headingRegex = /^##\s+\[([^\]]+)\](?:\s*-\s*(.+))?$/;

  for (const line of lines) {
    const match = headingRegex.exec(line.trim());
    if (match) {
      if (current) {
        entries.push({
          version: current.version,
          date: current.date,
          body: current.lines.join('\n').trim()
        });
      }
      current = {
        version: match[1]!.trim(),
        date: (match[2] ?? '').trim(),
        lines: []
      };
      continue;
    }

    if (current) {
      current.lines.push(line);
    }
  }

  if (current) {
    entries.push({
      version: current.version,
      date: current.date,
      body: current.lines.join('\n').trim()
    });
  }

  return entries;
}

/**
 * Fetches CHANGELOG.md from GitHub, trying `preferredBranch` first (e.g. a server's
 * selected beta branch) before falling back to `release`, `BETA`, and `beta-test`.
 */
export async function fetchRepoChangelog(
  preferredBranch?: string
): Promise<{ markdown: string; blobUrl: string; branch: string }> {
  const candidates = [preferredBranch?.trim(), 'release', 'BETA', 'beta-test'].filter(
    (b): b is string => Boolean(b && b.length > 0)
  );
  const branches = [...new Set(candidates)];

  for (const branch of branches) {
    const rawUrl = `https://raw.githubusercontent.com/${REPO_SLUG}/${encodeURIComponent(branch)}/CHANGELOG.md`;
    const res = await fetch(rawUrl, {
      headers: { 'User-Agent': `Github-Notification-Bot/${BOT_VERSION}` }
    });
    if (res.ok) {
      return {
        markdown: await res.text(),
        blobUrl: `https://github.com/${REPO_SLUG}/blob/${encodeURIComponent(branch)}/CHANGELOG.md`,
        branch
      };
    }
  }

  throw new Error('Could not fetch CHANGELOG.md from GitHub.');
}
