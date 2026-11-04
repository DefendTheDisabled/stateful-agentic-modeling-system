/** Test-only qualified 4B world: synthetic constants, fake embeddings and in-memory databases.
 * These values are deliberately DIFFERENT from 8B and are NOT calibration/admission evidence.
 * The source substitution affects this disposable test interpreter only, never the shipping table.
 */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const seen: unknown[] = [];
(globalThis as any).__cp122ScorerParams = seen;
plugin({ name: 'cp122-test-only-qualified-model', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]llama-models\.ts$/ }, async args => {
    let source = await Bun.file(args.path).text();
    const pending = "model(QWEN3_4B_GGUF, '4B', 2560, false, { 1: 5250 }, null, null, 'llama-sentinels-4b-data.json', false)";
    assert.equal(source.split(pending).length, 2, 'test substitution must match exactly once');
    source = source.replace(pending, `model(QWEN3_4B_GGUF, '4B', 2560, true, { 1: 5250 },
      Object.freeze({ ...QWEN3_8B_CALIBRATION,
        spaceId: llamaSpaceIdentity('Qwen3-Embedding-4B', QWEN3_4B_GGUF.sha256).spaceId,
        duplicate: { value: 0.41, method: 'SYNTHETIC TEST ONLY', provenance: 'cp122-pair-actor' } }),
       { t: 0.71, mu: 0.22, sigma: 0.08 }, 'llama-sentinels-4b-data.json', true)`);
    return { contents: source, loader: 'ts' };
  });
  build.onLoad({ filter: /[/\\]read[/\\]search-owl\.ts$/ }, async args => {
    const source = await Bun.file(args.path).text();
    const declaration = 'export function owlScoreCall(x: OwlCallInput): OwlCallResult {';
    assert.equal(source.split(declaration).length, 2);
    return { contents: source.replace(declaration, declaration + '\n(globalThis as any).__cp122ScorerParams.push(x.params);'), loader: 'ts' };
  });
  build.onLoad({ filter: /[/\\]embedding[/\\]space-query\.ts$/ }, async args => {
    const source = await Bun.file(args.path).text(), body = '  const pair = spaceProviders(provider, spaceId);';
    assert.equal(source.split(body).length, 2);
    return { contents: source.replace(body, `  const fixture = (globalThis as any).__cp122Provider;
      if (fixture && spaceId === fixture.spaceId) return { provider: fixture.provider };
      throw new Error('CP122_TEST_FORBIDS_REAL_SPACE_COMPOSITION');`), loader: 'ts' };
  });
} });
// Any unexpected process execution is a test failure BEFORE a child can be created.
Object.defineProperty(Bun, 'spawn', { value: () => { throw new Error('CP122_TEST_FORBIDS_PROCESS_EXECUTION'); } });
Object.defineProperty(Bun, 'spawnSync', { value: () => { throw new Error('CP122_TEST_FORBIDS_PROCESS_EXECUTION'); } });

const { LLAMA_MODELS, llamaModelEnabled } = await import('../../src/embedding/llama-models.js');
const { QWEN3_4B_GGUF } = await import('../../src/core/model-artifacts.js');
const v = await import('../../src/embedding/vector-space.js');
const families = await import('../../src/embedding/space-families.js');
const readers = await import('../../src/embedding/space-readers.js');
const { initializeProjectDatabase } = await import('../../src/core/migrations.js');
const { loadExtensions } = await import('../../src/core/database.js');
const { applyVecSchema } = await import('../../src/core/schema.js');
const { DEFAULT_FILE_AUTHORITY_PATTERNS, DEFAULT_FILE_CATEGORY_SUFFIXES } = await import('../../src/constants.js');
const { FileScope } = await import('../../src/files/scope.js');
const { attachFileProducer, publishFileSourceScan, publishFileSourceReady } = await import('../../src/files/source-state.js');
const { processFile } = await import('../../src/files/indexer.js');
const { checkAUDN } = await import('../../src/write/audn.js');
const { searchStateProject, hybridSearch } = await import('../../src/read/search.js');
const { classifyStateSearch, owlParamsForSpace } = await import('../../src/read/search-owl-production.js');
const { executeFileSearchAsync } = await import('../../src/files/search.js');
const { BrokerClient } = await import('../../src/embedding/broker/client.js');
const { BrokerEmbeddingProvider } = await import('../../src/embedding/broker/provider.js');
const { AvailabilitySeam } = await import('../../src/embedding/broker/availability.js');
const { buildLlamaComparedCore } = await import('../../src/embedding/broker/llama-profile.js');
const { incumbentLlamaSelection } = await import('../../src/embedding/broker/llama-selection.js');
const four = LLAMA_MODELS[QWEN3_4B_GGUF.sha256]!, q = v.llamaSpace(four);
assert.equal(llamaModelEnabled(four), true);
const attr = { binding: 'llamacpp-cuda/q8_0', modelArtifactManifest: four.artifact.sha256, tokenizerArtifactManifest: four.artifact.sha256 };
const vector = new Float32Array(1024); vector[0] = 1;
const db = new Database(':memory:');
const profile = buildLlamaComparedCore(1, 'win32', incumbentLlamaSelection(four.artifact.sha256));
const client = new BrokerClient({ expectedProfile: profile, runtimeDirectory: process.argv[2]!, embeddingMode: 'gpu' },
  { availability: new AvailabilitySeam(), nowMs: Date.now, pid: process.pid, connect: async () => { throw new Error('no real connection'); } } as any);
