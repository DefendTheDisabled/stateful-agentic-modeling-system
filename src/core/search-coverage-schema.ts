/**
 * CP-stm-087: single home of the word-coverage store's DDL, identity and installation.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T17:05-05:00
 *
 * Freshness model (production design + Build decisions BD1): independent SQL marker triggers are the ONLY
 * staleness record. A row whose id is absent from search_cov_dirty has postings equal to the frozen
 * five-field tokenization of its current text, provided the three marker triggers have existed continuously
 * since that row was last maintained. Every supported installation path (migration, explicit reinstall)
 * creates the triggers and marks EVERY state_entries row dirty in the same transaction, so a non-dirty row
 * always has a maintained posting set. Trust boundary: managed-installer continuity. A hook dropped and then
 * recreated identically by anything other than this installer is NOT detected by search; the external
 * --verify-search-coverage oracle detects any resulting stale postings.
 *
 * The store is regenerable from state_entries; only search_cov_state's `intent` (administrative disable)
 * is preserved across reinstall and backup.
 */
import type { Database } from 'bun:sqlite';

export const SEARCH_COVERAGE_FORMAT = 'cp087-coverage/1';
/** search-coverage.ts bytes (sha256, pinned by test) plus the frozen field expression and key codec. */
export const SEARCH_COVERAGE_TOKENIZER =
  'textTokens@search-coverage.ts#sha256:d0e1811495c058231c7ca2ab8f7bcf218c58406ffffe60259d77cf57b13a7a37;'
  + 'fields=title,content,section,tags,triggers;drop=null;join=space;key=0x01+utf16le';

export const SEARCH_COVERAGE_TABLES = ['search_cov_state', 'search_cov_dirty', 'search_cov_term', 'search_cov_posting'] as const;

const STATE_TABLE_DDL = `CREATE TABLE IF NOT EXISTS search_cov_state (
    id           INTEGER PRIMARY KEY CHECK (id = 1),
    format       TEXT NOT NULL,
    tokenizer    TEXT NOT NULL,
    intent       TEXT NOT NULL CHECK (intent IN ('enabled', 'disabled')),
    installed_at TEXT NOT NULL,
    updated_at   TEXT NOT NULL
) STRICT`;
const DERIVED_TABLE_DDL = [
  'CREATE TABLE search_cov_dirty (entry_rowid INTEGER PRIMARY KEY) STRICT',
  'CREATE TABLE search_cov_term (term_id INTEGER PRIMARY KEY, term_key BLOB NOT NULL UNIQUE) STRICT',
  'CREATE TABLE search_cov_posting (term_id INTEGER NOT NULL, entry_rowid INTEGER NOT NULL, PRIMARY KEY (term_id, entry_rowid)) STRICT, WITHOUT ROWID',
  'CREATE INDEX search_cov_posting_entry ON search_cov_posting(entry_rowid, term_id)',
] as const;

/**
 * Marker triggers. Each body inserts with NOT EXISTS rather than a conflict clause, so no outer statement's
 * ON CONFLICT policy can turn an already-dirty row into a failed source write. The stored SQL is compared
 * byte-for-byte by the read/write guard.
 */
