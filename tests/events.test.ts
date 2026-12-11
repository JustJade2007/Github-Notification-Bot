import { describe, expect, it } from 'vitest';
import { parseGitHubEvent } from '../src/github/events.js';

describe('parseGitHubEvent', () => {
  it('parses slim PushEvent payloads that omit commits and size', () => {
    const parsed = parseGitHubEvent(
      {
        id: '29749485984',
        type: 'PushEvent',
        actor: { login: 'JustJade2007' },
        repo: { name: 'JustJade2007/Test-Repo' },
        payload: {
          repository_id: 1491797408,
          push_id: 54125273049,
          ref: 'refs/heads/main',
          before: '1ace2240fddc51fc21c36bb88ce9032f9cc1686a',
          head: '9e2d32563d5a8203ecc5bc27b17510cceb6e1473'
        },
        created_at: '2026-12-10T21:26:24Z'
      },
      'JustJade2007'
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.eventType).toBe('commits');
    expect(parsed?.branch).toBe('main');
    expect(parsed?.beforeSha).toBe('1ace2240fddc51fc21c36bb88ce9032f9cc1686a');
    expect(parsed?.headSha).toBe('9e2d32563d5a8203ecc5bc27b17510cceb6e1473');
    expect(parsed?.compareUrl).toBe(
      'https://github.com/JustJade2007/Test-Repo/compare/1ace224...9e2d325'
    );
  });
});
