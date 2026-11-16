/**
 * CP-stm-126 T1: migration 22 (cp126_served_model_attribution). Fresh startup through the full chain, a pre-v11 upgrade
 * and a current (v21) upgrade end with identical session_agents definitions; CP-068's classifier and invariant still
 * pass; agent_task_affinity output is unchanged; slot 22 is bound to its number and name; v2 admission admits 22 by name.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getMigrationManifest, initializeProjectDatabase, runMigrations } from '../../src/core/migrations.js';
import { SESSION_AGENTS_INDEX_DDL, SESSION_AGENTS_TABLE_DDL, SESSION_AGENTS_VIEW_DDL, ensureIndexTables } from '../../src/core/schema.js';
import { SERVED_MODEL_MIGRATION_NAME, SERVED_MODEL_MIGRATION_VERSION, servedModelSchemaPresent } from '../../src/core/served-model-schema.js';
import { applyPreCp068Schema } from '../fixtures/historical-schema.js';
import { admitDatabase } from '../../src/host/v2/admission.js';
import { ENTRY_LINKS_MIGRATION_VERSION } from '../../src/core/entry-links-schema.js';

// CP-stm-128: migration 23 follows 22. A database "at 21" here loses 23's stamp with 22's (its column stays and its
// re-entry is exact), and the runner then applies 22 and 23.
const AFTER_21 = [SERVED_MODEL_MIGRATION_VERSION, ENTRY_LINKS_MIGRATION_VERSION];

const definition = (db: Database) => ({
  table: db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'").get()!.sql,
  indexes: db.query<{ name: string; sql: string | null }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='session_agents' ORDER BY name").all(),
  columns: db.query<{ name: string }, []>("SELECT name FROM pragma_table_xinfo('session_agents')").all().map(row => row.name),
});
const affinity = (db: Database) => db.query('SELECT * FROM agent_task_affinity ORDER BY agent_id, task_type').all();
const stampThrough = (db: Database, version: number) => {
  for (const m of getMigrationManifest()) if (m.version <= version) {
    db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
  }
};
function fresh(): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const result = initializeProjectDatabase(db).migrationResult;
  expect(result.success).toBe(true);
  return db;
}
function seed(db: Database): void {
  db.exec(`INSERT INTO sessions (id, started_at) VALUES ('s1','2026-07-01 00:00:00'),('s2','2026-07-02 00:00:00')`);
  const insert = db.prepare(`INSERT INTO session_agents (session_id, agent_id, agent_role, task_type, quality_rating, notes, created_at)
    VALUES (?,?,?,?,?,?,?)`);
  insert.run('s1', 'partner-opus', 'partner', 'implementation', 'excellent', 'n1', '2026-07-01 01:00:00');
  insert.run('s1', 'partner-opus', 'partner', 'implementation', 'high', null, '2026-07-01 02:00:00');
  insert.run('s2', 'associate-gpt', 'associate', 'review', 'good', 'n3', '2026-07-02 01:00:00');
  insert.run('s2', 'associate-gpt', 'associate', 'review', 'high', null, '2026-07-02 02:00:00');
}
const baseRows = (db: Database) => db.query(
  'SELECT id, session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes, created_at FROM session_agents ORDER BY id').all();

describe('CP-stm-126 T1: migration 22', () => {
  test('fresh startup runs the full chain: 22 stamped by name, four columns and the partial index added after CP-068', () => {
    const db = fresh();
    expect(db.query('SELECT name FROM schema_migrations WHERE version = 22').get()).toEqual({ name: SERVED_MODEL_MIGRATION_NAME });
    expect(servedModelSchemaPresent(db)).toBe(true);
    const { columns, indexes } = definition(db);
    expect(columns).toEqual(['id', 'session_id', 'agent_id', 'agent_role', 'task_type', 'task_description', 'quality_rating',
      'notes', 'created_at', 'assessed_session_id', 'model', 'model_basis', 'model_evidence']);
    expect(indexes.map(index => index.name)).toContain('idx_session_agents_model');
    // The base DDL and applySchema are unchanged: the nine-column contract CP-068's classifier requires.
    expect(SESSION_AGENTS_TABLE_DDL).not.toContain('model');
    db.close();
  });

  test('pre-v11 upgrade, current (v21) upgrade and fresh startup end with identical definitions; values kept', () => {
    const reference = definition(fresh());

    const old = new Database(':memory:');
    old.exec('PRAGMA foreign_keys = ON');
    applyPreCp068Schema(old);
    old.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT;`);
    stampThrough(old, 10);
    const oldResult = runMigrations(old);
    expect(oldResult.success).toBe(true);
    expect(definition(old)).toEqual(reference);

    // v21: a migrated database whose session_agents is the canonical nine-column table, stamped 1..21.
    const v21 = fresh();
    v21.exec(`DROP VIEW agent_task_affinity; DROP TABLE session_agents; ${SESSION_AGENTS_TABLE_DDL} ${SESSION_AGENTS_VIEW_DDL}
      ${SESSION_AGENTS_INDEX_DDL.join(' ')} DELETE FROM schema_migrations WHERE version IN (22, 23);`);
    seed(v21);
    const before = baseRows(v21), affinityBefore = affinity(v21);
    expect(affinityBefore.length).toBeGreaterThan(0);
    const result = runMigrations(v21);
    expect(result).toMatchObject({ success: true, applied: AFTER_21 });
    expect(definition(v21)).toEqual(reference);
    expect(baseRows(v21)).toEqual(before);
    expect(v21.query('SELECT count(*) AS n FROM session_agents WHERE assessed_session_id IS NOT NULL OR model IS NOT NULL '
      + 'OR model_basis IS NOT NULL OR model_evidence IS NOT NULL').get()).toEqual({ n: 0 });
    expect(affinity(v21)).toEqual(affinityBefore);
  });

  test('the new columns refuse a basis outside the vocabulary and non-JSON evidence', () => {
    const db = fresh(); seed(db);
    expect(() => db.exec("UPDATE session_agents SET model_basis = 'guessed' WHERE id = 1")).toThrow(/CHECK/);
    expect(() => db.exec("UPDATE session_agents SET model_evidence = 'not json' WHERE id = 1")).toThrow(/CHECK/);
    db.exec(`UPDATE session_agents SET model_basis = 'named', model = 'openai/gpt-6.1-sol', model_evidence = '{"v":1}' WHERE id = 1`);
  });
});

describe('CP-stm-126 T1: slot 22 bound to number and name (state-model:1460)', () => {
  const at21 = () => {
    const db = fresh();
    db.exec('DELETE FROM schema_migrations WHERE version IN (22, 23)');
    return db;
  };
  test('a foreign name at 22 refuses before any migration; the true name passes', () => {
    const foreign = at21();
    foreign.query("INSERT INTO schema_migrations (version, name) VALUES (22, 'cp999_other')").run();
    const refused = runMigrations(foreign);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('CP126_MIGRATION_SLOT_CONFLICT');
    const own = fresh();
    expect(runMigrations(own).success).toBe(true);
  });
  test('a later stamp without 22 refuses; 22 without its predecessor 21 refuses', () => {
    const skipped = at21();
    skipped.query("INSERT INTO schema_migrations (version, name) VALUES (24, 'cp999_later')").run();
    expect(runMigrations(skipped).error).toContain('CP126_MIGRATION_STAMP_MISSING');
    const orphan = fresh();
    orphan.exec('DELETE FROM schema_migrations WHERE version = 21');
    const result = runMigrations(orphan);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/CP108_MIGRATION_STAMP_MISSING|CP126_PREDECESSOR_MISSING_OR_FOREIGN/);
  });
  test('re-entry after the 22 stamp is removed is exact and adds nothing; a column or index in another form refuses unstamped', () => {
    const again = at21();
    const before = definition(again);
    expect(runMigrations(again)).toMatchObject({ success: true, applied: AFTER_21 });
    expect(definition(again)).toEqual(before);
    // Confusable: one of the four names present, added by something else, without the others.
    const partial = fresh();
    partial.exec(`DROP VIEW agent_task_affinity; DROP TABLE session_agents; ${SESSION_AGENTS_TABLE_DDL} ${SESSION_AGENTS_VIEW_DDL}
      ${SESSION_AGENTS_INDEX_DDL.join(' ')} DELETE FROM schema_migrations WHERE version IN (22, 23); ALTER TABLE session_agents ADD COLUMN model TEXT;`);
    const refused = runMigrations(partial);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('CP126_COLUMN_CONFLICT');
    expect(partial.query('SELECT 1 FROM schema_migrations WHERE version = 22').get()).toBeNull();
    const index = at21();
    index.exec('DROP INDEX idx_session_agents_model; CREATE INDEX idx_session_agents_model ON session_agents(model)');
    expect(runMigrations(index).error).toContain('CP126_INDEX_CONFLICT');
  });
  test('index reconstruction (B1) refuses a foreign 22 before touching anything; the true 22 does not', () => {
    const foreign = at21();
    foreign.query("INSERT INTO schema_migrations (version, name) VALUES (22, 'cp999_other')").run();
    foreign.exec("INSERT INTO project_meta(key,value) VALUES('session_embedding_cursor','42')");
    const refused = ensureIndexTables(foreign);
    expect(refused.outcome).toBe('refused');
    expect(refused.error).toContain('CP126_MIGRATION_SLOT_CONFLICT');
    expect(foreign.query("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()).toEqual({ value: '42' });
    expect(ensureIndexTables(fresh()).outcome).not.toBe('refused');
  });
});

describe('CP-stm-126 T1: a foreign 22 committed between the first check and the write lock (audit S1)', () => {
  // A v21 database whose session_agents is the canonical nine-column table, 22 not yet applied.
  const nine = () => {
    const db = fresh();
    db.exec(`DROP VIEW agent_task_affinity; DROP TABLE session_agents; ${SESSION_AGENTS_TABLE_DDL} ${SESSION_AGENTS_VIEW_DDL}
      ${SESSION_AGENTS_INDEX_DDL.join(' ')} DELETE FROM schema_migrations WHERE version IN (22, 23);`);
    return db;
  };
  const foreign22 = (db: Database) => db.query("INSERT INTO schema_migrations (version, name) VALUES (22, 'cp999_other')").run();
  /** Another writer's commit lands just before this connection's first BEGIN IMMEDIATE (after every pre-loop check). */
  const competeAtLock = (db: Database, compete: () => void) => {
    const exec = db.exec.bind(db);
    let done = false;
    (db as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
      if (!done && /BEGIN IMMEDIATE/i.test(sql)) { done = true; compete(); }
      return exec(sql);
    };
  };

  test('the runner refuses under the lock and adds nothing; without the competing stamp it applies 22', () => {
    const raced = nine();
    competeAtLock(raced, () => foreign22(raced));
    const refused = runMigrations(raced);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('CP126_MIGRATION_SLOT_CONFLICT');
    expect(refused.applied).toEqual([]);
    expect(definition(raced).columns).not.toContain('model');
    expect(raced.query('SELECT name FROM schema_migrations WHERE version = 22').get()).toEqual({ name: 'cp999_other' });

    const quiet = nine();
    competeAtLock(quiet, () => {});
    expect(runMigrations(quiet)).toMatchObject({ success: true, applied: AFTER_21 });
    expect(definition(quiet).columns).toContain('model');
  });

  test('index reconstruction refuses under its lock and leaves its targets as they were; without the stamp it rebuilds', () => {
    const gap = () => {
      const db = fresh();
      db.exec('DELETE FROM schema_migrations WHERE version IN (22, 23); DROP TABLE session_content_fts');
      db.exec("INSERT INTO project_meta(key,value) VALUES('session_embedding_cursor','42')");
      return db;
    };
    const has = (db: Database, name: string) => db.query('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== null;
    const raced = gap();
    const refused = ensureIndexTables(raced, { beforeLock: () => foreign22(raced) });
    expect(refused.outcome).toBe('refused');
    expect(refused.error).toContain('CP126_MIGRATION_SLOT_CONFLICT');
    expect(has(raced, 'session_content_fts')).toBe(false);
    expect(raced.query("SELECT value FROM project_meta WHERE key='session_embedding_cursor'").get()).toEqual({ value: '42' });

    const quiet = gap();
    expect(ensureIndexTables(quiet, { beforeLock: () => {} }).outcome).not.toBe('refused');
    expect(has(quiet, 'session_content_fts')).toBe(true);
  });
});

