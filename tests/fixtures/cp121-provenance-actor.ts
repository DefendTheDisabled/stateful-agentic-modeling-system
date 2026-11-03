/** Model-free provenance qualification fixture, isolated in its own process. The real broker client and
 * provider run; only established transport responses are injected. Not a native/GPU admission result.
 */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { withCp121LinuxBinding } from './cp121-linux-binding.js';
plugin({ name: 'cp121-test-only-candidate-source', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]vector-space\.ts$/ }, async args =>
    ({ contents: withCp121LinuxBinding(await Bun.file(args.path).text()), loader: 'ts' }));
} });
const { BrokerClient } = await import('../../src/embedding/broker/client.js');
const { BrokerEmbeddingProvider } = await import('../../src/embedding/broker/provider.js');
const { AvailabilitySeam } = await import('../../src/embedding/broker/availability.js');
const { buildLlamaComparedCore } = await import('../../src/embedding/broker/llama-profile.js');
const { embedDocumentAttributed, embedDocumentBatchAttributed } = await import('../../src/write/embedding.js');
const vectors = await import('../../src/embedding/vector-space.js');
const families = await import('../../src/embedding/space-families.js');
const { initializeProjectDatabase } = await import('../../src/core/migrations.js');
const { loadExtensions } = await import('../../src/core/database.js');
const { applyVecSchema } = await import('../../src/core/schema.js');
const { FILE_INDEX_LAYOUT_VERSION } = await import('../../src/constants.js');
const { FILE_SOURCE_STATE_KEY } = await import('../../src/core/file-layout-schema.js');
assert(vectors.bindingDescription('llamacpp-cuda-linux/q8_0'));
const profile = buildLlamaComparedCore();
let served: any = { ...profile, os: 'linux' };
const client = new BrokerClient({ expectedProfile: profile, runtimeDirectory: process.argv[2]!, embeddingMode: 'gpu' },
  { availability: new AvailabilitySeam(), nowMs: Date.now, pid: process.pid, connect: async () => { throw new Error('fixture must not connect'); } } as any);
// These are test-side substitutions of the already-established transport, not a production bypass.
Object.defineProperty(client, 'ensureConnected', { value: async () => ({ servedProfile: served, seenRequestIds: new Set() }) });
let requests = 0;
Object.defineProperty(client, 'exchange', { value: async (_connection: unknown, _id: string, json: string) => {
  requests++;
  const request = JSON.parse(json);
  assert.equal(request.executionProfile.executionProvider, 'llamacpp-cuda');
  assert.equal(request.executionProfile.dtype, 'q8_0');
  assert.equal(request.executionProfile.os, served.os);
  return { kind: 'ok', vectors: request.texts.map((text: string) => {
    const v = new Float32Array(1024); v[text.includes('file') ? 1 : text.includes('session') ? 2 : text.includes('third') ? 3 : 4] = 1; return v;
  }) };
} });
const provider = new BrokerEmbeddingProvider(client, 'foreground');
const scalar = await embedDocumentAttributed(provider, 'public state fixture');
const batch = await embedDocumentBatchAttributed(provider, ['public file fixture', 'public session fixture', 'ordered third fixture']);
assert.equal(scalar.binding, 'llamacpp-cuda-linux/q8_0');
assert.deepEqual(batch.bindings, ['llamacpp-cuda-linux/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-cuda-linux/q8_0']);
assert.deepEqual(batch.vectors.map((v, i) => v![i + 1]), [1, 1, 1]); // ordered association through real provider/client
assert.equal(vectors.spaceFromAttribution(scalar.attribution)?.spaceId, vectors.QWEN3_8B_SPACE.spaceId);
const db = new Database(':memory:');
try {
  assert.equal(initializeProjectDatabase(db).migrationResult.success, true);
  assert.equal(loadExtensions(db).vecLoaded, true); applyVecSchema(db);
  const state = Number(db.query("INSERT INTO state_entries(entry_id,type,content,actor_type) VALUES('fixture:1','observation','public state fixture','agent')").run().lastInsertRowid);
  db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)").run(FILE_SOURCE_STATE_KEY, JSON.stringify({ scope_generation: 1 }));
  db.exec("INSERT INTO project_file_manifest(id,file_path,file_hash,file_mtime,file_size) VALUES(1,'public.txt','hash',1,19)");
  const file = Number(db.query(`INSERT INTO project_files(file_id,section_key,section_hash,chunk_index,chunk_content,source_start_utf16,source_end_utf16)
    VALUES(1,'s','h',0,'public file fixture',0,19)`).run().lastInsertRowid);
  db.query('UPDATE project_file_manifest SET layout_version=?,scope_generation=1,source_revision=source_revision+1 WHERE id=1').run(FILE_INDEX_LAYOUT_VERSION);
  db.exec("INSERT INTO session_index_directories(session_id,directory_key,source_key) VALUES('public-session','directory','source')");
  const session = Number(db.query(`INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash)
    VALUES('public-session',0,'user','hash')`).run().lastInsertRowid);
  db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(?,?,?,?,?)')
    .run(session, 'public-session', 'message', 0, 'public session fixture');
  const cases = [
    ['state', state, 'public state fixture', scalar.vector, scalar.attribution, 'scalar'],
    ['files', file, 'public file fixture', batch.vectors[0], batch.attributions![0], 'batch'],
    ['sessions', session, 'public session fixture', batch.vectors[1], batch.attributions![1], 'batch'],
  ] as const;
  for (const [consumer, rowid, sourceText, vector, attribution, path] of cases) {
    const set = families.spaceFamilySet(consumer, vectors.QWEN3_8B_SPACE.spaceId)!;
    families.createSpaceFamilySet(db, set);
    assert.deepEqual(vectors.storeVector(db, { table: set.lead, rowid, sourceText, vector: vector!, attribution, path,
      dimensions: 1024, modelId: profile.model }), { stored: true });
    assert.equal((db.query('SELECT execution_binding FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(set.lead, rowid) as any).execution_binding,
      'llamacpp-cuda-linux/q8_0');
    assert.deepEqual(vectors.getEligibleVector(db, set.lead, rowid, vectors.QWEN3_8B_SPACE), vector);
  }
  served = { ...profile, os: 'windows' };
  assert.equal((await embedDocumentAttributed(provider, 'Windows control')).binding, 'llamacpp-cuda/q8_0');
  assert.equal(requests, 3); // scalar, ordered batch, Windows scalar; native U partitions belong to G1
  console.log(JSON.stringify({ cp121_provenance: 'PASS', consumers: ['state', 'files', 'sessions'], requests, spaceId: vectors.QWEN3_8B_SPACE.spaceId }));
} finally { db.close(); client.close(); }
