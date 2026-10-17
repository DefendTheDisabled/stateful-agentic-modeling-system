/**
 * CP-stm-086 audit S2 — background writes take the write lock with a SHORT busy wait.
 *
 * SAMS connections wait up to `BUSY_TIMEOUT` (5 s) for SQLite's write lock, and bun:sqlite's
 * busy handler sleeps synchronously, on OpenCode's thread. Another connection holding the lock
 * (an older build's startup VACUUM, a long batch transaction, a migration) therefore freezes
 * the window for up to 5 s per write. Session-index background work does not need to win
 * the lock now: it can retry later.
 *
 * Mechanism: lower `PRAGMA busy_timeout` on the connection just around the lock-taking
 * statement, then restore the connection's previous value. JavaScript here is single-threaded
 * and bun:sqlite statements are synchronous, so nothing else runs on this connection between
 * the two PRAGMAs. In WAL mode only taking the write lock waits: once `BEGIN IMMEDIATE` holds
 * it, the transaction's statements and its COMMIT do not wait on other connections, so the
 * restored timeout never applies inside the transaction. Readers never wait in WAL mode.
 *
 * Agent-facing state writes (sams_write and the other tools) keep the full wait.
 */

import type { Database } from 'bun:sqlite';

/** Busy wait for background session-index writes and the backup launch claim. */
export const BACKGROUND_BUSY_WAIT_MS = 50;

/** A write could not take the lock within the short wait; the caller defers it. */
export class SqliteBusyDeferral extends Error {
  constructor(message = 'SQLite write lock busy; deferred') {
    super(message);
    this.name = 'SqliteBusyDeferral';
  }
}

export function isSqliteBusy(err: unknown): boolean {
  if (err instanceof SqliteBusyDeferral) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (e.code === 'SQLITE_BUSY' || (typeof e.code === 'string' && e.code.startsWith('SQLITE_BUSY'))) return true;
  if (e.errno === 5) return true;
  return typeof e.message === 'string' && /database is locked/i.test(e.message);
}

function readBusyTimeout(db: Database): number {
  const row = db.query('PRAGMA busy_timeout').get() as Record<string, unknown> | null;
  const value = row ? Number(Object.values(row)[0]) : NaN;
  return Number.isFinite(value) ? value : 0;
}

/**
 * Run `fn` (one lock-taking statement, or `BEGIN IMMEDIATE`) with a short busy wait, then
 * restore the connection's own timeout. Errors propagate unchanged.
 */
export function withShortBusyWait<T>(db: Database, fn: () => T, waitMs: number = BACKGROUND_BUSY_WAIT_MS): T {
  const previous = readBusyTimeout(db);
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(waitMs))}`);
  try {
    return fn();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${previous}`);
  }
}

/**
 * `BEGIN IMMEDIATE` with a short busy wait. True when the transaction began; false when the
 * lock stayed busy (nothing begun). Other errors propagate.
 */
export function tryBeginImmediate(db: Database, waitMs: number = BACKGROUND_BUSY_WAIT_MS): boolean {
  try {
    withShortBusyWait(db, () => db.exec('BEGIN IMMEDIATE'), waitMs);
    return true;
  } catch (err) {
    if (isSqliteBusy(err)) return false;
    throw err;
  }
}

/** `BEGIN IMMEDIATE` with a short busy wait; throws `SqliteBusyDeferral` when busy. */
export function beginImmediateOrDefer(db: Database, waitMs: number = BACKGROUND_BUSY_WAIT_MS): void {
  if (!tryBeginImmediate(db, waitMs)) throw new SqliteBusyDeferral();
}
