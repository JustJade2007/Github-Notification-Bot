import fs from 'node:fs';

let packageVersion = '1.0.0';
try {
  const pkg = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  );
  if (typeof pkg?.version === 'string' && pkg.version.trim()) {
    packageVersion = pkg.version.trim();
  }
} catch {
  // Fallback to default version
}

const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const ALLOWED_GATEWAY_URLS = new Map([['gateway.discord.gg', DEFAULT_GATEWAY_URL]]);
const ALLOWED_HEARTBEAT_MS = Array.from({ length: 120 }, (_, i) => (i + 1) * 1000);
const DISCORD_APP_ME_URL = 'https://discord.com/api/v10/applications/@me';
const USER_AGENT = `DiscordBot (https://github.com/JustJade2007/Github-Notification-Bot, ${packageVersion})`;
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

const token = process.env.DISCORD_TOKEN?.trim();
if (!token) {
  console.error('DISCORD_TOKEN environment variable is required.');
  process.exit(1);
}

const status = process.env.DISCORD_STATUS?.trim() || 'online';
const statsUrl = process.env.STATS_URL?.trim() || '';
const fallbackActivityName = process.env.DISCORD_ACTIVITY_NAME?.trim() ?? 'GitHub repositories';
const parsedType = Number.parseInt(process.env.DISCORD_ACTIVITY_TYPE ?? '3', 10);
const fallbackActivityType = Number.isNaN(parsedType) ? 3 : parsedType;

const parsedRotateSec = Number.parseInt(process.env.ACTIVITY_ROTATE_SECONDS ?? '20', 10);
const rotateMs = Math.max(10, Number.isNaN(parsedRotateSec) ? 20 : parsedRotateSec) * 1000;

const parsedRefreshSec = Number.parseInt(process.env.STATS_REFRESH_SECONDS ?? '15', 10);
const statsRefreshMs = Math.max(10, Number.isNaN(parsedRefreshSec) ? 15 : parsedRefreshSec) * 1000;

const stats = {
  version: packageVersion,
  discordGuilds: null,
  servers: null,
  configuredServers: 0,
  trackedAccounts: 0,
  trackedRepos: 0,
  activeRules: 0,
  notificationsSent: 0,
  updating: false,
  updatingToVersion: null,
  betaAvailable: false,
  betaBranch: null,
  betaVersion: null
};

let ws = null;
let seq = null;
let sessionId = null;
let resumeGatewayUrl = null;
let heartbeatIntervalTimer = null;
let heartbeatJitterTimer = null;
let reconnectTimer = null;
let rotationTimer = null;
let statsRefreshTimer = null;
let heartbeatAcked = true;
let reconnectAttempts = 0;
let activityIndex = 0;
let shuttingDown = false;
let warnedStatsUnavailable = false;
let botUserId = null;
const knownGuildIds = new Set();
const welcomedGuildIds = new Set();

function plural(n, singular, pluralForm = `${singular}s`) {
  return `${n.toLocaleString('en-US')} ${n === 1 ? singular : pluralForm}`;
}

function getCurrentStatus() {
  return stats.updating ? 'dnd' : status;
}

function buildActivities() {
  if (stats.updating) {
    const label = stats.updatingToVersion
      ? `Maintenance • Updating to v${stats.updatingToVersion}`
      : 'Under Maintenance';
    return [{ name: label, type: 4, state: label }];
  }

  const list = [];
  const serverCount =
    typeof stats.discordGuilds === 'number' && stats.discordGuilds >= 0
      ? stats.discordGuilds
      : typeof stats.servers === 'number' && stats.servers >= 0
        ? stats.servers
        : stats.configuredServers;
  const ver = stats.version || packageVersion;

  if (serverCount > 0) {
    list.push({ name: `v${ver} • ${plural(serverCount, 'server')}`, type: 3 });
  }
  if (stats.trackedRepos > 0) {
    list.push({ name: plural(stats.trackedRepos, 'GitHub repo'), type: 3 });
  }
  if (stats.trackedAccounts > 0) {
    list.push({ name: plural(stats.trackedAccounts, 'GitHub account'), type: 3 });
  }
  if (stats.activeRules > 0) {
    list.push({ name: plural(stats.activeRules, 'active rule'), type: 3 });
  }
  if (stats.notificationsSent > 0) {
    list.push({
      name: `${stats.notificationsSent.toLocaleString('en-US')} ${
        stats.notificationsSent === 1 ? 'notification sent' : 'notifications sent'
      }`,
      type: 3
    });
  }
  if (stats.betaAvailable && stats.betaBranch) {
    const betaLabel = stats.betaVersion
      ? `Beta v${stats.betaVersion} available • /config branch ${stats.betaBranch}`
      : `Beta (${stats.betaBranch}) available • /config branch ${stats.betaBranch}`;
    list.push({ name: betaLabel, type: 4, state: betaLabel });
  }

  list.push({ name: `v${ver} • /help`, type: 2 });

  if (list.length < 2 && fallbackActivityName) {
    list.push({ name: `v${ver} • ${fallbackActivityName}`, type: fallbackActivityType });
  }

  return list;
}

