/** Existing public backup API on both trees; fault hook is ignored by the unmodified control. */
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { runMigrations } from '../../src/core/migrations.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { loadExtensions } from '../../src/core/database.js';
import { getDefaultBackupConfig, performBackup } from '../../src/lifecycle/backup.js';

const opened: Database[] = [];
const families = ['vec_state_entries', 'vec_project_files', 'vec_session_messages'];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* preserve test failure */ } } });
const count = (db: Database, table: string) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
const has = (db: Database, table: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cp106-backup-')); mkdirSync(join(root, '.state'));
  const db = new Database(join(root, '.state', 'sams.db')); opened.push(db);
  expect(runMigrations(db).success).toBe(true);
  expect(loadExtensions(db).vecLoaded).toBe(true); applyVecSchema(db);
  db.query("INSERT INTO project_meta(key,value) VALUES ('backup_change_counter','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  db.exec(`INSERT INTO state_entries(entry_id,type,content,actor_type,embedding_status) VALUES ('backup:1','observation','backup entry','agent','complete');
    INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'fixture.md','file-hash',0,11);
    INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,embedding_status) VALUES(1,'s','s-hash',0,'backup file','complete');
    INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash,embedding_status) VALUES('backup-session',0,'user','session-hash','complete');
    INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(1,'backup-session','m',0,'backup session');`);
  if (!has(db, 'vector_provenance')) {
    // Identical sidecar fixture on the actual old writer/backup, without forging a migration stamp.
    db.exec(`CREATE TABLE vector_provenance(pid INTEGER PRIMARY KEY AUTOINCREMENT,vec_table TEXT,vec_rowid INTEGER,
      space_id TEXT,execution_binding TEXT,embedding_path TEXT,input_sha256 TEXT,basis TEXT);`);
  } else db.exec(`INSERT INTO vector_spaces(space_id,kind,label,model_id,weights_file,model_manifest,tokenizer_manifest,dimensions,text_preparation,recorded_at)
    VALUES('backup-space','produced','nomic-embed-text-v1.5/fp16/tp1','nomic-ai/nomic-embed-text-v1.5','model_fp16.onnx','model-digest','tokenizer-digest',768,'tp1',datetime('now'));`);
  const vector = new Float32Array(768); vector[0] = 1;
  for (const [index, family] of families.entries()) {
    db.query(`INSERT INTO ${family}(rowid,${family === 'vec_project_files' ? 'chunk_embedding' : 'content_embedding'}) VALUES(1,?)`).run(vector);
    db.query('INSERT INTO vector_attribution VALUES(?,1,?,?)').run(family, 'webgpu/fp16', 'scalar');
    db.query(`INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,execution_binding,embedding_path,input_sha256,basis)
      VALUES(?,1,'backup-space','webgpu/fp16','scalar',?,'produced')`).run(family,
      createHash('sha256').update(`search_document: ${['backup entry', 'backup file', 'backup session'][index]}`).digest('hex'));
  }
  return { root, db };
}
async function backup(vecAvailable: boolean, fail?: string) {
  const { root, db } = fixture();
  const before = db.query('SELECT content FROM state_entries').all();
  const result = await performBackup(db, 1, getDefaultBackupConfig(), root, vecAvailable, false, {
    onVectorTableDropped(table) { if (table === fail) throw new Error('CP106_AFTER_DROP_FIXTURE'); },
  });
  expect(result).not.toBeNull();
  expect(db.query('SELECT content FROM state_entries').all()).toEqual(before);
  expect(count(db, 'vector_provenance')).toBe(3); // only the backup copy was transformed
  const bytes = readFileSync(result!.path);
  const plain = join(root, 'inspection.db');
  writeFileSync(plain, result!.path.endsWith('.br') ? brotliDecompressSync(bytes) : gunzipSync(bytes));
  const copy = new Database(plain, { readonly: true }); opened.push(copy);
  expect(loadExtensions(copy).vecLoaded).toBe(true);
  return copy;
}

test('G-MIG backup drops vectors and exactly their provenance while preserving source content', async () => {
  const copy = await backup(true);
  expect(families.every(family => !has(copy, family))).toBe(true);
  expect(count(copy, 'vector_provenance')).toBe(0);
  expect(count(copy, 'vector_attribution')).toBe(0);
  expect(copy.query('SELECT content,embedding_status FROM state_entries').get()).toEqual({ content: 'backup entry', embedding_status: 'pending' });
});
test('G-MIG retained-vector branch keeps state status, provenance and attribution instead of firing the status fence', async () => {
  const copy = await backup(false);
  expect(families.every(family => has(copy, family))).toBe(true);
  expect(copy.query('SELECT embedding_status FROM state_entries').get()).toEqual({ embedding_status: 'complete' });
  expect(count(copy, 'vector_provenance')).toBe(3);
  expect(count(copy, 'vector_attribution')).toBe(3);
});
for (const failed of families) test(`G-MIG a failure immediately after dropping ${failed} rolls back just that drop and provenance`, async () => {
  const copy = await backup(true, failed);
  expect(has(copy, failed)).toBe(true);
  expect(families.filter(family => family !== failed).every(family => !has(copy, family))).toBe(true);
  expect(copy.query('SELECT vec_table FROM vector_provenance').all()).toEqual([{ vec_table: failed }]);
  expect(copy.query('SELECT vec_table FROM vector_attribution').all()).toEqual([{ vec_table: failed }]);
  expect(copy.query('SELECT embedding_status FROM state_entries').get()).toEqual({ embedding_status: failed === 'vec_state_entries' ? 'complete' : 'pending' });
});
