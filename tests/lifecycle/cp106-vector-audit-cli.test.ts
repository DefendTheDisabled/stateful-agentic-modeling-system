import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runMigrations } from '../../src/core/migrations.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';

// New-only CLI is optional at discovery so the complete control run reaches each feature
// assertion. Semantic check/repair negatives supplement, not replace, that whole-base run.
const cli = await import('../../scripts/vector-audit.js').catch(() => null);
const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* retain assertion */ } } });
function required() { expect(cli).not.toBeNull(); return cli!; }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cp106-cli-')), path = join(root, 'sams.db');
  const db = new Database(path); opened.push(db);
  expect(runMigrations(db).success).toBe(true); expect(loadExtensions(db).vecLoaded).toBe(true); applyVecSchema(db);
  db.exec(`INSERT INTO state_entries(entry_id,type,content,actor_type,embedding_status) VALUES('cli:1','observation','primary text must survive','agent','complete');
    INSERT INTO vector_spaces(space_id,kind,label,model_id,weights_file,model_manifest,tokenizer_manifest,dimensions,text_preparation,recorded_at)
    VALUES('cli-space','produced','nomic-embed-text-v1.5/fp16/tp1','nomic-ai/nomic-embed-text-v1.5','model_fp16.onnx','model','tokenizer',768,'tp1',datetime('now'));
    INSERT INTO vector_table_spaces(vec_table,space_id) VALUES('vec_state_entries','cli-space')
      ON CONFLICT(vec_table) DO UPDATE SET space_id=excluded.space_id;
    INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
    VALUES('vec_state_entries',1,'cli-space','webgpu/fp16','scalar','STALE-HASH-SENTINEL','produced');`);
  const vector = new Float32Array(768); vector[0] = 1;
  db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES(1,?)').run(vector);
  return { db, root, path };
}
async function invoke(args: string[]) {
  const logs: string[] = [], errors: string[] = [];
  const log = spyOn(console, 'log').mockImplementation(value => { logs.push(String(value)); });
  const error = spyOn(console, 'error').mockImplementation(value => { errors.push(String(value)); });
  try { return { code: await required().runVectorAuditCli(args), logs, errors }; }
  finally { log.mockRestore(); error.mockRestore(); }
}

