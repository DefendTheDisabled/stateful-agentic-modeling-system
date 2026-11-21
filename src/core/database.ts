/**
 * SAMS Database Connection Management
 * 
 * Three database connections (HM-01-004):
 * 1. Read connection — readonly: true, PRAGMA query_only = ON (§5.1 Layer 1-2)
 * 2. Governed write connection — for sams_sql write mode (Layer 3 validated)
 * 3. Internal plugin connection — loads sqlite-vec, never for agent SQL
 * 
 * PRAGMAs: page_size = 8192 set ONCE before first schema creation.
 * All other PRAGMAs set on every connection open (§3.1, Appendix A).
 * 
 * Uses bun:sqlite, NOT better-sqlite3 (HM-01-001).
 */

import { Database, type Statement } from 'bun:sqlite';
import { basename, dirname } from 'node:path';
import { samsDebug } from './debug.js';
import { watchStatements } from './slow-statement.js';
import {
  BUSY_TIMEOUT,
  CACHE_SIZE,
  MMAP_SIZE,
  JOURNAL_SIZE_LIMIT,
  PAGE_SIZE,
} from '../constants.js';

// All projects call their store sams.db; the root basename distinguishes concurrent activations.
const projectLabel = (kind: string, path: string) => `${kind}:${basename(dirname(path)) === '.state'
  ? basename(dirname(dirname(path))) : basename(dirname(path))}`;

/** A connection whose close() finalizes every statement prepared on it, directly or through `query`, before closing.
 * On Bun 1.3.14, native close() finalizes only the first 20 cached `query` texts; other statements await garbage
 * collection. Bun 1.4.2 owns all query() statements and finalizes them on close, but raw prepare() statements still need
 * this tracking. Until finalized, a closed connection can keep its file open (Windows EBUSY). Use it for a connection
 * to another project's database that closes while this process runs
 * (search leases, cross-project write targets), so the connection owns its statements' lifetime rather than each caller.
 * The statements are kept until close, so it suits connections that live for a call, not for the process. */
export class FinalizingDatabase extends Database {
  readonly #statements: Statement[] = [];
  constructor(...args: ConstructorParameters<typeof Database>) {
    super(...args);
    watchStatements(this, this.statementLabel());
  }
  protected statementLabel(): string { return projectLabel('project-target', this.filename); }
  // Bun 1.3.14 query() goes through prepare(); 1.4.2 bypasses it for native-owned query statements.
  override prepare(...args: unknown[]): any {
    const statement = (super.prepare as (...a: unknown[]) => Statement).apply(this, args);
    this.#statements.push(statement);
    return statement;
  }
  override close(throwOnError?: boolean): void {
    for (const statement of this.#statements.splice(0)) if (!(statement as { isFinalized?: boolean }).isFinalized) statement.finalize();
    super.close(throwOnError);
  }
}

/**
 * Set PRAGMAs that apply to EVERY connection open (§3.1, Appendix A).
 * page_size is NOT included — it's set separately before first schema creation.
 */
export function applyConnectionPragmas(db: Database): void {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`PRAGMA cache_size = ${CACHE_SIZE}`);
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`PRAGMA mmap_size = ${MMAP_SIZE}`);
  db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
  db.exec('PRAGMA recursive_triggers = OFF');
  db.exec('PRAGMA trusted_schema = OFF');
  db.exec('PRAGMA optimize = 0x10002');
}

/**
 * Set page_size — MUST be set ONCE before first schema creation (before any tables).
 * Only call this on a fresh database that has no tables yet.
 */
export function setPageSize(db: Database): void {
  db.exec(`PRAGMA page_size = ${PAGE_SIZE}`);
}

/**
 * Open the governed write connection for sams_sql write mode and internal tool ops.
 * This is the primary write connection for sams_write, sams_update, etc.
 * Layer 3 validation must be applied before executing agent-supplied SQL.
 */
export function openDatabase(dbPath: string): Database {
  const db = openDatabaseUnconfigured(dbPath);
  applyConnectionPragmas(db);
  return db;
}

/**
 * `openDatabase`'s connection (created when the file is missing) without its pragmas, apart from the connection-local
 * busy timeout (release item D, round 5). The caller classifies the file on it first (core/migration-gate.ts) and only
 * then calls `applyConnectionPragmas`, so a refused database is left without a changed journal mode or statistics.
 */
