/** CP093 G6: actual replacement spawn/publication/GO versus outside repair.
 * Product runSupervisor/WorkerHost and real offline CPU model, test-only pauses.
 * The repair is test-authorized under the real lease, not a new M-3 policy test.
 */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { BrokerClient, type BrokerClientConfig, type BrokerClientDependencies } from '../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { LinuxCustody, LinuxChannel } from '../../src/embedding/broker/adapter-linux.js';
import { acquireLinuxLock, LinuxProcessReference, qualifyLinuxRuntime, readLinuxOwnership,
  readLinuxScope, writePrivateLinuxRecord, type LinuxProcessIdentity, type LinuxOwnership } from '../../src/embedding/broker/linux-ownership.js';
import { readLinuxIdentity, LINUX_OWNERSHIP_SCHEMA, LINUX_GUARD_POLICY } from '../../src/embedding/broker/linux-ownership.js';
import { initialGenerations, readGenerations, writeGenerations, writeToken, writeEndpoint } from '../../src/embedding/broker/failure-record.js';
import { generateToken } from '../../src/embedding/broker/protocol.js';
import { getCurrentIsolationLayout } from '../isolation/harness.js';
import { locatePublicTestModelCache } from '../fixtures/public-model-cache.js';

const modelsRoot = locatePublicTestModelCache(), ordinary = process.getuid?.() !== 0;
const signal = dlopen('libc.so.6', { pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
const scope = readLinuxScope();
function snapshot(dir: string) {
  const value = new LinuxCustody(dir).readOwnership();
  if (value.status !== 'ok') throw new Error('race ownership absent/unusable');
  return value.record;
}

test.skipIf(!modelsRoot || !ordinary)('real worker-only framed guard refusal reaches the client; issued failure remains counted and same client recovers', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!base.ok) throw new Error('refusal base composition refused');
  const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'framed-refusal-'))).runtimeDirectory;
  const availability = new AvailabilitySeam();
  const autoStart = { ...original.deps.autoStart!, workerEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-worker-core-refusal.ts') };
  const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, autoStart, availability });
  await base.composition.client.close();
  const providers = createBrokerProviders(client, availability);
  try {
    expect(await providers.foreground.embedDocument('Worker-only guard refusal.')).toBeNull();
    const detail = await waitFor(() => client.startup_detail ?? null);
    expect(detail).toMatchObject({ cause: 'linux_worker_sandbox_unavailable', retryable: false, source: 'this_provider' });
    expect(providers.foreground.startup_detail).toEqual(detail);
    const refusedOwner = snapshot(dir), before = readGenerations(dir);
    expect(refusedOwner.worker).toBeNull();
    expect(refusedOwner.workerAttempt).not.toBeNull();
    expect(before.status).toBe('ok');
    if (before.status === 'ok') expect(before.record.generationsOpened).toBe(1);
    expect(readFileSync(join(dir, 'linux-startup'), 'utf8')).toContain('filter_install');
    await terminate(dir);
    await client.close();
    // Correct ONLY the owned fixture launch input. Same process/client/façades;
    // no counter reset, no sidecar deletion, no negative-cache bypass.
    autoStart.workerEntry = original.deps.autoStart!.workerEntry;
    const end = performance.now() + 35000;
    let v: Float32Array | null = null;
    while (!v && performance.now() < end) { v = await providers.foreground.embedDocument('The guard can recover in this same client.'); if (!v) await Bun.sleep(50); }
    expect(v).not.toBeNull();
    expect(v!.length).toBe(768);
    expect(client.startup_detail).toBeUndefined();
    const after = readGenerations(dir);
    expect(after.status).toBe('ok');
    if (after.status === 'ok') expect(after.record).toMatchObject({ generationsOpened: 2, generationsClosed: 1, failureCount: 1 });
    console.log('CP093 framed refusal recovery', JSON.stringify({ detail, refusedOwner, before, after, metadata: metadata(dir) }));
  } finally { await client.close(); await terminate(dir); }
}, 90000);
async function waitFor<T>(read: () => T | null, ms = 20000): Promise<T> {
  const end = performance.now() + ms;
  while (performance.now() < end) { const value = read(); if (value !== null) return value; await Bun.sleep(5); }
  throw new Error('race observation timeout');
}
function capture(identity: LinuxProcessIdentity) {
  const result = LinuxProcessReference.capture(scope, { pid: identity.pid, startTicks: identity.startTicks });
  if (result.status !== 'live') throw new Error('expected own live process');
  return result.reference;
}
function state(identity: LinuxProcessIdentity) {
  const result = LinuxProcessReference.capture(scope, { pid: identity.pid, startTicks: identity.startTicks });
  if (result.status === 'live') result.reference.close();
  return result.status;
}
async function terminate(dir: string) {
  const lease = await waitFor(() => { const l = acquireLinuxLock(dir); return l.status === 'held' ? l : null; }, 6000);
  try { expect(await new LinuxCustody(dir).repair()).toBe(true); } finally { lease.release(); }
}
function metadata(dir: string) {
  const files: {name:string;kind:string;logical:number;allocated:number}[] = [];
  const walk = (path: string, name: string) => {
    const s = statSync(path);
    files.push({ name, kind: s.isDirectory() ? 'directory' : 'file', logical: s.size, allocated: s.blocks * 512 });
    if (s.isDirectory()) for (const child of readdirSync(path)) {
      if (!child.startsWith('cp093-')) walk(join(path, child), join(name, child));
    }
  };
  walk(dir, '.');
  return { files, logical: files.reduce((n, f) => n + f.logical, 0), allocated: files.reduce((n, f) => n + f.allocated, 0) };
}
for (const boundary of ['spawned', 'published', 'released'] as const) {
  test.skipIf(!modelsRoot || !ordinary)(`real CPU replacement ${boundary}: outside repair settles last possible owner before successor vector`, async () => {
    const base = composeProductionBroker({ executionProvider: 'cpu', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
    if (!base.ok) throw new Error('race base composition refused');
    // Copy actual production dependencies; only R and the test-only observed
    // composition entry differ. Connection/election/worker/budgets stay actual.
    const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
    const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, `cpu-race-${boundary}-`))).runtimeDirectory;
    writePrivateLinuxRecord(join(dir, 'cp093-race-config'), { boundary }, 1024);
    const availability = new AvailabilitySeam();
    const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability,
      autoStart: { ...original.deps.autoStart!, supervisorEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-supervisor-race.ts') } });
    await base.composition.client.close();
    const providers = createBrokerProviders(client, availability);
    // Ordinary per-caller patience may initially return null; establishment is shared.
    const getVector = async () => {
      const end = performance.now() + 35000;
      while (performance.now() < end) {
        const v = await providers.foreground.embedDocument('The accessible route is the eastern ramp.');
        if (v) { expect(v.length).toBe(768); expect(Array.from(v).every(Number.isFinite)).toBe(true); return v; }
        await Bun.sleep(50);
      }
      throw new Error('race successor vector timeout');
    };
    let b: LinuxProcessIdentity | null = null, initial: LinuxOwnership | null = null;
    try {
      const oracle = Buffer.from((await getVector()).buffer).toString('base64');
      initial = snapshot(dir);
      if (!initial.worker) throw new Error('no initial actual CPU worker');
      const first = capture(initial.worker);
      const raw = (await import('../../src/embedding/broker/ffi-linux.js')).linuxNative.openPid(initial.worker.pid);
      expect(raw).toBeGreaterThanOrEqual(0);
      try {
        expect(state(initial.worker)).toBe('live');
        expect(signal.symbols.pidfd_send_signal(raw, 6, null, 0)).toBe(0);
        await waitFor(() => first.liveness() === 'dead' ? true : null);
      } finally {
        first.close();
        (await import('../../src/embedding/broker/ffi-linux.js')).linuxNative.close(raw);
      }
      // Replacement is requested through the actual supervisor's normal request path.
      const pending = providers.foreground.embedDocument('Trigger the actual inner replacement.');
      const marker = await waitFor(() => {
        const p = join(dir, 'cp093-race-reached');
        return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as { boundary: string; child: LinuxProcessIdentity; owner: LinuxOwnership } : null;
      });
      b = marker.child;
      expect(marker.boundary).toBe(boundary);
      expect(marker.owner.supervisor).toEqual(initial.supervisor);
      expect(b.pid).not.toBe(initial.worker.pid);
      if (boundary === 'spawned') expect(marker.owner.worker).toEqual(initial.worker);
      else expect(marker.owner.worker?.pid).toBe(b.pid);
      await waitFor(() => /^State:\s+T\s/m.test(readFileSync(`/proc/${initial!.supervisor.pid}/status`, 'utf8')) ? true : null);
      await terminate(dir);
      expect(state(initial.supervisor)).toBe('dead');
      await waitFor(() => state(b!) === 'dead' ? true : null);
      await pending;
      // A fresh borrower uses the default product entry, not the pause fixture.
      await client.close();
      const resumed = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps,
        availability: new AvailabilitySeam() });
      const nextProviders = createBrokerProviders(resumed, new AvailabilitySeam());
      try {
        const end = performance.now() + 35000;
        let next: Float32Array | null = null;
        while (!next && performance.now() < end) { next = await nextProviders.foreground.embedDocument('The accessible route is the eastern ramp.'); if (!next) await Bun.sleep(50); }
        expect(next).not.toBeNull();
        expect(Buffer.from(next!.buffer).toString('base64')).toBe(oracle);
        const successor = snapshot(dir);
        expect(successor.supervisorGeneration).toBe(initial.supervisorGeneration + 1);
        expect(successor.worker?.pid).not.toBe(b.pid);
        const generations = readGenerations(dir);
        expect(generations.status).toBe('ok');
        if (generations.status === 'ok') {
          expect(generations.record.failureCount).toBe(1);
          expect(generations.record.generationsClosed).toBe(initial.supervisorGeneration);
        }
        console.log('CP093 replacement race', JSON.stringify({ boundary, initial, lastPossible: marker, successor, generations, metadata: metadata(dir) }));
      } finally { await resumed.close(); }
    } finally { await client.close(); await terminate(dir); }
  }, 120000);
}

