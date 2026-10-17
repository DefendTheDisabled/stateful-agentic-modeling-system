/** CP-stm-084: one replacement rule for retrieval and write refusals. */
import type { Database } from 'bun:sqlite';
import { isActiveEntryType } from '../types.js';

interface ReplacementRow {
  id: number;
  entry_id: string;
  type: string;
  invalid_at: string | null;
  metadata: string | null;
}

export interface Replacement {
  immediate: { id: number; entry_id: string; via: 'supersede' | 'merge' } | null;
  current: string | null;
}

export function findReplacement(db: Database, rowId: number): Replacement {
  // The supplied handle may be a temporary foreign read; close owns these cached statements.
  const lookup = db.query<ReplacementRow, [number]>(
    'SELECT id, entry_id, type, invalid_at, metadata FROM state_entries WHERE id = ?',
  );
  const children = db.query<ReplacementRow, [number]>(
    'SELECT id, entry_id, type, invalid_at, metadata FROM state_entries WHERE supersedes_id = ? ORDER BY id DESC',
  );
  const merges = db.query<ReplacementRow, [number]>(`
    SELECT se.id, se.entry_id, se.type, se.invalid_at, se.metadata
    FROM state_lineage sl JOIN state_entries se ON se.id = sl.synthesized_state_entry_id
    WHERE sl.source_state_entry_id = ? ORDER BY se.id DESC
  `);
  // Carry the row already read by the indexed replacement query. Re-reading it
  // would add a third lookup to merge steps without establishing a stronger snapshot.
  function next(row: ReplacementRow): { row: ReplacementRow; via: 'supersede' | 'merge' } | null {
    const child = children.all(row.id).find(candidate => isActiveEntryType(candidate.type));
    if (child) return { row: child, via: 'supersede' };
    for (const candidate of merges.all(row.id)) {
      if (!isActiveEntryType(candidate.type)) continue;
      try {
        const sources = JSON.parse(candidate.metadata ?? '{}').merge_sources;
        if (Array.isArray(sources) && sources.includes(row.entry_id)) {
          return { row: candidate, via: 'merge' };
        }
      } catch { /* A lineage edge without the system-owned witness is not a merge. */ }
    }
    return null;
  }
  const original = lookup.get(rowId);
  if (!original || !isActiveEntryType(original.type)) return { immediate: null, current: null };
  const first = next(original);
  const immediate = first ? { id: first.row.id, entry_id: first.row.entry_id, via: first.via } : null;
  const visited = new Set([rowId]);
  let step = first;
  while (step) {
    const row = step.row;
    if (visited.has(row.id)) break;
    visited.add(row.id);
    if (row.invalid_at === null) return { immediate, current: row.entry_id };
    step = next(row);
  }
  return { immediate, current: null };
}
