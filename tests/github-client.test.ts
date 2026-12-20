import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubClient } from '../src/github/client.js';

describe('GitHubClient.fetchAccountEvents 403 & fallback handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('retries /events/public with the same token when /users/{login}/events returns a non-rate-limit 403', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), {
          status: 403,
          headers: { 'x-ratelimit-remaining': '4999' }
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: '101', type: 'PushEvent' }]), {
          status: 200,
          headers: { etag: '"abc"' }
        })
      );

    const client = new GitHubClient();
    const res = await client.fetchAccountEvents('JustJade2007', 'user', null, 'ghp_testtoken');

    expect(res.notModified).toBe(false);
    expect(res.events).toHaveLength(1);
    expect(res.etag).toBe('"abc"');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const secondCallUrl = String(fetchSpy.mock.calls[1]?.[0]);
    const secondCallHeaders = fetchSpy.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(secondCallUrl).toContain('/users/JustJade2007/events/public');
    expect(secondCallHeaders.Authorization).toBe('Bearer ghp_testtoken');
  });

  it('does not retry unauthenticated when authenticated /events returns a 403 rate limit', async () => {
    const resetUnix = Math.floor(Date.UTC(2026, 11, 19, 4, 15, 0) / 1000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetUnix)
        }
      })
    );

    const client = new GitHubClient();
    await expect(
      client.fetchAccountEvents('JustJade2007', 'user', null, 'ghp_testtoken')
    ).rejects.toThrow(/API rate limit exceeded, resets at 04:15 UTC/);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('explains unauthenticated rate limits and recommends /config github-token or GH_PAT', async () => {
    const resetUnix = Math.floor(Date.UTC(2026, 11, 19, 3, 45, 0) / 1000);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'API rate limit exceeded for 1.2.3.4' }), {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetUnix)
        }
      })
    );

    const client = new GitHubClient();
    await expect(client.fetchAccountEvents('JustJade2007', 'user', null)).rejects.toThrow(
      /unauthenticated rate limit exceeded, resets at 03:45 UTC.*\/config github-token or host GH_PAT/
    );
  });

  it('falls back to unauthenticated /events/public when authenticated /events returns 401', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Bad credentials', { status: 401 }))
      .mockResolvedValueOnce(new Response('Requires authentication', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify([{ id: '202', type: 'CreateEvent' }]), {
          status: 200,
          headers: { etag: '"def"' }
        })
      );

    const client = new GitHubClient();
    const res = await client.fetchAccountEvents('JustJade2007', 'user', null, 'ghp_bad');

    expect(res.notModified).toBe(false);
    expect(res.events).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    const thirdCallUrl = String(fetchSpy.mock.calls[2]?.[0]);
    const thirdCallHeaders = fetchSpy.mock.calls[2]?.[1]?.headers as Record<string, string>;
    expect(thirdCallUrl).toContain('/users/JustJade2007/events/public');
    expect(thirdCallHeaders.Authorization).toBeUndefined();
  });

  it('returns [] without throwing on 404 or 409 in fetchRecentRepoCommits and fetchRepoBranches', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Git Repository is empty.' }), { status: 409 }))
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const client = new GitHubClient();
    await expect(client.fetchRecentRepoCommits('JustJade2007/Test-Repo', 'ghp_tok', 'missing')).resolves.toEqual([]);
    await expect(client.fetchRecentRepoCommits('JustJade2007/Empty-Repo', 'ghp_tok')).resolves.toEqual([]);
    await expect(client.fetchRepoBranches('JustJade2007/Missing-Repo', 'ghp_tok')).resolves.toEqual([]);
  });
});
