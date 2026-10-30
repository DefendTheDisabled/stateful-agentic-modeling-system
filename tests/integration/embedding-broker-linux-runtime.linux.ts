/** CP-stm-093 B: actual production factory/election/supervisor/worker, not a stub. */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { linuxNative } from '../../src/embedding/broker/ffi-linux.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { acquireLinuxLock, LinuxProcessReference, linuxRealmId, readLinuxOwnership, readLinuxScope,
  repairLinuxModelOwner } from '../../src/embedding/broker/linux-ownership.js';
import { locatePublicTestModelCache } from '../fixtures/public-model-cache.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';

const modelsRoot = locatePublicTestModelCache();
const ordinaryUser = process.getuid?.() !== 0;
if (!ordinaryUser) console.warn('[CP093 runtime] ordinary-user model gates UNRUN under root');
const signals = dlopen('libc.so.6', { pidfd_send_signal: {
  args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32,
} });
const bytes = (vector: Float32Array | null): string => {
  expect(vector).not.toBeNull();
  if (!vector) throw new Error('real CPU broker returned null');
  expect(vector.length).toBe(768);
  expect(Array.from(vector).every(Number.isFinite)).toBe(true);
  expect(Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0))).toBeCloseTo(1, 5);
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
};

test.skipIf(!modelsRoot || !ordinaryUser)('actual common Linux CPU broker matches identical scalar/query/batch oracle and retires', async () => {
  const status = readFileSync('/proc/self/status', 'utf8');
  console.log('CP093 runner ordinary-user surface', JSON.stringify({ uid: process.getuid?.(),
    guards: status.split('\n').filter(line => /^(Cap|NoNewPrivs)/.test(line)) }));
  const result = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error('production composition refused');
  const { client, providers, runtimeDirectory } = result.composition;
  const scope = readLinuxScope(), realmId = linuxRealmId(runtimeDirectory);
  const ownership = () => readLinuxOwnership(runtimeDirectory, scope, realmId);
  const started = performance.now();
  try {
    const documents = ['Wheelchair access requires a usable entrance.', 'A database transaction preserves committed state.'];
    let first: Float32Array | null = null;
    for (let attempt = 0; attempt < 6 && !first; attempt++) {
      first = await providers.foreground.embedDocument(documents[0]!);
      if (!first) await Bun.sleep(100);
    }
    if (!first) console.log('CP093 runtime failed', JSON.stringify({ detail: client.startup_detail, ownership: ownership(), runtimeDirectory }));
    const coldMs = performance.now() - started;
    const scalar = [bytes(first), bytes(await providers.foreground.embedDocument(documents[1]!))];
    const query = bytes(await providers.foreground.embedQuery('accessible entrance for a wheelchair'));
    const attributed = await providers.background.embedDocumentBatchAttributed(documents);
    expect(attributed.bindings).toEqual(['cpu/q8', 'cpu/q8']);
    const batch = attributed.vectors.map(bytes);
    const singleton = (await providers.foreground.embedDocumentBatch([documents[0]!])).map(bytes);
    expect(singleton[0]).toBe(scalar[0]);
    expect(batch.some((value, index) => value !== scalar[index])).toBe(true);
    expect(client.servedBinding()).toBe('cpu/q8');
    expect(client.servedProfile()).toEqual(client.expectedProfile());
    expect(client.startup_detail).toBeUndefined();
    const active = ownership();
    expect(active.status).toBe('ok');
    if (active.status !== 'ok' || !active.record.worker) throw new Error('no admitted worker');
    const worker = active.record.worker;
    const workerStatus = readFileSync(`/proc/${worker.pid}/status`, 'utf8');
    expect(workerStatus).toMatch(/^NoNewPrivs:\s*1$/m);
    expect(workerStatus).toMatch(/^Seccomp:\s*2$/m);
    expect(readFileSync(`/proc/${worker.pid}/limits`, 'utf8')).toMatch(/^Max core file size\s+1\s+1\s+bytes\s*$/m);
    const maps = readFileSync(`/proc/${worker.pid}/maps`, 'utf8');
    expect(maps).toContain('libonnxruntime.so.1');
    const threads = readdirSync(`/proc/${worker.pid}/task`).length;
    expect(threads).toBeGreaterThan(1);
    // A separate process owns the oracle's model. This test/client remains inference-free.
    const oracle = Bun.spawn([process.execPath, '--no-env-file',
      join(import.meta.dir, '../fixtures/embedding-broker/linux-cpu-oracle.ts')], {
      env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    });
    const stdout = new Response(oracle.stdout).text(), stderr = new Response(oracle.stderr).text();
    expect(await oracle.exited, await stderr).toBe(0);
    const answer = JSON.parse((await stdout).trim());
    expect(answer.schema).toBe('cp093.cpu-oracle/1');
    expect(answer.activeDevice).toBe('cpu');
    expect({ scalar, query, batch, singleton }).toEqual({ scalar: answer.scalar, query: answer.query,
      batch: answer.batch, singleton: answer.singleton });
    expect(answer.warm.text).toBe('A single accessible route remains available.');
    expect(answer.warm.warmMs.length).toBe(20);
    const warmMs: number[] = [];
    for (let i = 0; i < 20; i++) {
      const began = performance.now(), value = await providers.foreground.embedDocument(answer.warm.text);
      warmMs.push(performance.now() - began);
      expect(bytes(value)).toBe(answer.warm.vector);
    }
    const rss = (pid: number) => readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').filter(line => /^(VmRSS|Threads):/.test(line));
    console.log('CP093 runtime real CPU', JSON.stringify({ coldMs, threads, logicalProcessors: cpus().length,
      profile: client.servedProfile(), ownership: active.record, workerRssKiB: workerStatus.match(/^VmRSS:\s*(\d+)/m)?.[1],
      matchedWarmOracle: answer.warm, matchedWarmBroker: { text: answer.warm.text, warmMs,
        rss: { host: rss(process.pid), supervisor: rss(active.record.supervisor.pid), worker: rss(worker.pid) } },
      warmScope: '20 repeated identical scalar documents, sequential not randomized; byte equality checked, not an isolated-overhead/cold-cache bound' }));
    await client.close();
    const end = performance.now() + 25000;
    let retired = ownership();
    while (performance.now() < end && !(retired.status === 'ok' && retired.record.phase === 'retired')) {
      await Bun.sleep(25); retired = ownership();
    }
    expect(retired.status === 'ok' && retired.record.phase).toBe('retired');
    expect(retired.status === 'ok' && retired.record.worker).toBeNull();
    expect(LinuxProcessReference.capture(scope, { pid: worker.pid, startTicks: worker.startTicks }).status).toBe('dead');
  } finally {
    await client.close();
    let lease = acquireLinuxLock(runtimeDirectory);
    const end = performance.now() + 5000;
    while (lease.status === 'contended' && performance.now() < end) {
      await Bun.sleep(10); lease = acquireLinuxLock(runtimeDirectory);
    }
    expect(lease.status).toBe('held');
    if (lease.status === 'held') try {
      const last = ownership();
      if (last.status === 'ok') {
        const settled = await repairLinuxModelOwner({ expected: last.record, scope, realmId,
          reread: () => { const next = ownership(); return next.status === 'ok' ? next.record : null; } });
        expect(settled.safe).toBe(true);
      }
    } finally { lease.release(); }
  }
}, 120000);

