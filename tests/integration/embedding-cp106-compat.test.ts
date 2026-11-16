/** G-MIX: exact base reader/elector source, using the same primitive seams.
 * This is not a live old binary, and never starts a process/model. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { feature } from '../fixtures/cp106-runtime/contracts.js';
import { ca56Modules } from '../fixtures/cp106-ca56-source.js';
import { elect, type ElectionDependencies } from '../../src/embedding/broker/election.js';
import * as failureRecord from '../../src/embedding/broker/failure-record.js';
import { initialDiagnostics, readDiagnostics, writeDiagnostics } from '../../src/embedding/broker/diagnostics.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { getEligibleVector, spaceFromAttribution, storeVector } from '../../src/embedding/vector-space.js';
import { auditVectorCurrency } from '../../src/lifecycle/vector-currency.js';
import { prepareVectorRecoveryStartup } from '../../src/lifecycle/embedding-recovery-runtime.js';

const { initialGenerations, writeGenerations, writeSupervisorExit } = failureRecord;
const readGpuRecovery = feature<typeof failureRecord.readGpuRecovery>(failureRecord, 'readGpuRecovery');
const legacy = ca56Modules();
test('CP106 G-MIX: old elector reads new generations but ignores the new recovery wait (outside guarantee)', async () => {
  const dir = createIsolatedTestDir('cp106-old-elector');
  const now = Date.now(), boot = now - 1_000_000; let spawns = 0;
  const deps: ElectionDependencies = { lock: { tryAcquire: async () => ({ release: async () => {} }) },
    liveness: { recordedSupervisor: async () => ({ liveness: 'dead', detail: 'injected dead tree' }) },
    spawn: async () => { spawns++; }, nowMs: () => now, bootEpochMs: () => boot,
    failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 } };
  const request = { runtimeDirectory: dir, executionProvider: 'webgpu' as const, lockWaitMs: 1 };
  writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 }); writeSupervisorExit(dir, 'gpu_context_lost');
  expect((await elect(request, deps)).status).toBe('gpu_blocked');
  expect(readGpuRecovery(dir).status).toBe('ok'); expect(spawns).toBe(0);
  const old = await legacy('src/embedding/broker/election.ts');
  const oldDiagnostics = await legacy('src/embedding/broker/diagnostics.ts');
  writeDiagnostics(dir, { ...initialDiagnostics({ runtimeDirectory: dir, runtimeDirectoryBranch: 'xdg_state_home',
    endpoint: 'cp106-test-endpoint', supervisorGeneration: 1, singletonScope: null, nowMs: now }),
    events: [{ atMs: now, source: 'supervisor', event: 'gpu_recovery_wait' }] });
  expect(oldDiagnostics.readDiagnostics(dir).status).toBe('malformed');
  expect((await old.elect(request, deps)).status).toBe('elected'); expect(spawns).toBe(1);
  expect(oldDiagnostics.readDiagnostics(dir).status).toBe('ok'); // cold election replaces, not trusts, the incompatible diagnostic
});
test('CP106 G-MIX: new diagnostics members parse here, old reader rejects; old-vocabulary control parses in both', async () => {
  const dir = createIsolatedTestDir('cp106-old-diagnostics');
  const old = await legacy('src/embedding/broker/diagnostics.ts');
  const record = initialDiagnostics({ runtimeDirectory: dir, runtimeDirectoryBranch: 'xdg_state_home',
    endpoint: 'cp106-test-endpoint', supervisorGeneration: 1, singletonScope: null, nowMs: 1_000_000 });
  writeDiagnostics(dir, record);
  expect(readDiagnostics(dir).status).toBe('ok'); expect(old.readDiagnostics(dir).status).toBe('ok');
  for (const event of ['gpu_service_failed', 'gpu_recovery_wait'] as const) {
    writeDiagnostics(dir, { ...record, events: [{ atMs: 1_000_001, source: 'supervisor', event }] });
    const read = readDiagnostics(dir); expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record.events[0]?.event).toBe(event);
    expect(old.readDiagnostics(dir).status).toBe('malformed');
  }
});

test('U1 ca56 generation/exit parsers read candidate records; old-vocabulary positive remains readable', async () => {
  const dir = createIsolatedTestDir('cp106-old-records');
  const old: typeof failureRecord = await legacy('src/embedding/broker/failure-record.ts');
  writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 });
  expect(old.readGenerations(dir).status).toBe('ok');
  writeSupervisorExit(dir, 'idle'); expect(old.readSupervisorExit(dir).status).toBe('ok');
  writeSupervisorExit(dir, 'gpu_context_lost');
  expect(old.readSupervisorExit(dir).status).toBe('ok');
});

test('U1 ca56 real open/runner/B1 reads genuine 17 and migrated 18 without resetting or altering the database', async () => {
  const oldMigrations: typeof import('../../src/core/migrations.js') = await legacy('src/core/migrations.ts');
  const oldDatabase: typeof import('../../src/core/database.js') = await legacy('src/core/database.ts');
  const oldSchema: typeof import('../../src/core/schema.js') = await legacy('src/core/schema.ts');
  expect(oldMigrations.getMigrationManifest().at(-1)).toEqual({ version: 17, name: 'cp104_history_write_id' });
  const path = join(createIsolatedTestDir('cp106-old-open'), 'sams.db');
  let db = new Database(path);
  try {
    expect(oldMigrations.initializeProjectDatabase(db).migrationResult).toMatchObject({ success: true, current_version: 17 });
    expect(loadExtensions(db).vecLoaded).toBe(true); oldSchema.applyVecSchema(db);
    db.exec("INSERT INTO state_entries(entry_id,type,content,actor_type,embedding_status) VALUES('u1:1','observation','rollback input','agent','complete')");
    const vector = new Float32Array(768); vector[0] = 1;
    db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES(1,?)').run(vector);
    db.close(); db = oldDatabase.openDatabase(path);
    expect(oldMigrations.initializeProjectDatabase(db).migrationResult).toMatchObject({ success: true, applied: [], current_version: 17 });
    // CP111's 19, CP113's additive observation 20, CP108's schema-only 21, CP-stm-126's 22 and CP-stm-128's 23 follow 18 on the same open.
    expect(initializeProjectDatabase(db).migrationResult).toMatchObject({ success: true, applied: [18, 19, 20, 21, 22, 23], current_version: 23 });
    expect(loadExtensions(db).vecLoaded).toBe(true); applyVecSchema(db);
    const attribution = { binding: 'webgpu/fp16', modelArtifactManifest: 'u1-model', tokenizerArtifactManifest: 'u1-tokenizer' };
    expect(storeVector(db, { table: 'vec_state_entries', rowid: 1, sourceText: 'rollback input', vector, attribution, path: 'scalar', replace: true }).stored).toBe(true);
    const snapshot = () => JSON.stringify(['schema_migrations', 'state_entries', 'vector_provenance', 'vector_spaces', 'vector_table_spaces']
      .map(table => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    const before = snapshot();
    db.close(); db = oldDatabase.openDatabase(path); expect(oldDatabase.loadExtensions(db).vecLoaded).toBe(true);
    // Match ca56 plugin/index.ts:353-374: B1 precedes the migration runner.
    expect(oldSchema.ensureIndexTables(db, { vecLoaded: true }).outcome).toBe('present');
    // The database now stands at 23 (CP-stm-128); the rollback runner reads it as current and applies nothing.
    expect(oldMigrations.initializeProjectDatabase(db).migrationResult).toMatchObject({ success: true, applied: [], current_version: 23 });
    expect(snapshot()).toBe(before);
    expect(new Float32Array(db.query<any, []>('SELECT content_embedding FROM vec_state_entries WHERE rowid=1').get().content_embedding.buffer)[0]).toBe(1);
    expect(getEligibleVector(db, 'vec_state_entries', 1, spaceFromAttribution(attribution))).toEqual(vector);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
  } finally { db.close(); }
});

test('U1 old FTS-only writer census residual: same text preserves; changed text needs the CP106 audit', async () => {
  const old = await ca56Modules({ 'src/session/session-embeddings.ts': ['insertFtsRow'] })('src/session/session-embeddings.ts');
  const db = new Database(':memory:');
  try {
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    expect(loadExtensions(db).vecLoaded).toBe(true); applyVecSchema(db);
    db.exec("INSERT INTO session_message_embeddings(id,session_id,message_index,role,content_hash,embedding_status) VALUES(1,'u1-session',0,'user','metadata-hash','complete')");
    db.exec("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(1,'u1-session',0,0,'old FTS input')");
    const attribution = { binding: 'webgpu/fp16', modelArtifactManifest: 'u1-model', tokenizerArtifactManifest: 'u1-tokenizer' };
    const vector = new Float32Array(768); vector[0] = 1;
    expect(storeVector(db, { table: 'vec_session_messages', rowid: 1, sourceText: 'old FTS input', vector, attribution, path: 'scalar', replace: true }).stored).toBe(true);
    const pid = db.query<any, []>('SELECT pid FROM vector_provenance').get().pid;
    old.insertFtsRow(db, 1, 'u1-session', 0, 0, 'old FTS input');
    expect((await auditVectorCurrency(db, 'vec_session_messages', { repair: false })).findings).toBe(0);
    expect(getEligibleVector(db, 'vec_session_messages', 1, spaceFromAttribution(attribution))).toEqual(vector);
    old.insertFtsRow(db, 1, 'u1-session', 0, 0, 'changed FTS input');
    // Virtual-FTS writes do not fire metadata status/hash triggers. This is an observed
    // outside-H5-guarantee residual, not an assertion that the old writer is protected.
    expect(db.query<any, []>('SELECT pid FROM vector_provenance').get().pid).toBe(pid);
    expect(getEligibleVector(db, 'vec_session_messages', 1, spaceFromAttribution(attribution))).toEqual(vector);
    expect((await auditVectorCurrency(db, 'vec_session_messages', { yield: async () => {} })).quarantined).toBe(1);
    expect(getEligibleVector(db, 'vec_session_messages', 1, spaceFromAttribution(attribution))).toBeNull();
    expect(db.query<any, []>('SELECT content FROM session_content_fts WHERE rowid=1').get().content).toBe('changed FTS input');
  } finally { db.close(); }
});

test('U3R S-B: actual ca56 B1 rebuild rolls forward through the startup fence and audit without restoring unique state', async () => {
  const oldSchema: typeof import('../../src/core/schema.js') = await legacy('src/core/schema.ts');
  const db = new Database(':memory:');
  try {
    expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
    expect(loadExtensions(db).vecLoaded).toBe(true); applyVecSchema(db);
    db.exec("UPDATE schema_migrations SET applied_at='2000-01-01 00:00:00' WHERE version=18");
    db.exec("INSERT INTO state_entries(entry_id,type,content,actor_type) VALUES('rollback:unique','observation','unique state written during rollback','agent')");
    const unique = JSON.stringify(db.query("SELECT * FROM state_entries WHERE entry_id='rollback:unique'").get());
    db.exec("INSERT INTO session_message_embeddings(id,session_id,message_index,role,content_hash,embedding_status) VALUES(1,'old',0,'user','old','complete')");
    db.exec("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(1,'old',0,0,'old source')");
    const vector = new Float32Array(768); vector[0] = 1;
    db.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES(1,?)').run(vector);
    db.exec("INSERT INTO vector_provenance(vec_table,vec_rowid,space_id,basis) VALUES('vec_session_messages',1,'legacy-unknown@legacy','legacy')");
    // Exercise the unchanged exported ca56 module, not a hand-written event or rebuild.
    db.exec('DROP TABLE session_content_fts');
    expect(oldSchema.ensureIndexTables(db, { vecLoaded: true }).outcome).not.toBe('present');
    const event = JSON.parse(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='index_tables_recreated'").get()!.value);
    expect([...event.created, ...event.dropped, ...event.vector_tables_recreated]).toContain('session_message_embeddings');
    db.exec("INSERT INTO session_message_embeddings(id,session_id,message_index,role,content_hash,embedding_status) VALUES(1,'new',0,'user','new','complete')");
    db.exec("INSERT INTO session_content_fts(rowid,session_id,message_id,chunk_index,content) VALUES(1,'new',0,0,'new source at reused id')");
    db.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES(1,?)').run(vector);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_provenance WHERE vec_table='vec_session_messages'").get()!.n).toBe(1);
    prepareVectorRecoveryStartup(db);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_provenance WHERE vec_table='vec_session_messages'").get()!.n).toBe(0);
    expect((await auditVectorCurrency(db, 'vec_session_messages', { yield: async () => {} })).queuedMissingProvenance).toBe(1);
    expect(db.query<{ embedding_status: string }, []>('SELECT embedding_status FROM session_message_embeddings WHERE id=1').get()!.embedding_status).toBe('pending');
    expect(JSON.stringify(db.query("SELECT * FROM state_entries WHERE entry_id='rollback:unique'").get())).toBe(unique);
  } finally { db.close(); }
});
