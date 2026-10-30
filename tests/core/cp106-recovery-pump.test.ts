import { afterEach, expect, test } from 'bun:test';
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as health from '../../src/core/embedding-health.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import type { Database } from 'bun:sqlite';
import { recoveryContract } from '../fixtures/cp106-recovery-contract.js';

if (recoveryContract()) {
const { advanceGpuRecovery, readGpuRecovery, writeGpuRecovery, initialGenerations, writeGenerations } = await import('../../src/embedding/broker/failure-record.js');
const { createEmbeddingDrainResumer } = await import('../../src/lifecycle/embedding-drains.js');
const { embeddingDrainWork } = await import('../../src/lifecycle/embedding-recovery.js');
const { runVectorCurrencyJob } = await import('../../src/lifecycle/vector-currency.js');
const { recoveryRig, RecoveryClock } = await import('../fixtures/cp106-recovery-fixture.js');
const { writerDb, seedState, seedFile, plant, status } = await import('../fixtures/cp106-writer-fixture.js');

const resources: { dispose(): void }[] = [], databases: Database[] = [];
afterEach(() => {
  for (const resource of resources.splice(0)) resource.dispose();
  for (const db of databases.splice(0)) db.close();
  health.resetEmbeddingHealthForTests();
});
function fresh() { const db = writerDb(); databases.push(db); return db; }
function rigPump(r: ReturnType<typeof recoveryRig>, work: () => number, resume: () => Promise<unknown>) {
  // Namespace/contract access survives an older health module lacking this API; absence is an
  // explicit feature assertion, not a named-import failure mistaken for a behavioral control.
  expect(typeof health.GpuRecoveryPump).toBe('function');
  const pump = new health.GpuRecoveryPump({ mode: 'gpu', readSchedule: r.snapshot, eligibleWork: work,
    resumeEmbeddingDrains: resume, registerIncident: () => r.provider.registerGpuRecoveryEpisode(),
    now: r.clock.now, random: () => 0, setTimer: r.clock.set, clearTimer: r.clock.clear });
  resources.push(pump, { dispose: () => r.mirror.detach() }); return pump;
}
async function tick(r: ReturnType<typeof recoveryRig>, pump: health.GpuRecoveryPump) {
  r.clock.fireNext(); await pump.whenIdle(); await Promise.resolve();
}
test('G-PUMP first failure before recovery record: real elector counts, then a pending vector completes and keyed mirror clears', async () => {
  const r = recoveryRig(), db = fresh(), id = seedState(db).id;
  r.fail(); expect(readGpuRecovery(r.dir).status).toBe('absent');
  const pump = rigPump(r, () => embeddingDrainWork(db, r.provider).total,
    () => backfillStateEntryEmbeddings(db, r.provider));
  pump.start(); expect(pump.armed).toBe(true); expect(pump.nextFireAtMs).toBe(r.clock.time);
  expect(health.getEmbeddingAvailability().available).toBe(false);
  await tick(r, pump);
  expect(status(db, 'vec_state_entries', id)).toBe('pending');
  expect(readGpuRecovery(r.dir).status).toBe('ok');
  const next = r.snapshot().record!.nextAttemptAtMs;
  expect(next).toBe(r.clock.time + 30_000);
  expect(pump.nextFireAtMs).toBeGreaterThanOrEqual(next);
  await tick(r, pump);
  expect(status(db, 'vec_state_entries', id)).toBe('complete');
  expect(health.getEmbeddingAvailability().available).toBe(true); expect(pump.armed).toBe(false);
  expect(r.bindings).toEqual(['webgpu']); // no outside edit/query/event and no CPU load
});
test('G-PUMP unavailable BEFORE marker publication: floor alone discovers the later marker and recovers real pending work', async () => {
  const r = recoveryRig(), db = fresh(), id = seedState(db).id;
  r.unavailable(); expect(r.snapshot().needsReconciliation).toBe(false);
  const pump = rigPump(r, () => embeddingDrainWork(db, r.provider).total,
    () => backfillStateEntryEmbeddings(db, r.provider));
  pump.start(); expect(pump.nextFireAtMs).toBe(r.clock.time + 60_000);
  // Teardown publishes after the only health event. No event accompanies this file write.
  r.fail(); await tick(r, pump); expect(status(db, 'vec_state_entries', id)).toBe('pending');
  expect(pump.armed).toBe(true); await tick(r, pump);
  expect(status(db, 'vec_state_entries', id)).toBe('complete');
  expect(health.getEmbeddingAvailability().available).toBe(true);
});
test('G-PUMP job-only first check failure resumes without ordinary pending rows', async () => {
  const r = recoveryRig(), db = fresh(), id = seedFile(db, 'legacy file'); plant(db, 'vec_project_files', id, 'legacy file');
  db.query("UPDATE vector_provenance SET basis='legacy',space_id='legacy-unknown@legacy',input_sha256=NULL,execution_binding=NULL,embedding_path=NULL WHERE vec_table='vec_project_files'").run();
  r.fail();
  const pump = rigPump(r, () => embeddingDrainWork(db, r.provider).total,
    () => runVectorCurrencyJob(db, r.provider));
  expect(embeddingDrainWork(db, r.provider).files).toBe(0);
  pump.start(); await tick(r, pump);
  expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_job_completed_at'").get()).toBeNull();
  await tick(r, pump);
  expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_job_completed_at'").get()).not.toBeNull();
  expect(health.getEmbeddingAvailability().available).toBe(true); expect(pump.armed).toBe(false);
});
test('fresh future and already-due windows register mirror episodes; a preboot marker attempts now without a new outage', async () => {
  for (const when of ['future', 'due', 'preboot'] as const) {
    health.resetEmbeddingHealthForTests();
    const r = recoveryRig(), db = fresh(), id = seedState(db).id;
    if (when === 'preboot') { r.fail(); utimesSync(join(r.dir, 'supervisor-exit'), new Date(r.boot - 1), new Date(r.boot - 1)); }
    else {
      const record = advanceGpuRecovery(null, when === 'due' ? r.clock.time - 30_001 : r.clock.time, r.boot, { generationsOpened: 1 });
      writeGpuRecovery(r.dir, { ...record, nextAttemptAtMs: when === 'due' ? record.nextAttemptAtMs : r.clock.time + 120_000 });
      writeGenerations(r.dir, { ...initialGenerations(), generationsOpened: 1, generationsClosed: 1 });
    }
    const pump = rigPump(r, () => embeddingDrainWork(db, r.provider).total, () => backfillStateEntryEmbeddings(db, r.provider));
    pump.start();
    expect(r.registrations()).toBe(when === 'preboot' ? 0 : 1);
    expect(health.getEmbeddingAvailability().available).toBe(when === 'preboot');
    expect(pump.nextFireAtMs).toBe(when === 'future' ? r.clock.time + 120_000 : r.clock.time);
    await tick(r, pump); expect(status(db, 'vec_state_entries', id)).toBe('complete'); pump.dispose();
  }
});
test('no eligible or solely static-ineligible rows disarm with no inference; CPU-only never pumps; disposed never attempts', async () => {
  for (const variant of ['empty', 'ineligible', 'disposed', 'cpu_only'] as const) {
    health.resetEmbeddingHealthForTests(); const r = recoveryRig(), db = fresh(); r.fail();
    if (variant !== 'empty') seedState(db);
    if (variant === 'ineligible') db.query("UPDATE vector_table_spaces SET legacy_label='nomic-embed-text-v1.5/q8/tp1'").run();
    const pump = variant === 'cpu_only'
      ? new health.GpuRecoveryPump({ mode: 'cpu_only', readSchedule: r.snapshot, eligibleWork: () => 1,
        resumeEmbeddingDrains: async () => { throw new Error('CPU must not pump'); }, registerIncident: () => {},
        setTimer: r.clock.set, clearTimer: r.clock.clear, now: r.clock.now })
      : rigPump(r, () => embeddingDrainWork(db, r.provider).total, () => backfillStateEntryEmbeddings(db, r.provider));
    resources.push(pump); pump.start(); if (variant === 'disposed') pump.dispose();
    expect(pump.armed).toBe(false); expect(r.calls()).toBe(0); expect(r.bindings).toEqual([]);
  }
});
test('U3 M1: a later elected generation closes the incident; un-recovered and pending failures still register', () => {
  for (const variant of ['retired', 'running', 'due', 'future', 'pending'] as const) {
    health.resetEmbeddingHealthForTests();
    const r = recoveryRig();
    const recovered = variant === 'retired' || variant === 'running';
    writeGpuRecovery(r.dir, { ...advanceGpuRecovery(null, r.clock.time - 600_001, r.boot, { generationsOpened: 7 }),
      consecutiveFailures: 4, nextAttemptAtMs: variant === 'future' ? r.clock.time + 600_000 : r.clock.time - 1 });
    writeGenerations(r.dir, { ...initialGenerations(), generationsOpened: recovered || variant === 'pending' ? 8 : 7,
      generationsClosed: variant === 'retired' ? 8 : recovered || variant === 'pending' ? 7 : 7 });
    if (variant === 'pending') {
      const { writeSupervisorExit } = require('../../src/embedding/broker/failure-record.js');
      writeSupervisorExit(r.dir, 'gpu_context_lost');
    }
    const snapshot = r.snapshot();
    expect(snapshot.state).toBe(recovered ? 'not_started' : 'needs_attention');
    const pump = rigPump(r, () => 1, async () => {}); pump.start();
    expect(r.registrations()).toBe(recovered ? 0 : 1);
    expect(pump.armed).toBe(!recovered);
    expect(health.getEmbeddingAvailability().available).toBe(recovered);
    pump.dispose();
  }
});
test('newly advanced deadline and cross-generation cooldown cannot be bypassed by an older timer', async () => {
  const r = recoveryRig(), db = fresh(); seedState(db); r.fail();
  const pump = rigPump(r, () => 1, () => backfillStateEntryEmbeddings(db, r.provider));
  pump.start();
  // Another window counts the failure and moves the election gate before this timer fires.
  writeGpuRecovery(r.dir, { ...advanceGpuRecovery(null, r.clock.time, r.boot, { generationsOpened: 1 }), nextAttemptAtMs: r.clock.time + 600_000 });
  await tick(r, pump); expect(r.calls()).toBe(0); expect(pump.nextFireAtMs).toBe(r.clock.time + 600_000);
});
test('pump takes the later cooldown/schedule time plus bounded jitter; registration throws recheck without a model attempt', async () => {
  const r = recoveryRig(); r.fail(); let registrationThrows = true, attempts = 0;
  writeGenerations(r.dir, { ...initialGenerations(), generationsOpened: 1, generationsClosed: 0,
    failureCount: 5, failureWindowStartedAtMs: r.clock.time });
  const due = r.snapshot().earliestRetryAtMs;
  expect(due).toBe(r.clock.time + 300_001);
  const pump = new health.GpuRecoveryPump({ mode: 'gpu', eligibleWork: () => 1,
    readSchedule: r.snapshot,
    registerIncident: () => { if (registrationThrows) throw new Error('adapter not ready'); r.provider.registerGpuRecoveryEpisode(); },
    resumeEmbeddingDrains: async () => { attempts++; },
    setTimer: r.clock.set, clearTimer: r.clock.clear, now: r.clock.now, random: () => 1 });
  resources.push(pump, { dispose: () => r.mirror.detach() }); pump.start();
  expect(pump.nextFireAtMs).toBe(r.clock.time + 60_000);
  registrationThrows = false; r.clock.fireNext(); await pump.whenIdle();
  expect(attempts).toBe(0); expect(pump.nextFireAtMs).toBe(due + 5_000);
  pump.dispose(); expect(pump.armed).toBe(false);
});
test('disposing an in-flight pump never re-arms or even counts work after its await', async () => {
  const r = recoveryRig(); r.unavailable(); let release!: () => void, disposed = false, lateCounts = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pump = rigPump(r, () => { if (disposed) lateCounts++; return 1; }, () => gate);
  pump.start(); r.clock.fireNext();
  pump.dispose(); disposed = true; release(); await pump.whenIdle();
  expect(lateCounts).toBe(0); expect(pump.armed).toBe(false); expect(r.clock.timers.size).toBe(0);
});
test('record read errors/unusable refuse inference and recheck; invalid/absent do not deadlock actual unavailable work', async () => {
  const clock = new RecoveryClock(); let unusable = true, throwing = false, attempts = 0;
  const r = recoveryRig(); r.unavailable();
  const pump = new health.GpuRecoveryPump({ mode: 'gpu', eligibleWork: () => 1,
    readSchedule: () => { if (throwing) throw new Error('ACL'); return { ...r.snapshot(), recordsUnusable: unusable }; },
    registerIncident: () => {}, resumeEmbeddingDrains: async () => { attempts++; throw new Error('transient'); },
    setTimer: clock.set, clearTimer: clock.clear, now: clock.now, random: () => 0 });
  resources.push(pump, { dispose: () => r.mirror.detach() }); pump.start();
  clock.fireNext(); await pump.whenIdle(); expect(attempts).toBe(0); expect(pump.armed).toBe(true);
  throwing = true; clock.fireNext(); await pump.whenIdle(); expect(attempts).toBe(0); expect(pump.armed).toBe(true);
  throwing = false; unusable = false; writeFileSync(join(r.dir, 'gpu-recovery'), '{invalid');
  clock.fireNext(); await pump.whenIdle(); expect(attempts).toBe(1); expect(pump.armed).toBe(true);
  expect(pump.nextFireAtMs).toBe(clock.time + 60_000); // running cleared before re-arm, including throws
});
test('another window recovers first through a real facade vector: armed work cancels without a second attempt', async () => {
  const r = recoveryRig(), db = fresh(); seedState(db); r.unavailable();
  const pump = rigPump(r, () => 1, async () => { throw new Error('cancelled timer fired'); }); pump.start();
  expect(pump.armed).toBe(true);
  expect(await r.provider.embedDocument('another window ordinary work')).not.toBeNull();
  await Promise.resolve(); await Promise.resolve();
  expect(health.getEmbeddingAvailability().available).toBe(true); expect(pump.armed).toBe(false);
});
test('coalesced resumer orders all drains and parks exactly five healthy no-progress passes, then revisits', async () => {
  const abort = new AbortController(); let pending = 7, parked = 0, revisits = 0;
  const order: string[] = [];
  const resumer = createEmbeddingDrainResumer({ signal: abort.signal, eligibleWork: () => pending,
    state: async () => { order.push('state'); return 0; }, files: async () => { order.push('files'); return 0; },
    sessions: async () => { order.push('sessions'); return 0; }, job: async () => { order.push('job'); return 0; },
    backoff: async () => {}, onParked: n => { parked = n; }, onRevisit: () => { revisits++; } });
  const first = resumer.resume(); expect(resumer.resume()).toBe(first);
  expect(await first).toMatchObject({ passes: 5, parked: 7 }); expect(parked).toBe(7);
  expect(order).toEqual(Array.from({ length: 5 }, () => ['state', 'files', 'sessions', 'job']).flat());
  pending = 0; await resumer.resume(); expect(revisits).toBe(2);
});
}
