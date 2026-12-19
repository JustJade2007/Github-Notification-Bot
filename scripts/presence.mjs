const DEFAULT_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
const DISCORD_APP_ME_URL = 'https://discord.com/api/v10/applications/@me';
const USER_AGENT = 'DiscordBot (https://github.com/JustJade2007/Github-Notification-Bot, 0.2.32)';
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

const parsedRefreshSec = Number.parseInt(process.env.STATS_REFRESH_SECONDS ?? '120', 10);
const statsRefreshMs = Math.max(30, Number.isNaN(parsedRefreshSec) ? 120 : parsedRefreshSec) * 1000;

const stats = {
  discordGuilds: 0,
  configuredServers: 0,
  trackedAccounts: 0,
  trackedRepos: 0,
  activeRules: 0,
  notificationsSent: 0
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

function plural(n, singular, pluralForm = `${singular}s`) {
  return `${n.toLocaleString('en-US')} ${n === 1 ? singular : pluralForm}`;
}

function buildActivities() {
  const list = [];
  const serverCount = Math.max(stats.discordGuilds, stats.configuredServers);

  if (serverCount > 0) {
    list.push({ name: plural(serverCount, 'server'), type: 3 });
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

  list.push({ name: '/help', type: 2 });

  if (list.length < 2 && fallbackActivityName) {
    list.push({ name: fallbackActivityName, type: fallbackActivityType });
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
      status,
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
      intents: 0,
      properties: {
        os: 'linux',
        browser: 'github-notification-bot-presence',
        device: 'github-notification-bot-presence'
      },
      presence: {
        since: null,
        activities: activity ? [activity] : [],
        status,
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

function connect() {
  if (shuttingDown) return;
  const url =
    sessionId && seq !== null && resumeGatewayUrl
      ? `${resumeGatewayUrl.replace(/\/$/, '')}/?v=10&encoding=json`
      : DEFAULT_GATEWAY_URL;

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
        const intervalMs = msg.d?.heartbeat_interval ?? 41250;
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
          reconnectAttempts = 0;
          const username = msg.d?.user?.username ?? 'unknown';
          const initial = getCurrentActivity();
          console.log(
            `Connected as ${username} (status: ${status}, initial activity: ${
              initial ? initial.name : 'none'
            }, rotate: ${rotateMs / 1000}s)`
          );
          startActivityRotation();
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
