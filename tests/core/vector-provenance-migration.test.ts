import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { getMigrationManifest, runMigrations } from '../../src/core/migrations.js';
import { ensureIndexTables } from '../../src/core/schema.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const tables = ['vector_provenance', 'vector_legacy_provisional', 'vector_legacy_verdicts', 'vector_table_spaces', 'vector_spaces'];
const unknown = 'legacy-unknown@legacy';
const slot = 18; // CP-104 owns 17; this final lane never rewrites provisional-17 lab stamps.

function has(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function fresh(): Database {
  const db = new Database(':memory:'); opened.push(db);
  const result = runMigrations(db);
  expect(result.success).toBe(true);
  return db;
}
function legacy(): Database {
  const db = fresh();
  for (const row of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'vp_%'").all()) {
    db.exec(`DROP TRIGGER ${row.name}`);
  }
  for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`);
  db.query('DELETE FROM schema_migrations WHERE version>=?').run(slot);
  return db;
}
function seed(db: Database, mixed = false): void {
  db.query(`INSERT INTO state_entries(entry_id,type,content,embedding_status,actor_type)
    VALUES ('probe:1','observation','old first text','complete','agent'),
    ('probe:2','observation','unattributed second text','complete','agent')`).run();
  db.query(`INSERT INTO vector_attribution VALUES ('vec_state_entries',1,'webgpu/fp16','scalar')`).run();
  if (mixed) {
    db.query(`INSERT INTO state_entries(entry_id,type,content,embedding_status,actor_type)
      VALUES ('probe:3','observation','cpu third text','complete','agent')`).run();
    db.query(`INSERT INTO vector_attribution VALUES ('vec_state_entries',3,'cpu/q8','batch')`).run();
  }
  db.query(`INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size)
    VALUES (1,'probe.md','file-hash',0,8)`).run();
  db.query(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,embedding_status)
    VALUES (1,'s','hash',0,'file text','complete')`).run();
  db.query(`INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash,embedding_status)
    VALUES ('probe-session',0,'user','message-hash','complete'),
    ('probe-session',1,'user','skipped-hash','skipped')`).run();
  db.query(`INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content)
    VALUES (1,'probe-session','message',0,'session text')`).run();
}
function migrate(db: Database): void {
  const result = runMigrations(db);
  expect(result.success).toBe(true);
  // A behavioural base discriminant, not a missing import: the base runner reports success
  // without applying this migration. Existing public runner/B1 APIs are used on both trees.
  expect(db.query<{ name: string }, [number]>('SELECT name FROM schema_migrations WHERE version=?').get(slot)?.name).toBe('cp106_vector_provenance');
}
function insertLegacy(db: Database, table: string, rowid: number): void {
  expect(has(db, 'vector_provenance')).toBe(true);
  db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis)
    VALUES (?,?,?,'legacy')`).run(table, rowid, unknown);
}
function sourceSnapshot(db: Database): string {
  return JSON.stringify(['state_entries', 'project_files', 'session_message_embeddings', 'project_file_manifest', 'session_content_fts']
    .map(table => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}

describe('CP-stm-106 G-MIG and G-TRIG', () => {
  test('CP-108: pre-CP-106 rows keep the literal Build N legacy IDs, widths and labels under the new binding table', () => {
    const db = legacy(); seed(db, true); migrate(db);
    expect(db.query(`SELECT space_id,label,model_id,weights_file,dimensions,text_preparation FROM vector_spaces
      WHERE kind='legacy-known' ORDER BY space_id`).all()).toEqual([
      { space_id: 'nomic-embed-text-v1.5/fp16/tp1@legacy', label: 'nomic-embed-text-v1.5/fp16/tp1',
        model_id: 'nomic-ai/nomic-embed-text-v1.5', weights_file: 'model_fp16.onnx', dimensions: 768, text_preparation: 'tp1' },
      { space_id: 'nomic-embed-text-v1.5/q8/tp1@legacy', label: 'nomic-embed-text-v1.5/q8/tp1',
        model_id: 'nomic-ai/nomic-embed-text-v1.5', weights_file: 'model_quantized.onnx', dimensions: 768, text_preparation: 'tp1' },
    ]);
    expect(db.query("SELECT 1 FROM vector_spaces WHERE label LIKE 'Qwen%'").all()).toEqual([]);
  });
  test('whole fresh manifest installs all five tables and nine definition-bound triggers', () => {
    const db = fresh();
    // CP-111 composes 19 after this slot (ISC 12723); the slot's own identity is what this gate binds.
    expect(getMigrationManifest().find(m => m.version === slot)).toEqual({ version: slot, name: 'cp106_vector_provenance' });
    expect(tables.every(table => has(db, table))).toBe(true);
    const triggers = db.query<{ name: string; sql: string }, []>("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'vp_%'").all();
    expect(triggers).toHaveLength(9);
    expect(triggers.filter(row => row.name.endsWith('_status')).every(row => !row.sql.includes('WHEN'))).toBe(true);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('extension-free backfill preserves every source field, counts complete rows and excludes skipped', () => {
    const db = legacy(); seed(db);
    const before = sourceSnapshot(db);
    migrate(db);
    expect(sourceSnapshot(db)).toBe(before);
    expect(db.query('SELECT vec_table,count(*) AS n FROM vector_provenance GROUP BY vec_table ORDER BY vec_table').all())
      .toEqual([{ vec_table: 'vec_project_files', n: 1 }, { vec_table: 'vec_session_messages', n: 1 }, { vec_table: 'vec_state_entries', n: 2 }]);
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vector_provenance WHERE space_id IS NULL').get()?.n).toBe(0);
    expect(db.query('SELECT vec_table FROM vector_legacy_provisional').all()).toEqual([{ vec_table: 'vec_state_entries' }]);
    expect(db.query<{ space_id: string }, [string]>('SELECT space_id FROM vector_provenance WHERE vec_table=? AND vec_rowid=2').get('vec_state_entries')?.space_id)
      .toBe('nomic-embed-text-v1.5/fp16/tp1@legacy');
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  test('mixed bindings map only unknown rows to the sentinel and confer no provisional permission', () => {
    const db = legacy(); seed(db, true); migrate(db);
    expect(db.query('SELECT space_id FROM vector_provenance WHERE vec_table=? ORDER BY vec_rowid').all('vec_state_entries'))
      .toEqual([{ space_id: 'nomic-embed-text-v1.5/fp16/tp1@legacy' }, { space_id: unknown }, { space_id: 'nomic-embed-text-v1.5/q8/tp1@legacy' }]);
    expect(db.query('SELECT * FROM vector_legacy_provisional').all()).toEqual([]);
    expect(db.query("SELECT * FROM vector_spaces WHERE kind='legacy-unknown'").all()).toHaveLength(1);
    expect(db.query('SELECT label,model_id,model_manifest,tokenizer_manifest,dimensions,text_preparation FROM vector_spaces WHERE space_id=?').get(unknown))
      .toEqual({ label: null, model_id: null, model_manifest: null, tokenizer_manifest: null, dimensions: null, text_preparation: null });
    expect(() => db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis)
      VALUES ('vec_project_files',99,NULL,'legacy')`).run()).toThrow('NOT NULL');
  });
  test('U3 S3: homogeneity ignores attribution for pending or absent source rows', () => {
    const db = legacy(); seed(db);
    db.exec("INSERT INTO state_entries(entry_id,type,content,actor_type,embedding_status) VALUES ('pending','observation','pending','agent','pending')");
    db.exec("INSERT INTO vector_attribution VALUES ('vec_state_entries',3,'cpu/q8','batch'),('vec_state_entries',999,'cpu/q8','batch')");
    migrate(db);
    expect(db.query<{ space_id: string }, []>("SELECT space_id FROM vector_provenance WHERE vec_table='vec_state_entries' AND vec_rowid=2").get()?.space_id)
      .toBe('nomic-embed-text-v1.5/fp16/tp1@legacy');
    expect(db.query("SELECT * FROM vector_legacy_provisional WHERE vec_table='vec_state_entries'").all()).toHaveLength(1);
  });

  test('a repeat migration is an exact no-op, including monotonically allocated provenance IDs', () => {
    const db = legacy(); seed(db); migrate(db);
    const before = JSON.stringify(tables.map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    expect(runMigrations(db).applied).toEqual([]);
    expect(JSON.stringify(tables.map(table => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()))).toBe(before);
  });
  test('U3 S4 row 4: injected mapping defect aborts migration 18 and rolls back all derived writes', () => {
    for (const defect of [false, true]) {
      const db = legacy(); seed(db); const before = sourceSnapshot(db); let injected = 0;
      const observed = new Proxy(db, { get(target, property) {
        if (property === 'query') return (sql: string) => {
          const stmt = target.query(sql);
          if (!defect || !/INSERT INTO vector_provenance\s/.test(sql)) return stmt;
          return new Proxy(stmt, { get(statement, method) {
            if (method === 'run') return (...args: any[]) => {
              const out = (statement.run as any)(...args);
              if (!injected++) target.exec("UPDATE vector_provenance SET space_id='legacy-unknown@legacy' WHERE vec_table='vec_state_entries' AND vec_rowid=1");
              return out;
            };
            const value = Reflect.get(statement, method); return typeof value === 'function' ? value.bind(statement) : value;
          } });
        };
        const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
      } });
      const result = runMigrations(observed);
      expect(result.success).toBe(!defect); expect(sourceSnapshot(db)).toBe(before);
      if (defect) {
        expect(injected).toBe(1); expect(result.error).toContain('CP106_PROVENANCE_MAPPING');
        expect(has(db, 'vector_provenance')).toBe(false);
        expect(db.query('SELECT 1 FROM schema_migrations WHERE version=18').get()).toBeNull();
      }
    }
  });

  test('status complete-to-complete invalidates but identical content preserves provenance', () => {
    const db = legacy(); seed(db); migrate(db);
    db.exec('UPDATE state_entries SET content=content WHERE id=1');
    expect(db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=1').get('vec_state_entries')).not.toBeNull();
    db.exec('UPDATE state_entries SET embedding_status=embedding_status WHERE id=1');
    expect(db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=1').get('vec_state_entries')).toBeNull();
  });

  test('content beyond the embedding cut, file edits, session hashes and deletes all invalidate', () => {
    const db = legacy(); seed(db); migrate(db);
    db.query('UPDATE state_entries SET content=? WHERE id=1').run('x'.repeat(2048) + 'a');
    insertLegacy(db, 'vec_state_entries', 1);
    db.query('UPDATE state_entries SET content=? WHERE id=1').run('x'.repeat(2048) + 'b');
    db.exec("UPDATE project_files SET chunk_content='new file text' WHERE id=1");
    db.exec("UPDATE session_message_embeddings SET content_hash='new-hash' WHERE id=1");
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vector_provenance').get()?.n).toBe(1); // untouched state row 2
    db.exec('DELETE FROM state_entries WHERE id=2');
    expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM vector_provenance').get()?.n).toBe(0);
  });

  test('foreign own-slot stamp is refused even behind a higher MAX, before B1 repair', () => {
    const db = legacy(); seed(db);
    db.query('INSERT INTO schema_migrations(version,name) VALUES (?,?)').run(slot, 'foreign_migration');
    db.query('INSERT INTO schema_migrations(version,name) VALUES (99,?)').run('fixture_future_migration');
    db.exec('DROP TABLE project_files; DROP TABLE project_file_manifest;');
    const before = JSON.stringify(db.query('SELECT * FROM schema_migrations ORDER BY version').all());
    const repaired = ensureIndexTables(db, { vecLoaded: false });
    expect(repaired.outcome).toBe('refused');
    expect(has(db, 'project_file_manifest')).toBe(false);
    expect(runMigrations(db).success).toBe(false);
    expect(JSON.stringify(db.query('SELECT * FROM schema_migrations ORDER BY version').all())).toBe(before);
  });

  for (const missing of [16, 17, 18]) test(`final N18 predecessor/own stamp ${missing} missing behind MAX refuses before destructive B1`, () => {
    const db = fresh();
    db.query('DELETE FROM schema_migrations WHERE version=?').run(missing);
    db.query('INSERT INTO schema_migrations(version,name) VALUES (99,?)').run('fixture_future_migration');
    db.exec('DROP TABLE project_files; DROP TABLE project_file_manifest');
    const before = JSON.stringify(db.query('SELECT * FROM schema_migrations ORDER BY version').all());
    expect(ensureIndexTables(db, { vecLoaded: false }).outcome).toBe('refused');
    expect(has(db, 'project_file_manifest')).toBe(false); expect(runMigrations(db).success).toBe(false);
    expect(JSON.stringify(db.query('SELECT * FROM schema_migrations ORDER BY version').all())).toBe(before);
  });

  test('an actual provisional-slot identity is a refusal, never relabelled to make final N18 pass', () => {
    const db = fresh();
    // Synthetic foreign-stamp negative, not a restamping repair or reuse of an old lab DB.
    db.exec('DELETE FROM schema_migrations WHERE version=18');
    db.query('UPDATE schema_migrations SET name=? WHERE version=17').run('cp106_vector_provenance');
    const before = JSON.stringify(db.query('SELECT * FROM schema_migrations ORDER BY version').all());
    expect(runMigrations(db).success).toBe(false); expect(ensureIndexTables(db, { vecLoaded: false }).outcome).toBe('refused');
    expect(JSON.stringify(db.query('SELECT * FROM schema_migrations ORDER BY version').all())).toBe(before);
  });

  test('a required lower stamp missing behind MAX refuses without rebuilding or creating sidecars', () => {
    const db = legacy(); seed(db);
    db.exec('DELETE FROM schema_migrations WHERE version=12');
    db.exec('DROP TABLE project_files; DROP TABLE project_file_manifest;');
    const repaired = ensureIndexTables(db, { vecLoaded: false });
    expect(repaired.outcome).toBe('refused');
    expect(repaired.error).toContain('PREDECESSOR');
    expect(has(db, 'project_file_manifest')).toBe(false);
    expect(runMigrations(db).success).toBe(false);
    expect(has(db, 'vector_provenance')).toBe(false);
  });

  test('a routed-style open with missing index sources refuses migration before CREATE', () => {
    const db = legacy(); seed(db);
    db.exec('DROP TABLE session_content_fts; DROP TABLE session_message_embeddings;');
    const before = sourceSnapshotWithoutSession(db);
    const result = runMigrations(db);
    expect(result.success).toBe(false);
    expect(result.error).toContain('index_tables_missing');
    expect(tables.some(table => has(db, table))).toBe(false);
    expect(sourceSnapshotWithoutSession(db)).toBe(before);
  });

  test('stamped backup rebuild installs each unit trigger only when its source exists', () => {
    const db = fresh();
    db.exec('DROP TABLE session_content_fts; DROP TABLE session_message_embeddings;');
    db.exec('DROP TABLE project_files; DROP TABLE project_file_manifest;');
    const result = ensureIndexTables(db, { vecLoaded: false });
    expect(result.outcome).toBe('recreated');
    expect(db.query("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'vp_%'").all()).toHaveLength(9);
    db.query(`INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash)
      VALUES ('after-restore',0,'user','h')`).run(); // no missing sidecar/source trigger error
  });
});

function sourceSnapshotWithoutSession(db: Database): string {
  return JSON.stringify(['state_entries', 'project_files', 'project_file_manifest', 'schema_migrations']
    .map(table => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}