export const SEARCH_COVERAGE_TRIGGERS: Readonly<Record<'search_cov_mark_insert' | 'search_cov_mark_delete' | 'search_cov_mark_update', string>> = Object.freeze({
  search_cov_mark_insert: `CREATE TRIGGER search_cov_mark_insert AFTER INSERT ON state_entries BEGIN
  INSERT INTO search_cov_dirty(entry_rowid) SELECT NEW.id WHERE NOT EXISTS (SELECT 1 FROM search_cov_dirty WHERE entry_rowid = NEW.id);
END`,
  search_cov_mark_delete: `CREATE TRIGGER search_cov_mark_delete AFTER DELETE ON state_entries BEGIN
  INSERT INTO search_cov_dirty(entry_rowid) SELECT OLD.id WHERE NOT EXISTS (SELECT 1 FROM search_cov_dirty WHERE entry_rowid = OLD.id);
END`,
  search_cov_mark_update: `CREATE TRIGGER search_cov_mark_update AFTER UPDATE OF id, title, content, section, tags, triggers ON state_entries
WHEN OLD.id IS NOT NEW.id OR OLD.title IS NOT NEW.title OR OLD.content IS NOT NEW.content
  OR OLD.section IS NOT NEW.section OR OLD.tags IS NOT NEW.tags OR OLD.triggers IS NOT NEW.triggers
BEGIN
  INSERT INTO search_cov_dirty(entry_rowid) SELECT OLD.id WHERE NOT EXISTS (SELECT 1 FROM search_cov_dirty WHERE entry_rowid = OLD.id);
  INSERT INTO search_cov_dirty(entry_rowid) SELECT NEW.id WHERE NOT EXISTS (SELECT 1 FROM search_cov_dirty WHERE entry_rowid = NEW.id);
END`,
});
const TRIGGER_NAMES = Object.keys(SEARCH_COVERAGE_TRIGGERS) as (keyof typeof SEARCH_COVERAGE_TRIGGERS)[];

/** 0x01 + exact UTF-16LE code units. Injective over JS strings, including lone surrogates. */
export function coverageTermKey(value: string): Uint8Array {
  const key = new Uint8Array(1 + 2 * value.length);
  key[0] = 1;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    key[1 + 2 * i] = unit & 0xff;
    key[2 + 2 * i] = unit >>> 8;
  }
  return key;
}
/** Inverse of coverageTermKey (no TextDecoder: it would replace lone surrogates). */
export function coverageTermValue(key: Uint8Array): string {
  if (key.length % 2 !== 1 || key[0] !== 1) throw new Error('CP087: malformed coverage term key');
  let out = '';
  for (let i = 1; i < key.length; i += 2) out += String.fromCharCode(key[i] | (key[i + 1] << 8));
  return out;
}

export type CoverageStoreCondition =
  /** Compatible, enabled and hooked: memberships of non-dirty rows may be read. */
  | { state: 'usable'; pending: number }
  | { state: 'disabled' }
  /** No coverage store at all (never installed in this database). */
  | { state: 'absent' }
  /** Partly present, hooks missing/altered, or another format/tokenizer: needs explicit reinstall. */
  | { state: 'needs_build'; reason: string }
  | { state: 'unknown'; reason: string };

/**
 * The read/write guard. Caller supplies the snapshot (search read savepoint or writer transaction).
 * Performs no write of any kind. `countPending` adds one COUNT over the dirty table.
 */
