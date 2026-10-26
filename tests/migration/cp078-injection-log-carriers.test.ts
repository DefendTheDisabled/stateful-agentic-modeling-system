/**
 * CP-stm-078 §4.3 — migration 13: four nullable `injection_log` columns and two partial indexes.
 *
 * What must hold (the data objective, per /sams-calibrated-sqlite-migration):
 *   - change the schema of exactly one table, `injection_log`, by appending four nullable columns
 *     and adding two indexes; write and rewrite NO row;
 *   - every pre-existing row keeps every existing column value exactly and reads NULL in all four
 *     new columns (no backfill — a migration cannot know what carried an earlier delivery);
 *   - a fresh database and a migrated one end with identical stored DDL for the table and its
 *     indexes, because both run the same `applyInjectionLogCarrierSchema`;
 *   - slot 13 is the next free slot and is claimed once.
 */
import { describe, test, expect, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  applySchema,
  applyInjectionLogCarrierSchema,
  INJECTION_LOG_CARRIER_COLUMNS,
  INJECTION_LOG_CARRIER_INDEX_DDL,
  toStoredDdl,
} from '../../src/core/schema.js';
import {
  runMigrations,
  getMigrationManifest,
  CP063_MIGRATION_VERSION,
  CP078_MIGRATION_VERSION,
  CP078_MIGRATION_NAME,
} from '../../src/core/migrations.js';
import { seedEntries } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';

/**
 * The `injection_log` definition every SAMS database carried before CP-stm-078, in the form
 * SQLite stores it (no IF NOT EXISTS, no trailing `;`). Copied from CORE_DDL at SAMS cbf3b6a,
 * whose CREATE statement this CP leaves unchanged. The parity test below would fail if this copy
 * drifted from CORE_DDL's text, because a fresh database is CORE_DDL plus the appended columns.
 */
const PRE_CP078_INJECTION_LOG_DDL = `CREATE TABLE injection_log (
    id                INTEGER PRIMARY KEY,
    session_id        TEXT    NOT NULL,
    state_entry_id    INTEGER NOT NULL REFERENCES state_entries(id),
    content_hash      TEXT    NOT NULL,
    injected_at       TEXT    NOT NULL DEFAULT (datetime('now')),
    injection_type    TEXT    NOT NULL CHECK (injection_type IN (
                           'initial','search_result','explicit_get','refresh',
                           'activation','mode3_retrieval','critical_monitor',
                           'reintroduction')),
    message_position  INTEGER,
    still_in_context  INTEGER DEFAULT 1,
    icm_transformation TEXT   CHECK (icm_transformation IN ('distilled','compressed','pruned'))
) STRICT`;

const PRE_CP078_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS idx_injection_session_entry ON injection_log(session_id, state_entry_id);';

const OLD_COLUMNS = [
  'id', 'session_id', 'state_entry_id', 'content_hash', 'injected_at', 'injection_type',
  'message_position', 'still_in_context', 'icm_transformation',
] as const;
const NEW_COLUMNS = INJECTION_LOG_CARRIER_COLUMNS.map(([name]) => name);

const openDbs: Database[] = [];
function track(db: Database): Database {
  openDbs.push(db);
  return db;
}
afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()?.close(); } catch { /* already closed */ }
  }
});

function stampThrough(db: Database, version: number): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT;`);
  // Real stamps 1..version: CP-stm-106 refuses a lower stamp under a foreign name (state-model:1460).
  for (const m of getMigrationManifest()) {
    if (m.version <= version) db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
  }
}

/** A v12 database: the current schema with `injection_log` restored to its pre-CP-078 form. */
function makePreCp078Db(): Database {
  const db = track(new Database(':memory:'));
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);
  // Nothing depends on injection_log; dropping it drops its indexes, recreated below.
  db.exec('DROP TABLE injection_log');
  db.exec(`${PRE_CP078_INJECTION_LOG_DDL};`);
  db.exec(PRE_CP078_INDEX_DDL);
  stampThrough(db, CP078_MIGRATION_VERSION - 1);
  return db;
}

/** Varied pre-change deliveries: every column populated somewhere, NULLs where allowed. */
function seedDeliveries(db: Database): void {
  seedEntries(db, GOLDEN_ENTRIES.slice(0, 3));
  const ids = db.query<{ id: number }, []>('SELECT id FROM state_entries ORDER BY id').all().map((r) => r.id);
  const ins = db.prepare(`INSERT INTO injection_log
      (session_id, state_entry_id, content_hash, injected_at, injection_type, message_position, still_in_context, icm_transformation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  ins.run('ses_a', ids[0]!, 'h1', '2026-09-01 10:00:00', 'initial', 0, 1, null);
  ins.run('ses_a', ids[1]!, 'h2', '2026-09-01 10:00:00', 'reintroduction', 0, 0, 'compressed');
  ins.run('ses_a', ids[2]!, 'h3', '2026-09-01 10:05:00', 'mode3_retrieval', null, 1, null);
  ins.run('ses_b', ids[0]!, 'h1', '2026-09-02 11:00:00', 'critical_monitor', 3, 1, 'pruned');
  ins.run('ses_b', ids[1]!, 'h2b', '2026-09-02 11:01:00', 'refresh', null, null, null);
}