for (const newerPair of [false, true]) test.skipIf(!modelsRoot || !ordinary)(
  `live model-free retired predecessor without marker; newer unmatched write-ahead=${newerPair}; actual successor and conservative single charge`, async () => {
    const base = composeProductionBroker({ executionProvider: 'cpu', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
    if (!base.ok) throw new Error('accounting base refused');
    const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
    const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'retired-account-'))).runtimeDirectory;
    const old = new LinuxCustody(dir), self = readLinuxIdentity(process.pid, scope)!;
    const oldEndpoint = new LinuxChannel(old).freshEndpointName();
    // Synthetic valid old certificate, explicitly model-free and still alive.
    // Missing marker/pair is also the state after an elector cleared them then
    // died. Existing real retirement/irreversibility is tested in custody.linux.
    writePrivateLinuxRecord(join(dir, 'linux-ownership'), { ...scope, schema: LINUX_OWNERSHIP_SCHEMA,
      platform: 'linux', realmId: old.realmId, supervisor: self, supervisorGeneration: 1, endpoint: oldEndpoint,
      worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY, phase: 'retired' }, 4096);
    const opened = newerPair ? 2 : 1;
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: opened, generationsClosed: newerPair ? 1 : 0 });
    if (newerPair) {
      writeToken(dir, generateToken());
      writeEndpoint(dir, new LinuxChannel(old).freshEndpointName());
    }
    const availability = new AvailabilitySeam();
    const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability });
    await base.composition.client.close();
    const providers = createBrokerProviders(client, availability);
    try {
      const end = performance.now() + 35000;
      let v: Float32Array | null = null;
      while (!v && performance.now() < end) { v = await providers.foreground.embedQuery('Accessible route.'); if (!v) await Bun.sleep(50); }
      expect(v).not.toBeNull();
      expect(state(self)).toBe('live');
      const counts = readGenerations(dir);
      expect(counts.status).toBe('ok');
      if (counts.status === 'ok') expect(counts.record).toMatchObject({ generationsOpened: opened + 1, generationsClosed: opened, failureCount: 1 });
      const before = readFileSync(join(dir, 'linux-ownership'), 'utf8');
      expect(old.retire()).toBe(false); // late predecessor cannot publish into its successor
      expect(readFileSync(join(dir, 'linux-ownership'), 'utf8')).toBe(before);
      console.log('CP093 marker-independent accounting', JSON.stringify({ newerPair, counts, successor: snapshot(dir), metadata: metadata(dir) }));
    } finally { await client.close(); await terminate(dir); }
  }, 90000);