export function coverageStoreCondition(db: Database, countPending = false): CoverageStoreCondition {
  try {
    const objects = db.query<{ type: string; name: string; sql: string | null }, []>(
      `SELECT type, name, sql FROM sqlite_master WHERE name IN ('search_cov_state', 'search_cov_dirty', 'search_cov_term',
        'search_cov_posting', 'search_cov_mark_insert', 'search_cov_mark_delete', 'search_cov_mark_update')`,
    ).all();
    if (objects.length === 0) return { state: 'absent' };
    const byName = new Map(objects.map(o => [o.name, o]));
    for (const table of SEARCH_COVERAGE_TABLES) {
      if (byName.get(table)?.type !== 'table') return { state: 'needs_build', reason: `table ${table} missing` };
    }
    for (const name of TRIGGER_NAMES) {
      const hook = byName.get(name);
      if (hook?.type !== 'trigger') return { state: 'needs_build', reason: `hook ${name} missing` };
      if (hook.sql !== SEARCH_COVERAGE_TRIGGERS[name]) return { state: 'needs_build', reason: `hook ${name} differs` };
    }
    const row = db.query<{ format: string; tokenizer: string; intent: string }, []>(
      'SELECT format, tokenizer, intent FROM search_cov_state WHERE id = 1',
    ).get();
    if (!row) return { state: 'needs_build', reason: 'state row missing' };
    if (row.format !== SEARCH_COVERAGE_FORMAT || row.tokenizer !== SEARCH_COVERAGE_TOKENIZER) {
      return { state: 'needs_build', reason: 'incompatible format or tokenizer' };
    }
    if (row.intent === 'disabled') return { state: 'disabled' };
    if (row.intent !== 'enabled') return { state: 'needs_build', reason: `unknown intent ${String(row.intent)}` };
    const pending = countPending ? db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_cov_dirty').get()!.n : -1;
    return { state: 'usable', pending };
  } catch (error) {
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Install or reinstall (caller owns the write transaction). Removes hooks BEFORE the derived tables they
 * reference, recreates both, preserves an existing administrative `intent`, and marks every physical
 * state_entries row dirty. Integer work only: no tokenization, so it is permitted on the migration path.
 * Returns the number of rows marked.
 */
export function installSearchCoverage(db: Database, now: string = new Date().toISOString()): number {
  for (const name of TRIGGER_NAMES) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec('DROP TABLE IF EXISTS search_cov_posting');
  db.exec('DROP TABLE IF EXISTS search_cov_term');
  db.exec('DROP TABLE IF EXISTS search_cov_dirty');
  db.exec(STATE_TABLE_DDL);
  for (const ddl of DERIVED_TABLE_DDL) db.exec(ddl);
  db.query(`INSERT INTO search_cov_state (id, format, tokenizer, intent, installed_at, updated_at)
    VALUES (1, ?1, ?2, 'enabled', ?3, ?3)
    ON CONFLICT(id) DO UPDATE SET format = excluded.format, tokenizer = excluded.tokenizer,
      installed_at = excluded.installed_at, updated_at = excluded.updated_at`).run(SEARCH_COVERAGE_FORMAT, SEARCH_COVERAGE_TOKENIZER, now);
  for (const name of TRIGGER_NAMES) db.exec(SEARCH_COVERAGE_TRIGGERS[name]);
  return db.query('INSERT INTO search_cov_dirty (entry_rowid) SELECT id FROM state_entries').run().changes;
}

/** Rollback cleanup (explicit CLI only): hooks first, then derived tables; search_cov_state and its intent stay. */
export function uninstallSearchCoverage(db: Database): void {
  for (const name of TRIGGER_NAMES) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec('DROP TABLE IF EXISTS search_cov_posting');
  db.exec('DROP TABLE IF EXISTS search_cov_term');
  db.exec('DROP TABLE IF EXISTS search_cov_dirty');
}

/** Administrative intent only; never touches postings or markers. Returns false when no state row exists. */
export function setSearchCoverageIntent(db: Database, intent: 'enabled' | 'disabled', now: string = new Date().toISOString()): boolean {
  return db.query("UPDATE search_cov_state SET intent = ?, updated_at = ? WHERE id = 1").run(intent, now).changes === 1;
}

/**
 * Backup-copy transition (BD6; caller owns the copy's transaction). Three populations:
 *  - complete compatible layout (usable or administratively disabled): clear postings, then terms, then markers,
 *    and mark every physical row pending; tables, hooks and intent stay. A restored copy is exact (all pending)
 *    and recovers by the data-only external build.
 *  - no coverage store: left absent.
 *  - partial or incompatible layout: left unchanged and reported; the read guard keeps it unused.
 */
export function resetSearchCoverageForCopy(db: Database): 'reset' | 'absent' | { unchanged: string } {
  const condition = coverageStoreCondition(db);
  if (condition.state === 'absent') return 'absent';
  if (condition.state === 'needs_build' || condition.state === 'unknown') return { unchanged: condition.reason };
  db.exec('DELETE FROM search_cov_posting');
  db.exec('DELETE FROM search_cov_term');
  db.exec('DELETE FROM search_cov_dirty');
  db.exec('INSERT INTO search_cov_dirty (entry_rowid) SELECT id FROM state_entries');
  return 'reset';
}
