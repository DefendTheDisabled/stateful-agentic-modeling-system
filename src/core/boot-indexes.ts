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
  // id is the INTEGER PRIMARY KEY (implicit rowid in this index). The span/current-row
  // predicates need only it, file_id, start and end; no chunk body belongs in the index.
  { name: 'idx_files_span_cover', sql: 'CREATE INDEX IF NOT EXISTS idx_files_span_cover ON project_files(file_id, source_start_utf16, source_end_utf16)' },
] as const;

/** A busy/read-only index install defers; activation still runs its unchanged resets and retries next time. */
export function ensureBootIndexes(db: Database): BootIndexResult[] {
  const reasonOf = (error: unknown) => isSqliteBusy(error) ? 'busy' : (error as { code?: string })?.code?.startsWith('SQLITE_READONLY')
    ? 'readonly' : String(error);
  let present: Set<string>;
  try {
    // Schema reads can themselves wait behind a rollback-journal EXCLUSIVE writer. Bound the
    // existence/read-only checks too, rather than adding the connection's full busy wait to startup.
    const state = withShortBusyWait(db, () => {
      const readonly = !!db.query<{ query_only: number }, []>('PRAGMA query_only').get()?.query_only;
      return { readonly, names: readonly ? [] : db.query<{ name: string }, string[]>(`SELECT name FROM sqlite_master WHERE type='index'
        AND name IN (${definitions.map(() => '?').join(',')})`).all(...definitions.map(row => row.name)) };
    });
    if (state.readonly) return definitions.map(({ name }) => ({ name, status: 'deferred', reason: 'readonly' }));
    present = new Set(state.names.map(row => row.name));
  } catch (error) { return definitions.map(({ name }) => ({ name, status: 'deferred', reason: reasonOf(error) })); }
  const results: BootIndexResult[] = [];
  for (const { name, sql } of definitions) {
    try {
      if (present.has(name)) {
        results.push({ name, status: 'skipped' });
        continue;
      }
      withShortBusyWait(db, () => db.exec(sql));
      results.push({ name, status: 'created' });
    } catch (error) {
      const reason = reasonOf(error);
      results.push({ name, status: 'deferred', reason });
      samsDebug.warn('plugin', 'Boot index deferred', { index: name, reason });
    }
  }
  return results;
}
