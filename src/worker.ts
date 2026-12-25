import { GITHUB_TOKEN_MODAL_ID, configCommand } from './commands/config.js';
import { handleDevComponent, handleDevModal } from './commands/devUi.js';
import {
  ABOUT_REFRESH_BUTTON_ID,
  STATUS_REFRESH_BUTTON_ID,
  handleAboutRefresh,
  handleStatusRefresh
} from './commands/info.js';
import { COMMAND_MAP } from './commands/registry.js';
import {
  autocompleteResult,
  ephemeralEmbed,
  ephemeralText,
  jsonResponse,
  type CommandContext
} from './commands/types.js';
import { handleUiComponent, handleUiModal } from './commands/ui.js';
import { BotDatabase } from './db/database.js';
import { appendBetaWipToPayload, setActiveDeployBranch } from './discord/api.js';
import { notifyGuildAdminOfError, recordLastGuildAdmin } from './discord/errorNotifier.js';
import { isBotAdmin } from './discord/permissions.js';
import { resolveInteractionScope } from './discord/scope.js';
import {
  InteractionResponseType,
  InteractionType,
  type APIInteraction
} from './discord/types.js';
import {
  BOT_VERSION,
  getCachedDiscordGuildCount,
  resolveActiveServerCount,
  syncDiscordProfileIfNeeded
} from './discord/profile.js';
import { checkEd25519Runtime, verifyDiscordRequest } from './discord/verify.js';
import { sendWelcomeDmIfNeeded } from './discord/welcome.js';
import {
  getDefaultPollInterval,
  getGitHubStateSecret,
  getMaxAccountsPerGuild,
  initLogging,
  type WorkerEnv
} from './env.js';
import { GitHubClient } from './github/client.js';
import { GitHubPoller } from './github/poller.js';
import {
  fetchInstallationAccount,
  processGitHubWebhookEvent,
  verifyGitHubInstallState,
  verifyGitHubWebhookSignature
} from './github/webhook.js';
import { logger } from './utils/logger.js';

const STATS_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'public, max-age=60'
};

interface ActiveBetaInfo {
  betaAvailable: boolean;
  betaBranch: string | null;
  betaVersion: string | null;
}