function getCurrentActivity() {
  const activities = buildActivities();
  const idx = activityIndex % activities.length;
  return activities[idx];
}

async function refreshStats() {
  try {
    const appRes = await fetch(DISCORD_APP_ME_URL, {
      headers: {
        Authorization: `Bot ${token}`,
        'User-Agent': USER_AGENT
      },
      signal: AbortSignal.timeout(10000)
    });
    if (appRes.ok) {
      const appData = await appRes.json();
      if (typeof appData?.approximate_guild_count === 'number') {
        stats.discordGuilds = appData.approximate_guild_count;
      }
    }
  } catch (err) {
    console.warn('Could not fetch Discord guild count:', err?.message ?? err);
  }

  if (!statsUrl) return;

  try {
    const statsRes = await fetch(statsUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(10000)
    });
    if (statsRes.ok) {
      const data = await statsRes.json();
      if (typeof data?.version === 'string' && data.version.trim()) {
        stats.version = data.version.trim();
      }
      if (typeof data?.servers === 'number' && data.servers >= 0) {
        stats.servers = data.servers;
      }
      if (typeof data?.configuredServers === 'number') {
        stats.configuredServers = data.configuredServers;
      }
      if (typeof data?.trackedAccounts === 'number') {
        stats.trackedAccounts = data.trackedAccounts;
      }
      if (typeof data?.trackedRepos === 'number') {
        stats.trackedRepos = data.trackedRepos;
      }
      if (typeof data?.activeRules === 'number') {
        stats.activeRules = data.activeRules;
      }
      if (typeof data?.notificationsSent === 'number') {
        stats.notificationsSent = data.notificationsSent;
      }
      const wasUpdating = stats.updating;
      const prevTarget = stats.updatingToVersion;
      stats.updating = Boolean(data?.updating);
      stats.updatingToVersion =
        typeof data?.updatingToVersion === 'string' && data.updatingToVersion.trim()
          ? data.updatingToVersion.trim()
          : null;
      stats.betaAvailable = Boolean(data?.betaAvailable);
      stats.betaBranch =
        typeof data?.betaBranch === 'string' && data.betaBranch.trim()
          ? data.betaBranch.trim()
          : null;
      stats.betaVersion =
        typeof data?.betaVersion === 'string' && data.betaVersion.trim()
          ? data.betaVersion.trim()
          : null;
      if (
        ws &&
        ws.readyState === WebSocket.OPEN &&
        (wasUpdating !== stats.updating || prevTarget !== stats.updatingToVersion)
      ) {
        sendPresenceUpdate();
      }
      warnedStatsUnavailable = false;
    } else if (!warnedStatsUnavailable) {
      warnedStatsUnavailable = true;
      console.warn(`Stats endpoint returned HTTP ${statsRes.status}; using available metrics.`);
    }
  } catch (err) {
    if (!warnedStatsUnavailable) {
      warnedStatsUnavailable = true;
      console.warn('Stats endpoint unreachable:', err?.message ?? err);
    }
  }
}