describe('CP-stm-126 T1: v2 newer-schema guard admits 22 by name', () => {
  test('22 under its name is admitted; 22 under another name, and 23, are refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp126-admit-'));
    try {
      const write = (file: string, rows: Array<[number, string]>) => {
        const db = new Database(join(dir, file), { create: true });
        db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)');
        for (const [version, name] of rows) db.query('INSERT INTO schema_migrations VALUES (?, ?)').run(version, name);
        db.close();
        return join(dir, file);
      };
      // CP-stm-128: the manifest through 22; 23 under a foreign name below is still refused.
      const manifest = getMigrationManifest().filter(m => m.version <= SERVED_MODEL_MIGRATION_VERSION).map(m => [m.version, m.name] as [number, string]);
      expect(manifest.at(-1)).toEqual([SERVED_MODEL_MIGRATION_VERSION, SERVED_MODEL_MIGRATION_NAME]);
      expect(() => admitDatabase(write('ok.db', manifest))).not.toThrow();
      expect(() => admitDatabase(write('foreign.db', [...manifest.slice(0, -1), [22, 'cp999_other']]))).toThrow(/newer SAMS/);
      expect(() => admitDatabase(write('newer.db', [...manifest, [23, 'cp999_later']]))).toThrow(/newer SAMS/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
