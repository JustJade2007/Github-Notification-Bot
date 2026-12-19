import type { BotDatabase } from '../db/database.js';
import type { AccountType } from '../db/types.js';
import { dispatchRuleBatch } from '../discord/dispatch.js';
import { BOT_VERSION } from '../discord/profile.js';
import { getEncryptionKey, getPollSubrequestBudget, type WorkerEnv } from '../env.js';
import { matchRules } from '../rules/matcher.js';
import { logger } from '../utils/logger.js';
import { SubrequestBudget } from './client.js';
import type { CommitSummary, ContributorInfo, GitHubUpdate } from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const INSTALL_STATE_TTL_MS = 15 * 60 * 1000;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

/**
 * Verifies GitHub's `X-Hub-Signature-256: sha256=<hex>` HMAC-SHA256 signature.
 */
export async function verifyGitHubWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const providedBytes = hexToBytes(signatureHeader.slice(7).trim());
  if (!providedBytes) return false;

  const key = await importHmacKey(secret);
  const expectedSig = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
  return constantTimeEqual(new Uint8Array(expectedSig), providedBytes);
}

/**
 * Creates a short-lived HMAC-signed state token for `/github/callback`.
 */
export async function createGitHubInstallState(
  guildId: string,
  userId: string,
  secret: string,
  nowMs = Date.now()
): Promise<string> {
  const payload = JSON.stringify({
    g: guildId,
    u: userId,
    exp: nowMs + INSTALL_STATE_TTL_MS
  });
  const payloadB64 = toBase64Url(encoder.encode(payload));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64));
  return `${payloadB64}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifyGitHubInstallState(
  state: string,
  secret: string,
  nowMs = Date.now()
): Promise<{ guildId: string; userId: string } | null> {
  const parts = state.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  try {
    const key = await importHmacKey(secret);
    const expectedSig = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, encoder.encode(payloadB64))
    );
    const providedSig = fromBase64Url(sigB64);
    if (!constantTimeEqual(expectedSig, providedSig)) {
      return null;
    }

    const parsed = JSON.parse(decoder.decode(fromBase64Url(payloadB64))) as {
      g?: string;
      u?: string;
      exp?: number;
    };
    if (!parsed.g || !parsed.u || typeof parsed.exp !== 'number' || parsed.exp < nowMs) {
      return null;
    }
    return { guildId: parsed.g, userId: parsed.u };
  } catch {
    return null;
  }
}

export function buildGitHubAppInstallUrl(appSlug: string, state: string): string {
  return `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new?state=${encodeURIComponent(state)}`;
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Optionally resolves the GitHub account login/type for an installation_id using
 * the GitHub App JWT (`GITHUB_APP_ID` + PKCS#8 `GITHUB_APP_PRIVATE_KEY`).
 */
export async function fetchInstallationAccount(
  installationId: string,
  appId?: string,
  privateKeyPem?: string
): Promise<{ login: string; accountType: AccountType } | null> {
  if (!appId?.trim() || !privateKeyPem?.trim()) {
    return null;
  }

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
    const payloadB64 = toBase64Url(
      encoder.encode(
        JSON.stringify({
          iat: nowSec - 60,
          exp: nowSec + 540,
          iss: appId.trim()
        })
      )
    );
    const signingInput = `${headerB64}.${payloadB64}`;
    const key = await crypto.subtle.importKey(
      'pkcs8',
      pemToArrayBuffer(privateKeyPem),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(signingInput));
    const jwt = `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;

    const res = await fetch(
      `https://api.github.com/app/installations/${encodeURIComponent(installationId)}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${jwt}`,
          'User-Agent': `Github-Notification-Bot/${BOT_VERSION}`,
          'X-GitHub-Api-Version': '2022-11-28'
        }
      }
    );
    if (!res.ok) return null;

    const data = (await res.json()) as {
      account?: { login?: string; type?: string };
    };
    const login = data.account?.login?.trim();
    if (!login) return null;
    const accountType: AccountType =
      data.account?.type?.toLowerCase() === 'organization' ? 'org' : 'user';
    return { login, accountType };
  } catch (error) {
    logger.warn('Failed fetching GitHub App installation metadata:', error);
    return null;
  }
}

function shortRepoName(fullName: string): string {
  const parts = fullName.split('/');
  return parts[parts.length - 1] ?? fullName;
}

