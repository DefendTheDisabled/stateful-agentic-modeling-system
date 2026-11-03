/**
 * Interface Contract Tests — Schema creation and verification.
 * Exercises behavioral contracts: schema creation, FTS5 searchability, vec0 extension.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  applySchema, applyVecSchema, resetVec0Tables, verifySchema,
  SESSION_AGENTS_TABLE_DDL, SESSION_AGENTS_VIEW_DDL, SESSION_AGENTS_INDEX_DDL,
  SESSION_AGENTS_ROLE_CONSTRAINT_NAME, SESSION_AGENTS_ROLE_VALUES, toStoredDdl,
} from '../../src/core/schema.js';
import { runMigrations, getMigrationManifest } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { ENTRY_TYPES, isActiveEntryType } from '../../src/types.js';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';

/**
 * A pre-vN fixture carries the real stamps 1..N. CP-stm-106 binds every lower stamp to its number
 * AND name before any migration runs (state-model:1460; `vectorProvenanceSlotConflict`), so the old
 * placeholder names ('test-stamp', 'pre-v9', ...) are now foreign stamps and correctly refused.
 */
function stampMigrations(db: Database, throughVersion: number): void {
  for (const m of getMigrationManifest()) {
    if (m.version <= throughVersion) db.query('INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
  }
}

function stateEntryColumns(db: Database): string[] {
  return db.query<{ name: string }, []>(
    "SELECT name FROM pragma_table_info('state_entries')",
  ).all().map(c => c.name);
}

function convertFreshStateEntriesToOldAttributionSchema(db: Database): void {
  db.exec('DROP INDEX IF EXISTS idx_entries_executor_session');
  db.exec('DROP INDEX IF EXISTS idx_entries_director_session');
  db.exec('ALTER TABLE state_entries RENAME COLUMN executor_session_id TO source_session_id');
  db.exec('ALTER TABLE state_entries RENAME COLUMN director_session_id TO authoring_session_id');
}

describe('Schema Creation', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
  });

  afterAll(() => {
    cleanupDb(db);
  });

  test('all core tables are created', () => {
    const status = verifySchema(db);
    expect(status.tables_missing.length).toBe(0);
    expect(status.tables_present).toContain('state_entries');
    expect(status.tables_present).toContain('project_meta');
    expect(status.tables_present).toContain('sessions');
    expect(status.tables_present).toContain('injection_log');
    expect(status.tables_present).toContain('write_audit_log');
    expect(status.tables_present).toContain('state_history');
    expect(status.tables_present).toContain('state_lineage');
    expect(status.tables_present).toContain('state_nodes');
    expect(status.tables_present).toContain('state_edges');
    expect(status.tables_present).toContain('coactivation_pairs');
    expect(status.tables_present).toContain('transition_counts');
    expect(status.tables_present).toContain('session_agents');
    expect(status.tables_present).toContain('delegation_events');
    expect(status.tables_present).toContain('retrieval_feedback');
    expect(status.tables_present).toContain('validation_findings');
    expect(status.tables_present).toContain('project_files');
    expect(status.tables_present).toContain('schema_migrations');
    expect(status.tables_present).toContain('tool_write_log');
    // CP-050: effective_config_snapshot registered in EXPECTED_TABLES (Opus F4).
    expect(status.tables_present).toContain('effective_config_snapshot');
  });

  test('CP-050: effective_config_snapshot has the expected KV shape', () => {
    const cols = db.query<{ name: string }, []>(
      "SELECT name FROM pragma_table_info('effective_config_snapshot')",
    ).all().map(c => c.name).sort();
    expect(cols).toEqual(['key', 'regenerated_at', 'value']);
  });

  test('CP-050: migration v8 creates effective_config_snapshot on a pre-v8 DB (idempotent/additive)', () => {
    const m = new Database(':memory:');
    applySchema(m); // fresh DB: CORE_DDL already includes the table
    // Simulate a pre-CP-050 (v7) DB: drop the table and mark migrations through v7.
    m.exec('DROP TABLE IF EXISTS effective_config_snapshot');
    stampMigrations(m, 7);
    const before = m.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='effective_config_snapshot'",
    ).get();
    expect(before).toBeNull();

    const result = runMigrations(m);
    expect(result.success).toBe(true);
    expect(result.current_version).toBeGreaterThanOrEqual(8);

    const after = m.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='effective_config_snapshot'",
    ).get();
    expect(after).not.toBeNull();

    // Re-running migrations is a no-op (idempotent CREATE IF NOT EXISTS).
    const again = runMigrations(m);
    expect(again.success).toBe(true);
    expect(again.applied).not.toContain(8);
    m.close();
  });

  test('CP-053: migration v10 renames old attribution columns and removes old names', () => {
    const m = new Database(':memory:');
    applySchema(m);
    convertFreshStateEntriesToOldAttributionSchema(m);
    stampMigrations(m, 9);

    const result = runMigrations(m);
    expect(result.success).toBe(true);
    expect(result.current_version).toBeGreaterThanOrEqual(10);

    const cols = stateEntryColumns(m);
    expect(cols).toContain('executor_session_id');
    expect(cols).toContain('director_session_id');
    expect(cols).not.toContain('source_session_id');
    expect(cols).not.toContain('authoring_session_id');
    m.close();
  });

  test('CP-053: stamped v10 database with old attribution columns fails invariant check', () => {
    const m = new Database(':memory:');
    applySchema(m);
    convertFreshStateEntriesToOldAttributionSchema(m);
    stampMigrations(m, 10);

    const result = runMigrations(m);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Post-v10 state_entries schema invariant failed');
    expect(result.error).toContain('executor_session_id');
    expect(result.error).toContain('source_session_id');
    m.close();
  });

  test('CP-053: mixed v10 database with both old and new attribution columns fails invariant check', () => {
    const m = new Database(':memory:');
    applySchema(m);
    m.exec('ALTER TABLE state_entries ADD COLUMN source_session_id TEXT');
    m.exec('ALTER TABLE state_entries ADD COLUMN authoring_session_id TEXT');
    stampMigrations(m, 10);

    const result = runMigrations(m);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Post-v10 state_entries schema invariant failed');
    expect(result.error).toContain('source_session_id');
    expect(result.error).toContain('authoring_session_id');
    m.close();
  });

  test('FTS5 virtual tables are created', () => {
    const status = verifySchema(db);
    expect(status.fts_tables_present).toContain('state_entries_fts');
    expect(status.fts_tables_present).toContain('project_files_fts');
    expect(status.fts_tables_present).toContain('state_entries_fts_vocab');
  });

  test('views are created', () => {
    const status = verifySchema(db);
    expect(status.views_present).toContain('agent_task_affinity');
    expect(status.views_present).toContain('retrieval_feedback_api');
    expect(status.views_present).toContain('validation_findings_api');
  });

  test('triggers are created', () => {
    const status = verifySchema(db);
    expect(status.triggers_present).toContain('state_entries_fts_insert');
    expect(status.triggers_present).toContain('state_entries_fts_delete');
    expect(status.triggers_present).toContain('state_entries_fts_update');
    expect(status.triggers_present).toContain('project_files_fts_update');
    expect(status.triggers_present).toContain('state_entries_update_modified');
    expect(status.triggers_present).toContain('state_entries_archive_on_supersede');
    expect(status.triggers_present).toContain('trg_validation_confidence_reduce');
  });

  test('project_files FTS update trigger only fires on content fields', () => {
    const row = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'project_files_fts_update'"
    ).get();

    expect(row).toBeDefined();
    expect(row!.sql).toContain('AFTER UPDATE OF chunk_content, section_heading ON project_files');
  });

  test('reapplying schema replaces legacy project_files FTS update trigger', () => {
    db.exec('DROP TRIGGER IF EXISTS project_files_fts_update');
    db.exec(`
      CREATE TRIGGER project_files_fts_update AFTER UPDATE ON project_files BEGIN
        INSERT INTO project_files_fts(project_files_fts, rowid, chunk_content, section_heading)
        VALUES ('delete', old.id, old.chunk_content, old.section_heading);
        INSERT INTO project_files_fts(rowid, chunk_content, section_heading)
        VALUES (new.id, new.chunk_content, new.section_heading);
      END;
    `);

    applySchema(db);

    const row = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'project_files_fts_update'"
    ).get();

    expect(row).toBeDefined();
    expect(row!.sql).toContain('AFTER UPDATE OF chunk_content, section_heading ON project_files');
  });

  test('indexes are created', () => {
    const status = verifySchema(db);
    expect(status.indexes_present.length).toBeGreaterThan(20);
    expect(status.indexes_present).toContain('idx_entries_current_type');
    expect(status.indexes_present).toContain('idx_entries_content_hash');
    expect(status.indexes_present).toContain('idx_entries_subject');
  });
});

