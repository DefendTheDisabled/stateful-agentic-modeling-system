/**
 * SAMS Debug Logger
 *
 * Synchronous, low-overhead debug logger for SAMS plugin hooks.
 * Modeled after ICM's logger pattern but uses appendFileSync
 * (not async writeFile) since SAMS hooks are performance-sensitive
 * and can't await log writes. appendFileSync is atomic for small writes.
 *
 * Outputs to: {XDG_CONFIG_HOME}/opencode/logs/sams/daily/YYYY-MM-DD.log
 *
 * Enabled by EITHER:
 * - sams.json config: "debug": true (or "debug_verbose": true)
 * - Environment variable: SAMS_DEBUG=true (or SAMS_DEBUG=verbose)
 *
 * Config and env var are OR'd — either one enables logging. This allows
 * config-based enabling for normal operation and env var for pre-config
 * bootstrap/troubleshooting.
 *
 * Log format:
 *   YYYY-MM-DDTHH:mm:ss.sssZ LEVEL component: message | key=value key=value
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// One singleton per JS realm, even if Bun resolves multiple copies of the module.
// The search-reader closure may create this Worker-local slot at import, but
// reading the environment belongs to configuration or use, not module evaluation.
const globalState = (globalThis as typeof globalThis & { __samsDebugState?: {
  debugEnabled: boolean; verboseEnabled: boolean; logDirCreated: boolean; environmentRead?: boolean;
} }).__samsDebugState ??= {
  debugEnabled: false, verboseEnabled: false, logDirCreated: false, environmentRead: false,
};
function readDebugEnvironment(): void {
  if (globalState.environmentRead !== false) return;
  const mode = process.env.SAMS_DEBUG;
  globalState.debugEnabled ||= mode === 'true' || mode === 'verbose';
  globalState.verboseEnabled ||= mode === 'verbose';
  globalState.environmentRead = true;
}

/**
 * Root of the SAMS log tree (CP-062 C-14).
 *
 * Memoized on first use. Operational and slow-statement logs share the same
 * XDG resolution and sit one level above the debug logger's `daily/` directory.
 */
export function samsLogRoot(): string {
  return logRoot ??= join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode', 'logs', 'sams');
}
let logRoot: string | undefined;

/** Ensure the daily log directory exists (created once per process) */
function ensureLogDir(directory: string): void {
  if (globalState.logDirCreated) return;
  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true });
  }
  globalState.logDirCreated = true;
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
      const preview = value.slice(0, 3).map(v =>
        typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v),
      ).join(',');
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
  readDebugEnvironment();
  if (!globalState.debugEnabled) return;

  // Skip DEBUG-level entries unless verbose mode
  if (level === 'DEBUG' && !globalState.verboseEnabled) return;

  try {
    const directory = join(samsLogRoot(), 'daily');
    ensureLogDir(directory);

    const timestamp = new Date().toISOString();
    const dataStr = formatData(data);
    const logLine = `${timestamp} ${level.padEnd(5)} ${component}: ${message}${dataStr ? ' | ' + dataStr : ''}\n`;

    const dateStr = timestamp.split('T')[0]; // YYYY-MM-DD
    const logFile = join(directory, `${dateStr}.log`);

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
  /** Whether debug logging is enabled (env var OR sams.json config) */
  get enabled(): boolean {
    readDebugEnvironment();
    return globalState.debugEnabled;
  },

  /** Whether verbose (DEBUG-level) logging is enabled */
  get verbose(): boolean {
    readDebugEnvironment();
    return globalState.verboseEnabled;
  },

  /**
   * Upgrade debug settings from resolved config.
   * Called by plugin init after resolveConfig() completes.
   * OR's with env var — either source enables logging.
   */
  configure(opts: { debug?: boolean; debug_verbose?: boolean }): void {
    readDebugEnvironment();
    if (opts.debug) globalState.debugEnabled = true;
    if (opts.debug_verbose) {
      globalState.debugEnabled = true;
      globalState.verboseEnabled = true;
    }
  },

  /** Log at INFO level (visible when debug enabled) */
  info(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('INFO', component, message, data);
  },

  /** Log at DEBUG level (visible only when verbose enabled) */
  debug(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('DEBUG', component, message, data);
  },

  /** Log at WARN level (visible when debug enabled) */
  warn(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('WARN', component, message, data);
  },

  /** Log at ERROR level (visible when debug enabled) */
  error(component: string, message: string, data?: Record<string, unknown>): void {
    writeLog('ERROR', component, message, data);
  },
};
