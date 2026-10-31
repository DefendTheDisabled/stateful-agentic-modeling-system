/** CP-stm-081 C5: search's current replacement, using the change-monitor walk's cycle/active checks. */
import type { Database } from 'bun:sqlite';
import { isActiveEntryType } from '../types.js';

interface ReplacementRow {
  id: number;
  entry_id: string;
  type: string;
  invalid_at: string | null;
}

/** Only merge invalidations, not derivation links, authorize a lineage replacement. */
export function mergeReplacementIds(db: Database, sourceId: number): number[] {
  const rows = db.query<{ id: number }, [number]>(`
    SELECT DISTINCT target.id
    FROM state_entries source
    JOIN state_lineage sl ON sl.source_state_entry_id = source.id
    JOIN state_entries target ON target.id = sl.synthesized_state_entry_id
    WHERE source.id = ? AND source.invalid_at IS NOT NULL
      AND source.epistemic_status = 'superseded'
      AND EXISTS (
        SELECT 1 FROM write_audit_log audit
        WHERE audit.target_state_entry_id = source.id AND audit.action = 'DELETE'
          AND audit.decision_reason = 'Merged into ' || target.entry_id
          AND audit.created_at >= source.invalid_at
          AND sl.created_at >= source.invalid_at
      )
  `).all(sourceId);
  return rows.map(row => row.id);
}

/**
 * CP-stm-114 I1: the two state_entries reads the walk makes. The default is the original SQL; a caller that can show
 * state_entries unchanged since it last read a row may serve them from memory (read/search-page-memo.ts). The merge step
 * (lineage and audit reads) is not part of this seam: it stays a live read.
 */
export interface SuccessorReads {
  /** The row `SELECT id, entry_id, type, invalid_at FROM state_entries WHERE id = ?` returns (further columns are ignored). */
  row(id: number): ReplacementRow | null | undefined;
  /** The ids `SELECT DISTINCT id FROM state_entries WHERE supersedes_id = ?` returns. The walk reads only their number and, for one, its value. */
  forward(id: number): readonly number[];
}

function sqlSuccessorReads(db: Database): SuccessorReads {
  // Search also lends per-call remote handles; their close finalizes query-owned statements.
  const byId = db.query<ReplacementRow, [number]>(
    'SELECT id, entry_id, type, invalid_at FROM state_entries WHERE id = ?',
  );
  const forward = db.query<{ id: number }, [number]>(
    'SELECT DISTINCT id FROM state_entries WHERE supersedes_id = ?',
  );
  return { row: id => byId.get(id), forward: id => forward.all(id).map(row => row.id) };
}

/**
 * Adapted from activation/change-monitor.ts::findLatestSuccessor. Search requires a unique,
 * valid tip and actual merge replacements too; the monitor's existing Mode 2 policy is untouched.
 * The two links written by a supersede are one distinct successor, and supersedes_id wins over
 * lineage. No arbitrary walk cap, no guessed tip on ambiguity, a cycle, or a dead end.
 */
export function findLatestSearchSuccessor(db: Database, sourceId: number, reads: SuccessorReads = sqlSuccessorReads(db)): string | null {
  const seen = new Set<number>([sourceId]);
  let cursor = sourceId;
  for (;;) {
    const row = reads.row(cursor);
    if (!row) return null;
    const explicit = reads.forward(cursor);
    const successors = explicit.length ? explicit : mergeReplacementIds(db, cursor);
    if (successors.length === 0) {
      return cursor !== sourceId && row.invalid_at === null && isActiveEntryType(row.type) ? row.entry_id : null;
    }
    if (successors.length !== 1 || seen.has(successors[0])) return null;
    cursor = successors[0];
    seen.add(cursor);
  }
}