describe('state_entries CHECK constraints', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
  });

  afterAll(() => {
    cleanupDb(db);
  });

  test('rejects invalid entry type', () => {
    expect(() => {
      db.exec(`
        INSERT INTO state_entries (entry_id, type, content, actor_type)
        VALUES ('test:1', 'invalid_type', 'content', 'agent')
      `);
    }).toThrow();
  });

  test('physical DDL accepts 8 active types plus 1 retained compatibility value', () => {
    expect(ENTRY_TYPES).toHaveLength(8);
    for (let i = 0; i < ENTRY_TYPES.length; i++) {
      db.query(
        `INSERT INTO state_entries (entry_id, type, content, actor_type)
         VALUES (?, ?, 'test content', 'agent')`,
      ).run(`type-test:${i}`, ENTRY_TYPES[i]);
    }
    expect(isActiveEntryType('context_consolidated')).toBe(false);
    expect(() => db.exec(`
      INSERT INTO state_entries (entry_id, type, content, actor_type)
      VALUES ('type-test:physical-compatibility', 'context_consolidated', 'test content', 'agent')
    `)).not.toThrow();

    const count = db.query<{ cnt: number }, []>(
      "SELECT COUNT(*) as cnt FROM state_entries"
    ).get();
    expect(count!.cnt).toBe(9);

    const ddl = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'state_entries'",
    ).get()!.sql;
    expect(ddl).toContain("'context_consolidated'");
  });

  test('rejects invalid actor_type', () => {
    expect(() => {
      db.exec(`
        INSERT INTO state_entries (entry_id, type, content, actor_type)
        VALUES ('test:bad-actor', 'decision', 'content', 'principal')
      `);
    }).toThrow(); // 'principal' is ACF role, not actor_type enum
  });

  test('rejects invalid epistemic_status', () => {
    expect(() => {
      db.exec(`
        INSERT INTO state_entries (entry_id, type, content, actor_type, epistemic_status)
        VALUES ('test:bad-status', 'decision', 'content', 'agent', 'uncertain')
      `);
    }).toThrow();
  });

  test('injection_log accepts all 8 injection_type values', () => {
    // First we need a valid state_entry
    db.exec(`
      INSERT INTO state_entries (entry_id, type, content, actor_type)
      VALUES ('inj-test:1', 'observation', 'test', 'agent')
    `);
    const entryId = db.query<{ id: number }, []>(
      "SELECT id FROM state_entries WHERE entry_id = 'inj-test:1'"
    ).get()!.id;

    const types = [
      'initial', 'search_result', 'explicit_get', 'refresh',
      'activation', 'mode3_retrieval', 'critical_monitor', 'reintroduction',
    ];

    for (const injType of types) {
      db.exec(`
        INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type)
        VALUES ('ses_test', ${entryId}, 'hash123', '${injType}')
      `);
    }

    const count = db.query<{ cnt: number }, []>(
      "SELECT COUNT(*) as cnt FROM injection_log"
    ).get();
    expect(count!.cnt).toBe(8);
  });

  test('retains the physical icm_transformation compatibility column', () => {
    const columns = db.query<{ name: string }, []>(
      "SELECT name FROM pragma_table_info('injection_log')"
    ).all().map(column => column.name);
    expect(columns).toContain('icm_transformation');
  });

  test('delegation_events.output_mode defaults to unknown', () => {
    db.exec(`
      INSERT INTO sessions (id, started_at) VALUES ('ses_del_test', datetime('now'))
    `);
    db.exec(`
      INSERT INTO delegation_events (delegation_id, session_id, caller_agent_id, outcome_status)
      VALUES ('del_001', 'ses_del_test', 'Principal-Opus', 'completed')
    `);

    const row = db.query<{ output_mode: string }, []>(
      "SELECT output_mode FROM delegation_events WHERE delegation_id = 'del_001'"
    ).get();
    expect(row!.output_mode).toBe('unknown');
  });
});