test.skipIf(!modelsRoot || !ordinary)('committed live startup beyond caller3s/poll10s is uncounted and the same client later receives a real vector', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!base.ok) throw new Error('slow base refused');
  const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'slow-ready-'))).runtimeDirectory;
  writePrivateLinuxRecord(join(dir, 'cp093-race-config'), { boundary: 'slow' }, 1024);
  const availability = new AvailabilitySeam();
  const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability,
    autoStart: { ...original.deps.autoStart!, supervisorEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-supervisor-race.ts') } });
  await base.composition.client.close();
  const providers = createBrokerProviders(client, availability), start = performance.now();
  try {
    expect(await providers.foreground.embedQuery('Caller patience is not broker lifetime.')).toBeNull();
    const firstMs = performance.now() - start;
    expect(firstMs).toBeGreaterThanOrEqual(2500);
    await Bun.sleep(Math.max(0, 10500 - (performance.now() - start)));
    const waiting = snapshot(dir), counts = readGenerations(dir);
    expect(state(waiting.supervisor)).toBe('live');
    expect(waiting.worker).toBeNull();
    if (counts.status !== 'ok') throw new Error('slow-start accounting unreadable');
    expect(counts.record).toMatchObject({ generationsOpened: 1, generationsClosed: 0, failureCount: 0 });
    const end = performance.now() + 20000;
    let v: Float32Array | null = null;
    while (!v && performance.now() < end) { v = await providers.foreground.embedQuery('Caller patience is not broker lifetime.'); if (!v) await Bun.sleep(50); }
    expect(v).not.toBeNull();
    expect(snapshot(dir).supervisor).toEqual(waiting.supervisor);
    expect(readGenerations(dir)).toEqual(counts);
    console.log('CP093 slow live startup', JSON.stringify({ firstMs, vectorMs: performance.now() - start, counts, metadata: metadata(dir) }));
  } finally { await client.close(); await terminate(dir); }
}, 60000);
