import { redactSecrets } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

let currentLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

function formatMessage(level: LogLevel, message: string, meta?: unknown): string {
  const timestamp = new Date().toISOString();
  const safeMessage = redactSecrets(message);
  if (meta === undefined) {
    return `[${timestamp}] [${level.toUpperCase()}] ${safeMessage}`;
  }
  let serialized: string;
  if (meta instanceof Error) {
    serialized = meta.stack ?? meta.message;
  } else if (typeof meta === 'string') {
    serialized = meta;
  } else {
    try {
      serialized = JSON.stringify(meta);
    } catch {
      serialized = String(meta);
    }
  }
  return `[${timestamp}] [${level.toUpperCase()}] ${safeMessage} ${redactSecrets(serialized)}`;
}

export const logger = {
  debug(message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[currentLevel] <= LEVEL_PRIORITY.debug) {
      console.debug(formatMessage('debug', message, meta));
    }
  },
  info(message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[currentLevel] <= LEVEL_PRIORITY.info) {
      console.info(formatMessage('info', message, meta));
    }
  },
  warn(message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[currentLevel] <= LEVEL_PRIORITY.warn) {
      console.warn(formatMessage('warn', message, meta));
    }
  },
  error(message: string, meta?: unknown): void {
    if (LEVEL_PRIORITY[currentLevel] <= LEVEL_PRIORITY.error) {
      console.error(formatMessage('error', message, meta));
    }
  }
};