test('audit CLI requires an explicit database and defaults to a read-only check', () => {
  const module = required();
  expect(() => module.parseVectorAuditArgs([])).toThrow('--db is required');
  expect(module.parseVectorAuditArgs(['--db', 'fixture-sams.db']).repair).toBe(false);
  expect(module.parseVectorAuditArgs(['--db', 'fixture-sams.db', '--repair']).repair).toBe(true);
  for (const args of [['--db', 'fixture.db', '--check', '--repair'], ['--db', 'fixture.db', '--force'], ['--db', '.env'], ['--db', 'opencode.db']]) {
    expect(() => module.parseVectorAuditArgs(args)).toThrow();
  }
});
test('audit CLI check observes a stale fingerprint without changing status, provenance, vector, body or history', async () => {
  required(); const { db, path } = fixture();
  const before = JSON.stringify({ entries: db.query('SELECT * FROM state_entries').all(),
    provenance: db.query('SELECT * FROM vector_provenance').all(), vectors: db.query('SELECT * FROM vec_state_entries').all(),
    history: db.query('SELECT * FROM state_history').all(), fts: db.query('SELECT * FROM state_entries_fts').all() });
  const result = await invoke(['--db', path]);
  expect(result.code).toBe(0); expect(result.errors).toEqual([]);
  const output = JSON.parse(result.logs.join(''));
  expect(output.mode).toBe('check');
  expect(output.tables.vec_state_entries).toMatchObject({ findings: 1, quarantined: 0 });
  expect(JSON.stringify({ entries: db.query('SELECT * FROM state_entries').all(),
    provenance: db.query('SELECT * FROM vector_provenance').all(), vectors: db.query('SELECT * FROM vec_state_entries').all(),
    history: db.query('SELECT * FROM state_history').all(), fts: db.query('SELECT * FROM state_entries_fts').all() })).toBe(before);
  expect(result.logs.join('')).not.toContain('STALE-HASH-SENTINEL');
  expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_audit_last_result'").get()).toBeNull();
});
test('explicit repair quarantines derived records only and records counts without embedding', async () => {
  required(); const { db, path } = fixture();
  const primary = JSON.stringify({ content: db.query('SELECT content FROM state_entries').all(),
    history: db.query('SELECT * FROM state_history').all(), fts: db.query('SELECT * FROM state_entries_fts').all() });
  const result = await invoke(['--db', path, '--repair', '--table', 'vec_state_entries']);
  expect(result.code).toBe(0); expect(result.errors).toEqual([]);
  expect(JSON.parse(result.logs.join('')).tables.vec_state_entries).toMatchObject({ findings: 1, quarantined: 1 });
  expect(db.query('SELECT embedding_status FROM state_entries').get()).toEqual({ embedding_status: 'pending' });
  expect(db.query('SELECT * FROM vector_provenance').all()).toEqual([]);
  expect(db.query('SELECT * FROM vec_state_entries').all()).toEqual([]);
  expect(JSON.stringify({ content: db.query('SELECT content FROM state_entries').all(),
    history: db.query('SELECT * FROM state_history').all(), fts: db.query('SELECT * FROM state_entries_fts').all() })).toBe(primary);
  expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_audit_last_result'").get()).not.toBeNull();
});
test('U6 F-A audit reports source-less vectors as cleanup candidates, never deletes them', async () => {
  const { db, path } = fixture();
  const vector = new Float32Array(768); vector[0] = 1;
  for (const table of ['vec_state_entries', 'vec_project_files', 'vec_session_messages']) {
    db.query(`INSERT INTO ${table}(rowid,${table === 'vec_project_files' ? 'chunk_embedding' : 'content_embedding'}) VALUES(1000,?)`).run(vector);
  }
  for (const flag of ['--check', '--repair']) {
    const result = await invoke(['--db', path, flag]); expect(result.code).toBe(0);
    const output = JSON.parse(result.logs.join(''));
    for (const table of ['vec_state_entries', 'vec_project_files', 'vec_session_messages']) {
      expect(output.derived_cleanup_candidates[table]).toEqual({ orphan_vectors: 1 });
      expect(db.query(`SELECT rowid FROM ${table} WHERE rowid=1000`).get()).not.toBeNull();
    }
  }
});
test('audit CLI never creates a missing database and refuses unsupported family/schema before repair', async () => {
  required(); const { db, root, path } = fixture(), missing = join(root, 'missing.db');
  expect((await invoke(['--db', missing, '--repair'])).code).toBe(2);
  expect(existsSync(missing)).toBe(false);
  const before = db.query('SELECT * FROM vector_provenance').all();
  expect((await invoke(['--db', path, '--repair', '--table', 'unregistered_family'])).code).toBe(1);
  expect(db.query('SELECT * FROM vector_provenance').all()).toEqual(before);
  db.exec("UPDATE schema_migrations SET name='foreign_owner' WHERE name='cp106_vector_provenance'");
  expect((await invoke(['--db', path, '--repair'])).code).toBe(1);
  expect(db.query('SELECT * FROM vector_provenance').all()).toEqual(before);
});
test('audit CLI does not clear a missing-trigger withholding flag or mutate data under repair', async () => {
  required(); const { db, path } = fixture();
  db.exec("DROP TRIGGER vp_state_content; INSERT INTO project_meta(key,value) VALUES('vector_checking:vec_state_entries','true')");
  const before = db.query('SELECT * FROM vector_provenance').all();
  const result = await invoke(['--db', path, '--repair']);
  expect(result.code).toBe(1); expect(result.errors.join('')).toContain('triggers are missing or changed');
  expect(db.query('SELECT * FROM vector_provenance').all()).toEqual(before);
  expect(db.query("SELECT value FROM project_meta WHERE key='vector_checking:vec_state_entries'").get()).toEqual({ value: 'true' });
});