async function resolveActiveBetaInfo(db: BotDatabase): Promise<ActiveBetaInfo> {
  try {
    const deployed = await db.listDeployedBranches();
    const candidates = deployed.filter((b) => b.branch.trim().toLowerCase() !== 'release');
    if (candidates.length === 0) {
      return { betaAvailable: false, betaBranch: null, betaVersion: null };
    }

    const beta =
      candidates.find((b) => b.branch.trim().toLowerCase() === 'beta') ?? candidates[0]!;
    const metaKey = `deployed_branch_version:${beta.branch}`;
    let betaVersion = (await db.getMeta(metaKey))?.trim() || null;

    if (!betaVersion && beta.workerUrl) {
      try {
        const res = await fetch(`${beta.workerUrl.replace(/\/+$/, '')}/health`, {
          signal: AbortSignal.timeout(3000)
        });
        if (res.ok) {
          const data = (await res.json()) as { version?: unknown };
          if (typeof data.version === 'string' && data.version.trim()) {
            betaVersion = data.version.trim();
            await db.setMeta(metaKey, betaVersion).catch(() => undefined);
          }
        }
      } catch {
        // Best-effort health lookup only
      }
    }

    return {
      betaAvailable: true,
      betaBranch: beta.branch,
      betaVersion
    };
  } catch {
    return { betaAvailable: false, betaBranch: null, betaVersion: null };
  }
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    executionCtx: ExecutionContext
  ): Promise<Response> {
    initLogging(env);
    setActiveDeployBranch(env.DEPLOY_BRANCH);
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return jsonResponse({
        status: 'ok',
        version: BOT_VERSION,
        branch: env.DEPLOY_BRANCH ?? 'release',
        runtime: 'cloudflare-workers',
        publicKeyConfigured: Boolean(env.DISCORD_PUBLIC_KEY?.trim()),
        tokenConfigured: Boolean(env.DISCORD_TOKEN?.trim()),
        clientIdConfigured: Boolean(env.DISCORD_CLIENT_ID?.trim()),
        ed25519: await checkEd25519Runtime(env.DISCORD_PUBLIC_KEY ?? '')
      });
    }

    const isStatsPath = url.pathname === '/stats' || url.pathname === '/api/stats';
    if (request.method === 'OPTIONS' && isStatsPath) {
      return new Response(null, { status: 204, headers: STATS_CORS_HEADERS });
    }

    if (request.method === 'GET' && isStatsPath) {
      const db = new BotDatabase(env.DB);
      const [stats, discordGuilds, deployStatus, betaInfo] = await Promise.all([
        db.getGlobalStats(),
        getCachedDiscordGuildCount(db, env.DISCORD_TOKEN),
        db.getDeployUpdatingStatus(),
        resolveActiveBetaInfo(db)
      ]);
      const servers = resolveActiveServerCount(discordGuilds, stats.configuredServers);
      return new Response(
        JSON.stringify({
          status: 'ok',
          version: BOT_VERSION,
          servers,
          messagesLast24h: stats.notificationsLast24h,
          updating: deployStatus.updating,
          updatingToVersion: deployStatus.targetVersion,
          ...betaInfo,
          ...stats,
          updatedAt: new Date().toISOString()
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ...STATS_CORS_HEADERS,
            'Cache-Control': deployStatus.updating ? 'no-store' : 'public, max-age=60'
          }
        }
      );
    }

    if (request.method === 'GET' && url.pathname === '/github/callback') {
      const installationId = url.searchParams.get('installation_id')?.trim() ?? '';
      const state = url.searchParams.get('state')?.trim() ?? '';

      if (!installationId || !state) {
        return new Response(
          '<html><body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;padding:2rem"><h2>Missing parameters</h2><p>Missing <code>installation_id</code> or <code>state</code>. Please restart from <code>/setup</code> in Discord.</p></body></html>',
          { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }

      const verifiedState = await verifyGitHubInstallState(state, getGitHubStateSecret(env));
      if (!verifiedState) {
        return new Response(
          '<html><body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;padding:2rem"><h2>Invalid or expired link</h2><p>Please run <code>/setup</code> in Discord to generate a fresh Connect GitHub link.</p></body></html>',
          { status: 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }

      const db = new BotDatabase(env.DB);
      await db.ensureGuildConfig(verifiedState.guildId, getDefaultPollInterval(env));

      const resolved = await fetchInstallationAccount(
        installationId,
        env.GITHUB_APP_ID,
        env.GITHUB_APP_PRIVATE_KEY
      );

      await db.upsertGitHubAppInstallation({
        guildId: verifiedState.guildId,
        installationId,
        accountLogin: resolved?.login ?? null,
        accountType: resolved?.accountType ?? null,
        installedByUserId: verifiedState.userId
      });

      if (resolved) {
        const existing = await db.getTrackedAccountByLogin(verifiedState.guildId, resolved.login);
        if (!existing) {
          const current = await db.listTrackedAccounts(verifiedState.guildId);
          if (current.length < getMaxAccountsPerGuild(env)) {
            await db.addTrackedAccount(verifiedState.guildId, resolved.login, resolved.accountType);
          }
        }
      }

      const accountLabel = resolved ? ` for <strong>${resolved.login}</strong>` : '';
      return new Response(
        `<html><body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;padding:2rem"><h2>GitHub App Connected</h2><p>Instant webhook notifications are now linked${accountLabel} (Installation #${installationId}).</p><p>You can close this tab and return to Discord — run <code>/rule create</code> to configure notifications.</p></body></html>`,
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
    }

    if (request.method === 'POST' && url.pathname === '/github/webhook') {
      const secret = env.GITHUB_APP_WEBHOOK_SECRET?.trim();
      if (!secret) {
        return new Response('GitHub webhook secret not configured', { status: 503 });
      }

      const rawBody = await request.text();
      const signature = request.headers.get('X-Hub-Signature-256');
      const isValidSig = await verifyGitHubWebhookSignature(rawBody, signature, secret);
      if (!isValidSig) {
        return new Response('Invalid webhook signature', { status: 401 });
      }

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return new Response('Bad Request', { status: 400 });
      }

      const eventName = request.headers.get('X-GitHub-Event') ?? '';
      const deliveryId = request.headers.get('X-GitHub-Delivery') ?? `${Date.now()}`;
      const db = new BotDatabase(env.DB);

      executionCtx.waitUntil(
        processGitHubWebhookEvent(db, env, eventName, deliveryId, payload).catch((err) => {
          logger.error('GitHub webhook background processing failed:', err);
        })
      );

      return jsonResponse({ status: 'accepted' });
    }

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    if (!env.DISCORD_PUBLIC_KEY) {
      logger.error('DISCORD_PUBLIC_KEY secret is not configured.');
      return new Response('Server misconfigured', { status: 500 });
    }

    const { isValid, rawBody } = await verifyDiscordRequest(request, env.DISCORD_PUBLIC_KEY);
    if (!isValid) {
      return new Response('Invalid request signature', { status: 401 });
    }

    let interaction: APIInteraction;
    try {
      interaction = JSON.parse(rawBody) as APIInteraction;
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    if (interaction.type === InteractionType.PING) {
      return jsonResponse({ type: InteractionResponseType.PONG });
    }

    const db = new BotDatabase(env.DB);

    const activeBranch = env.DEPLOY_BRANCH?.trim() || 'release';
    const deployStatus = await db.getDeployUpdatingStatus(Date.now(), activeBranch);
    if (deployStatus.updating) {
      if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
        return autocompleteResult([]);
      }
      const versionNote = deployStatus.targetVersion
        ? ` (updating to **v${deployStatus.targetVersion}**)`
        : '';
      if (activeBranch.toLowerCase() === 'release') {
        return ephemeralEmbed({
          color: 0xf39c12,
          title: 'GitHub Notification Bot — Under Maintenance',
          description: `The bot is currently under maintenance${versionNote}.\n\nPlease try again in about **5 minutes**.`,
          footer: { text: `GitHub Notification Bot v${BOT_VERSION} • Maintenance Mode` }
        });
      }
      return ephemeralEmbed({
        color: 0xf39c12,
        title: `GitHub Notification Bot (${activeBranch}) — Updating`,
        description: `The \`${activeBranch}\` build is currently updating${versionNote}.\n\nPlease try again in about **5 minutes**, or switch back to stable with \`/config branch release\`.`,
        footer: { text: `GitHub Notification Bot v${BOT_VERSION} • ${activeBranch} Updating` }
      });
    }

    const isConfigBranchInteraction =
      interaction.data?.name === 'config' &&
      interaction.data?.options?.[0]?.name === 'branch';

    const scope = resolveInteractionScope(interaction);
    if (
      !request.headers.get('X-Routed-Branch') &&
      scope &&
      !isConfigBranchInteraction
    ) {
      const guildCfg = await db.getGuildConfig(scope.scopeId);
      if (!scope.isDm) {
        if (!guildCfg) {
          executionCtx.waitUntil(
            sendWelcomeDmIfNeeded(
              db,
              env,
              scope.scopeId,
              interaction.member?.user?.id
            ).catch(() => undefined)
          );
        } else if (interaction.member?.user?.id && isBotAdmin(interaction.member, guildCfg)) {
          executionCtx.waitUntil(
            recordLastGuildAdmin(db, scope.scopeId, interaction.member.user.id).catch(
              () => undefined
            )
          );
        }
      }
      if (guildCfg && guildCfg.deployBranch && guildCfg.deployBranch !== 'release') {
        const target = await db.getDeployedBranch(guildCfg.deployBranch);
        if (!target) {
          await db.setGuildDeployBranch(scope.scopeId, 'release');
        } else {
          try {
            const forwardHeaders: Record<string, string> = {
              'Content-Type': 'application/json',
              'X-Routed-Branch': target.branch
            };
            const sig = request.headers.get('X-Signature-Ed25519');
            const ts = request.headers.get('X-Signature-Timestamp');
            if (sig) forwardHeaders['X-Signature-Ed25519'] = sig;
            if (ts) forwardHeaders['X-Signature-Timestamp'] = ts;
            const upstream = await fetch(`${target.workerUrl}/interactions`, {
              method: 'POST',
              headers: forwardHeaders,
              body: rawBody
            });
            if (upstream.ok) {
              return new Response(upstream.body, {
                status: upstream.status,
                headers: { 'Content-Type': 'application/json' }
              });
            }
            logger.warn(
              `Branch Worker "${target.branch}" returned ${upstream.status}; falling back to release.`
            );
          } catch (err) {
            logger.warn(
              `Failed routing interaction to branch "${target.branch}"; falling back to release:`,
              err
            );
          }
        }
      }
    }

    const github = new GitHubClient();
    const ctx: CommandContext = { db, github, env, executionCtx };

    const handleInteraction = async (): Promise<Response> => {
      try {
        if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
          const cmdName = interaction.data?.name ?? '';
          const handler = COMMAND_MAP.get(cmdName);
          if (handler?.autocomplete) {
            return await handler.autocomplete(interaction, ctx);
          }
          return autocompleteResult([]);
        }

        if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
          if (interaction.data?.custom_id === STATUS_REFRESH_BUTTON_ID) {
            return await handleStatusRefresh(interaction, ctx);
          }
          if (interaction.data?.custom_id === ABOUT_REFRESH_BUTTON_ID) {
            return await handleAboutRefresh(interaction, ctx);
          }
          if (interaction.data?.custom_id?.startsWith('ui:')) {
            return await handleUiComponent(interaction, ctx);
          }
          if (interaction.data?.custom_id?.startsWith('dev:')) {
            return await handleDevComponent(interaction, ctx);
          }
          return ephemeralText('Unsupported component interaction.');
        }

        if (interaction.type === InteractionType.MODAL_SUBMIT) {
          if (interaction.data?.custom_id?.startsWith('ui:')) {
            return await handleUiModal(interaction, ctx);
          }
          if (interaction.data?.custom_id?.startsWith('dev:')) {
            return await handleDevModal(interaction, ctx);
          }
          if (
            interaction.data?.custom_id === GITHUB_TOKEN_MODAL_ID &&
            configCommand.handleModal
          ) {
            return await configCommand.handleModal(interaction, ctx);
          }
          return ephemeralText('Unsupported modal submission.');
        }

        if (interaction.type === InteractionType.APPLICATION_COMMAND) {
          const cmdName = interaction.data?.name ?? '';
          const handler = COMMAND_MAP.get(cmdName);
          if (!handler) {
            return ephemeralText(`Unknown command: ${cmdName}`);
          }
          return await handler.execute(interaction, ctx);
        }

        return new Response('Unhandled interaction type', { status: 400 });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'An unexpected error occurred.';
        logger.error('Interaction handler error:', error);
        if (interaction.guild_id) {
          const cmdLabel = interaction.data?.name
            ? `Command /${interaction.data.name}`
            : 'Discord interaction';
          executionCtx.waitUntil(
            notifyGuildAdminOfError(db, env, {
              guildId: interaction.guild_id,
              context: cmdLabel,
              errorMessage: msg,
              dedupeKey: `cmd:${interaction.data?.name ?? 'interaction'}`
            }).catch(() => undefined)
          );
        }
        return ephemeralText(
          'An unexpected error occurred while processing this interaction. Please try again later.'
        );
      }
    };

    const response = await handleInteraction();
    const runningBranch = env.DEPLOY_BRANCH?.trim() || 'release';
    if (
      runningBranch !== 'release' &&
      response.headers.get('Content-Type')?.includes('application/json')
    ) {
      try {
        const body = (await response.clone().json()) as {
          type?: number;
          data?: { content?: string };
        };
        if (
          body.data &&
          (body.type === InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE ||
            body.type === InteractionResponseType.UPDATE_MESSAGE)
        ) {
          appendBetaWipToPayload(body.data, runningBranch);
          return jsonResponse(body, response.status);
        }
      } catch {
        // Fall through to original response
      }
    }
    return response;
  },

  async scheduled(
    _controller: ScheduledController,
    env: WorkerEnv,
    executionCtx: ExecutionContext
  ): Promise<void> {
    initLogging(env);
    const db = new BotDatabase(env.DB);
    const github = new GitHubClient();
    const poller = new GitHubPoller(db, github, env);
    executionCtx.waitUntil(
      (async () => {
        await poller.runPollCycle();
        try {
          await syncDiscordProfileIfNeeded(db, env);
        } catch (error) {
          logger.warn('Discord profile sync failed during scheduled run:', error);
        }
      })()
    );
  }
};