function oldColumnRows(db: Database): string {
  return JSON.stringify(
    db.query<Record<string, unknown>, []>(`SELECT ${OLD_COLUMNS.join(', ')} FROM injection_log ORDER BY id`).all(),
  );
}

function tableObjects(db: Database) {
  return db
    .query<{ type: string; name: string; sql: string | null }, []>(
      "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'injection_log' ORDER BY type, name",
    )
    .all();
}

function columnNames(db: Database): string[] {
  return db.query<{ name: string }, []>('PRAGMA table_info(injection_log)').all().map((c) => c.name);
}

describe('CP-stm-078 migration 13 — injection_log carrier columns', () => {
  test('a v12 database gains exactly the migrations from 13, appending four columns and two indexes', () => {
    const db = makePreCp078Db();
    seedDeliveries(db);
    expect(columnNames(db)).toEqual([...OLD_COLUMNS]); // the prestate is genuinely pre-change

    const result = runMigrations(db);
    expect(result.success).toBe(true);
    expect(result.applied[0]).toBe(CP078_MIGRATION_VERSION);
    expect(result.current_version).toBe(getMigrationManifest().at(-1)!.version);
    expect(
      db.query<{ name: string }, [number]>('SELECT name FROM schema_migrations WHERE version = ?').get(CP078_MIGRATION_VERSION)?.name,
    ).toBe(CP078_MIGRATION_NAME);

    const info = db.query<{ name: string; type: string; notnull: number; dflt_value: unknown }, []>(
      'PRAGMA table_info(injection_log)',
    ).all();
    expect(info.map((c) => c.name)).toEqual([...OLD_COLUMNS, ...NEW_COLUMNS]);
    for (const [name, type] of INJECTION_LOG_CARRIER_COLUMNS) {
      const col = info.find((c) => c.name === name)!;
      expect({ name, type: col.type, notnull: col.notnull, dflt: col.dflt_value }).toEqual({ name, type, notnull: 0, dflt: null });
    }

    for (const ddl of INJECTION_LOG_CARRIER_INDEX_DDL) {
      const name = /INDEX IF NOT EXISTS (\w+)/.exec(ddl)![1]!;
      expect(
        db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='index' AND name = ?").get(name)?.sql,
      ).toBe(toStoredDdl(ddl));
    }
  });

  test('no row is written or rewritten: old columns identical, new columns NULL, integrity clean', () => {
    const db = makePreCp078Db();
    seedDeliveries(db);
    const before = oldColumnRows(db);
    const countBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c;

    expect(runMigrations(db).success).toBe(true);

    expect(oldColumnRows(db)).toBe(before);
    expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM injection_log').get()!.c).toBe(countBefore);
    const nonNull = db.query<{ c: number }, []>(
      `SELECT COUNT(*) AS c FROM injection_log WHERE ${NEW_COLUMNS.map((c) => `${c} IS NOT NULL`).join(' OR ')}`,
    ).get()!.c;
    expect(nonNull).toBe(0);
    expect(db.query<{ quick_check: string }, []>('PRAGMA quick_check').all().map((r) => r.quick_check)).toEqual(['ok']);
    expect(db.query('PRAGMA foreign_key_check(injection_log)').all()).toEqual([]);

    // CONFUSABLE POSITIVE — the comparator can fail: one changed cell changes it.
    db.exec("UPDATE injection_log SET content_hash = 'changed' WHERE id = 1");
    expect(oldColumnRows(db)).not.toBe(before);
  });

  test('re-running is a no-op; the shared function is idempotent on a migrated table', () => {
    const db = makePreCp078Db();
    seedDeliveries(db);
    runMigrations(db);
    db.exec("UPDATE injection_log SET notice_key = 'start:1:a', observed_revision = 'r', carrier_saved = 1 WHERE id = 1");
    const objects = JSON.stringify(tableObjects(db));
    const rows = JSON.stringify(db.query('SELECT * FROM injection_log ORDER BY id').all());

    const second = runMigrations(db);
    expect(second.success).toBe(true);
    expect(second.applied).toEqual([]);
    applyInjectionLogCarrierSchema(db);

    expect(JSON.stringify(tableObjects(db))).toBe(objects);
    expect(JSON.stringify(db.query('SELECT * FROM injection_log ORDER BY id').all())).toBe(rows);
  });

  test('fresh and migrated databases end with identical stored DDL and column info', () => {
    const migrated = makePreCp078Db();
    seedDeliveries(migrated);
    runMigrations(migrated);

    const fresh = track(new Database(':memory:'));
    applySchema(fresh);
    const freshBefore = JSON.stringify(tableObjects(fresh));
    expect(runMigrations(fresh).success).toBe(true);
    expect(JSON.stringify(tableObjects(fresh))).toBe(freshBefore); // migration 13 changes nothing fresh

    expect(tableObjects(migrated)).toEqual(tableObjects(fresh));
    const xinfo = (db: Database) => db.query("SELECT * FROM pragma_table_xinfo('injection_log')").all();
    expect(xinfo(migrated)).toEqual(xinfo(fresh));

    // CONFUSABLE NEGATIVE — an unmigrated v12 table does differ, so equality above is not vacuous.
    const legacy = makePreCp078Db();
    expect(tableObjects(legacy)).not.toEqual(tableObjects(fresh));
  });

  test("pre-change writers' explicit column lists still insert, leaving the new columns NULL", () => {
    const db = makePreCp078Db();
    seedDeliveries(db);
    runMigrations(db);
    const entryId = db.query<{ id: number }, []>('SELECT id FROM state_entries ORDER BY id LIMIT 1').get()!.id;
    db.prepare(`INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, ?, 'activation', 1)`).run('ses_c', entryId, 'h9');
    const row = db.query<Record<string, unknown>, []>("SELECT * FROM injection_log WHERE session_id = 'ses_c'").get()!;
    for (const c of NEW_COLUMNS) expect(row[c]).toBeNull();
    // The type CHECK is unchanged.
    expect(() =>
      db.prepare(`INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type)
        VALUES ('ses_c', ?, 'h', 'not_a_type')`).run(entryId),
    ).toThrow();
  });

  test('lookups by notice key or carrier use the partial indexes', () => {
    const db = track(new Database(':memory:'));
    applySchema(db);
    const plan = (sql: string) =>
      db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');

    expect(plan("SELECT id FROM injection_log WHERE session_id = 's' AND notice_key = 'k'")).toContain('idx_injection_session_notice');
    expect(plan("SELECT id FROM injection_log WHERE session_id = 's' AND carrier_message_id = 'm'")).toContain('idx_injection_session_carrier');
    // CONFUSABLE CONTROL — an ordinary session/entry lookup keeps the original index.
    expect(plan("SELECT id FROM injection_log WHERE session_id = 's' AND state_entry_id = 1")).toContain('idx_injection_session_entry');
  });

  test('slot 13 is the next free slot and is claimed exactly once', () => {
    const versions = getMigrationManifest().map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    const mine = getMigrationManifest().filter((m) => m.version === CP078_MIGRATION_VERSION);
    expect(mine).toEqual([{ version: CP078_MIGRATION_VERSION, name: CP078_MIGRATION_NAME }]);
    expect(versions.filter((v) => v < CP078_MIGRATION_VERSION).at(-1)).toBe(CP063_MIGRATION_VERSION);
    expect(CP078_MIGRATION_VERSION).toBe(CP063_MIGRATION_VERSION + 1);
  });
});
