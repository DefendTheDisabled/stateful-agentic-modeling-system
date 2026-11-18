/** Additive startup indexes: shared by activation and the stopped-service pre-builder; no migration stamp. */
import type { Database } from 'bun:sqlite';
import { isSqliteBusy, withShortBusyWait } from './short-busy.js';
import { samsDebug } from './debug.js';

export interface BootIndexResult {
  name: string;
  status: 'created' | 'skipped' | 'deferred';
  reason?: string;
}

const definitions = [
  { name: 'idx_files_embedding_claimed', sql: "CREATE INDEX IF NOT EXISTS idx_files_embedding_claimed ON project_files(embedding_status) WHERE embedding_status = 'in_progress'" },
  { name: 'idx_entries_embedding_retry', sql: "CREATE INDEX IF NOT EXISTS idx_entries_embedding_retry ON state_entries(embedding_status) WHERE embedding_status IN ('in_progress','failed')" },
] as const;

/** A busy/read-only index install defers; activation still runs its unchanged resets and retries next time. */
export function ensureBootIndexes(db: Database): BootIndexResult[] {
  let queryOnly: boolean;
  try { queryOnly = !!db.query<{ query_only: number }, []>('PRAGMA query_only').get()?.query_only; }
  catch (error) { return definitions.map(({ name }) => ({ name, status: 'deferred', reason: String(error) })); }
  if (queryOnly) return definitions.map(({ name }) => ({ name, status: 'deferred', reason: 'readonly' }));
  const results: BootIndexResult[] = [];
  for (const { name, sql } of definitions) {
    try {
      if (db.query('SELECT 1 FROM sqlite_master WHERE type=\'index\' AND name=?').get(name)) {
        results.push({ name, status: 'skipped' });
        continue;
      }
      withShortBusyWait(db, () => db.exec(sql));
      results.push({ name, status: 'created' });
    } catch (error) {
      const reason = isSqliteBusy(error) ? 'busy' : (error as { code?: string })?.code?.startsWith('SQLITE_READONLY')
        ? 'readonly' : String(error);
      results.push({ name, status: 'deferred', reason });
      samsDebug.warn('plugin', 'Boot index deferred', { index: name, reason });
    }
  }
  return results;
}