test.skipIf(!modelsRoot || !ordinaryUser)('real CPU inner ABRT replacement, parent death and monitor-owned stopped-supervisor repair produce successor vectors', async () => {
  const result = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!result.ok) throw new Error('production composition refused');
  const { client, providers, runtimeDirectory } = result.composition;
  const scope = readLinuxScope(), realmId = linuxRealmId(runtimeDirectory);
  const read = () => readLinuxOwnership(runtimeDirectory, scope, realmId);
  async function vector() {
    const end = performance.now() + 40000;
    while (performance.now() < end) {
      const value = await providers.foreground.embedDocument('The accessible route is the eastern ramp.');
      if (value) { bytes(value); return; }
      await Bun.sleep(100);
    }
    throw new Error(`successor not serving: ${JSON.stringify({ detail: client.startup_detail, ownership: read() })}`);
  }
  function owner() {
    const value = read();
    if (value.status !== 'ok' || !value.record.worker) throw new Error('no actual admitted model owner');
    return value.record;
  }
  async function signalWorker(signal: 6 | 19, supervisor = false) {
    const record = owner(), identity = supervisor ? record.supervisor
      : { pid: record.worker!.pid, startTicks: record.worker!.startTicks };
    const capture = LinuxProcessReference.capture(scope, identity);
    expect(capture.status).toBe('live');
    if (capture.status !== 'live') throw new Error('worker identity not captured');
    let fd = -1, transferred = false;
    try {
      fd = linuxNative.openPid(identity.pid);
      expect(fd).toBeGreaterThanOrEqual(0);
      const recheck = LinuxProcessReference.capture(scope, identity);
      expect(recheck.status).toBe('live');
      if (recheck.status === 'live') recheck.reference.close();
      // Stable pidfd, never a remembered numeric-PID signal. This fixed test-only
      // operation is unreachable from product worker/native callable surfaces.
      expect(signals.symbols.pidfd_send_signal(fd, signal, null, 0)).toBe(0);
      if (signal === 19) {
        const end = performance.now() + 1000;
        let stopped = false;
        while (!stopped && performance.now() < end) {
          stopped = /^State:\s+T\s/m.test(readFileSync(`/proc/${identity.pid}/status`, 'utf8'));
          if (!stopped) await Bun.sleep(5);
        }
        expect(stopped).toBe(true);
      }
      transferred = true;
      return capture.reference;
    } finally {
      if (fd >= 0) linuxNative.close(fd);
      if (!transferred) capture.reference.close();
    }
  }
  try {
    await vector();
    const initial = owner();
    const oldWorker = await signalWorker(6);
    try {
      const until = performance.now() + 5000;
      while (oldWorker.liveness() === 'alive' && performance.now() < until) await Bun.sleep(5);
      expect(oldWorker.liveness()).toBe('dead');
    } finally { oldWorker.close(); }
    await vector();
    const replaced = owner();
    expect(replaced.supervisor).toEqual(initial.supervisor);
    expect(replaced.worker!.generation).not.toBe(initial.worker!.generation);
    const stopped = await signalWorker(19);
    try {
      const supervisor = LinuxProcessReference.capture(scope, replaced.supervisor);
      expect(supervisor.status).toBe('live');
      if (supervisor.status !== 'live') throw new Error('supervisor not captured');
      const started = performance.now();
      try { expect(await supervisor.reference.terminate()).not.toBeNull(); }
      finally { supervisor.reference.close(); }
      const end = performance.now() + 5000;
      while (stopped.liveness() === 'alive' && performance.now() < end) await Bun.sleep(5);
      expect(stopped.liveness()).toBe('dead');
      console.log('CP093 real stopped CPU parent-death ms', performance.now() - started);
    } finally { stopped.close(); }
    await vector();
    const successor = owner();
    expect(successor.supervisorGeneration).toBeGreaterThan(replaced.supervisorGeneration);
    expect(successor.worker!.generation).not.toBe(replaced.worker!.generation);
    expect(existsSync(replaced.endpoint)).toBe(false);
    const stoppedSupervisor = await signalWorker(19, true);
    const possibleWorker = LinuxProcessReference.capture(scope,
      { pid: successor.worker!.pid, startTicks: successor.worker!.startTicks });
    expect(possibleWorker.status).toBe('live');
    try {
      // Force a fresh handshake. The actual client/monitor—not this test—must
      // terminate the live but stopped supervisor and prove its worker dead.
      await client.close();
      await vector();
      expect(stoppedSupervisor.liveness()).toBe('dead');
      if (possibleWorker.status === 'live') expect(possibleWorker.reference.liveness()).toBe('dead');
      expect(client.lastRepairTrace()).toContain('repair_tree_terminated');
      expect(client.lastRepairTrace()).toContain('repair_successor_elected');
      expect(existsSync(successor.endpoint)).toBe(false);
      const monitoredSuccessor = owner();
      expect(monitoredSuccessor.supervisorGeneration).toBeGreaterThan(successor.supervisorGeneration);
      console.log('CP093 real replacement/repair', JSON.stringify({ initial, replaced, successor,
        monitoredSuccessor, trace: client.lastRepairTrace() }));
    } finally {
      stoppedSupervisor.close();
      if (possibleWorker.status === 'live') possibleWorker.reference.close();
    }
  } finally {
    await client.close();
    let lease = acquireLinuxLock(runtimeDirectory);
    const end = performance.now() + 5000;
    while (lease.status === 'contended' && performance.now() < end) {
      await Bun.sleep(10); lease = acquireLinuxLock(runtimeDirectory);
    }
    expect(lease.status).toBe('held');
    if (lease.status === 'held') {
      try {
        const last = read();
        if (last.status === 'ok') expect((await repairLinuxModelOwner({ expected: last.record, scope, realmId,
          reread: () => { const fresh = read(); return fresh.status === 'ok' ? fresh.record : null; } })).safe).toBe(true);
      } finally { lease.release(); }
    }
  }
}, 120000);
