/** Persist/read back vectors actually returned by the model-free HTTP fixture. NOT G1. */
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
export async function fixtureProvenance(scalar: any, batch: any, modelId: string): Promise<void> {
  const vectors = await import('../../src/embedding/vector-space.js');
  const families = await import('../../src/embedding/space-families.js');
  const { initializeProjectDatabase } = await import('../../src/core/migrations.js');
  const { loadExtensions } = await import('../../src/core/database.js');
  const { applyVecSchema } = await import('../../src/core/schema.js');
  const { FILE_INDEX_LAYOUT_VERSION } = await import('../../src/constants.js');
  const { FILE_SOURCE_STATE_KEY } = await import('../../src/core/file-layout-schema.js');
  assert.equal(scalar.binding, 'llamacpp-cuda-linux/q8_0', 'FIXTURE Linux producing binding');
  assert.equal(vectors.spaceFromAttribution(scalar.attribution)?.spaceId, vectors.QWEN3_8B_SPACE.spaceId, 'FIXTURE same space');
  const db = new Database(':memory:');
  try {
    assert.equal(initializeProjectDatabase(db).migrationResult.success, true); assert.equal(loadExtensions(db).vecLoaded, true); applyVecSchema(db);
    const state = Number(db.query("INSERT INTO state_entries(entry_id,type,content,actor_type) VALUES('fixture:1','observation','public state fixture','agent')").run().lastInsertRowid);
    db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(FILE_SOURCE_STATE_KEY, JSON.stringify({ scope_generation: 1 }));
    db.exec("INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'public.txt','hash',1,19)");
    const file = Number(db.query(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,source_start_utf16,source_end_utf16)
      VALUES(1,'s','h',0,'public file fixture',0,19)`).run().lastInsertRowid);
    db.query('UPDATE project_file_manifest SET layout_version=?,scope_generation=1,source_revision=source_revision+1 WHERE id=1').run(FILE_INDEX_LAYOUT_VERSION);
    db.exec("INSERT INTO session_index_directories(session_id,directory_key,source_key) VALUES('public-session','directory','source')");
    const session = Number(db.query(`INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash)
      VALUES('public-session',0,'user','hash')`).run().lastInsertRowid);
    db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(?,?,?,?,?)').run(session, 'public-session', 'message', 0, 'public session fixture');
    for (const [consumer, rowid, sourceText, vector, attribution, path] of [
      ['state', state, 'public state fixture', scalar.vector, scalar.attribution, 'scalar'],
      ['files', file, 'public file fixture', batch.vectors[0], batch.attributions[0], 'batch'],
      ['sessions', session, 'public session fixture', batch.vectors[1], batch.attributions[1], 'batch'],
    ] as const) {
      const set = families.spaceFamilySet(consumer, vectors.QWEN3_8B_SPACE.spaceId)!; families.createSpaceFamilySet(db, set);
      assert.deepEqual(vectors.storeVector(db, { table: set.lead, rowid, sourceText, vector, attribution, path, dimensions: 1024, modelId }), { stored: true });
      assert.equal((db.query('SELECT execution_binding FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(set.lead, rowid) as any).execution_binding,
        'llamacpp-cuda-linux/q8_0', `FIXTURE ${consumer} durable provenance`);
      assert.deepEqual(vectors.getEligibleVector(db, set.lead, rowid, vectors.QWEN3_8B_SPACE), vector, `FIXTURE ${consumer} eligible readback`);
    }
  } finally { db.close(); }
}
