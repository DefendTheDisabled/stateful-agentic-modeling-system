import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { resolveDatabasePath } from './db-path.js';

/** Bulk-only dependency register. Per-session reads MUST use S9, not this handle. */
export const BULK_COLUMNS = {
  project: ['id', 'worktree'],
  session_v2: ['id', 'project_id', 'parent_id', 'directory', 'title', 'agent', 'time_created'],
  session_message: ['id', 'session_id', 'seq', 'type', 'time_created', 'data'],
} as const;

export function probeSessionDatabase(db: Database): void {
  for (const [table, required] of Object.entries(BULK_COLUMNS)) {
    const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name));
    const missing = required.filter(name => !columns.has(name));
    if (missing.length) throw new Error(`session store schema unavailable: ${table} missing ${missing.join(', ')}`);
  }
}

/** Activation-owned lazy connection; synchronous materialized queries hold no snapshot over awaits. */
export function sessionDatabase(channel: string, environment: NodeJS.ProcessEnv = process.env) {
  let db: Database | undefined;
  return {
    get(): Database {
      if (db) { probeSessionDatabase(db); return db; }
      const path = resolveDatabasePath(channel, environment);
      if (!existsSync(path)) throw new Error(`session store file unavailable: ${path}`);
      const opened = new Database(path, { readonly: true });
      try {
        opened.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 2000;');
        probeSessionDatabase(opened);
        return db = opened;
      } catch (error) { opened.close(); throw error; }
    },
    close() { db?.close(); db = undefined; },
  };
}
