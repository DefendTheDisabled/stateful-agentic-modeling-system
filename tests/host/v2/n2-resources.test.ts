/** CP-stm-107 N2: same-module activation resource custody; no model or native service launch. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { setup } from '../../../src/host/v2/server.js';
import { registerTemplates } from '../../../src/host/v2/templates.js';
import { bindEmbeddingRecovery, getEmbeddingRecovery } from '../../../src/lifecycle/embedding-recovery.js';
import { nudgeDrains } from '../../../src/write/embedding-route.js';
import { createEmbeddingRecoveryRuntime } from '../../../src/lifecycle/embedding-recovery-runtime.js';
import * as drains from '../../../src/lifecycle/embedding-drains.js';
import { OwlCorpusCall, owlCorpusStatus, type OwlNarrowRow } from '../../../src/read/search-owl-corpus.js';
import { owlEntryModel } from '../../../src/read/search-owl.js';
import { PAGE_MEMO, pageMemoFor, pageMemoSizeOf as pageMemoSize } from '../../../src/read/search-page-memo.js';
import * as production from '../../../src/embedding/broker/production.js';
import * as detection from '../../../src/embedding/gpu-detection.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { fixture, start, gatedProvider, deferred } from './p1-fixtures.js';
import { fakeHost } from './fake-host.js';
import { resolveConfig } from '../../../src/plugin/config.js';
import { requireModelsAbsent, useEmptyModelsRoot } from '../../fixtures/model-premise.js';
import { setRemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';

// v2 setup installs the process-wide remote-database admission for the life of the module graph. Remove it
// after each test here, so later files in the same run do not open legacy targets through v2 admission.
afterEach(() => { setRemoteDatabaseAdmission(); });

function populate(db: Database, project: string) {
  for (const [suffix, invalid] of [['current', null], ['archived', '2026-01-01']] as const) {
    db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,invalid_at)
      VALUES (?,'working_model',?,?,'agent',?)`)
      .run(`${project}:${suffix}`, `${project} ${suffix}`,
        Array.from({ length: 1600 }, (_, i) => `distinctive-token-${i}`).join(' '), invalid);
  }
  const rows = db.query<OwlNarrowRow, []>('SELECT id,entry_id,subject_id,section,tags,triggers,invalid_at FROM state_entries').all();
  const call = new OwlCorpusCall(db, db.filename, project, text => owlEntryModel(text, project));
  call.rows(rows); call.idf(['corpus'], rows.filter(row => !row.invalid_at).map(row => row.id)); call.finish();
  return rows;
}

test('N2 activation Cleanup releases its OWL archived timer/corpus and memo, never its same-module peer', async () => {
  const a = new Activation('n2-a'), b = new Activation('n2-b');
  const ca = capabilities(a, () => {}), cb = capabilities(b, () => {});
  const da = createTestDb().db, db = createTestDb().db; seedProjectMeta(da); seedProjectMeta(db);
  ca.bindSearchCaches!(da); cb.bindSearchCaches!(db);
  const timer = spyOn(globalThis, 'setTimeout'), clear = spyOn(globalThis, 'clearTimeout');
  const oldTotal = PAGE_MEMO.limitTotal;
  try {
    const rowsA = populate(da, 'n2-a'), rowsB = populate(db, 'n2-b');
    const sweepTimers = timer.mock.calls.flatMap((args, i) => Number(args[1]) > 500_000 ? [timer.mock.results[i]!.value] : []);
    expect(sweepTimers).toHaveLength(2);
    expect(owlCorpusStatus(da)).toMatchObject({ projects: 1, retention_scope: 'activation', counters_scope: 'loaded_module' });
    expect(Number(owlCorpusStatus(da).archived_mib)).toBeGreaterThan(0);
    PAGE_MEMO.limitTotal = 1;
    pageMemoFor(da, 'n2-token')!.replacement.lookup(rowsA[0]!.id);
    pageMemoFor(db, 'n2-token')!.replacement.lookup(rowsB[0]!.id);
    pageMemoFor(da, 'n2-token'); // A's aggregate eviction must not clear B's one memo entry.
    expect(pageMemoSize(db)).toBe(1);
    await a.cleanup();
    expect(clear.mock.calls.some(args => args[0] === sweepTimers[0])).toBe(true);
    expect(clear.mock.calls.some(args => args[0] === sweepTimers[1])).toBe(false);
    expect(owlCorpusStatus(da)).toMatchObject({ projects: 0, archived_mib: 0 });
    expect(pageMemoSize(da)).toBe(0);
    expect(owlCorpusStatus(db)).toMatchObject({ projects: 1 }); expect(pageMemoSize(db)).toBe(1);
    await b.cleanup();
    expect(clear.mock.calls.some(args => args[0] === sweepTimers[1])).toBe(true);
    expect(owlCorpusStatus(db)).toMatchObject({ projects: 0 }); expect(pageMemoSize(db)).toBe(0);
  } finally {
    PAGE_MEMO.limitTotal = oldTotal;
    await a.cleanup(); await b.cleanup(); timer.mockRestore(); clear.mockRestore(); da.close(); db.close();
  }
});

test('N2 no-model v2 setup creates no recovery runtime, GPU probe, broker or child process', async () => {
  const f = fixture('n2-no-models'), host = fakeHost(f.directory);
  // Release item C: the run's shared model cache can hold files earlier tests staged. Give this test an empty
  // model root, and if the premise still does not hold, fail here with what the process sees, not at the broker spy.
  const restoreModels = useEmptyModelsRoot();
  try { requireModelsAbsent(resolveConfig(f.directory, f.environment, { persist: false }), 'N2 no-model setup'); }
  catch (error) { restoreModels(); throw error; }
  const spawn = spyOn(Bun, 'spawn').mockImplementation(() => { throw new Error('N2 forbids child launch'); });
  const sync = spyOn(Bun, 'spawnSync').mockImplementation(() => { throw new Error('N2 forbids sync child launch'); });
  const broker = spyOn(production, 'composeProductionBroker').mockImplementation(() => { throw new Error('N2 forbids broker launch'); });
  const cuda = spyOn(detection, 'measureCudaGpu').mockImplementation(async () => { throw new Error('N2 forbids CUDA probe'); });
  const vulkan = spyOn(detection, 'measureVulkanGpu').mockImplementation(async () => { throw new Error('N2 forbids Vulkan probe'); });
  let cleanup: (() => Promise<void>) | undefined, state: any;
  try {
    cleanup = await setup(host, { environment: f.environment, observe(_a, value) { state = value; } });
    expect(state.initialized).not.toBe(false); expect(state.db).toBeTruthy();
    expect(getEmbeddingRecovery(state.db)).toBeNull();
    populate(state.db, 'n2-wired');
    expect(owlCorpusStatus(state.db)).toMatchObject({ projects: 1 });
    await Bun.sleep(250); // Cross the old recovery-start timer; this is not a latency measurement.
    expect(broker).not.toHaveBeenCalled(); expect(cuda).not.toHaveBeenCalled(); expect(vulkan).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled(); expect(sync).not.toHaveBeenCalled();
    await cleanup();
    expect(owlCorpusStatus(state.db)).toMatchObject({ projects: 0 });
  } finally {
    try { await cleanup?.(); spawn.mockRestore(); sync.mockRestore(); broker.mockRestore(); cuda.mockRestore(); vulkan.mockRestore(); }
    finally { restoreModels(); }
  }
});

test('N2 CP112 external definition skips only the bundled agent; canonical skills stay natively registered', async () => {
  const f = fixture('n2-external-definition'), host = fakeHost(f.directory);
  writeFileSync(join(f.directory, 'sams.json'), JSON.stringify({ federation_root: false, state_manager_definition: 'external' }));
  const read = fs.readFileSync;
  const noBundle = spyOn(fs, 'readFileSync').mockImplementation(((path: fs.PathOrFileDescriptor, ...args: any[]) => {
    if (String(path).replaceAll('\\', '/').endsWith('/src/templates/agent/state-manager.md')) throw new Error('Unneeded bundle read');
    return (read as any)(path, ...args);
  }) as typeof read);
  let cleanup: (() => Promise<void>) | undefined;
  try {
    cleanup = await setup(host, { environment: f.environment, embeddingProvider: null });
    expect(host.registeredAgents.has('state-manager')).toBe(false); expect(host.registeredSkills.size).toBe(6);
  } finally { await cleanup?.(); noBundle.mockRestore(); }
  const bundled = fakeHost(f.directory), activation = new Activation('n2-bundled-control');
  try {
    await registerTemplates(bundled, activation);
    expect(bundled.registeredAgents.has('state-manager')).toBe(true); expect(bundled.registeredSkills.size).toBe(6);
    expect(bundled.registeredAgents.get('state-manager')!.system).toContain('state-manager');
  } finally { await activation.cleanup(); }
});

test('N2 coalesced recovery follow-up reuses the activation scheduler and is cancelled by Cleanup', async () => {
  const db = createTestDb().db; seedProjectMeta(db);
  const activation = new Activation('n2-follow'), counted = deferred(), finish = deferred();
  const resumer = spyOn(drains, 'createEmbeddingDrainResumer').mockImplementation(options => ({
    async resume() { options.eligibleWork(); counted.resolve(); await finish.promise;
      return { progress: 0, passes: 1, parked: 0, interrupted: false }; },
    async whenIdle() {},
  }));
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: db.filename, owner: activation.owner,
    provider: null, vecAvailable: true, signal: activation.abort.signal, watcher: () => null,
    sessionRunner: { start: () => 'skipped_no_session_db', whenIdle: async () => {}, resumePending: async () => 0 },
    runOwned: activation.run, schedule: activation.schedule.bind(activation) });
  activation.own('fixture-runtime', async () => { runtime.dispose(); await runtime.whenIdle(); });
  try {
    const first = runtime.resume(); await counted.promise;
    expect(runtime.resume()).toBe(first); // Arrives after the run's last count.
    finish.resolve(); await first;
    expect(activation.timers.size).toBe(1);
    const fired = activation.timerFirings;
    await activation.cleanup(); await Bun.sleep(0);
    expect(activation.timers.size).toBe(0); expect(activation.timerFirings).toBe(fired);
  } finally { finish.resolve(); await activation.cleanup(); resumer.mockRestore(); db.close(); }
});

test('N2 an enabled GPU measurement is owned/drained, not an untracked background promise', async () => {
  const entered = deferred(), finish = deferred();
  const cuda = spyOn(detection, 'measureCudaGpu').mockImplementation(async () => { entered.resolve(); await finish.promise; return null; });
  const p = start(fixture('n2-gpu-ownership'), gatedProvider().provider);
  try {
    await entered.promise;
    expect([...p.activation.operations.values()].some(operation => operation.kind === 'gpu-detection')).toBe(true);
    const cleanup = p.activation.cleanup();
    expect(p.activation.abort.signal.aborted).toBe(true); expect(p.activation.disposed).toBe(false);
    finish.resolve(); await cleanup;
    expect(p.activation.disposed).toBe(true);
  } finally { finish.resolve(); await p.activation.cleanup(); cuda.mockRestore(); }
});

test('N2 write nudges use the existing owned scheduler, cancel at Cleanup and stay inert after abort', async () => {
  const db = createTestDb().db; seedProjectMeta(db);
  const activation = new Activation('n2-write-nudge');
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: db.filename, owner: activation.owner,
    provider: null, vecAvailable: false, signal: activation.abort.signal, watcher: () => null,
    sessionRunner: { start: () => 'skipped_no_session_db', whenIdle: async () => {}, resumePending: async () => 0 },
    runOwned: activation.run, schedule: activation.schedule.bind(activation) });
  activation.own('fixture-runtime', async () => { runtime.dispose(); await runtime.whenIdle(); });
  const resume = spyOn(runtime, 'resume');
  try {
    nudgeDrains(db);
    expect(activation.timers.size).toBe(1);
    const fired = activation.timerFirings;
    await activation.cleanup(); await Bun.sleep(0);
    expect(activation.timers.size).toBe(0); expect(activation.timerFirings).toBe(fired);
    expect(resume).not.toHaveBeenCalled();
    expect(() => runtime.nudge!()).not.toThrow(); // A late already-committed producer cannot fail at schedule().
    const timer = spyOn(globalThis, 'setTimeout');
    try { nudgeDrains(db); expect(timer).not.toHaveBeenCalled(); }
    finally { timer.mockRestore(); }
  } finally { await activation.cleanup(); resume.mockRestore(); db.close(); }
});

test('N2 default write nudge retains the v1 deferred runtime path', async () => {
  const db = createTestDb().db;
  const resume = () => Promise.resolve({ progress: 0, passes: 0, parked: 0, interrupted: false });
  const runtime = { resume, status: () => ({} as any), dispose() {}, whenIdle: async () => {} };
  const unbind = bindEmbeddingRecovery(db, runtime), called = spyOn(runtime, 'resume');
  let queued: (() => void) | undefined, unrefs = 0;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
    queued = callback; return { unref() { unrefs++; } };
  }) as unknown as typeof setTimeout);
  try {
    nudgeDrains(db);
    expect(timer.mock.calls.some(args => args[1] === 0)).toBe(true);
    expect(unrefs).toBe(1); expect(queued).toBeFunction();
    expect(called).not.toHaveBeenCalled();
    queued!(); // Controlled macrotask boundary, not a wait on an unref'd Bun1.3 timer.
    expect(called).toHaveBeenCalledWith('nudge');
    unbind(); queued!(); expect(called).toHaveBeenCalledTimes(1); // Original v1 dynamic lookup is retained.
  } finally { unbind(); timer.mockRestore(); called.mockRestore(); db.close(); }
});