let budget = 0;
Object.defineProperty(client, 'ensureConnected', { value: async () => ({ servedProfile: profile, seenRequestIds: new Set() }) });
Object.defineProperty(client, 'exchange', { value: async (_connection: unknown, _id: string, json: string) => {
  const request = JSON.parse(json); budget = request.remainingBudgetMs;
  return { kind: 'ok', vectors: request.texts.map(() => vector) };
} });
const brokerProvider = new BrokerEmbeddingProvider(client, 'foreground');
try {
  assert.equal(initializeProjectDatabase(db).migrationResult.success, true);
  assert.equal(loadExtensions(db).vecLoaded, true); applyVecSchema(db);
  db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES('project_id','cp122-fixture')").run();
  db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES('project_name','cp122-fixture')").run();
  const state = Number(db.query("INSERT INTO state_entries(entry_id,type,section,title,content,actor_type) VALUES('cp122-fixture:1','observation','cp122','Quokka receipt','public state quokka receipt','agent')").run().lastInsertRowid);
  const scope = new FileScope({ file_category_suffixes: DEFAULT_FILE_CATEGORY_SUFFIXES,
    file_authority_patterns: DEFAULT_FILE_AUTHORITY_PATTERNS, file_index_code_extensions: [] });
  const producer = attachFileProducer(db, scope, { startup: true });
  writeFileSync(join(process.argv[2]!, 'public.md'), 'public file quokka');
  assert.equal(processFile(db, process.argv[2]!, 'public.md', DEFAULT_FILE_CATEGORY_SUFFIXES,
    DEFAULT_FILE_AUTHORITY_PATTERNS, [], null, { scope, producer }).outcome, 'indexed');
  publishFileSourceScan(db, producer, { unresolved: [], excluded_files_observed: {}, pruned_dirs: {} });
  assert.equal(publishFileSourceReady(db, producer), true);
  const file = (db.query('SELECT id FROM project_files').get() as { id: number }).id;
  db.exec("INSERT INTO session_index_directories(session_id,directory_key,source_key) VALUES('public-session','directory','source')");
  const session = Number(db.query(`INSERT INTO session_message_embeddings(session_id,message_index,role,content_hash)
    VALUES('public-session',0,'user','hash')`).run().lastInsertRowid);
  db.query('INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(?,?,?,?,?)')
    .run(session, 'public-session', 'message', 0, 'public session quokka');
  for (const [consumer, rowid, text] of [['state', state, 'public state quokka receipt'], ['files', file, 'public file quokka'], ['sessions', session, 'public session quokka']] as const) {
    const set = families.spaceFamilySet(consumer, q.spaceId)!; families.createSpaceFamilySet(db, set);
    const eight = families.spaceFamilySet(consumer, v.QWEN3_8B_SPACE.spaceId)!; families.createSpaceFamilySet(db, eight);
    db.query(`UPDATE vector_consumers SET retained_table=active_table, retained_space=active_space, retained_at=datetime('now'),
      active_table=?,active_space=?,active_since=datetime('now'),generation=generation+1 WHERE consumer=?`).run(set.lead, q.spaceId, consumer);
    assert.deepEqual(v.storeVector(db, { table: set.lead, rowid, sourceText: text, vector, attribution: attr, path: 'scalar' }), { stored: true });
    assert.equal(v.canStoreInto(db, set.lead).allowed, true);
    assert.deepEqual(v.getEligibleVector(db, set.lead, rowid, q), vector);
    assert.equal(v.getEligibleVector(db, set.lead, rowid, v.QWEN3_8B_SPACE), null);
    assert.deepEqual(v.storeVector(db, { table: eight.lead, rowid, sourceText: text, vector, attribution: attr, path: 'scalar' }), { stored: false, reason: 'space_mismatch' });
    assert.deepEqual(v.storeVector(db, { table: set.lead, rowid, sourceText: text, vector, attribution: v.QWEN3_8B_ATTRIBUTION, path: 'scalar' }), { stored: false, reason: 'space_mismatch' });
    assert.deepEqual(readers.consumerReadTable(db, consumer, q.spaceId as any), { table: set.lead, column: set.vectorColumn });
    assert.equal(readers.requestSpaceFor([db], consumer), q.spaceId);
  }
  assert.equal(v.bindingMatchesSpace(attr.binding, q), true);
  assert.equal(v.bindingMatchesSpace('webgpu/fp16', q), false);
  const reported = await brokerProvider.embedQueryAttributed('public query');
  assert.deepEqual(reported.attribution, attr); assert.equal(budget, 758, 'served 4B costs, not 8B 688');
  const params = owlParamsForSpace(q.spaceId)!;
  assert.equal(params.t, 0.71); assert.equal(params.reference.sigma, 0.08);
  const fake: any = { modelId: four.modelId, dimensions: 1024, embeddingMode: 'gpu',
    embedQuery: async () => vector, embedDocument: async () => vector,
    embedQueryAttributed: async () => ({ vector, binding: attr.binding, attribution: attr }) };
  (globalThis as any).__cp122Provider = { spaceId: q.spaceId, provider: fake };
  const resolver = (id: string) => { assert.equal(id, q.spaceId); return { provider: fake }; };
  // File dispatch reaches the actual per-space family through a fake query provider.
  const fileOut = await executeFileSearchAsync(db, { query: 'quokka' }, fake, 'cp122-fixture', undefined, undefined, resolver);
  assert(fileOut.results.length > 0); assert.equal(fileOut.meaning_skipped, undefined);
  // AUDN 0.45 is ABOVE the fixture's 4B threshold 0.41 and BELOW 8B's 0.591.
  const near = new Float32Array(1024); near[0] = 0.45; near[1] = Math.sqrt(1 - 0.45 ** 2);
  assert.equal(checkAUDN(db, 'new unrelated words', 'new-hash', near, { type: 'observation', section: 'cp122', mode: 'gpu', vectorSpace: q }).action, 'MERGE_SUGGESTED');
  const ctx = { project_id: 'cp122-fixture', session_index: 0, current_phase: null };
  // Use the normal request planner, not a test-supplied scorer or tuning profile.
  seen.length = 0;
  await searchStateProject(db, { query: 'quokka', max_results: 5 }, fake, ctx, true);
  assert(seen.length > 0, 'actual local scorer called'); assert(seen.every(p => (p as any).t === 0.71));
  seen.length = 0;
  await hybridSearch(db, { query: 'quokka', max_results: 5, cross_project: true, project_ids: ['cp122-fixture'] }, fake, ctx, true);
  assert(seen.length > 0, 'actual federated dispatcher scorer called'); assert(seen.every(p => (p as any).t === 0.71));
  // A mixed-space request does not score two models on the same scale.
  const homes: any[] = [{ projectId: 'one', metadata: { ok: true, spaces: [{ role: 'active', qualified: true, spaceId: q.spaceId, label: q.label }] }, availability: { available: true } }];
  assert.equal(classifyStateSearch(homes, { owl: true, nomic: false }).regime, 'owl');
  assert.equal(classifyStateSearch([...homes, { ...homes[0], projectId: 'two', metadata: { ok: true, spaces: [{ role: 'active', qualified: true, spaceId: v.QWEN3_8B_SPACE.spaceId, label: v.QWEN3_8B_SPACE.label }] } }], { owl: true, nomic: false }).regime, 'b2c-words');
  console.log(JSON.stringify({ cp122_pairs: 'PASS', consumers: 3, localScorer: 'fixture-4B', clientQueryBudget: budget }));
} finally { db.close(); await client.close(); }