export function openDatabaseUnconfigured(dbPath: string, create = true): Database {
  // Round 11 (review R10-01): `create` false opens an existing file only, for a database already bound by where it was
  // found: one that disappeared is not re-created at a name that may now lead elsewhere.
  const db = watchStatements(new Database(dbPath, { create, readwrite: true }), projectLabel('project-write', dbPath));
  try { db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`); } catch (err) { db.close(); throw err; }
  return db;
}

/**
 * Open an EXISTING database for writing, without applying any pragma (CP-068 C-23).
 *
 * Deliberately distinct from `openDatabase`, which passes `{ create: true }` and would
 * silently CREATE an empty database at a path that vanished or was replaced between an
 * existence check and the open. `openReadonly` cannot migrate. This opener refuses a
 * missing file instead, so an offline migration binds its target identity before
 * anything can mutate.
 *
 * Applies NO pragmas: the caller runs its read-only preflight on this same connection
 * first and only then calls `applyConnectionPragmas`, so a failed preflight leaves the
 * file untouched by any write-affecting pragma.
 *
 * Module-internal — deliberately NOT re-exported from `src/index.ts`.
 *
 * Note: bun:sqlite requires BOTH options — `{ create: false }` alone throws
 * SQLITE_MISUSE; `readwrite: true` must be given explicitly (verified empirically).
 */
export function openExistingDatabase(dbPath: string): Database {
  return watchStatements(new Database(dbPath, { create: false, readwrite: true }), projectLabel('project-existing', dbPath));
}

/**
 * Open a readonly connection for sams_sql read mode.
 * Uses bun:sqlite {readonly: true} constructor option (Layer 1).
 * Also sets PRAGMA query_only = ON for defense-in-depth (Layer 2).
 */
export function openReadonly(dbPath: string): Database {
  const db = openReadonlyUnconfigured(dbPath);
  applyReadonlyPragmas(db);
  return db;
}

/** `openReadonly`'s connection before its pragmas (round 11: the caller checks which file it is on first). */
export function openReadonlyUnconfigured(dbPath: string): Database {
  return watchStatements(new Database(dbPath, { readonly: true }), projectLabel('project-read', dbPath));
}

/** The read connection's pragmas: read-safe ones only. */
export function applyReadonlyPragmas(db: Database): void {
  // Readonly connections cannot execute write PRAGMAs (journal_mode, optimize).
  // Apply only read-safe PRAGMAs.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
  db.exec(`PRAGMA cache_size = ${CACHE_SIZE}`);
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`PRAGMA mmap_size = ${MMAP_SIZE}`);
  db.exec('PRAGMA trusted_schema = OFF');
  db.exec('PRAGMA query_only = ON');
}

/**
 * Open the internal plugin connection.
 * This handle creates vec0 tables during startup and is never used for agent SQL.
 * Native sqlite-vec loading also occurs on the governed write/read and routed target handles.
 */
export function openInternal(dbPath: string): Database {
  const db = watchStatements(new Database(dbPath, { create: true }), projectLabel('project-internal', dbPath));
  applyConnectionPragmas(db);
  return db;
}

/**
 * The internal connection on an existing file only, before its pragmas (release item D, round 11, review R10-01):
 * activation checks which file it is on before `applyConnectionPragmas` can change it.
 */
export function openInternalUnconfigured(dbPath: string): Database {
  return watchStatements(new Database(dbPath, { create: false, readwrite: true }), projectLabel('project-internal', dbPath));
}

/**
 * Attempt to load the sqlite-vec extension on the given connection.
 * Returns status indicating whether vec0 is available.
 * 
 * Per HM-01-003: extension loading in try/catch, separate from core migration.
 * Load natively on each connection that uses vec0, using the code-selected package path.
 * Layer 4 separates native loading from SQL load_extension(), which the tested Bun binding
 * disables; Layer 3 independently rejects that function token in agent SQL.
 */
export function loadExtensions(db: Database): { vecLoaded: boolean } {
  try {
    // sqlite-vec provides a loadable extension
    // The exact path depends on the sqlite-vec npm package layout
    const sqliteVec = require('sqlite-vec');
    const extPath = sqliteVec.getLoadablePath();
    db.loadExtension(extPath);
    return { vecLoaded: true };
  } catch (err) {
    // Extension not available — proceed in FTS5-only mode
    samsDebug.info('database', 'sqlite-vec extension not loaded — operating in FTS5-only mode', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { vecLoaded: false };
  }
}

/**
 * Apply federation-specific PRAGMAs (§3.10, Appendix A).
 * Federation DB uses PRAGMA synchronous = FULL (small, infrequent writes, must not corrupt).
 */
export function applyFederationPragmas(db: Database): void {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
}
