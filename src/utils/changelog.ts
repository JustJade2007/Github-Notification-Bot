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
 * Fetches CHANGELOG.md from GitHub (`release` branch first, then `beta-test` fallback).
 */
export async function fetchRepoChangelog(): Promise<{ markdown: string; blobUrl: string }> {
  const branches = ['release', 'beta-test'];
  for (const branch of branches) {
    const rawUrl = `https://raw.githubusercontent.com/${REPO_SLUG}/${branch}/CHANGELOG.md`;
    const res = await fetch(rawUrl, {
      headers: { 'User-Agent': 'Github-Notification-Bot/0.2.15' }
    });
    if (res.ok) {
      return {
        markdown: await res.text(),
        blobUrl: `https://github.com/${REPO_SLUG}/blob/${branch}/CHANGELOG.md`
      };
    }
  }

  throw new Error('Could not fetch CHANGELOG.md from GitHub.');
}
