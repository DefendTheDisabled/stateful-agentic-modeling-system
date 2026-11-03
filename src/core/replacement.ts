/** CP-stm-084: one replacement rule for retrieval and write refusals. */
import type { Database } from 'bun:sqlite';
import { isActiveEntryType } from '../types.js';

export interface ReplacementRow {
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

/**
 * CP-stm-114 I1: the two state_entries reads a replacement walk makes: a row by id, and the rows that supersede a row, newest
 * first. The default is the original SQL. A caller that can show state_entries unchanged since it last read a row may serve
 * them from memory (read/search-page-memo.ts). The merge step's lineage read is not part of this seam: it stays a live read.
 */
export interface ReplacementReads {
  lookup(id: number): ReplacementRow | null | undefined;
  children(id: number): ReplacementRow[];
}

/** The statements behind ReplacementReads, exported so a memo's miss path runs the identical text. */
export const REPLACEMENT_LOOKUP_SQL = 'SELECT id, entry_id, type, invalid_at, metadata FROM state_entries WHERE id = ?';
export const REPLACEMENT_CHILDREN_SQL = 'SELECT id, entry_id, type, invalid_at, metadata FROM state_entries WHERE supersedes_id = ? ORDER BY id DESC';

export function sqlReplacementReads(db: Database): ReplacementReads {
  // The supplied handle may be a temporary foreign read; close owns these cached statements.
  const lookup = db.query<ReplacementRow, [number]>(REPLACEMENT_LOOKUP_SQL);
  const children = db.query<ReplacementRow, [number]>(REPLACEMENT_CHILDREN_SQL);
  return { lookup: id => lookup.get(id), children: id => children.all(id) };
}

export function findReplacement(db: Database, rowId: number): Replacement {
  return findReplacements(db, [rowId]).get(rowId)!;
}

/**
 * CP-stm-100: findReplacement for many rows of one database in one pass, each result identical to findReplacement's.
 * A row's current successor depends only on the row (the walk from it is fixed), so the successor reached from each
 * row a walk passes through is kept for later walks: rows citing old versions of one long chain (a project status
 * superseded fifty times) walk its shared suffix once instead of once per row. A walk that meets a cycle ends without a
 * current successor, and so does any later walk reaching a row of that cycle, as it would alone.
 *
 * CP-stm-104 §3.4 stage 4: `shouldStop`, when given, is checked before each chain step. Once it returns true the call
 * returns the rows resolved so far; rows it did not finish are absent from the map (unresolved, not "no successor").
 * Without it, results and cost are unchanged.
 *
 * CP-stm-104 M1/S1: `onStep` observes each newly visited successor row and whether the walk continues from it.
 * A current row ends the walk without reading its outgoing edges; an invalid row with no next edge is retired.
 * Cached suffixes are not visited again, so callers needing a complete path observe a single source per call.
 * This adds no statement reads and leaves replacement precedence, merge witnesses and cycle handling unchanged.
 */
export function findReplacements(
  db: Database, rowIds: readonly number[], options?: {
    shouldStop?: () => boolean;
    onStep?: (row: Readonly<ReplacementRow>, continues: boolean) => void;
    /** CP-stm-114 I1: where the row and children reads come from (default: the SQL below, read now). */
    reads?: ReplacementReads;
  },
): Map<number, Replacement> {
  const shouldStop = options?.shouldStop;
  const reads = options?.reads ?? sqlReplacementReads(db);
  // The supplied handle may be a temporary foreign read; close owns these cached statements.
  const merges = db.query<ReplacementRow, [number]>(`
    SELECT se.id, se.entry_id, se.type, se.invalid_at, se.metadata
    FROM state_lineage sl JOIN state_entries se ON se.id = sl.synthesized_state_entry_id
    WHERE sl.source_state_entry_id = ? ORDER BY se.id DESC
  `);
  // Carry the row already read by the indexed replacement query. Re-reading it
  // would add a third lookup to merge steps without establishing a stronger snapshot.
  function next(row: ReplacementRow): { row: ReplacementRow; via: 'supersede' | 'merge' } | null {
    const child = reads.children(row.id).find(candidate => isActiveEntryType(candidate.type));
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
  /** The current successor a walk reaches from each row it stepped onto (the row itself when it is valid). */
  const reached = new Map<number, string | null>();
  const results = new Map<number, Replacement>();
  for (const rowId of rowIds) {
    if (results.has(rowId)) continue;
    if (shouldStop?.()) return results;
    const original = reads.lookup(rowId);
    if (!original || !isActiveEntryType(original.type)) { results.set(rowId, { immediate: null, current: null }); continue; }
    const first = next(original);
    const immediate = first ? { id: first.row.id, entry_id: first.row.entry_id, via: first.via } : null;
    const visited = new Set([rowId]);
    const path: number[] = [];
    // A walk from a valid row ends where it comes back to it, while a walk stepping onto that row stops there with it
    // as the successor; so the kept successors neither serve nor come from a walk whose start is valid.
    const shared = original.invalid_at !== null;
    let current: string | null = null;
    let step = first;
    while (step) {
      const row = step.row;
      if (shared && reached.has(row.id)) { current = reached.get(row.id)!; break; }
      if (visited.has(row.id)) break;
      visited.add(row.id);
      path.push(row.id);
      if (row.invalid_at === null) { options?.onStep?.(row, false); current = row.entry_id; break; }
      // An unfinished walk records nothing: neither its result nor the successors of the rows it passed.
      if (shouldStop?.()) return results;
      step = next(row);
      options?.onStep?.(row, step !== null);
    }
    if (shared) for (const id of path) reached.set(id, current);
    results.set(rowId, { immediate, current });
  }
  return results;
}
