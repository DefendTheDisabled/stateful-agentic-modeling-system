/**
 * CP-stm-091 — complete change history (C1).
 *
 * One shared journaling step for every writer that changes a state field of an existing
 * `state_entries` row. A writer reads the entry's journaled fields inside its own transaction
 * before and after its change, then records one `state_history` row for each field whose value
 * differs, all with one timestamp shared by the write. Because the step compares the whole field
 * set, it also records what a writer changes indirectly: a rewritten summary, an SQL-computed
 * value such as halved confidence, and changes made by triggers the statement fires.
 *
 * Field policy (CP-stm-091 §3): a field is journaled when it is part of what the entry claims;
 * how it is classified, scoped, believed, prioritized or protected; when it holds; or who
 * asserted it. Operational bookkeeping (vectors, embedding status, hashes, token estimates, the
 * optimistic-lock version, modified_at, creation-time session coordinates, counters and the
 * legacy scoring columns CP-stm-090 U1 retired) is not journaled by automatic writers. Human-
 * approved `sams_sql` maintenance edits keep recording every column they change.
 *
 * A column added to `state_entries` later must be classified in JOURNALED_STATE_FIELDS or in
 * UNJOURNALED_STATE_COLUMNS; tests/write/cp091-history.test.ts (T13) compares both lists with an
 * independently written classification.
 */

import type { Database } from 'bun:sqlite';

export const JOURNALED_STATE_FIELDS = [
  'type', 'section', 'title', 'content', 'compact_summary', 'valid_at', 'invalid_at', 'expired_at',
  'subject_type', 'subject_id', 'epistemic_status', 'foundational', 'confidence', 'confidence_source',
  'merge_generation', 'injection_priority', 'supersedes_id', 'supersession_reason', 'preserve_until',
  'tags', 'triggers', 'metadata', 'actor_type', 'actor_id', 'executor_session_id', 'director_session_id',
  // CP-stm-128 C4: what the entry relies on and what conflicts with it; added by migration 23.
  'links',
] as const;

export type JournaledField = (typeof JOURNALED_STATE_FIELDS)[number];

/** Columns no automatic writer journals: identity, derived values, operational state and counters. */
export const UNJOURNALED_STATE_COLUMNS = [
  // identity (immutable)
  'id', 'entry_id', 'created_at',
  // derived from content / operational
  'estimated_tokens', 'content_hash', 'embedding_status', 'version', 'modified_at',
  // counters and creation coordinates
  'times_derived', 'created_session_index',
  // legacy scoring and counters (CP-stm-090 U1 retired their automatic writers)
  'storage_strength', 'retrieval_strength', 'access_count', 'last_accessed_at', 'access_utility_sum',
  'twu', 'twem', 'last_twu_session_index', 'last_useful_accessed_at', 'avg_access_spacing_days',
  'avg_useful_spacing_days', 'negative_feedback_count', 'last_useful_accessed_session_index', 'avg_session_gap',
] as const;

/** Order of a retired entry's rows: status first, then the validity times, priority and belief. */
export const RETIREMENT_FIELD_ORDER = [
  'epistemic_status', 'invalid_at', 'expired_at', 'injection_priority', 'confidence', 'confidence_source',
] as const;

/**
 * INTEGER columns among the journaled fields. They are read as exact decimal text so an identity
 * above Number.MAX_SAFE_INTEGER (supersedes_id) is never rounded; String(n) of a small integer is
 * the same text, so the codec is unchanged.
 */
const INTEGER_JOURNALED_FIELDS: ReadonlySet<string> = new Set(['foundational', 'merge_generation', 'supersedes_id']);

export type JournalValue = string | number | null;
export type JournalImage = Record<JournaledField, JournalValue>;
export type StateEntryRef = number | bigint;

const SQLITE_INT64_MAX = 9223372036854775807n;

const imageSql = (fields: readonly string[]) => `SELECT ${fields.map(field => INTEGER_JOURNALED_FIELDS.has(field)
  ? `CASE WHEN "${field}" IS NULL THEN NULL ELSE CAST("${field}" AS TEXT) END AS "${field}"`
  : `"${field}"`).join(', ')} FROM state_entries WHERE id = ?`;
const IMAGE_SQL = imageSql(JOURNALED_STATE_FIELDS);
/**
 * CP-stm-128 C4: the image of a database whose state_entries predates migration 23 (a test fixture built from older
 * DDL; this build's openers migrate first). It reads every other journaled field, so a write there journals as before
 * and records no `links` row; IMAGE_SQL would fail on the missing column and take every write with it.
 */
const IMAGE_SQL_WITHOUT_LINKS = imageSql(JOURNALED_STATE_FIELDS.filter(field => field !== 'links'));

/** Per connection, as historyHasWriteId: whether state_entries has the `links` column. */
const linksColumn = new WeakMap<Database, boolean>();
export function journalHasLinks(db: Database): boolean {
  let known = linksColumn.get(db);
  if (known === undefined) {
    known = db.query<{ name: string }, []>("SELECT name FROM pragma_table_xinfo('state_entries')").all().some(c => c.name === 'links');
    linksColumn.set(db, known);
  }
  return known;
}
/** Forget a database's cached image form (after migration 23 adds the column to an open connection). */
export function forgetJournalImageForm(db: Database): void { linksColumn.delete(db); }

