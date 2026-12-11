import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseChangelog } from '../src/utils/changelog.js';

describe('parseChangelog', () => {
  it('parses CHANGELOG.md into versioned sections', () => {
    const markdown = fs.readFileSync(path.resolve(process.cwd(), 'CHANGELOG.md'), 'utf8');
    const entries = parseChangelog(markdown);

    expect(entries.length).toBeGreaterThanOrEqual(5);
    expect(entries[0]?.version).toBe('0.2.17');
    expect(entries.some((e) => e.version === '0.1.0')).toBe(true);
    expect(entries[0]?.body.length).toBeGreaterThan(0);
  });
});
