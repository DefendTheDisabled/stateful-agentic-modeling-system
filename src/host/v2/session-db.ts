import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { resolveDatabasePath } from './db-path.js';
import { watchStatements } from '../../core/slow-statement.js';

/** Bulk-only dependency register. Per-session reads MUST use S9, not this handle. */
export const BULK_COLUMNS = {
  project: ['id', 'worktree'],
  session_v2: ['id', 'project_id', 'parent_id', 'directory', 'title', 'agent', 'time_created', 'time_updated'],
  session_message: ['id', 'session_id', 'seq', 'type', 'time_created', 'data'],
} as const;

export function probeSessionDatabase(db: Database, columns: Readonly<Record<string, readonly string[]>> = BULK_COLUMNS): void {
  for (const [table, required] of Object.entries(columns)) {
    const present = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name));
    const missing = required.filter(name => !present.has(name));
    if (missing.length) throw new Error(`session store schema unavailable: ${table} missing ${missing.join(', ')}`);
  }
}

/** Explicit-path read-only open, also used by offline readers; never creates or discovers a store. */
export function openSessionDatabase(path: string): Database {
  if (path === ':memory:') throw new Error("':memory:' is unavailable to an independent reader");
  if (!existsSync(path)) throw new Error(`session store file unavailable: ${path}`);
  const opened = watchStatements(new Database(path, { readonly: true }), 'opencode-v2-read');
  try {
    opened.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;');
    probeSessionDatabase(opened);
    return opened;
  } catch (error) { opened.close(); throw error; }
}

/** Activation-owned lazy connection; synchronous materialized queries hold no snapshot over awaits. */
export function sessionDatabase(channel: string, environment: NodeJS.ProcessEnv = process.env) {
  let db: Database | undefined;
  return {
    get(): Database {
      if (db) { probeSessionDatabase(db); return db; }
      return db = openSessionDatabase(resolveDatabasePath(channel, environment));
    },
    close() { db?.close(); db = undefined; },
  };
}