describe('resetVec0Tables active type boundary', () => {
  test('resets active state-entry statuses without mutating retired physical residue', () => {
    const testDb = createTestDb();
    const localDb = testDb.db;
    try {
      if (!testDb.vecAvailable) return;
      localDb.exec(`
        INSERT INTO state_entries (entry_id, type, title, content, actor_type, embedding_status)
        VALUES
          ('vec-reset-active', 'observation', 'Active', 'active vector reset content', 'agent', 'complete'),
          ('vec-reset-retired', 'context_consolidated', 'Retired', 'retired vector reset content', 'agent', 'complete')
      `);

      resetVec0Tables(localDb);
      const rows = localDb.query<{ entry_id: string; embedding_status: string }, []>(`
        SELECT entry_id, embedding_status FROM state_entries
        WHERE entry_id LIKE 'vec-reset-%' ORDER BY entry_id
      `).all();
      expect(rows).toEqual([
        { entry_id: 'vec-reset-active', embedding_status: 'pending' },
        { entry_id: 'vec-reset-retired', embedding_status: 'complete' },
      ]);
    } finally {
      cleanupDb(localDb);
    }
  });
});

describe('FTS5 Searchability', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedEntries(db, GOLDEN_ENTRIES);
  });

  afterAll(() => {
    cleanupDb(db);
  });

  test('FTS5 search returns results for keyword match', () => {
    const results = db.query<{ entry_id: string }, [string]>(
      `SELECT se.entry_id FROM state_entries_fts fts
       JOIN state_entries se ON fts.rowid = se.id
       WHERE state_entries_fts MATCH ?
       ORDER BY bm25(state_entries_fts, 5.0, 1.0, 2.0, 3.0, 4.0)
       LIMIT 5`,
    ).all('depositions');

    expect(results.length).toBeGreaterThan(0);
    // Entries 3, 6, 8, 11 all mention depositions
    const entryIds = results.map(r => r.entry_id);
    expect(entryIds).toContain('test-entry-003');
    expect(entryIds).toContain('test-entry-006');
  });

  test('FTS5 vocab table provides document frequency', () => {
    // Porter stemming: "discovery" → "discoveri"
    // Check that vocab table has data for the stemmed term in tags column
    const vocabRow = db.query<{ doc: number }, [string, string]>(
      "SELECT doc FROM state_entries_fts_vocab WHERE term = ? AND col = ?"
    ).get('discoveri', 'tags');

    // Multiple entries have "discovery" in tags — porter-stemmed to "discoveri"
    expect(vocabRow).toBeDefined();
    expect(vocabRow!.doc).toBeGreaterThan(0);
  });

  test('FTS5 triggers keep index in sync after INSERT', () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, content, actor_type, title, tags)
      VALUES ('fts-sync-test:1', 'observation', 'unique_test_token_xyz', 'agent', 'FTS sync test', '["fts-test"]')
    `);

    const result = db.query<{ cnt: number }, [string]>(
      `SELECT COUNT(*) as cnt FROM state_entries_fts WHERE state_entries_fts MATCH ?`
    ).get('unique_test_token_xyz');

    expect(result!.cnt).toBe(1);
  });
});

describe('Trigger Behavior', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
  });

  afterAll(() => {
    cleanupDb(db);
  });

  test('modified_at auto-updates on UPDATE when not explicitly changed', () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, content, actor_type, modified_at)
      VALUES ('trigger-test:1', 'decision', 'original', 'agent', '2026-01-01T00:00:00')
    `);

    const before = db.query<{ modified_at: string }, []>(
      "SELECT modified_at FROM state_entries WHERE entry_id = 'trigger-test:1'"
    ).get()!.modified_at;

    db.exec(`
      UPDATE state_entries SET content = 'updated' WHERE entry_id = 'trigger-test:1'
    `);

    const after = db.query<{ modified_at: string }, []>(
      "SELECT modified_at FROM state_entries WHERE entry_id = 'trigger-test:1'"
    ).get()!.modified_at;

    expect(after).not.toBe(before);
  });

  test('auto-demotes to ARCHIVE on supersession (invalid_at set)', () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, content, actor_type, injection_priority)
      VALUES ('archive-test:1', 'decision', 'content', 'agent', 'SEARCH_AVAILABLE')
    `);

    db.exec(`
      UPDATE state_entries SET invalid_at = datetime('now')
      WHERE entry_id = 'archive-test:1'
    `);

    const row = db.query<{ injection_priority: string }, []>(
      "SELECT injection_priority FROM state_entries WHERE entry_id = 'archive-test:1'"
    ).get();
    expect(row!.injection_priority).toBe('ARCHIVE');
  });

  test('validation trigger halves confidence on critical finding', () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, content, actor_type, confidence)
      VALUES ('val-test:1', 'observation', 'content', 'agent', 0.80)
    `);
    const entryId = db.query<{ id: number }, []>(
      "SELECT id FROM state_entries WHERE entry_id = 'val-test:1'"
    ).get()!.id;

    db.exec(`
      INSERT INTO validation_findings (finding_id, state_entry_id, finding_type, severity, disposition, detected_by_agent)
      VALUES ('VF-TEST-001', ${entryId}, 'factual_error', 'critical', 'open', 'test-agent')
    `);

    const row = db.query<{ confidence: number; confidence_source: string }, []>(
      "SELECT confidence, confidence_source FROM state_entries WHERE entry_id = 'val-test:1'"
    ).get();
    expect(row!.confidence).toBeCloseTo(0.40, 2);
    expect(row!.confidence_source).toBe('bayesian');
  });
});

