/**
 * SAMS Debug Logger
 *
 * Synchronous, low-overhead debug logger for SAMS plugin hooks.
 * Modeled after ICM's logger pattern but uses appendFileSync
 * (not async writeFile) since SAMS hooks are performance-sensitive
 * and can't await log writes. appendFileSync is atomic for small writes.
 *
 * Outputs to: {XDG_CONFIG_HOME}/opencode/logs/sams/daily/YYYY-MM-DD.log
 * Enabled by: SAMS_DEBUG=true (or SAMS_DEBUG=verbose for DEBUG-level output)
 *
 * Log format:
 *   YYYY-MM-DDTHH:mm:ss.sssZ LEVEL component: message | key=value key=value
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ─── Environment Detection ──────────────────────────────────

const SAMS_DEBUG_ENV = process.env.SAMS_DEBUG ?? '';
const debugEnabled = SAMS_DEBUG_ENV === 'true' || SAMS_DEBUG_ENV === 'verbose';
const verboseEnabled = SAMS_DEBUG_ENV === 'verbose';

// ─── Log Directory ──────────────────────────────────────────

const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
const LOG_DIR = join(configHome, 'opencode', 'logs', 'sams', 'daily');

/** Ensure the daily log directory exists (created once per process) */
let logDirCreated = false;
function ensureLogDir(): void {
  if (logDirCreated) return;
  if (!existsSync(LOG_DIR)) {
    mkdirSync(LOG_DIR, { recursive: true });
  }
  logDirCreated = true;
}

// ─── Data Formatting ────────────────────────────────────────

/**
 * Format a data record into key=value pairs.
 * Arrays: key=[a,b,c...+N]
 * Objects: key={json} if <80 chars
 * Primitives: key=value
 */
function formatData(data?: Record<string, unknown>): string {
  if (!data) return '';

  const parts: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;

    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      const preview = value.slice(0, 3).join(',');
      const suffix = value.length > 3 ? `...+${value.length - 3}` : '';
      parts.push(`${key}=[${preview}${suffix}]`);
    } else if (typeof value === 'object') {
      const str = JSON.stringify(value);
      if (str.length < 80) {
        parts.push(`${key}=${str}`);
      } else {
        parts.push(`${key}={...${str.length}chars}`);
      }
    } else {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.join(' ');
}

// ─── Log Writer ─────────────────────────────────────────────

type LogLevel = 'INFO' | 'DEBUG' | 'WARN' | 'ERROR';

/**
 * Write a single log line synchronously.
 * Format: YYYY-MM-DDTHH:mm:ss.sssZ LEVEL component: message | key=value
 */
function writeLog(
  level: LogLevel,
  component: string,
  message: string,
  data?: Record<string, unknown>,
): void {
  if (!debugEnabled) return;

  // Skip DEBUG-level entries unless verbose mode
  if (level === 'DEBUG' && !verboseEnabled) return;

  try {
    ensureLogDir();

    const timestamp = new Date().toISOString();
    const dataStr = formatData(data);
    const logLine = `${timestamp} ${level.padEnd(5)} ${component}: ${message}${dataStr ? ' | ' + dataStr : ''}\n`;

    const dateStr = timestamp.split('T')[0]; // YYYY-MM-DD
    const logFile = join(LOG_DIR, `${dateStr}.log`);

    appendFileSync(logFile, logLine);
  } catch {
    // Never let logging failures propagate to the caller.
    // SAMS hooks must be resilient — a broken log path
    // should not crash the plugin.
  }
}

// ─── Public API ─────────────────────────────────────────────

/**
 * SAMS Debug Logger — synchronous, environment-gated.
 *
 * Usage:
 *   import { samsDebug } from '../core/debug.js';
 *   samsDebug.info('plugin', 'Init complete', { dbPath, vecAvailable: true });
 *   samsDebug.debug('scoring', 'CTE built', { entryCount: 42 });
 *   samsDebug.warn('activation', 'No embeddings', { fallback: 'fts5-only' });
 *   samsDebug.error('injection', 'Pipeline failed', { err: e.message });
 */
export const samsDebug = {
  /** Whether debug logging is enabled (SAMS_DEBUG=true or verbose) */
  get enabled(): boolean {
    return debugEnabled;
  },

  /** Whether verbose (DEBUG-level) logging is enabled (SAMS_DEBUG=verbose) */
  get verbose(): boolean {
    return verboseEnabled;
  },

  /** Log at INFO level (visible when SAMS_DEBUG=true or verbose) */
  info(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('INFO', component, message, data);
  },

  /** Log at DEBUG level (visible only when SAMS_DEBUG=verbose) */
  debug(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('DEBUG', component, message, data);
  },

  /** Log at WARN level (visible when SAMS_DEBUG=true or verbose) */
  warn(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('WARN', component, message, data);
  },

  /** Log at ERROR level (visible when SAMS_DEBUG=true or verbose) */
  error(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('ERROR', component, message, data);
  },
};
