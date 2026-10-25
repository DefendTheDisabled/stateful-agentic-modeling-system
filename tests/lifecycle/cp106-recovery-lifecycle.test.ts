import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { FileWatcher } from '../../src/files/watcher.js';
import { createOwnerToken, releaseSingleFlightOwner, tryAcquireSingleFlight } from '../../src/core/single-flight-registry.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import type { SessionIndexRunner } from '../../src/session/session-index-run.js';
import { recoveryContract } from '../fixtures/cp106-recovery-contract.js';

if (recoveryContract()) {
const { createEmbeddingRecoveryRuntime, prepareVectorRecoveryStartup } = await import('../../src/lifecycle/embedding-recovery-runtime.js');
const { embeddingDrainWork, getEmbeddingRecovery, readParkedEmbeddingWork, resumeEmbeddingDrains } = await import('../../src/lifecycle/embedding-recovery.js');
const { missingProvenanceTriggers } = await import('../../src/core/schema.js');
const { meaningUsable, spaceFromAttribution } = await import('../../src/embedding/vector-space.js');
const { WriterProvider, GPU_ATTR, writerDb, seedState, seedFile, seedSession, plant, status } = await import('../fixtures/cp106-writer-fixture.js');
const { recoveryRig } = await import('../fixtures/cp106-recovery-fixture.js');
const { createRetryableBrokerProviders } = await import('../../src/embedding/broker/provider.js');
const { linuxStartupDetail } = await import('../../src/embedding/broker/custody-backend.js');
const { getEmbeddingAvailability } = await import('../../src/core/embedding-health.js');

const dbs: Database[] = [], disposables: { dispose(): void }[] = [];
afterEach(() => {
  for (const item of disposables.splice(0)) item.dispose();
  for (const db of dbs.splice(0)) db.close();
  resetEmbeddingHealthForTests();
});
function fresh() { const db = writerDb(); dbs.push(db); return db; }
const sessionRunner: SessionIndexRunner = { start: () => 'skipped_no_session_db', resumePending: async () => 0, whenIdle: async () => {} };
function runtime(db: Database, provider = new WriterProvider(), aliases: Database[] = []) {
  const abort = new AbortController(), owner = createOwnerToken('cp106-test');
  const root = createIsolatedTestDir('cp106-runtime-');
  const value = createEmbeddingRecoveryRuntime({ db, aliases, dbPath: join(root, 'sams.db'), owner,
    provider, signal: abort.signal, vecAvailable: true, watcher: () => null, sessionRunner });
  disposables.push(value); return { value, abort, owner, root };
}
test('eligible work matches active/current state, file, certified-own session claims and table admission', () => {
  const db = fresh(), provider = new WriterProvider();
  seedState(db); const retired = seedState(db).id;
  db.query("UPDATE state_entries SET invalid_at=datetime('now') WHERE id=?").run(retired);
  seedFile(db); seedSession(db, 'owned', 0, 'owned'); seedSession(db, 'uncertified', 0, 'uncertified');
  db.query("UPDATE session_index_directories SET directory_key=NULL WHERE session_id='uncertified'").run();
  expect(embeddingDrainWork(db, provider)).toEqual({ entries: 1, files: 1, sessions: 1, job: 0, total: 3 });
  db.query("UPDATE vector_table_spaces SET legacy_label='nomic-embed-text-v1.5/q8/tp1' WHERE vec_table='vec_project_files'").run();
  expect(embeddingDrainWork(db, provider)).toEqual({ entries: 1, files: 0, sessions: 1, job: 0, total: 2 });
  expect(embeddingDrainWork(db, null).total).toBe(0);
});
test('startup trigger definition repair withholds only affected meaning until audit quarantines and normal drains replace stale text', async () => {
  const db = fresh(), id = seedState(db, 'old source').id;
  plant(db, 'vec_state_entries', id, 'old source');
  db.exec('DROP TRIGGER vp_state_content');
  db.query("UPDATE state_entries SET content='changed while invalidation was absent' WHERE id=?").run(id);
  const space = spaceFromAttribution(GPU_ATTR, 768, 'nomic-ai/nomic-embed-text-v1.5')!;
  prepareVectorRecoveryStartup(db);
  expect(missingProvenanceTriggers(db)).toEqual([]);
  expect(meaningUsable(db, 'vec_state_entries', space)).toMatchObject({ usable: false, reason: 'checking' });
  expect(db.query("SELECT key FROM project_meta WHERE key LIKE 'vector_checking:%'").all()).toEqual([{ key: 'vector_checking:vec_state_entries' }]);
  const r = runtime(db); await r.value.resume('startup');
  expect(status(db, 'vec_state_entries', id)).toBe('complete');
  expect(meaningUsable(db, 'vec_state_entries', space).usable).toBe(true);
  expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_checking:vec_state_entries'").get()).toBeNull();
  // Correct trigger names with WRONG definitions also require repair/withholding.
  db.exec('DROP TRIGGER vp_state_content; CREATE TRIGGER vp_state_content AFTER UPDATE OF content ON state_entries BEGIN SELECT 1; END');
  prepareVectorRecoveryStartup(db); expect(meaningUsable(db, 'vec_state_entries', space).reason).toBe('checking');
});
test('ordinary startup does not audit on every start; one-time completion and missing-trigger flags independently control work', async () => {
  const db = fresh(), id = seedState(db, 'current').id; plant(db, 'vec_state_entries', id, 'current');
  const r = runtime(db); await r.value.resume('startup');
  const completed = db.query("SELECT value FROM project_meta WHERE key='vector_job_completed_at'").get(); expect(completed).not.toBeNull();
  // Corrupt the fingerprint, not text. No invalidation trigger was missing: this is NOT an
  // every-start full scan. An explicit audit/rollback action owns such a re-assessment.
  db.query("UPDATE vector_provenance SET input_sha256='not-current' WHERE vec_table='vec_state_entries'").run();
  prepareVectorRecoveryStartup(db); await r.value.resume('startup');
  expect(status(db, 'vec_state_entries', id)).toBe('complete');
  expect(db.query("SELECT value FROM project_meta WHERE key='vector_job_completed_at'").get()).toEqual(completed);
});
test('readDb alias requests same coalesced runtime; running is local, parked persists as counts, disposal unbinds aliases', async () => {
  const db = fresh(), alias = fresh(), provider = new WriterProvider(); seedState(db);
  provider.attribution = null; // available but cannot publish: five no-progress passes
  const r = runtime(db, provider, [alias]);
  expect(getEmbeddingRecovery(alias)).toBe(r.value);
  const first = resumeEmbeddingDrains(alias, 'maintenance')!;
  expect(resumeEmbeddingDrains(db, 'maintenance')).toBe(first);
  expect(r.value.status().running).toBe(true);
  expect(await first).toMatchObject({ passes: 5, parked: 1 });
  expect(r.value.status().running).toBe(false);
  expect(readParkedEmbeddingWork(db)).toEqual({ entries: 1, files: 0, sessions: 0, job: 0, total: 1 });
  provider.attribution = GPU_ATTR; await resumeEmbeddingDrains(alias, 'maintenance');
  expect(readParkedEmbeddingWork(db).total).toBe(0);
  r.abort.abort(); expect(getEmbeddingRecovery(db)).toBeNull(); expect(getEmbeddingRecovery(alias)).toBeNull();
  expect(resumeEmbeddingDrains(alias)).toBeNull();
});
test('existing process registry parks five busy passes instead of launching a competing project continuation', async () => {
  const db = fresh(); seedState(db); const r = runtime(db);
  const holder = createOwnerToken('other-instance');
  const lease = tryAcquireSingleFlight('embedding-drains', join(r.root, 'sams.db'), holder)!;
  try {
    expect(await r.value.resume('startup')).toMatchObject({ passes: 5, parked: 1 });
    expect(readParkedEmbeddingWork(db).total).toBe(1);
  } finally { lease.release(); releaseSingleFlightOwner(holder); }
  await r.value.resume('maintenance'); expect(readParkedEmbeddingWork(db).total).toBe(0);
});
test('watcher reset-and-await entry resumes a stopped failure breaker and coalesces the same file drain', async () => {
  const db = fresh(), provider = new WriterProvider(), id = seedFile(db);
  const watcher = new FileWatcher({ db, projectPath: createIsolatedTestDir('cp106-watcher-'),
    includePatterns: [], excludePatterns: [], codeExtensions: [], categorySuffixes: {}, authorityPatterns: {},
    embeddingProvider: provider, vecAvailable: true });
  disposables.push({ dispose: () => watcher.stop() });
  // Represent the existing breaker's tripped state without creating edits or another pump.
  (watcher as unknown as { drainFailureStreak: number }).drainFailureStreak = 100;
  const first = watcher.resumePendingEmbeddings(); expect(watcher.resumePendingEmbeddings()).toBe(first);
  expect(await first).toBe(1); expect(status(db, 'vec_project_files', id)).toBe('complete');
  watcher.stop(); expect(await watcher.resumePendingEmbeddings()).toBe(0);
});
test('an already-disposed runtime binds no live handle and reads no closed DB metadata', async () => {
  const raw = fresh(), abort = new AbortController(); abort.abort(); let touches = 0;
  const db = new Proxy(raw, { get() { touches++; throw new Error('disposed runtime touched DB'); } });
  const value = createEmbeddingRecoveryRuntime({ db, dbPath: 'cp106-already-aborted', owner: createOwnerToken('aborted'),
    provider: null, vecAvailable: true, signal: abort.signal, watcher: () => null, sessionRunner });
  expect(await value.resume('startup')).toMatchObject({ interrupted: true });
  expect(getEmbeddingRecovery(db)).toBeNull(); expect(touches).toBe(0);
});
test('a deferred Linux-R facade acquires the recovery pump when its runtime directory becomes known; eager control also recovers', async () => {
  for (const deferred of [false, true]) {
    resetEmbeddingHealthForTests();
    const db = fresh(), id = seedState(db).id, r = recoveryRig(); r.fail();
    const provider = deferred ? createRetryableBrokerProviders({ modelId: r.provider.modelId,
      dimensions: r.provider.dimensions, initialDetail: linuxStartupDetail('linux_runtime_directory_unavailable', true),
      compose: () => ({ kind: 'ready', providers: { foreground: r.provider, background: r.provider } }),
    }).background : r.provider;
    if (deferred) expect(provider.brokerRuntimeDirectory).toBeUndefined();
    const abort = new AbortController();
    const value = createEmbeddingRecoveryRuntime({ db, dbPath: join(r.root, 'home.db'), owner: createOwnerToken('late-r'),
      provider, vecAvailable: true, signal: abort.signal, watcher: () => null, sessionRunner,
      pumpClock: { now: r.clock.now, random: () => 0, setTimer: r.clock.set, clearTimer: r.clock.clear } });
    disposables.push(value, { dispose: () => r.mirror.detach() });
    value.start();
    if (deferred) {
      expect(r.clock.timers.size).toBe(0);
      await value.resume('startup'); // the ordinary first drain resolves R, then hits a real GPU wait
    } else { r.clock.fireNext(); await value.whenIdle(); }
    expect(status(db, 'vec_state_entries', id)).toBe('pending');
    expect(provider.brokerRuntimeDirectory).toBe(r.dir);
    expect(r.clock.timers.size).toBe(1); // no outside edit/query or synthetic success to restart it
    r.clock.fireNext(); await value.whenIdle();
    expect(status(db, 'vec_state_entries', id)).toBe('complete');
    expect(getEmbeddingAvailability().available).toBe(true); expect(r.clock.timers.size).toBe(0);
    expect(r.bindings).toEqual(['webgpu']); value.dispose();
  }
});
}