describe('Vec0 Extension (graceful degradation)', () => {
  test('vec0 availability is detected without crashing', () => {
    const db = new Database(':memory:');
    const result = loadExtensions(db);
    // Either true or false — should not throw
    expect(typeof result.vecLoaded).toBe('boolean');
    db.close();
  });

  test('vec0 accepts 768-dim float arrays when available', () => {
    const db = new Database(':memory:');
    const result = loadExtensions(db);

    if (result.vecLoaded) {
      applyVecSchema(db);

      // Insert a 768-dim vector
      const vec = new Float32Array(768);
      for (let i = 0; i < 768; i++) vec[i] = Math.random();

      db.query(
        'INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)'
      ).run(1, vec);

      const count = db.query<{ cnt: number }, []>(
        'SELECT COUNT(*) as cnt FROM vec_state_entries'
      ).get();
      expect(count!.cnt).toBe(1);
    }

    db.close();
  });
});

describe('Golden Dataset Seeding', () => {
  let db: Database;

  beforeAll(() => {
    const result = createTestDb();
    db = result.db;
    seedProjectMeta(db);
    seedEntries(db, GOLDEN_ENTRIES);
  });

  afterAll(() => {
    cleanupDb(db);
  });

  test('all 13 golden entries are inserted', () => {
    const count = db.query<{ cnt: number }, []>(
      'SELECT COUNT(*) as cnt FROM state_entries'
    ).get();
    expect(count!.cnt).toBe(13);
  });

  test('entry types are correct', () => {
    const types = db.query<{ type: string; cnt: number }, []>(
      'SELECT type, COUNT(*) as cnt FROM state_entries GROUP BY type ORDER BY type'
    ).all();

    const typeMap = Object.fromEntries(types.map(t => [t.type, t.cnt]));
    expect(typeMap['decision']).toBe(2);
    expect(typeMap['constraint']).toBe(3);
    expect(typeMap['observation']).toBe(3);
    expect(typeMap['working_model']).toBe(2);
    expect(typeMap['project_state']).toBe(1);
    expect(typeMap['agent_state']).toBe(1);
    expect(typeMap['todo']).toBe(1);
  });

  test('foundational flags are correct', () => {
    const foundational = db.query<{ entry_id: string }, []>(
      'SELECT entry_id FROM state_entries WHERE foundational = 1 ORDER BY entry_id'
    ).all();
    const ids = foundational.map(r => r.entry_id);
    expect(ids).toContain('test-entry-002'); // constraint, auto-foundational
    expect(ids).toContain('test-entry-004'); // working_model, agent-flagged
    expect(ids).toContain('test-entry-010'); // constraint, auto-foundational
    expect(ids.length).toBe(3);
  });

  test('project_meta keys are populated', () => {
    const meta = db.query<{ key: string; value: string }, []>(
      'SELECT key, value FROM project_meta ORDER BY key'
    ).all();
    const metaMap = Object.fromEntries(meta.map(m => [m.key, m.value]));
    expect(metaMap['project_id']).toBe('test-project');
    expect(metaMap['session_counter']).toBe('25');
    expect(metaMap['embedding_dimensions']).toBe('768');
  });
});