/** Read one entry's journaled fields; null when the row does not exist. Without the `links` column the key is absent. */
export function readJournalImage(db: Database, stateEntryId: StateEntryRef): JournalImage | null {
  return db.query<JournalImage, [StateEntryRef]>(journalHasLinks(db) ? IMAGE_SQL : IMAGE_SQL_WITHOUT_LINKS).get(stateEntryId) ?? null;
}

/**
 * The one timestamp of a write. Call once, after the writer's last journaled `state_entries`
 * statement of the transaction (including the triggers it fires) and before its first history
 * insert, then bind it to every history row of the write. Read after those statements, it is never
 * earlier than the invalid_at, expired_at or created_at they set (search-replay.ts relies on a
 * status row's time being at least invalid_at).
 */
export function journalTimestamp(db: Database): string {
  return db.query<{ now: string }, []>(`SELECT datetime('now') AS now`).get()!.now;
}

/**
 * CP-stm-104 (migration 17, `cp104_history_write_id`): each write's history rows carry `write_id`, the id of the write's
 * first row — the `history_id` sams_update returns. Rows journaled before the migration keep NULL. A database whose
 * state_history lacks the column (a fixture built from older DDL) is written as before, without the stamp.
 */
const writeIdColumn = new WeakMap<Database, boolean>();
export function historyHasWriteId(db: Database): boolean {
  let known = writeIdColumn.get(db);
  if (known === undefined) {
    known = db.query<{ name: string }, []>('PRAGMA table_info(state_history)').all().some(c => c.name === 'write_id');
    writeIdColumn.set(db, known);
  }
  return known;
}

/** Stamp one write's history rows with its write identity: the first row's id. Call inside the writer's transaction. */
export function stampWriteId(db: Database, ids: ReadonlyArray<number | bigint>): void {
  if (ids.length === 0 || !historyHasWriteId(db)) return;
  db.query<unknown, [number | bigint, string]>(
    // Ids travel as decimal text and are cast back, so an id above Number.MAX_SAFE_INTEGER stays exact.
    'UPDATE state_history SET write_id = ?1 WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?2))',
  ).run(ids[0], JSON.stringify(ids.map(id => String(id))));
}

/** Forget a database's cached column check (after migration 17 adds the column to an open connection). */
export function forgetWriteIdColumn(db: Database): void { writeIdColumn.delete(db); }

/** The existing sams_update codec: NULL is the text 'null'; numbers round-trip through String(). */
export function encodeHistoryValue(value: JournalValue): string {
  return value === null ? 'null' : String(value);
}

export interface JournalChangesInput {
  stateEntryId: StateEntryRef;
  before: JournalImage;
  after: JournalImage;
  at: string;
  reason: string | null | ((field: JournaledField) => string | null);
  actorType: string;
  actorId: string | null;
  sessionId: string | null;
  /** Fields written first, in this order; the rest follow JOURNALED_STATE_FIELDS order. */
  order?: readonly string[];
}

/** The journaled fields whose values differ between two images, in journal order. */
export function changedJournalFields(before: JournalImage, after: JournalImage, order: readonly string[] = []): JournaledField[] {
  const journaled = new Set<string>(JOURNALED_STATE_FIELDS);
  const sequence: JournaledField[] = [];
  const seen = new Set<string>();
  for (const field of [...order, ...JOURNALED_STATE_FIELDS]) {
    if (seen.has(field) || !journaled.has(field)) continue;
    seen.add(field);
    const key = field as JournaledField;
    if (before[key] !== after[key]) sequence.push(key);
  }
  return sequence;
}

function nextSequence(db: Database, stateEntryId: StateEntryRef): bigint {
  const row = db.query<{ seq: string | null }, [StateEntryRef]>(
    'SELECT CAST(MAX(sequence_number) AS TEXT) AS seq FROM state_history WHERE state_entry_id = ?',
  ).get(stateEntryId);
  return row?.seq === null || row?.seq === undefined ? 1n : BigInt(row.seq) + 1n;
}

/**
 * Insert one state_history row per journaled field whose value differs. Returns the inserted
 * history ids in sequence order; [] when nothing differs. The caller must hold BEGIN IMMEDIATE:
 * a failed insert throws, and the caller's rollback undoes the whole write.
 */
export function journalImageChanges(db: Database, input: JournalChangesInput): number[] {
  if (!db.inTransaction) {
    throw new Error('journalImageChanges requires the writer\'s open transaction');
  }
  const fields = changedJournalFields(input.before, input.after, input.order);
  if (fields.length === 0) return [];
  const first = nextSequence(db, input.stateEntryId);
  if (first + BigInt(fields.length - 1) > SQLITE_INT64_MAX) {
    throw new Error(`state_history sequence_number for state entry ${String(input.stateEntryId)} would exceed SQLite's signed 64-bit maximum`);
  }
  const insert = db.query<{ id: number }, [StateEntryRef, bigint, string, string, string, string | null, string, string | null, string | null, string]>(
    `INSERT INTO state_history (
       state_entry_id, action, sequence_number, field_changed, old_value, new_value,
       change_reason, actor_type, actor_id, session_id, created_at
     ) VALUES (?, 'WRITE', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  );
  const ids: number[] = [];
  fields.forEach((field, index) => {
    const reason = typeof input.reason === 'function' ? input.reason(field) : input.reason;
    const row = insert.get(
      input.stateEntryId, first + BigInt(index), field,
      encodeHistoryValue(input.before[field]), encodeHistoryValue(input.after[field]),
      reason, input.actorType, input.actorId, input.sessionId, input.at,
    );
    if (row) ids.push(row.id);
  });
  stampWriteId(db, ids);
  return ids;
}