function clearConnectionTimers() {
  if (heartbeatJitterTimer) {
    clearTimeout(heartbeatJitterTimer);
    heartbeatJitterTimer = null;
  }
  if (heartbeatIntervalTimer) {
    clearInterval(heartbeatIntervalTimer);
    heartbeatIntervalTimer = null;
  }
  if (rotationTimer) {
    clearInterval(rotationTimer);
    rotationTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function sendPayload(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function sendPresenceUpdate() {
  const activity = getCurrentActivity();
  sendPayload({
    op: 3,
    d: {
      since: null,
      activities: activity ? [activity] : [],
      status: getCurrentStatus(),
      afk: false
    }
  });
}

function startActivityRotation() {
  if (rotationTimer) {
    clearInterval(rotationTimer);
    rotationTimer = null;
  }
  rotationTimer = setInterval(() => {
    const activities = buildActivities();
    if (activities.length === 0) return;
    activityIndex = (activityIndex + 1) % activities.length;
    sendPresenceUpdate();
  }, rotateMs);
}

function sendHeartbeat() {
  if (!heartbeatAcked) {
    console.warn('Heartbeat ACK missed; closing socket to reconnect.');
    ws?.close(4000, 'Heartbeat ACK missed');
    return;
  }
  heartbeatAcked = false;
  sendPayload({ op: 1, d: seq });
}

function startHeartbeat(intervalMs) {
  clearConnectionTimers();
  heartbeatAcked = true;
  const jitter = Math.floor(intervalMs * Math.random());
  heartbeatJitterTimer = setTimeout(() => {
    heartbeatJitterTimer = null;
    sendHeartbeat();
    heartbeatIntervalTimer = setInterval(sendHeartbeat, intervalMs);
  }, jitter);
}

function sendIdentify() {
  const activity = getCurrentActivity();
  sendPayload({
    op: 2,
    d: {
      token,
      intents: 1, // GUILDS (non-privileged, enables GUILD_CREATE for welcome DM)
      properties: {
        os: 'linux',
        browser: 'github-notification-bot-presence',
        device: 'github-notification-bot-presence'
      },
      presence: {
        since: null,
        activities: activity ? [activity] : [],
        status: getCurrentStatus(),
        afk: false
      }
    }
  });
}

function sendResume() {
  sendPayload({
    op: 6,
    d: {
      token,
      session_id: sessionId,
      seq
    }
  });
}

function scheduleReconnect(delayOverrideMs) {
  if (shuttingDown) return;
  clearConnectionTimers();
  const delay =
    typeof delayOverrideMs === 'number'
      ? delayOverrideMs
      : Math.min(30000, 2000 * 2 ** reconnectAttempts);
  reconnectAttempts += 1;
  console.log(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

async function sendGuildWelcomeDm(guild) {
  if (!guild?.id || welcomedGuildIds.has(guild.id)) return;
  const joinedMs = guild.joined_at ? Date.parse(guild.joined_at) : Number.NaN;
  if (Number.isNaN(joinedMs) || Date.now() - joinedMs > 5 * 60 * 1000) {
    return;
  }
  welcomedGuildIds.add(guild.id);

  const headers = {
    Authorization: `Bot ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT
  };

  let recipientId = guild.owner_id ?? null;
  if (botUserId) {
    try {
      const auditRes = await fetch(
        `https://discord.com/api/v10/guilds/${encodeURIComponent(guild.id)}/audit-logs?action_type=28&limit=5`,
        { headers }
      );
      if (auditRes.ok) {
        const auditData = await auditRes.json();
        const match = auditData?.audit_log_entries?.find(
          (e) => e.target_id === botUserId && e.user_id
        );
        if (match?.user_id) recipientId = match.user_id;
      }
    } catch {
      // Fallback to guild.owner_id
    }
  }
  if (!recipientId) return;

  try {
    const dmRes = await fetch('https://discord.com/api/v10/users/@me/channels', {
      method: 'POST',
      headers,
      body: JSON.stringify({ recipient_id: recipientId })
    });
    if (!dmRes.ok) return;
    const dm = await dmRes.json();
    if (!dm?.id) return;

    await fetch(`https://discord.com/api/v10/channels/${dm.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        embeds: [
          {
            color: 0x5865f2,
            title: 'Thanks for adding GitHub Notification Bot!',
            description: [
              `Welcome${guild.name ? ` to **${guild.name}**` : ''}! Here is how to get started:`,
              '',
              '**1. Run `/setup`** — Pick your default notification channel and polling interval.',
              '**2. Connect or Track GitHub** — Click **Connect GitHub (Instant)** in `/setup` or use `/account add`.',
              '**3. Create Rules (`/rule create`)** — Choose repos, branches, events, and role pings.',
              '**4. Explore Commands** — Run `/help`, `/status`, `/about`, or `/settings` anytime.'
            ].join('\n'),
            footer: { text: `GitHub Notification Bot v${stats.version || packageVersion}` }
          }
        ]
      })
    });
  } catch (err) {
    console.warn('Failed sending welcome DM for guild %s:', guild.id, err?.message ?? err);
  }
}

function buildGatewayUrlForConnect() {
  if (!(sessionId && seq !== null && resumeGatewayUrl)) {
    return DEFAULT_GATEWAY_URL;
  }

  try {
    const parsed = new URL(resumeGatewayUrl);
    if (parsed.protocol !== 'wss:') return DEFAULT_GATEWAY_URL;
    if (parsed.pathname && parsed.pathname !== '/') return DEFAULT_GATEWAY_URL;
    return ALLOWED_GATEWAY_URLS.get(parsed.hostname) ?? DEFAULT_GATEWAY_URL;
  } catch {
    return DEFAULT_GATEWAY_URL;
  }
}

function connect() {
  if (shuttingDown) return;
  const url = buildGatewayUrlForConnect();

  ws = new WebSocket(url);

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch (err) {
      console.error('Failed to parse Gateway message:', err);
      return;
    }

    if (typeof msg.s === 'number') {
      seq = msg.s;
    }

    switch (msg.op) {
      case 10: {
        const rawIntervalMs = msg.d?.heartbeat_interval;
        const clampedSec = Number.isFinite(rawIntervalMs)
          ? Math.min(120, Math.max(1, Math.round(rawIntervalMs / 1000)))
          : 41;
        const intervalMs = ALLOWED_HEARTBEAT_MS[clampedSec - 1] ?? 41250;
        startHeartbeat(intervalMs);
        if (sessionId && seq !== null) {
          sendResume();
        } else {
          sendIdentify();
        }
        break;
      }
      case 11: {
        heartbeatAcked = true;
        break;
      }
      case 1: {
        sendPayload({ op: 1, d: seq });
        break;
      }
      case 0: {
        if (msg.t === 'READY') {
          sessionId = msg.d?.session_id ?? null;
          resumeGatewayUrl = msg.d?.resume_gateway_url ?? null;
          botUserId = msg.d?.user?.id ?? botUserId;
          knownGuildIds.clear();
          for (const g of msg.d?.guilds ?? []) {
            if (g?.id) knownGuildIds.add(g.id);
          }
          if (Array.isArray(msg.d?.guilds)) {
            stats.discordGuilds = knownGuildIds.size;
          }
          reconnectAttempts = 0;
          const username = msg.d?.user?.username ?? 'unknown';
          const initial = getCurrentActivity();
          console.log(
            `Connected as ${username} (status: ${status}, initial activity: ${
              initial ? initial.name : 'none'
            }, rotate: ${rotateMs / 1000}s)`
          );
          startActivityRotation();
        } else if (msg.t === 'GUILD_CREATE') {
          const guild = msg.d;
          if (guild?.id && !knownGuildIds.has(guild.id)) {
            knownGuildIds.add(guild.id);
            stats.discordGuilds = knownGuildIds.size;
            void sendGuildWelcomeDm(guild);
          }
        } else if (msg.t === 'GUILD_DELETE') {
          const guild = msg.d;
          if (guild?.id && !guild?.unavailable && knownGuildIds.delete(guild.id)) {
            stats.discordGuilds = knownGuildIds.size;
            sendPresenceUpdate();
          }
        } else if (msg.t === 'RESUMED') {
          reconnectAttempts = 0;
          console.log('Session resumed.');
          sendPresenceUpdate();
          startActivityRotation();
        }
        break;
      }
      case 7: {
        console.log('Gateway requested reconnect (op 7).');
        ws?.close(4000, 'Reconnect requested');
        break;
      }
      case 9: {
        const resumable = Boolean(msg.d);
        console.warn(`Invalid session (op 9, resumable=${resumable}).`);
        if (!resumable) {
          sessionId = null;
          seq = null;
          resumeGatewayUrl = null;
        }
        ws?.close(4000, 'Invalid session');
        break;
      }
      default:
        break;
    }
  });

  ws.addEventListener('close', (event) => {
    clearConnectionTimers();
    if (shuttingDown) return;
    const code = event.code;
    const reason = event.reason || 'none';
    if (FATAL_CLOSE_CODES.has(code)) {
      console.error(`Fatal Gateway close code ${code} (${reason}). Exiting.`);
      process.exit(1);
    }
    console.warn(`Gateway closed (code=${code}, reason=${reason}).`);
    scheduleReconnect();
  });

  ws.addEventListener('error', (err) => {
    console.error('Gateway WebSocket error:', err?.message ?? err);
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  clearConnectionTimers();
  if (statsRefreshTimer) {
    clearInterval(statsRefreshTimer);
    statsRefreshTimer = null;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    ws.close(1000, 'Shutdown');
  }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

await refreshStats();
statsRefreshTimer = setInterval(refreshStats, statsRefreshMs);
connect();