describe('CP-052/CP-053: FTS trigger column-scoping (v9) + executor/director rename (v10)', () => {
  test('CP-052 v9: state_entries_fts_update is column-scoped after migrations', () => {
    const m = new Database(':memory:');
    applySchema(m);
    runMigrations(m);
    const sql = m.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='state_entries_fts_update'",
    ).get()?.sql ?? '';
    expect(sql).toContain('AFTER UPDATE OF');
    expect(sql).toContain('title, content, section, tags, triggers');
    m.close();
  });

  test('CP-052 v9: migration column-scopes a pre-existing unqualified FTS trigger', () => {
    const m = new Database(':memory:');
    applySchema(m);
    // Simulate the pre-v9 unqualified trigger on a DB stamped through v8.
    m.exec('DROP TRIGGER IF EXISTS state_entries_fts_update');
    m.exec(`CREATE TRIGGER state_entries_fts_update AFTER UPDATE ON state_entries BEGIN
              INSERT INTO state_entries_fts(state_entries_fts, rowid, title, content, section, tags, triggers)
              VALUES ('delete', old.id, old.title, old.content, old.section, old.tags, old.triggers);
              INSERT INTO state_entries_fts(rowid, title, content, section, tags, triggers)
              VALUES (new.id, new.title, new.content, new.section, new.tags, new.triggers);
            END`);
    stampMigrations(m, 8);
    const before = m.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='state_entries_fts_update'",
    ).get()?.sql ?? '';
    expect(before).toContain('AFTER UPDATE ON state_entries'); // unqualified

    const r = runMigrations(m);
    expect(r.success).toBe(true);

    const after = m.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='state_entries_fts_update'",
    ).get()?.sql ?? '';
    expect(after).toContain('AFTER UPDATE OF title, content, section, tags, triggers');
    m.close();
  });

  test('CP-052 v9: a non-FTS-column UPDATE does not fire the FTS trigger (no crash, no churn)', () => {
    const m = new Database(':memory:');
    applySchema(m);
    runMigrations(m);
    m.exec(
      `INSERT INTO state_entries (entry_id, type, content, actor_type, executor_session_id)
       VALUES ('e-fts', 'decision', 'alpha findings', 'agent', 'ses_x')`,
    );
    // Provenance-only (non-FTS) update must NOT fire the column-scoped FTS trigger → no SQLITE_CORRUPT_VTAB.
    expect(() => {
      m.exec(`UPDATE state_entries SET director_session_id='ses_dir' WHERE entry_id='e-fts'`);
    }).not.toThrow();
    const hits = m.query<{ c: number }, []>(
      "SELECT count(*) AS c FROM state_entries_fts WHERE state_entries_fts MATCH 'alpha'",
    ).get()!.c;
    expect(hits).toBe(1); // content still indexed, unchanged
    m.close();
  });

  test('CP-053 v10: renames columns + indexes on an existing DB, preserving data', () => {
    const m = new Database(':memory:');
    applySchema(m);
    // Simulate a pre-v10 DB: roll columns/indexes back to the old names, stamp through v9.
    m.exec('DROP INDEX IF EXISTS idx_entries_executor_session');
    m.exec('DROP INDEX IF EXISTS idx_entries_director_session');
    m.exec('ALTER TABLE state_entries RENAME COLUMN executor_session_id TO source_session_id');
    m.exec('ALTER TABLE state_entries RENAME COLUMN director_session_id TO authoring_session_id');
    m.exec('CREATE INDEX idx_entries_source_session ON state_entries(source_session_id) WHERE source_session_id IS NOT NULL');
    m.exec('CREATE INDEX idx_entries_authoring_session ON state_entries(authoring_session_id) WHERE authoring_session_id IS NOT NULL');
    stampMigrations(m, 9);
    m.exec(
      `INSERT INTO state_entries (entry_id, type, content, actor_type, source_session_id, authoring_session_id)
       VALUES ('e-ren', 'decision', 'x', 'agent', 'ses_exec', 'ses_dir')`,
    );

    const r = runMigrations(m);
    expect(r.success).toBe(true);
    expect(r.current_version).toBeGreaterThanOrEqual(10);

    const cols = new Set(
      m.query<{ name: string }, []>("SELECT name FROM pragma_table_info('state_entries')").all().map(c => c.name),
    );
    expect(cols.has('executor_session_id')).toBe(true);
    expect(cols.has('director_session_id')).toBe(true);
    expect(cols.has('source_session_id')).toBe(false);
    expect(cols.has('authoring_session_id')).toBe(false);

    const row = m.query<{ executor_session_id: string | null; director_session_id: string | null }, []>(
      "SELECT executor_session_id, director_session_id FROM state_entries WHERE entry_id='e-ren'",
    ).get();
    expect(row?.executor_session_id).toBe('ses_exec'); // data preserved through rename
    expect(row?.director_session_id).toBe('ses_dir');

    const idx = m.query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type='index' AND name IN
       ('idx_entries_executor_session','idx_entries_director_session','idx_entries_source_session','idx_entries_authoring_session')`,
    ).all().map(i => i.name).sort();
    expect(idx).toEqual(['idx_entries_director_session', 'idx_entries_executor_session']);
    m.close();
  });

  test('CP-053 v10: guarded migration is a clean no-op on a fresh DB; state_lineage left untouched (DD-9)', () => {
    const m = new Database(':memory:');
    applySchema(m); // CORE_DDL already has the executor/director columns
    const r = runMigrations(m); // v10 guard must skip the RENAME (old columns absent) without error
    expect(r.success).toBe(true);
    expect(r.current_version).toBeGreaterThanOrEqual(10);
    const cols = new Set(
      m.query<{ name: string }, []>("SELECT name FROM pragma_table_info('state_entries')").all().map(c => c.name),
    );
    expect(cols.has('executor_session_id')).toBe(true);
    expect(cols.has('director_session_id')).toBe(true);
    // CP-053 DD-9: state_lineage.source_session_id is deliberately NOT renamed.
    const lineageCols = new Set(
      m.query<{ name: string }, []>("SELECT name FROM pragma_table_info('state_lineage')").all().map(c => c.name),
    );
    expect(lineageCols.has('source_session_id')).toBe(true);
    m.close();
  });
});

describe('CP-068 C-01 — canonical session_agents DDL constants', () => {
  let db: Database;

  beforeAll(() => { db = new Database(':memory:'); applySchema(db); });
  afterAll(() => { db.close(); });

  test('every object a fresh schema creates is exactly the shared constant', () => {
    // This is the single-source claim (DD-04): if these ever diverge, a fresh database and
    // a migrated database can drift, because the CP-068 migration rebuilds from the SAME
    // constants.
    const stored = (type: string, name: string) => db.query<{ sql: string }, [string, string]>(
      'SELECT sql FROM sqlite_master WHERE type = ? AND name = ?'
    ).get(type, name)?.sql;

    expect(stored('table', 'session_agents')).toBe(toStoredDdl(SESSION_AGENTS_TABLE_DDL));
    expect(stored('view', 'agent_task_affinity')).toBe(toStoredDdl(SESSION_AGENTS_VIEW_DDL));
    const indexNames = ['idx_session_agents_session', 'idx_session_agents_agent', 'idx_session_agents_task'];
    SESSION_AGENTS_INDEX_DDL.forEach((ddl, i) => {
      expect(stored('index', indexNames[i]!)).toBe(toStoredDdl(ddl));
    });
  });

  test('toStoredDdl strips only IF NOT EXISTS and the trailing semicolon', () => {
    expect(toStoredDdl('CREATE TABLE IF NOT EXISTS t (a TEXT);')).toBe('CREATE TABLE t (a TEXT)');
    expect(toStoredDdl('CREATE VIEW IF NOT EXISTS v AS SELECT 1;')).toBe('CREATE VIEW v AS SELECT 1');
    expect(toStoredDdl('CREATE INDEX IF NOT EXISTS i ON t(a);')).toBe('CREATE INDEX i ON t(a)');
    // Indentation and newlines inside the body are payload and must survive untouched.
    expect(toStoredDdl('CREATE TABLE IF NOT EXISTS t (\n    a TEXT\n) STRICT;'))
      .toBe('CREATE TABLE t (\n    a TEXT\n) STRICT');
  });

  test('the role CHECK is a NAMED constraint', () => {
    const sql = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
    ).get()!.sql;
    expect(sql).toContain(`CONSTRAINT ${SESSION_AGENTS_ROLE_CONSTRAINT_NAME} CHECK (agent_role IN (`);
  });

  test('SESSION_AGENTS_ROLE_VALUES matches exactly what the CHECK admits', () => {
    const sql = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_agents'"
    ).get()!.sql;
    const listed = new RegExp(
      `CONSTRAINT\\s+${SESSION_AGENTS_ROLE_CONSTRAINT_NAME}\\s+CHECK\\s*\\(\\s*agent_role\\s+IN\\s*\\(([^)]*)\\)`
    ).exec(sql)![1]!;
    const admitted = [...listed.matchAll(/'([^']*)'/g)].map(m => m[1]!);
    expect(admitted).toEqual([...SESSION_AGENTS_ROLE_VALUES]);
    expect(admitted).toContain('partner');
    expect(admitted).not.toContain('principal-partner');
  });

  test('the CHECK accepts every vocabulary value, NULL, and omission — and rejects the rest', () => {
    db.exec(`INSERT INTO sessions (id, started_at) VALUES ('sc','2026-07-01T00:00:00Z')`);
    for (const role of SESSION_AGENTS_ROLE_VALUES) {
      expect(() => db.query(
        'INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES (?, ?, ?)'
      ).run('sc', `agent-${role}`, role)).not.toThrow();
    }
    // Nullable and optional — the taxonomy is optional metadata (§14, F-04).
    expect(() => db.query(
      'INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES (?, ?, ?)'
    ).run('sc', 'agent-null', null)).not.toThrow();
    expect(() => db.exec(
      `INSERT INTO session_agents (session_id, agent_id) VALUES ('sc','agent-omitted')`
    )).not.toThrow();
    // Rejected: the retired value and anything outside the vocabulary.
    for (const bad of ['principal-partner', 'partner-opus', 'Partner', '']) {
      expect(() => db.query(
        'INSERT INTO session_agents (session_id, agent_id, agent_role) VALUES (?, ?, ?)'
      ).run('sc', 'agent-bad', bad)).toThrow();
    }
  });
});
