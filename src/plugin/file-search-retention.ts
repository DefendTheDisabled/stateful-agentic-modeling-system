/** CP-stm-113: startup-only rollup-before-delete, bounded transactions and a yield between batches. A2 is untouched. */
import type { Database } from 'bun:sqlite';
import { FILE_SEARCH_OBSERVATION_ACTIVE_DAYS, FILE_SEARCH_OBSERVATION_MIN_ROWS } from '../constants.js';
import { tryBeginImmediate } from '../core/short-busy.js';
import { readActiveDays, subsequentActiveDays } from '../injection/snapshot-data.js';
import type { SamsConfig } from './config.js';
import { observationErrorCode } from './search-observations.js';
import { samsDebug } from '../core/debug.js';

type RetentionConfig = Partial<Pick<SamsConfig, 'file_search_observation_active_days' | 'file_search_observation_min_rows'>>;
const BATCH_ROWS = 1000;

export function fileSearchRetentionLimits(config?: RetentionConfig): { active_days: number; min_rows: number } {
  return { active_days: config?.file_search_observation_active_days ?? FILE_SEARCH_OBSERVATION_ACTIVE_DAYS,
    min_rows: config?.file_search_observation_min_rows ?? FILE_SEARCH_OBSERVATION_MIN_ROWS };
}

/** Throw on an unreadable session table; missing activity is not proof that zero days elapsed. */
function activity(db: Database, now: number) {
  const statement = db.prepare('SELECT started_at FROM sessions LIMIT 1');
  try { statement.get(); } finally { statement.finalize(); }
  return readActiveDays(db, now);
}

export function fileSearchObservationAge(db: Database, oldest: number | null, now = Date.now()): number | null {
  return oldest === null ? null : subsequentActiveDays(activity(db, now), oldest, now);
}

function retainBatch(db: Database, config: RetentionConfig | undefined, now: number): number {
  let opened = false;
  try {
    if (db.inTransaction || !tryBeginImmediate(db, 0)) return 0;
    opened = true;
    const limits = fileSearchRetentionLimits(config), days = activity(db, now);
    const cutoff = days.length >= limits.active_days ? days[days.length - limits.active_days].day * 86_400_000 : null;
    if (cutoff === null) { db.exec('ROLLBACK'); opened = false; return 0; }
    // event_seq, not a clock, defines newest. Both conditions must hold, preserving the union of window and floor.
    const candidates = db.query<{ event_seq: number; stored_payload_bytes: number }, [number, number]>(`
      SELECT event_seq,stored_payload_bytes FROM file_search_observations WHERE started_at_ms < ?
        AND event_seq < (SELECT MIN(event_seq) FROM
          (SELECT event_seq FROM file_search_observations ORDER BY event_seq DESC LIMIT ?))
      ORDER BY event_seq LIMIT ${BATCH_ROWS}`).all(cutoff, limits.min_rows);
    if (!candidates.length) { db.exec('ROLLBACK'); opened = false; return 0; }
    const ids = candidates.map(row => row.event_seq), marks = ids.map(() => '?').join(',');
    db.query(`INSERT INTO file_search_observation_days(day,surface,regime_json,calls,empty_pages,errors,location_pages,cross_project_calls)
      SELECT date(started_at_ms/1000,'unixepoch'),json_extract(payload_json,'$.surface'),
        json_extract(payload_json,'$.regime'),COUNT(*),
        SUM(json_extract(payload_json,'$.error_code') IS NULL AND json_array_length(payload_json,'$.page')=0),
        SUM(json_extract(payload_json,'$.error_code') IS NOT NULL),
        SUM(COALESCE(json_array_length(payload_json,'$.presentation.locations'),0)>0),
        SUM(COALESCE(json_extract(payload_json,'$.sources.mode'),'local')<>'local')
      FROM file_search_observations WHERE event_seq IN (${marks}) GROUP BY 1,2,3
      ON CONFLICT(day,surface,regime_json) DO UPDATE SET calls=calls+excluded.calls,
        empty_pages=empty_pages+excluded.empty_pages,errors=errors+excluded.errors,
        location_pages=location_pages+excluded.location_pages,cross_project_calls=cross_project_calls+excluded.cross_project_calls`).run(...ids);
    const removed = db.query(`DELETE FROM file_search_observations WHERE event_seq IN (${marks})`).run(...ids).changes;
    if (removed !== ids.length) throw new Error('retention_count_mismatch');
    const bytes = candidates.reduce((total, row) => total + row.stored_payload_bytes, 0);
    if (db.query(`UPDATE file_search_observation_meta SET events=events-?,payload_bytes=payload_bytes-?,rows_removed=rows_removed+?
      WHERE id=1`).run(removed, bytes, removed).changes !== 1) throw new Error('retention_meta_missing');
    db.exec("UPDATE project_meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT),modified_at=datetime('now') WHERE key='backup_change_counter'");
    db.exec('COMMIT'); opened = false;
    return removed;
  } finally { if (opened) db.exec('ROLLBACK'); }
}

/** A busy/failed startup leaves rows for the next startup. Aborted/disposed instances never touch a closed DB. */
export async function retainFileSearchObservations(db: Database, config?: RetentionConfig, signal?: AbortSignal,
  now = Date.now()): Promise<number> {
  let removed = 0;
  try {
    while (!signal?.aborted) {
      const batch = retainBatch(db, config, now);
      removed += batch;
      if (batch < BATCH_ROWS) break;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  } catch (error) { samsDebug.warn('plugin', 'File-search observation retention deferred', { code: observationErrorCode(error) }); }
  return removed;
}
