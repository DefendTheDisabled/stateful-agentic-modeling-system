/** CP-stm-111 v0.5.1 addendum: per-row reasons for drain rows refused before inference. Read paths import this, not drain-batch.ts. */
import type { Database } from 'bun:sqlite';
import { VECTOR_SOURCES } from './vector-family.js';

/** CP-108 §2.2.5's reason, for nomic's limit. */
export interface InputRefusal { readonly reason: 'input_too_long'; readonly tokens: number; readonly limit: number }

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

/** Null when the record is unreadable or malformed: that is unknown, not zero. */
function readMarks(db: Database): Marks | null {
  try {
    const raw = db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key=?').get(EMBEDDING_UNEMBEDDABLE_KEY)?.value;
    const value: unknown = JSON.parse(raw ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Marks : null;
  } catch { return null; }
}

function stillFailed(db: Database, table: DrainTable, rowid: number): boolean {
  return db.query<{ s: string }, [number]>(`SELECT embedding_status AS s FROM ${VECTOR_SOURCES[table].table} WHERE id=?`)
    .get(rowid)?.s === 'failed';
}

/** Call inside the drain's write transaction, after setting the row `failed`. */
export function markUnembeddable(db: Database, table: DrainTable, rowid: number, refusal: InputRefusal): void {
  // A malformed record is rebuilt from this mark on; rows it named stay `failed` and are counted once re-marked.
  const marks = readMarks(db) ?? {}, kept: Marks = {};
  for (const [name, rows] of Object.entries(marks) as [DrainTable, Record<string, Mark>][]) {
    if (!(name in VECTOR_SOURCES) || !rows || typeof rows !== 'object') continue;
    for (const [id, mark] of Object.entries(rows)) {
      if (stillFailed(db, name, Number(id))) (kept[name] ??= {})[id] = mark;
    }
  }
  (kept[table] ??= {})[String(rowid)] = { reason: refusal.reason, tokens: refusal.tokens, limit: refusal.limit,
    recorded_at: new Date().toISOString() };
  db.query(`INSERT INTO project_meta(key,value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,modified_at=datetime('now')`)
    .run(EMBEDDING_UNEMBEDDABLE_KEY, JSON.stringify(kept));
}

/** Current unembeddable rows of one table by reason: marked and still `failed`. Read-only; 'unknown' if unreadable. */
export function unembeddableCounts(db: Database, table: string): { input_too_long: number } | 'unknown' {
  const counts = { input_too_long: 0 };
  if (!(table in VECTOR_SOURCES)) return counts;
  try {
    const marks = readMarks(db);
    if (!marks) return 'unknown';
    const rows = marks[table as DrainTable];
    if (!rows || typeof rows !== 'object') return counts;
    for (const [id, mark] of Object.entries(rows)) {
      if (mark?.reason === 'input_too_long' && stillFailed(db, table as DrainTable, Number(id))) counts.input_too_long++;
    }
    return counts;
  } catch { return 'unknown'; }
}