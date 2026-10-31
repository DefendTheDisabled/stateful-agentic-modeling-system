/** CP-stm-111 v0.5.1 addendum: per-row reasons for drain rows refused before inference. Read paths import this, not drain-batch.ts. */
import type { Database } from 'bun:sqlite';
import { VECTOR_SOURCES } from './vector-family.js';
import { ENTRY_TYPES } from '../types.js';

/** CP-108 §2.2.5's reason. tokens: the host's own count (nomic's budget); absent when a worker refused the input itself
 * (the 8B's tokenize preflight, §12.5 S8), which reports no count: none is invented. Stored nomic marks keep it. */
export interface InputRefusal { readonly reason: 'input_too_long'; readonly tokens?: number; readonly limit: number }

/**
 * Per-row reason for rows a drain marked `failed` because they are unembeddable. Kept in project_meta beside
 * `embedding_drains_parked` rather than in a new table: it exists only to disclose counts by reason, holds a
 * handful of rows, and a mark whose row is no longer `failed` is pruned. A text change re-queues the row
 * through its writer; another model's space has its own work state (CP-108), so neither needs the mark.
 */
export const EMBEDDING_UNEMBEDDABLE_KEY = 'embedding_unembeddable';
type DrainTable = keyof typeof VECTOR_SOURCES;
type Mark = InputRefusal & { readonly recorded_at: string };
type Marks = Partial<Record<DrainTable, Record<string, Mark>>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const ROW_ID = /^[1-9][0-9]*$/u;

/**
 * The record's well-formed marks, and whether anything else was in it. Only this module writes the record, so
 * anything else means it was edited or damaged: readers then report unknown, and the next write keeps only the
 * well-formed marks. Keys are checked as own allowlisted families and canonical row ids, so an inherited name
 * (`constructor`) or a second spelling of one id (`01`) can neither reach SQL nor count twice.
 */
function readMarks(db: Database): { marks: Marks; malformed: boolean } | null {
  let value: unknown;
  try {
    const raw = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(EMBEDDING_UNEMBEDDABLE_KEY)?.value;
    value = JSON.parse(raw ?? '{}');
  } catch { return null; }
  if (!isRecord(value)) return { marks: {}, malformed: true };
  const marks: Marks = {};
  let malformed = false;
  for (const [name, rows] of Object.entries(value)) {
    if (!Object.hasOwn(VECTOR_SOURCES, name) || !isRecord(rows)) { malformed = true; continue; }
    for (const [id, mark] of Object.entries(rows)) {
      if (!ROW_ID.test(id) || !Number.isSafeInteger(Number(id)) || !isRecord(mark) || mark.reason !== 'input_too_long'
        || !isCount(mark.tokens) || !isCount(mark.limit) || typeof mark.recorded_at !== 'string') { malformed = true; continue; }
      (marks[name as DrainTable] ??= {})[id] = mark as unknown as Mark;
    }
  }
  return { marks, malformed };
}

const ACTIVE_ENTRY_TYPES = ENTRY_TYPES.map(type => `'${type}'`).join(',');

/**
 * Still one of the table's unembeddable rows: `failed`, and for state entries current and of an active type,
 * the population the drain claims and status counts (a superseded entry keeps `failed` but is no longer counted).
 */
function stillFailed(db: Database, table: DrainTable, rowid: number): boolean {
  const current = table === 'vec_state_entries' ? ` AND invalid_at IS NULL AND type IN (${ACTIVE_ENTRY_TYPES})` : '';
  return db.query<{ s: string }, [number]>(`SELECT embedding_status AS s FROM ${VECTOR_SOURCES[table].table} WHERE id=?${current}`)
    .get(rowid)?.s === 'failed';
}

/** Call inside the drain's write transaction, after setting the row `failed`. */
export function markUnembeddable(db: Database, table: DrainTable, rowid: number, refusal: InputRefusal): void {
  // Keeps the well-formed marks whose rows are still unembeddable; an unreadable record is rebuilt from this mark on.
  const marks = readMarks(db)?.marks ?? {}, kept: Marks = {};
  for (const [name, rows] of Object.entries(marks) as [DrainTable, Record<string, Mark>][]) {
    for (const [id, mark] of Object.entries(rows)) {
      // Another family's table may be unreadable (e.g. a deferred session index): keep its marks rather than fail this write.
      let keep: boolean;
      try { keep = stillFailed(db, name, Number(id)); } catch { keep = true; }
      if (keep) (kept[name] ??= {})[id] = mark;
    }
  }
  (kept[table] ??= {})[String(rowid)] = { reason: refusal.reason, tokens: refusal.tokens, limit: refusal.limit,
    recorded_at: new Date().toISOString() };
  db.query(`INSERT INTO project_meta(key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`)
    .run(EMBEDDING_UNEMBEDDABLE_KEY, JSON.stringify(kept));
}

/**
 * Current unembeddable rows of one table by reason: marked and still unembeddable (see stillFailed). Read-only;
 * 'unknown' when the record is unreadable or holds anything malformed.
 */
export function unembeddableCounts(db: Database, table: string): { input_too_long: number } | 'unknown' {
  const counts = { input_too_long: 0 };
  if (!Object.hasOwn(VECTOR_SOURCES, table)) return counts;
  try {
    const read = readMarks(db);
    if (!read || read.malformed) return 'unknown';
    for (const id of Object.keys(read.marks[table as DrainTable] ?? {})) {
      if (stillFailed(db, table as DrainTable, Number(id))) counts.input_too_long++;
    }
    return counts;
  } catch { return 'unknown'; }
}