function truncateText(text: string | null | undefined, maxLen: number): string {
  if (!text) return '';
  const cleaned = text.trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function stripRefsPrefix(ref: string | undefined): string | null {
  if (!ref) return null;
  return ref.replace(/^refs\/(?:heads|tags)\//, '');
}

/**
 * Converts a GitHub App webhook event payload into a `GitHubUpdate` compatible with
 * the bot's rule matcher and embed renderer.
 */
export function parseGitHubWebhookPayload(
  eventName: string,
  deliveryId: string,
  payload: Record<string, unknown>
): GitHubUpdate | null {
  const repo = payload.repository as
    | {
        full_name?: string;
        name?: string;
        html_url?: string;
        default_branch?: string;
        private?: boolean;
        owner?: { login?: string; avatar_url?: string; html_url?: string };
      }
    | undefined;
  const sender = payload.sender as
    | { login?: string; avatar_url?: string; html_url?: string }
    | undefined;

  const accountLogin = repo?.owner?.login ?? sender?.login ?? 'unknown';
  const repoFullName = repo?.full_name ?? `${accountLogin}/${repo?.name ?? 'unknown'}`;
  const repoShort = shortRepoName(repoFullName);
  const repoUrl = repo?.html_url ?? `https://github.com/${repoFullName}`;
  const defaultBranch = repo?.default_branch ?? 'main';
  const isPrivate = Boolean(repo?.private);
  const authorLogin = sender?.login ?? accountLogin;
  const authorAvatarUrl = sender?.avatar_url ?? null;
  const authorUrl = sender?.html_url ?? `https://github.com/${authorLogin}`;
  const nowIso = new Date().toISOString();
  const baseItemKey = `webhook:${deliveryId || `${eventName}:${Date.now()}`}`;

  switch (eventName) {
    case 'push': {
      if (payload.deleted === true) return null;
      const ref = typeof payload.ref === 'string' ? payload.ref : undefined;
      const branch = stripRefsPrefix(ref) ?? defaultBranch;
      const before = typeof payload.before === 'string' ? payload.before : '';
      const head = typeof payload.after === 'string' ? payload.after : '';
      const rawCommits = Array.isArray(payload.commits)
        ? (payload.commits as Array<{
            id?: string;
            message?: string;
            url?: string;
            timestamp?: string;
            author?: { name?: string; username?: string };
          }>)
        : [];
      if (rawCommits.length === 0 && !head) return null;

      const commits: CommitSummary[] = rawCommits.map((c) => {
        const sha = (c.id ?? '').slice(0, 7) || 'commit';
        const firstLine = (c.message ?? 'Commit').split('\n')[0] ?? 'Commit';
        return {
          sha,
          message: truncateText(firstLine, 72),
          authorName: c.author?.name ?? authorLogin,
          authorLogin: c.author?.username ?? authorLogin,
          url: c.url ?? `${repoUrl}/commit/${c.id ?? ''}`
        };
      });

      const contributorMap = new Map<string, ContributorInfo>();
      for (const c of rawCommits) {
        const login = c.author?.username ?? authorLogin;
        const key = login.toLowerCase();
        if (!contributorMap.has(key)) {
          contributorMap.set(key, {
            login,
            name: c.author?.name ?? login,
            avatarUrl: `https://github.com/${login}.png`,
            profileUrl: `https://github.com/${login}`
          });
        }
      }

      const compareUrl =
        typeof payload.compare === 'string'
          ? payload.compare
          : before && head && !/^0+$/.test(before)
            ? `${repoUrl}/compare/${before.slice(0, 7)}...${head.slice(0, 7)}`
            : `${repoUrl}/commit/${head}`;
      const count = commits.length || 1;
      const timestamp = rawCommits[rawCommits.length - 1]?.timestamp ?? nowIso;

      return {
        itemKey: baseItemKey,
        eventType: 'commits',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${count} new commit${count === 1 ? '' : 's'} pushed to ${repoShort}:${branch}`,
        description: '',
        url: compareUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        commits,
        contributors: [...contributorMap.values()],
        totalCommits: count,
        compareUrl,
        beforeSha: before || null,
        headSha: head || null,
        timestamp
      };
    }

    case 'release': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (action !== 'published' && action !== 'released') return null;
      const release = payload.release as
        | {
            tag_name?: string;
            name?: string;
            body?: string;
            prerelease?: boolean;
            html_url?: string;
            published_at?: string;
            assets?: Array<{ browser_download_url?: string; content_type?: string }>;
          }
        | undefined;
      if (!release) return null;

      const tag = release.tag_name ?? 'release';
      const releaseTitle = release.name?.trim() || tag;
      const isPrerelease = Boolean(release.prerelease);

      return {
        itemKey: baseItemKey,
        eventType: 'releases',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${isPrerelease ? 'Pre-release' : 'Release'} ${releaseTitle} published on ${repoShort}`,
        description: truncateText(release.body, 800),
        url: release.html_url ?? `${repoUrl}/releases`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag,
        isPrerelease,
        isPrivate,
        timestamp: release.published_at ?? nowIso
      };
    }

    case 'pull_request': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['opened', 'closed', 'reopened'].includes(action)) return null;
      const pr = payload.pull_request as
        | {
            number?: number;
            title?: string;
            body?: string;
            html_url?: string;
            merged?: boolean;
            updated_at?: string;
            base?: { ref?: string };
          }
        | undefined;
      if (!pr) return null;

      const merged = Boolean(pr.merged);
      const eventType =
        action === 'opened' ? 'pr_created' : action === 'closed' && merged ? 'pr_merged' : 'prs';
      const verb =
        eventType === 'pr_created'
          ? 'opened'
          : eventType === 'pr_merged'
            ? 'merged'
            : action;

      return {
        itemKey: baseItemKey,
        eventType,
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `PR #${pr.number ?? '?'} ${verb} in ${repoShort}: ${pr.title ?? ''}`.trim(),
        description: truncateText(pr.body, 500),
        url: pr.html_url ?? `${repoUrl}/pulls`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: pr.base?.ref ?? null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: pr.updated_at ?? nowIso
      };
    }

    case 'pull_request_review_comment': {
      if (payload.action !== 'created') return null;
      const pr = payload.pull_request as { number?: number; title?: string } | undefined;
      const comment = payload.comment as
        | { body?: string; html_url?: string; created_at?: string }
        | undefined;
      if (!pr || !comment) return null;

      return {
        itemKey: baseItemKey,
        eventType: 'pr_comment',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `New review comment on PR #${pr.number ?? '?'} in ${repoShort}`,
        description: truncateText(comment.body, 500),
        url: comment.html_url ?? `${repoUrl}/pulls`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: comment.created_at ?? nowIso
      };
    }

    case 'issues': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['opened', 'deleted', 'closed', 'reopened', 'edited', 'labeled', 'assigned'].includes(action)) {
        return null;
      }
      const issue = payload.issue as
        | { number?: number; title?: string; body?: string; html_url?: string; updated_at?: string }
        | undefined;
      if (!issue) return null;

      const eventType =
        action === 'opened'
          ? 'issue_created'
          : action === 'deleted'
            ? 'issue_deleted'
            : 'issue_modified';

      return {
        itemKey: baseItemKey,
        eventType,
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Issue #${issue.number ?? '?'} ${action} in ${repoShort}: ${issue.title ?? ''}`.trim(),
        description: truncateText(issue.body, 500),
        url: issue.html_url ?? `${repoUrl}/issues`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        issueNumber: issue.number,
        timestamp: issue.updated_at ?? nowIso
      };
    }

    case 'issue_comment': {
      if (payload.action !== 'created') return null;
      const issue = payload.issue as
        | { number?: number; title?: string; html_url?: string; pull_request?: unknown }
        | undefined;
      const comment = payload.comment as
        | { body?: string; html_url?: string; created_at?: string }
        | undefined;
      if (!issue || !comment) return null;

      const isPr = Boolean(issue.pull_request);
      return {
        itemKey: baseItemKey,
        eventType: isPr ? 'pr_comment' : 'issue_comment',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `New comment on ${isPr ? 'PR' : 'Issue'} #${issue.number ?? '?'} in ${repoShort}`,
        description: truncateText(comment.body, 500),
        url: comment.html_url ?? issue.html_url ?? repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: comment.created_at ?? nowIso
      };
    }

    case 'repository': {
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['created', 'deleted', 'publicized', 'privatized'].includes(action)) return null;
      const eventType =
        action === 'created'
          ? 'repo_created'
          : action === 'deleted'
            ? 'repo_deleted'
            : 'repos';
      return {
        itemKey: baseItemKey,
        eventType,
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Repository ${repoFullName} ${action}`,
        description: '',
        url: repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: nowIso
      };
    }

    case 'create':
    case 'delete': {
      const refType = typeof payload.ref_type === 'string' ? payload.ref_type : 'branch';
      const ref = typeof payload.ref === 'string' ? payload.ref : '';
      if (!ref) return null;
      return {
        itemKey: baseItemKey,
        eventType: 'branches_tags',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${refType === 'tag' ? 'Tag' : 'Branch'} \`${ref}\` ${eventName === 'create' ? 'created' : 'deleted'} in ${repoShort}`,
        description: '',
        url: repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: refType === 'branch' ? ref : null,
        defaultBranch,
        tag: refType === 'tag' ? ref : null,
        isPrerelease: false,
        isPrivate,
        timestamp: nowIso
      };
    }

    case 'watch':
    case 'star': {
      if (eventName === 'star' && payload.action !== 'created') return null;
      return {
        itemKey: baseItemKey,
        eventType: 'stars_forks',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${authorLogin} starred ${repoShort}`,
        description: '',
        url: repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: nowIso
      };
    }

    case 'fork': {
      const forkee = payload.forkee as { full_name?: string; html_url?: string } | undefined;
      return {
        itemKey: baseItemKey,
        eventType: 'stars_forks',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `${authorLogin} forked ${repoShort}${forkee?.full_name ? ` to ${forkee.full_name}` : ''}`,
        description: '',
        url: forkee?.html_url ?? repoUrl,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: nowIso
      };
    }

    case 'workflow_run': {
      if (payload.action !== 'completed') return null;
      const run = payload.workflow_run as
        | {
            name?: string;
            conclusion?: string | null;
            head_branch?: string | null;
            html_url?: string;
            updated_at?: string;
          }
        | undefined;
      if (!run) return null;
      const conclusion = run.conclusion ?? 'completed';
      return {
        itemKey: baseItemKey,
        eventType: 'workflows',
        accountLogin,
        repoFullName,
        repoShortName: repoShort,
        repoUrl,
        title: `Workflow "${run.name ?? 'CI'}" ${conclusion} on ${repoShort}`,
        description: '',
        url: run.html_url ?? `${repoUrl}/actions`,
        authorLogin,
        authorAvatarUrl,
        authorUrl,
        branch: run.head_branch ?? null,
        defaultBranch,
        tag: null,
        isPrerelease: false,
        isPrivate,
        timestamp: run.updated_at ?? nowIso
      };
    }

    default:
      return null;
  }
}

export async function processGitHubWebhookEvent(
  db: BotDatabase,
  env: WorkerEnv,
  eventName: string,
  deliveryId: string,
  payload: Record<string, unknown>
): Promise<{ handled: boolean; notificationsSent: number }> {
  if (eventName === 'ping') {
    return { handled: true, notificationsSent: 0 };
  }

  const installation = payload.installation as
    | { id?: number | string; account?: { login?: string; type?: string } }
    | undefined;
  const installationId = installation?.id ? String(installation.id) : '';

  if (eventName === 'installation' && payload.action === 'deleted' && installationId) {
    await db.deleteGitHubAppInstallationById(installationId);
    return { handled: true, notificationsSent: 0 };
  }

  if (!installationId) {
    return { handled: false, notificationsSent: 0 };
  }

  const repoOwner = (
    payload.repository as { owner?: { login?: string; type?: string } } | undefined
  )?.owner;
  const ownerLogin = installation?.account?.login ?? repoOwner?.login;
  const ownerTypeRaw = installation?.account?.type ?? repoOwner?.type;
  if (ownerLogin) {
    const accountType: AccountType =
      ownerTypeRaw?.toLowerCase() === 'organization' ? 'org' : 'user';
    await db.updateGitHubAppInstallationAccount(installationId, ownerLogin, accountType);
  }

  const update = parseGitHubWebhookPayload(eventName, deliveryId, payload);
  if (!update) {
    return { handled: false, notificationsSent: 0 };
  }

  const installations = await db.listGitHubAppInstallationsByInstallationId(installationId);
  if (installations.length === 0) {
    return { handled: false, notificationsSent: 0 };
  }

  const encryptionKey = await getEncryptionKey(env);
  const budget = new SubrequestBudget(getPollSubrequestBudget(env));
  const errors: string[] = [];
  let notificationsSent = 0;

  for (const inst of installations) {
    const guildConfig = await db.getGuildConfig(inst.guildId);
    if (!guildConfig) continue;

    const targetLogin = inst.accountLogin ?? update.accountLogin;
    const account = await db.getTrackedAccountByLogin(inst.guildId, targetLogin);
    if (!account) continue;

    if (await db.isItemSeen(inst.guildId, account.id, update.itemKey)) {
      continue;
    }

    const crossSourceKeys: string[] = [update.itemKey];
    if (update.eventType === 'commits' && update.headSha) {
      const branchLower = (update.branch ?? '').toLowerCase();
      crossSourceKeys.push(`commit:${update.repoFullName.toLowerCase()}:${branchLower}:${update.headSha}`);
    }
    if (update.eventType === 'releases' && update.tag) {
      crossSourceKeys.push(`release_tag:${update.repoFullName.toLowerCase()}:${update.tag.toLowerCase()}`);
    }

    let alreadySeen = false;
    for (const k of crossSourceKeys) {
      if (await db.isItemSeen(inst.guildId, account.id, k)) {
        alreadySeen = true;
        break;
      }
    }
    if (alreadySeen) continue;

    for (const k of crossSourceKeys) {
      await db.markItemSeen(inst.guildId, account.id, k);
    }

    const rules = await db.listRulesForAccount(account.id);
    const matched = matchRules(update, rules);
    for (const rule of matched) {
      notificationsSent += await dispatchRuleBatch({
        db,
        env,
        updates: [update],
        rule,
        guildConfig,
        encryptionKey,
        budget,
        errors
      });
    }
  }

  return { handled: true, notificationsSent };
}
