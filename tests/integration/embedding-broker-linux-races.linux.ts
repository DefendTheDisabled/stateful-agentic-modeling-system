/** CP093 G6: actual replacement spawn/publication/GO versus outside repair.
 * Product runSupervisor/WorkerHost and real offline CPU model, test-only pauses.
 * The repair is test-authorized under the real lease, not a new M-3 policy test.
 */
import { expect, test } from 'bun:test';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, createServer, type Socket } from 'node:net';
import { cc, dlopen, FFIType, ptr } from 'bun:ffi';
import connectProbeSource from '../fixtures/embedding-broker/linux-connect-errno.c' with { type: 'file' };
import { BrokerClient, type BrokerClientConfig, type BrokerClientDependencies } from '../../src/embedding/broker/client.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { composeProductionBroker, LINUX_WITNESSED_CONNECT_CODES, productionConnect } from '../../src/embedding/broker/production.js';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { LinuxCustody, LinuxChannel } from '../../src/embedding/broker/adapter-linux.js';
import { acquireLinuxLock, LinuxProcessReference, qualifyLinuxRuntime, readLinuxOwnership,
  readLinuxScope, writePrivateLinuxRecord, type LinuxProcessIdentity, type LinuxOwnership } from '../../src/embedding/broker/linux-ownership.js';
import { readLinuxIdentity, LINUX_OWNERSHIP_SCHEMA, LINUX_GUARD_POLICY } from '../../src/embedding/broker/linux-ownership.js';
import { initialGenerations, readGenerations, readToken, readEndpoint, readSupervisorExit, tokenBytes, writeGenerations, writeToken, writeEndpoint } from '../../src/embedding/broker/failure-record.js';
import { withGenerationPair } from '../../src/embedding/broker/discovery.js';
import { generateToken, decodeUtf8Strict } from '../../src/embedding/broker/protocol.js';
import { FrameReader } from '../../src/embedding/broker/framing.js';
import { parseLinuxGuard, parseLinuxWorkerRelease } from '../../src/embedding/broker/linux-bootstrap.js';
import { EXIT_WORKER_PROTOCOL } from '../../src/embedding/broker/constants.js';
import { buildComparedCore } from '../../src/embedding/broker/execution-profile.js';
import { buildIsolatedProcessEnvironment, createIsolationLayout, getCurrentIsolationLayout, getCurrentIsolationRoot } from '../isolation/harness.js';
import { locatePublicTestModelCache } from '../fixtures/public-model-cache.js';

const modelsRoot = locatePublicTestModelCache(), ordinary = process.getuid?.() !== 0;
const signal = dlopen('libc.so.6', { pidfd_send_signal: { args: [FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
const scope = readLinuxScope();
function snapshot(dir: string) {
  const value = new LinuxCustody(dir).readOwnership();
  if (value.status !== 'ok') throw new Error('race ownership absent/unusable');
  return value.record;
}

// No model input/owner is needed to discriminate the cold transport's failure
// path. The listeners must exist before Bun starts the Unix connect operation.
test.skipIf(!ordinary)('cold actual Unix absence rejects after listeners are installed, rather than escaping or leaving a pending connect', async () => {
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'cold-connect-'))).runtimeDirectory;
  const endpoint = new LinuxChannel(new LinuxCustody(dir)).freshEndpointName();
  await expect(productionConnect(endpoint)).rejects.toMatchObject({ code: 'ENOENT' });
}, 5000);

test.skipIf(!ordinary)('cold actual Unix absence through BrokerClient remains all-null without an unhandled error or model/election', async () => {
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'cold-client-'))).runtimeDirectory;
  writeToken(dir, generateToken()); writeEndpoint(dir, new LinuxChannel(new LinuxCustody(dir)).freshEndpointName());
  const expectedProfile = buildComparedCore({ model: 'test-model', modelArtifactManifest: 'sha256:test', tokenizerArtifactManifest: 'sha256:test',
    queryPrefix: 'search_query: ', documentPrefix: 'search_document: ', pooling: 'mean', normalize: true, dimensions: 768,
    dtype: 'q8', executionProvider: 'cpu', transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'linux', arch: 'x64' });
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile, handshakeTimeoutMs: 500 },
    { connect: productionConnect, nowMs: Date.now, availability: new AvailabilitySeam() });
  try {
    expect(await client.embed({ kind: 'document', texts: ['A public transport-control input.'], serviceClass: 'foreground' })).toEqual([null]);
    expect(client.servedBinding()).toBeNull(); expect(readGenerations(dir).status).toBe('absent');
    expect(new LinuxCustody(dir).readOwnership().status).toBe('absent');
  } finally { await client.close(); }
}, 5000);

test.skipIf(!modelsRoot || !ordinary)('real worker-only framed guard refusal reaches the client; issued failure remains counted and same client recovers', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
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
    const exitStart = performance.now();
    await waitFor(() => state(refusedOwner.supervisor) === 'dead' ? true : null, 25000);
    const autonomousExitMs = performance.now() - exitStart;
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
    console.log('CP093 framed refusal recovery', JSON.stringify({ detail, refusedOwner, autonomousExitMs, before, after, metadata: metadata(dir) }));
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
async function checkedRepair(dir: string) {
  const lease = await waitFor(() => { const l = acquireLinuxLock(dir); return l.status === 'held' ? l : null; }, 6000);
  const reads: { supervisor: ReturnType<typeof state>; worker: ReturnType<typeof state> | null; last: LinuxOwnership }[] = [];
  class ObservedCustody extends LinuxCustody {
    override readOwnership() {
      const read = super.readOwnership();
      if (read.status === 'ok') {
        const supervisor = state(read.record.supervisor), worker = read.record.worker ? state(read.record.worker) : null;
        reads.push({ supervisor, worker, last: read.record });
        // Observe the actual adapter callback, not a substitute reread. A stale
        // snapshot adapter makes only one read; a read-before-kill source fails here.
        if (reads.length > 1) expect(supervisor).toBe('dead');
      }
      return read;
    }
  }
  try {
    const safe = await new ObservedCustody(dir).repair();
    expect(safe).toBe(true);
    expect(reads.length).toBe(2);
    expect(reads[0].supervisor).toBe('live');
    return { safe, reads };
  } finally { lease.release(); }
}
function modelMappings(identity: LinuxProcessIdentity) {
  return [...new Set(readFileSync(`/proc/${identity.pid}/maps`, 'utf8').split('\n')
    .filter(line => /libonnxruntime\.so|\.onnx(?:\s|$)/.test(line)).map(line => line.trim().split(/\s+/).at(-1)))];
}
async function signalOwned(identity: LinuxProcessIdentity, number: number) {
  const held = capture(identity), native = (await import('../../src/embedding/broker/ffi-linux.js')).linuxNative;
  const fd = native.openPid(identity.pid);
  try {
    expect(fd).toBeGreaterThanOrEqual(0);
    expect(state(identity)).toBe('live');
    expect(signal.symbols.pidfd_send_signal(fd, number, null, 0)).toBe(0);
  } finally { if (fd >= 0) native.close(fd); held.close(); }
}
async function vectorFrom(providers: ReturnType<typeof createBrokerProviders>, text = 'A single accessible route remains available.') {
  const end = performance.now() + 35000;
  while (performance.now() < end) {
    const value = await providers.foreground.embedDocument(text);
    if (value) { expect(value.length).toBe(768); expect(Array.from(value).every(Number.isFinite)).toBe(true); return value; }
    await Bun.sleep(50);
  }
  throw new Error('actual lifecycle vector deadline');
}
function actor(directory: string, name: string, options: { base?: string; holdUntil?: string; waitMs?: number } = {},
  env: Record<string, string | undefined> = { ...process.env }) {
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-client-actor.ts'),
    JSON.stringify({ directory, name, ...options })], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text();
  return { child, async result() {
    expect(await child.exited).toBe(0);
    const out = await stdout, err = await stderr;
    if (err) console.log('CP093 actor stderr', err);
    return JSON.parse(out.trim()) as { name: string; pid: number; directory: string; spawns: number;
      leases: { status: string; ms: number }[]; initialElectionLeases: { status: string; ms: number }[];
      vector: string; nullCalls: number; elapsedMs: number;
      owner: { status: 'ok'; record: LinuxOwnership }; repair: string[] };
  }, async close() { if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; } } };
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
    const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
    if (!base.ok) throw new Error('race base composition refused');
    // Copy actual production dependencies; only R and the test-only observed
    // composition entry differ. Connection/election/worker/budgets stay actual.
    const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
    const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, `cpu-race-${boundary}-`))).runtimeDirectory;
    writePrivateLinuxRecord(join(dir, 'cp093-race-config'), { boundary }, 1024);
    const availability = new AvailabilitySeam();
    const autoStart = { ...original.deps.autoStart!, supervisorEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-supervisor-race.ts') };
    const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability, autoStart });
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
      const initialMappings = modelMappings(initial.worker);
      expect(initialMappings.some(path => path?.includes('libonnxruntime.so'))).toBe(true);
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
        return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as { boundary: string; child: LinuxProcessIdentity; owner: LinuxOwnership; modelMappings: string[] } : null;
      });
      b = marker.child;
      expect(marker.boundary).toBe(boundary);
      expect(marker.owner.supervisor).toEqual(initial.supervisor);
      expect(b.pid).not.toBe(initial.worker.pid);
      if (boundary === 'spawned') expect(marker.owner.worker).toEqual(initial.worker);
      else expect(marker.owner.worker?.pid).toBe(b.pid);
      if (boundary !== 'released') expect(marker.modelMappings).toEqual([]);
      await waitFor(() => /^State:\s+T\s/m.test(readFileSync(`/proc/${initial!.supervisor.pid}/status`, 'utf8')) ? true : null);
      expect(state(initial.supervisor)).toBe('live'); // confusable wrong-order case is genuinely live
      const repair = await checkedRepair(dir);
      expect(state(initial.supervisor)).toBe('dead');
      const childAtReturn = state(b);
      if (boundary !== 'spawned') expect(childAtReturn).toBe('dead'); // no extra wait masks the gate
      else if (childAtReturn === 'live') expect(modelMappings(b)).toEqual([]);
      // A fresh borrower uses the default product entry, not the pause fixture.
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
        const childAtSuccessor = state(b!);
        if (boundary === 'spawned' && childAtSuccessor === 'live') expect(modelMappings(b!)).toEqual([]);
        expect(successor.supervisorGeneration).toBe(initial.supervisorGeneration + 1);
        expect(successor.worker?.pid).not.toBe(b.pid);
        expect(modelMappings(successor.worker!).some(path => path?.includes('libonnxruntime.so'))).toBe(true);
        const generations = readGenerations(dir);
        expect(generations.status).toBe('ok');
        if (generations.status === 'ok') {
          expect(generations.record.failureCount).toBe(1);
          expect(generations.record.generationsClosed).toBe(initial.supervisorGeneration);
        }
        await pending;
        console.log('CP093 replacement race', JSON.stringify({ boundary, initial, initialMappings, lastPossible: marker,
          repair, childAtReturn, childAtSuccessor, successor, generations, metadata: metadata(dir) }));
      } finally { await resumed.close(); }
    } finally { await client.close(); await terminate(dir); }
  }, 120000);
}

for (const newerPair of [false, true]) test.skipIf(!modelsRoot || !ordinary)(
  `live model-free retired predecessor without marker; newer unmatched write-ahead=${newerPair}; actual successor and conservative single charge`, async () => {
    const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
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
  const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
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

// ISC4123's remaining G3 physical case: a Linux transport/composition bypass of
// the common proof gate could falsely report a served binding or send text to an
// unproved endpoint. Reuse the real broker/client, not another socket harness.
test.skipIf(!modelsRoot || !ordinary)('real Unix wrong proof sends no text or served status; rotated token is freshly reread and the same CPU owner serves', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!base.ok) throw new Error('proof control base refused');
  const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'proof-rotation-'))).runtimeDirectory;
  const availability = new AvailabilitySeam();
  const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability });
  await base.composition.client.close();
  let bad: BrokerClient | null = null, rotated: BrokerClient | null = null;
  let restore: Uint8Array | null = null;
  try {
    const oracle = Buffer.from((await vectorFrom(createBrokerProviders(client, availability))).buffer).toString('base64');
    const before = snapshot(dir), counts = readGenerations(dir), token = readToken(dir);
    if (token.status !== 'ok') throw new Error('actual token absent');
    restore = tokenBytes(token.record);
    // Honest duplicate-client protection permits one admitted connection for
    // this PID/start identity. Release the oracle borrower's slot, not its model.
    await client.close();
    const observe = (rotate: boolean) => {
      const seen = { connects: 0, textFrames: 0, rotated: false };
      const connectObserved = async (endpoint: string) => {
        seen.connects++;
        const socket = await productionConnect(endpoint), reader = new FrameReader('request');
        const write = socket.write.bind(socket);
        socket.write = bytes => {
          reader.push(bytes);
          for (const frame of reader.drain()) if (Array.isArray(JSON.parse(frame.json).texts)) seen.textFrames++;
          return write(bytes);
        };
        if (rotate && !seen.rotated) (socket as unknown as Socket).once('data', () => {
          // The first server proof was computed with its original token, while
          // this connection captured the wrong token. Only a fresh paired read
          // can recover; reusing the failed connection's token cannot pass.
          writeToken(dir, restore!); seen.rotated = true;
        });
        return socket;
      };
      return { seen, connectObserved };
    };
    writeToken(dir, generateToken());
    const badWire = observe(false), badAvailability = new AvailabilitySeam();
    bad = new BrokerClient({ ...original.config, runtimeDirectory: dir, handshakeTimeoutMs: 1000 },
      { ...original.deps, availability: badAvailability, autoStart: undefined, connect: badWire.connectObserved });
    expect(await bad.embed({ kind: 'document', texts: ['An unproved peer must never receive this text.'], serviceClass: 'foreground' })).toEqual([null]);
    expect(bad.servedBinding()).toBeNull(); expect(bad.servedProfile()).toBeNull();
    expect(badWire.seen.connects).toBe(2); expect(badWire.seen.textFrames).toBe(0);
    await bad.close();
    const freshWire = observe(true), freshAvailability = new AvailabilitySeam();
    rotated = new BrokerClient({ ...original.config, runtimeDirectory: dir, handshakeTimeoutMs: 1000 },
      { ...original.deps, availability: freshAvailability, autoStart: undefined, connect: freshWire.connectObserved });
    const value = await vectorFrom(createBrokerProviders(rotated, freshAvailability));
    expect(Buffer.from(value.buffer).toString('base64')).toBe(oracle);
    expect(freshWire.seen).toEqual({ connects: 2, textFrames: 1, rotated: true });
    expect(rotated.servedBinding()).toBe('cpu/q8');
    expect(snapshot(dir).worker).toEqual(before.worker); expect(readGenerations(dir)).toEqual(counts);
    console.log('CP093 actual proof/rotation', JSON.stringify({ bad: badWire.seen, recovered: freshWire.seen,
      servedBinding: rotated.servedBinding(), sameWorker: true, counts })); // never log token bytes or request text
  } finally {
    if (restore) writeToken(dir, restore);
    await bad?.close(); await rotated?.close(); await client.close(); await terminate(dir);
  }
}, 60000);

for (const boundary of ['retired', 'retired-alive'] as const) test.skipIf(!modelsRoot || !ordinary)(
  `actual retirement ${boundary}: certificate survives producer/elector crash and ordinary client recovers once`, async () => {
    const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
    if (!base.ok) throw new Error('retirement base refused');
    const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
    const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'actual-retire-'))).runtimeDirectory;
    writePrivateLinuxRecord(join(dir, 'cp093-race-config'), { boundary }, 1024);
    const availability = new AvailabilitySeam();
    const autoStart = { ...original.deps.autoStart!, supervisorEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-supervisor-race.ts') };
    const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability, autoStart });
    await base.composition.client.close();
    const providers = createBrokerProviders(client, availability);
    let prior: LinuxOwnership | null = null;
    try {
      const originalVector = Buffer.from((await vectorFrom(providers)).buffer).toString('base64');
      prior = snapshot(dir);
      expect(prior.worker).not.toBeNull();
      const produced = await waitFor(() => {
        const p = join(dir, 'cp093-retirement');
        return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
      }, 25000);
      const retired = snapshot(dir), retained = metadata(dir);
      expect(retired).toMatchObject({ phase: 'retired', worker: null, workerAttempt: null });
      expect(retired.supervisor).toEqual(prior.supervisor);
      expect(state(prior.worker!)).toBe('dead');
      expect(state(prior.supervisor)).toBe('live');
      let electorObservation: unknown = null;
      if (boundary === 'retired') {
        expect(produced.point).toBe('certificate-before-marker');
        expect(readSupervisorExit(dir).status).toBe('absent');
        const held = acquireLinuxLock(dir);
        if (held.status === 'held') held.release();
        expect(held.status).toBe('contended'); // real producer still owns retirement lease
        const owner = capture(prior.supervisor);
        try { expect(await owner.terminate(5000)).not.toBeNull(); } finally { owner.close(); }
        expect(state(prior.supervisor)).toBe('dead');
      } else {
        expect(produced.point).toBe('complete-before-process-exit');
        expect(readSupervisorExit(dir).status).toBe('ok');
        expect(readToken(dir).status).toBe('absent');
        expect(readEndpoint(dir).status).toBe('absent');
        const countsBefore = readGenerations(dir);
        const elector = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-elector-crash.ts'), dir],
          { env: { ...process.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
        const text = new Response(elector.stderr).text();
        try {
          const atToken = await waitFor(() => {
            const p = join(dir, 'cp093-elector-token');
            return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as { elector: LinuxProcessIdentity } : null;
          });
          await waitFor(() => /^State:\s+T\s/m.test(readFileSync(`/proc/${elector.pid}/status`, 'utf8')) ? true : null);
          expect(readToken(dir).status).toBe('ok');
          expect(readEndpoint(dir).status).toBe('absent');
          expect(readSupervisorExit(dir).status).toBe('absent');
          // CP-stm-106 elections make the prior generation's reconciliation durable
          // before consuming its marker, so a crash cannot recount it. At the token
          // boundary the cleanly retired generation is therefore closed; there is
          // still no new write-ahead (opened), owner record or C.
          expect(countsBefore.status).toBe('ok');
          if (countsBefore.status === 'ok') {
            expect(readGenerations(dir)).toEqual({ ...countsBefore, record: {
              ...countsBefore.record, generationsClosed: countsBefore.record.generationsOpened } });
          }
          expect(snapshot(dir)).toEqual(retired);
          expect(modelMappings(atToken.elector)).toEqual([]);
          const owner = capture(atToken.elector);
          try { expect(await owner.terminate(5000)).not.toBeNull(); } finally { owner.close(); }
          await elector.exited;
          electorObservation = { ...atToken, exit: await elector.exited, stderr: await text, countsBefore };
          expect(state(prior.supervisor)).toBe('live'); // no exit-wait dependency
        } finally { if (elector.exitCode === null) { elector.kill('SIGKILL'); await elector.exited; } }
      }
      autoStart.supervisorEntry = original.deps.autoStart!.supervisorEntry;
      const successorVector = await vectorFrom(providers);
      expect(Buffer.from(successorVector.buffer).toString('base64')).toBe(originalVector);
      const successor = snapshot(dir), counts = readGenerations(dir);
      expect(successor.supervisorGeneration).toBe(prior.supervisorGeneration + 1);
      expect(counts.status).toBe('ok');
      // 'retired' dies before its exit marker: unclean, charged once. 'retired-alive'
      // completed a clean idle exit whose reconciliation the crashed elector already
      // made durable (CP-stm-106), so the elector crash is never charged as a failure.
      if (counts.status === 'ok') expect(counts.record).toMatchObject({ generationsOpened: 2, generationsClosed: 1,
        failureCount: boundary === 'retired' ? 1 : 0 });
      await vectorFrom(providers);
      expect(readGenerations(dir)).toEqual(counts); // reconciliation is not charged twice
      let late: unknown = null;
      if (boundary === 'retired-alive') {
        writePrivateLinuxRecord(join(dir, 'cp093-late-request'), { after: successor.supervisorGeneration }, 1024);
        late = await waitFor(() => existsSync(join(dir, 'cp093-late-result')) ? JSON.parse(readFileSync(join(dir, 'cp093-late-result'), 'utf8')) : null);
        expect(late).toEqual({ attemptRefused: true, sharedUnchanged: true });
        expect(snapshot(dir)).toEqual(successor);
        expect(readGenerations(dir)).toEqual(counts);
      }
      console.log('CP093 actual retirement recovery', JSON.stringify({ boundary, prior, produced, retired, retained, electorObservation, successor, counts, late }));
    } finally {
      await client.close(); await terminate(dir);
      if (prior && state(prior.supervisor) === 'live') {
        const owner = capture(prior.supervisor);
        try { expect(await owner.terminate(5000)).not.toBeNull(); } finally { owner.close(); }
      }
    }
  }, 90000);

test.skipIf(!modelsRoot || !ordinary)('slow admitted worker READY behind a live endpoint outlasts the actual starting verdict without failure or reissuance', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!base.ok) throw new Error('slow worker base refused');
  const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'slow-model-ready-'))).runtimeDirectory;
  writePrivateLinuxRecord(join(dir, 'cp093-race-config'), { boundary: 'slow-worker' }, 1024);
  const availability = new AvailabilitySeam();
  const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability,
    autoStart: { ...original.deps.autoStart!, supervisorEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-supervisor-race.ts') } });
  await base.composition.client.close();
  const observed = client as unknown as { establishOnce(): Promise<{ status: string; reason?: string }>;
    discoverOnce(attempt: unknown): Promise<{ status: string; health?: { state: string } }> };
  const establish = observed.establishOnce.bind(client), discover = observed.discoverOnce.bind(client);
  const start = performance.now(), verdicts: unknown[] = [], discoveries: { status: string; state?: string }[] = [];
  observed.establishOnce = async () => { const value = await establish();
    verdicts.push({ value: { status: value.status, reason: value.reason }, ms: performance.now() - start }); return value; };
  observed.discoverOnce = async attempt => { const value = await discover(attempt); discoveries.push({ status: value.status, state: value.health?.state }); return value; };
  const providers = createBrokerProviders(client, availability);
  try {
    expect(await providers.foreground.embedDocument('Slow model loading is not death.')).toBeNull();
    const callerMs = performance.now() - start;
    expect(callerMs).toBeGreaterThanOrEqual(2500);
    const waiting = snapshot(dir), counts = readGenerations(dir);
    expect(waiting.worker).not.toBeNull();
    expect(waiting.phase).toBe('admitting');
    await waitFor(() => /^State:\s+T\s/m.test(readFileSync(`/proc/${waiting.worker!.pid}/status`, 'utf8')) ? true : null);
    expect(modelMappings(waiting.worker!)).toEqual([]);
    expect(discoveries.some(value => value.status === 'not_ready' && value.state === 'starting')).toBe(true);
    await waitFor(() => verdicts.length ? true : null, 15000);
    expect(verdicts[0]).toMatchObject({ value: { status: 'refused', reason: 'unavailable' } });
    expect((verdicts[0] as { ms: number }).ms).toBeGreaterThanOrEqual(10000);
    expect(state(waiting.supervisor)).toBe('live');
    expect(state(waiting.worker!)).toBe('live');
    expect(readGenerations(dir)).toEqual(counts);
    if (counts.status === 'ok') expect(counts.record).toMatchObject({ generationsOpened: 1, generationsClosed: 0, failureCount: 0 });
    await signalOwned(waiting.worker!, 18);
    expect(await vectorFrom(providers)).not.toBeNull();
    expect(snapshot(dir).supervisor).toEqual(waiting.supervisor);
    expect(snapshot(dir).worker).toEqual(waiting.worker);
    expect(readGenerations(dir)).toEqual(counts);
    console.log('CP093 actual slow READY', JSON.stringify({ callerMs, verdicts, discoveries, waiting, counts, vectorMs: performance.now() - start }));
  } finally { await client.close(); await terminate(dir); }
}, 60000);

test.skipIf(!ordinary)('actual backend repair kills a live recorded model-free worker independently of PDEATHSIG', async () => {
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'repair-live-worker-'))).runtimeDirectory;
  const child = () => Bun.spawn([process.execPath, '--no-env-file', '-e', 'setInterval(()=>{},1000)'],
    { env: { ...process.env }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const supervisor = child(), worker = child(); // independent actual children, intentionally no parent-death link
  try {
    const parent = readLinuxIdentity(supervisor.pid, scope), admitted = readLinuxIdentity(worker.pid, scope);
    if (!parent || !admitted) throw new Error('owned model-free identities absent');
    const custody = new LinuxCustody(dir);
    writePrivateLinuxRecord(join(dir, 'linux-ownership'), { ...scope, schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: custody.realmId,
      supervisor: parent, supervisorGeneration: 1, endpoint: new LinuxChannel(custody).freshEndpointName(),
      worker: { ...admitted, generation: 'a'.repeat(32) }, workerAttempt: null, socketIdentity: null,
      guardPolicy: LINUX_GUARD_POLICY, phase: 'serving' }, 4096);
    const repair = await checkedRepair(dir);
    expect(repair.reads[1].worker).toBe('live'); // killing S could not already kill W
    expect(state(parent)).toBe('dead');
    expect(state(admitted)).toBe('dead');
    console.log('CP093 independent worker termination', JSON.stringify(repair));
  } finally {
    for (const proc of [supervisor, worker]) if (proc.exitCode === null) { proc.kill('SIGKILL'); await proc.exited; }
  }
}, 20000);

test.skipIf(!ordinary || !process.env.SAMS_TEST_COMPILED_OPENCODE)('owned compiled Linux host executes the actual native connect witness in Bun mode', async () => {
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'witness-compiled-'))).runtimeDirectory;
  const endpoint = new LinuxChannel(new LinuxCustody(dir)).freshEndpointName();
  const executable = process.env.SAMS_TEST_COMPILED_OPENCODE!;
  const child = Bun.spawn([executable, '--conditions=browser', '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-connect-compiled.ts'), endpoint],
    { env: { ...process.env, BUN_BE_BUN: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const out = new Response(child.stdout).text(), err = new Response(child.stderr).text();
  expect(await child.exited, await err).toBe(0);
  const receipt = JSON.parse(await out); expect(receipt.code).toBe('ENOENT');
  expect(receipt.executable).toBe(realpathSync(executable));
  console.log('CP093 compiled witness', JSON.stringify(receipt));
}, 15000);

test.skipIf(!ordinary)('transient host witness compile failure is typed and retries in the same process', async () => {
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'witness-retry-'))).runtimeDirectory;
  const endpoint = new LinuxChannel(new LinuxCustody(dir)).freshEndpointName();
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-connect-transient.ts'), endpoint],
    { env: { ...process.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const out = new Response(child.stdout).text(), err = new Response(child.stderr).text();
  expect(await child.exited, await err).toBe(0);
  const receipt = JSON.parse(await out); expect(receipt.codes).toEqual(['ENOSYS', 'ENOENT', 'ENOENT']);
  expect(receipt.witnessCompiles).toBe(2); console.log('CP093 transient witness', JSON.stringify(receipt));
}, 15000);

test.skipIf(!ordinary)('real Unix backlog is non-observation and a dead listener stays repair-eligible, whatever code the runtime reports', async () => {
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'unix-backlog-'))).runtimeDirectory;
  const endpoint = new LinuxChannel(new LinuxCustody(dir)).freshEndpointName();
  const nativeProbe = cc({ source: connectProbeSource, flags: ['-nostdlib'],
    symbols: { cp093_connect_errno: { args: [FFIType.ptr], returns: FFIType.i32 } } });
  const pathBytes = Buffer.from(`${endpoint}\0`);
  const server = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/linux-channel-backlog.ts'), dir, endpoint],
    { env: { ...process.env }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const open: Socket[] = [];
  const attempt = () => new Promise<{ status: string; code?: string; errno?: number; syscall?: string }>(resolve => {
    const socket = connect(endpoint);
    let done = false;
    const finish = (value: { status: string; code?: string; errno?: number; syscall?: string }) => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (value.status !== 'connected') socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish({ status: 'deadline' }), 200);
    socket.once('connect', () => { open.push(socket); finish({ status: 'connected' }); });
    socket.once('error', error => { const typed = error as NodeJS.ErrnoException; finish({ status: 'error', code: typed.code, errno: typed.errno, syscall: typed.syscall }); });
  });
  try {
    const ready = await waitFor(() => existsSync(join(dir, 'cp093-backlog-ready')) ? JSON.parse(readFileSync(join(dir, 'cp093-backlog-ready'), 'utf8')) : null);
    await signalOwned(ready.self, 19);
    await waitFor(() => /^State:\s+T\s/m.test(readFileSync(`/proc/${server.pid}/status`, 'utf8')) ? true : null);
    const attempts = [], pathChecks = [];
    for (let i = 0; i < 6; i++) {
      const before = existsSync(endpoint), nativeBefore = i >= 2 ? nativeProbe.symbols.cp093_connect_errno(ptr(pathBytes)) : null;
      const outcome = await attempt(); attempts.push(outcome);
      pathChecks.push({ before, nativeBefore, after: existsSync(endpoint) });
      if (outcome.status !== 'connected') break;
    }
    const productionError = async () => { try { const socket = await productionConnect(endpoint); socket.destroy(); return 'unexpected_connection'; }
      catch (error) { return (error as NodeJS.ErrnoException).code; } };
    const saturated = attempts.at(-1), kernelSaturated = pathChecks.at(-1)?.nativeBefore;
    const classifiedBacklog = await productionError();
    expect(state(ready.self)).toBe('live');
    for (const socket of open) socket.destroy();
    const held = capture(ready.self);
    try { expect(await held.terminate(5000)).not.toBeNull(); } finally { held.close(); }
    const nativeDead = nativeProbe.symbols.cp093_connect_errno(ptr(pathBytes)), dead = await attempt();
    const classifiedDead = await productionError();
    renameSync(endpoint, `${endpoint}.retained`); // exact dead test listener; retain its inode, exercise actual absence
    const nativeAbsent = nativeProbe.symbols.cp093_connect_errno(ptr(pathBytes)), classifiedAbsent = await productionError();
    const { linuxConnectIsUnreachable } = await import('../../src/embedding/broker/ffi-linux-connect.js');
    expect(linuxConnectIsUnreachable('relative')).toBe(false);
    expect(linuxConnectIsUnreachable('/bad\0path')).toBe(false);
    expect(linuxConnectIsUnreachable(`/${'x'.repeat(108)}`)).toBe(false);
    await Bun.sleep(20); // socket-error destruction settles before the independent descriptor census
    const fdCount = () => readdirSync('/proc/self/fd').length, before = fdCount();
    const positiveFd = openSync(join(dir, 'cp093-backlog-ready'), 'r');
    expect(fdCount()).toBe(before + 1); closeSync(positiveFd); expect(fdCount()).toBe(before);
    for (let i = 0; i < 128; i++) expect(linuxConnectIsUnreachable(endpoint)).toBe(true);
    expect(fdCount()).toBe(before);
    console.log('CP093 backlog saturation sample', JSON.stringify({ connected: attempts.filter(x => x.status === 'connected').length,
      saturated, pathChecks, nativeDead, dead, classifiedBacklog, classifiedDead, nativeAbsent, classifiedAbsent,
      probeDescriptorChecks: 128, descriptorsBefore: before, descriptorsAfter: fdCount() }));
    expect(attempts.some(x => x.status === 'connected')).toBe(true);
    expect(kernelSaturated).toBe(-11);
    // The runtime's code for a full backlog is an alias (ENOENT on Bun 1.3.14, ECONNREFUSED on 1.4.4); whichever
    // it is, production must witness it, and the kernel's EAGAIN makes it non-observation, never repair.
    expect(saturated?.status).toBe('error');
    expect(LINUX_WITNESSED_CONNECT_CODES).toContain(saturated?.code ?? 'none');
    expect(classifiedBacklog).toBe('EAGAIN'); // existing client classifies non-observation, no M3
    expect(state(ready.self)).toBe('dead');
    expect(dead.status).toBe('error');
    expect(nativeDead).toBe(-111);
    expect(LINUX_WITNESSED_CONNECT_CODES).toContain(dead.code ?? 'none');
    expect(classifiedDead).toBe(dead.code); // distinct kernel refusal remains repair-eligible, with the runtime's code
    expect(nativeAbsent).toBe(-2); expect(classifiedAbsent).toBe('ENOENT');
    console.log('CP093 actual Unix backlog shape', JSON.stringify({ connected: attempts.filter(x => x.status === 'connected').length, saturated: attempts.at(-1), dead }));
  } finally {
    for (const socket of open) socket.destroy();
    if (server.exitCode === null) { server.kill('SIGKILL'); await server.exited; }
  }
}, 20000);

test.skipIf(!ordinary)('a failure the runtime reports as itself passes through production unwitnessed: EACCES on a live listener', async () => {
  // Pass-through control for the witnessed set: the same live listener, made unconnectable by mode 000, is reported
  // as EACCES by Bun 1.4.2 and 1.4.4 alike. Production must keep EACCES, not turn it into EAGAIN or ENOSYS.
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'connect-eacces-'))).runtimeDirectory;
  const endpoint = join(dir, 'denied.sock'), server = createServer(socket => socket.destroy());
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  try {
    await (await productionConnect(endpoint)).destroy(); // positive: the same listener accepts while its mode permits
    chmodSync(endpoint, 0o000);
    expect(LINUX_WITNESSED_CONNECT_CODES).not.toContain('EACCES');
    await expect(productionConnect(endpoint)).rejects.toMatchObject({ code: 'EACCES' });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

for (const scenario of ['live-owner', 'unknown-owner', 'corrupt-generations', 'malformed-token'] as const) {
  test.skipIf(!modelsRoot || !ordinary)(`partial-pair ingress preserves ${scenario} without rotation or counter writes`, async () => {
    const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
    if (!base.ok) throw new Error('partial-pair control base refused');
    const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
    const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'partial-negative-'))).runtimeDirectory;
    const custody = new LinuxCustody(dir), self = readLinuxIdentity(process.pid, scope)!;
    const supervisor = scenario === 'unknown-owner' ? { ...self, startTicks: String(BigInt(self.startTicks) + 1n) } : self;
    writePrivateLinuxRecord(join(dir, 'linux-ownership'), { ...scope, schema: LINUX_OWNERSHIP_SCHEMA, platform: 'linux', realmId: custody.realmId,
      supervisor, supervisorGeneration: 1, endpoint: new LinuxChannel(custody).freshEndpointName(),
      worker: null, workerAttempt: null, socketIdentity: null, guardPolicy: LINUX_GUARD_POLICY,
      phase: scenario === 'live-owner' || scenario === 'unknown-owner' ? 'admitting' : 'retired' }, 4096);
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 });
    writeToken(dir, generateToken());
    if (scenario === 'corrupt-generations') writePrivateLinuxRecord(join(dir, 'generations'), { schema: 'wrong-counter-schema' }, 1024);
    if (scenario === 'malformed-token') writePrivateLinuxRecord(join(dir, 'token'), { schema: 'wrong-token-schema' }, 1024);
    const names = ['linux-ownership', 'generations', 'token'], before = names.map(name => readFileSync(join(dir, name), 'utf8'));
    const availability = new AvailabilitySeam();
    const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability });
    await base.composition.client.close();
    try {
      expect(await createBrokerProviders(client, availability).foreground.embedDocument('No authority to overwrite uncertain ownership.')).toBeNull();
      await (client as unknown as { establishment: { promise: Promise<unknown> } | null }).establishment?.promise;
      expect(names.map(name => readFileSync(join(dir, name), 'utf8'))).toEqual(before);
      expect(readEndpoint(dir).status).toBe('absent');
      expect(state(self)).toBe('live');
      console.log('CP093 partial-pair negative', JSON.stringify({ scenario, counts: readGenerations(dir), detail: client.startup_detail }));
    } finally { await client.close(); } // synthetic live owner is this process, never authorize cleanup to kill it
  }, 20000);
}

for (const wait of ['short', 'long'] as const) test.skipIf(!modelsRoot || !ordinary)(
  `real cold founders ${wait} lease wait and canonical alias share one worker after founder exit`, async () => {
    const root = mkdtempSync(join(getCurrentIsolationLayout().temp, 'founders-')), parent = join(root, 'real');
    mkdirSync(parent, { mode: 0o700 });
    const base = join(parent, 'records'), dir = qualifyLinuxRuntime(base).runtimeDirectory;
    const alias = join(root, 'alias-parent'); symlinkSync(parent, alias, 'dir');
    const aliasBase = join(alias, 'records');
    const winner = actor(dir, 'winner', { base, holdUntil: wait === 'short' ? 'cp093-loser-waited' : 'cp093-loser-contended' });
    let loser: ReturnType<typeof actor> | null = null;
    try {
      await waitFor(() => existsSync(join(dir, 'cp093-winner-lease')) ? true : null);
      expect(readGenerations(dir).status).toBe('absent');
      loser = actor(dir, 'loser', { base: aliasBase, waitMs: wait === 'short' ? 150 : 5000 });
      const [first, second] = await Promise.all([winner.result(), loser.result()]);
      expect(first.spawns).toBe(1);
      expect(second.spawns).toBe(0);
      expect(first.owner.status).toBe('ok'); expect(second.owner.status).toBe('ok');
      expect(first.owner.record.supervisor).toEqual(second.owner.record.supervisor);
      expect(first.owner.record.worker).toEqual(second.owner.record.worker);
      expect(first.vector).toBe(second.vector);
      expect(second.directory).toBe(dir);
      expect(second.initialElectionLeases[0]?.status).toBe('lease_contended');
      expect(second.initialElectionLeases.some((x: { status: string }) => x.status === 'held')).toBe(wait === 'long');
      const counts = readGenerations(dir);
      if (counts.status !== 'ok') throw new Error('founder counts missing');
      expect(counts.record).toMatchObject({ generationsOpened: 1, generationsClosed: 0, failureCount: 0 });
      // Both founding clients have really exited. A new independent borrower
      // gets the same admitted CPU owner, not merely an endpoint-file match.
      const borrower = actor(dir, 'borrower', { base: aliasBase });
      try {
        const third = await borrower.result();
        expect(third.spawns).toBe(0);
        expect(third.owner.record.worker).toEqual(first.owner.record.worker);
        expect(third.vector).toBe(first.vector);
        expect(readGenerations(dir)).toEqual(counts);
        console.log('CP093 real founders', JSON.stringify({ wait, first, second, third, counts }));
      } finally { await borrower.close(); }
    } finally { await winner.close(); await loser?.close(); await terminate(dir); }
  }, 90000);

test.skipIf(!modelsRoot || !ordinary)('two real repair clients authorize one M3 kill and sole successor vector', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!base.ok) throw new Error('repair contention base refused');
  const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'repair-clients-'))).runtimeDirectory;
  const availability = new AvailabilitySeam();
  const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability });
  await base.composition.client.close();
  const providers = createBrokerProviders(client, availability);
  let left: ReturnType<typeof actor> | null = null, right: ReturnType<typeof actor> | null = null;
  try {
    const oracle = Buffer.from((await vectorFrom(providers)).buffer).toString('base64'), prior = snapshot(dir);
    await client.close();
    await signalOwned(prior.supervisor, 19);
    await waitFor(() => /^State:\s+T\s/m.test(readFileSync(`/proc/${prior.supervisor.pid}/status`, 'utf8')) ? true : null);
    left = actor(dir, 'left'); right = actor(dir, 'right');
    const results = await Promise.all([left.result(), right.result()]);
    expect(results.reduce((n, r) => n + r.spawns, 0)).toBe(1);
    expect(results.filter(r => r.repair.includes('repair_tree_terminated')).length).toBe(1);
    expect(results.filter(r => r.repair.includes('repair_successor_elected')).length).toBe(1);
    expect(results[0].owner.record.worker).toEqual(results[1].owner.record.worker);
    expect(results.map(r => r.vector)).toEqual([oracle, oracle]);
    expect(state(prior.supervisor)).toBe('dead');
    expect(state(prior.worker!)).toBe('dead');
    const counts = readGenerations(dir);
    if (counts.status !== 'ok') throw new Error('repair contention counts missing');
    expect(counts.record).toMatchObject({ generationsOpened: 2, generationsClosed: 1, failureCount: 1 });
    console.log('CP093 real repair contenders', JSON.stringify({ prior, results, counts }));
  } finally { await client.close(); await left?.close(); await right?.close(); await terminate(dir); }
}, 90000);

test.skipIf(!modelsRoot || !ordinary)('pre-filter helper receives copied real GO but actual worker entry rejects it before model import', async () => {
  const base = composeProductionBroker({ executionProvider: 'cpu', embeddingMode: 'cpu_only', idleShutdownMs: 15000, modelsRoot: modelsRoot! });
  if (!base.ok) throw new Error('copied GO base refused');
  const original = base.composition.client as unknown as { config: BrokerClientConfig; deps: BrokerClientDependencies };
  const dir = qualifyLinuxRuntime(mkdtempSync(join(getCurrentIsolationLayout().temp, 'copied-go-'))).runtimeDirectory;
  const availability = new AvailabilitySeam();
  const client = new BrokerClient({ ...original.config, runtimeDirectory: dir }, { ...original.deps, availability,
    autoStart: { ...original.deps.autoStart!, workerEntry: join(import.meta.dir, '../fixtures/embedding-broker/linux-worker-copied-go.ts') } });
  await base.composition.client.close();
  let helper: LinuxProcessIdentity | null = null;
  try {
    expect(await vectorFrom(createBrokerProviders(client, availability))).not.toBeNull();
    const prefix = join(dir, 'run/tmp/cp093-helper');
    const copied = JSON.parse(readFileSync(`${prefix}-copied`, 'utf8'));
    helper = copied.helper;
    const copiedFrames = new FrameReader('request'); copiedFrames.push(Buffer.from(copied.releaseBase64, 'base64'));
    const copiedFrame = copiedFrames.drain();
    expect(copiedFrame.length).toBe(1);
    const permissionText = decodeUtf8Strict(copiedFrame[0].jsonBytes);
    expect(permissionText.ok).toBe(true);
    if (permissionText.ok) expect(parseLinuxWorkerRelease(permissionText.value)).toMatchObject({ worker: copied.intended });
    const outcome = await waitFor(() => {
      if (existsSync(`${prefix}-result`)) return { result: JSON.parse(readFileSync(`${prefix}-result`, 'utf8')), modelOwnerDetected: false };
      if (state(helper!) === 'live' && modelMappings(helper!).some(path => path?.includes('libonnxruntime.so'))) return { result: null, modelOwnerDetected: true };
      return null;
    }, 6000);
    expect(outcome.modelOwnerDetected, 'copied-GO helper became an uncovered live model owner').toBe(false);
    const result = outcome.result;
    if (!result) throw new Error('no helper refusal result');
    expect(copied.helper.pid).not.toBe(copied.intended.pid);
    expect(copied.beforeGoMappings).toEqual([]);
    expect(result.code).toBe(EXIT_WORKER_PROTOCOL);
    expect(state(helper!)).toBe('dead');
    const frames = new FrameReader('response'); frames.push(Buffer.from(result.stdoutBase64, 'base64'));
    const parsed = frames.drain();
    expect(parsed.length).toBe(1); // guarded ACK only; no READY, profile or vector
    const text = decodeUtf8Strict(parsed[0].jsonBytes);
    expect(text.ok).toBe(true);
    if (text.ok) expect(parseLinuxGuard(text.value)).toMatchObject({ type: 'guarded', pid: helper!.pid });
    const owner = snapshot(dir);
    expect(owner.worker?.pid).toBe(copied.intended.pid);
    expect(modelMappings(owner.worker!).some(path => path?.includes('libonnxruntime.so'))).toBe(true);
    console.log('CP093 actual copied GO', JSON.stringify({ copied, result, owner }));
  } finally {
    await client.close(); await terminate(dir);
    if (helper && state(helper) === 'live') { const held = capture(helper); try { expect(await held.terminate(5000)).not.toBeNull(); } finally { held.close(); } }
    if (helper) expect(state(helper)).toBe('dead');
  }
}, 60000);

test.skipIf(!modelsRoot || !ordinary)('explicit preload positive and ambient global-config/private-launch negatives retain the pre-import boundary', async () => {
  const root = mkdtempSync(join(getCurrentIsolationLayout().temp, 'global-preload-'));
  const sentinel = join(root, 'preload-seen');
  // CP-061 T-30: the ambient HOME/XDG_CONFIG_HOME come from an injected child
  // isolation layout, never from mutating this process's protected environment.
  const ambient = createIsolationLayout(join(getCurrentIsolationRoot(), `cp093-ambient-preload-${process.pid}`));
  const ambientEnv = buildIsolatedProcessEnvironment(ambient);
  const preload = join(root, 'preload.ts');
  writeFileSync(preload, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(sentinel)}, 'seen\\n');\n`, { mode: 0o600 });
  writeFileSync(join(ambient.home, '.bunfig.toml'), `preload = [${JSON.stringify(preload)}]\n`, { mode: 0o600 });
  writeFileSync(join(ambient.xdgConfigHome, '.bunfig.toml'), `preload = [${JSON.stringify(preload)}]\n`, { mode: 0o600 });
  const controlScript = join(root, 'control.ts'); writeFileSync(controlScript, 'process.exit(0);\n', { mode: 0o600 });
  const dir = qualifyLinuxRuntime(join(root, 'records')).runtimeDirectory;
  try {
    const control = Bun.spawn([process.execPath, '--conditions=browser', '--no-env-file', '--preload', preload, controlScript],
      { env: ambientEnv, cwd: root, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const error = new Response(control.stderr).text();
    expect(await control.exited).toBe(0);
    expect(await error).toBe('');
    expect(existsSync(sentinel)).toBe(true); // the harmless marker itself really executes
    const before = readFileSync(sentinel, 'utf8');
    const globalOnly = Bun.spawn([process.execPath, '--conditions=browser', '--no-env-file', controlScript],
      { env: ambientEnv, cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
    const globalError = new Response(globalOnly.stderr).text();
    expect(await globalOnly.exited).toBe(0); expect(await globalError).toBe('');
    // Pinned Bun's runtime does not read the package-manager global bunfig as a
    // preload source. Do not manufacture a global-config positive it lacks.
    expect(readFileSync(sentinel, 'utf8')).toBe(before);
    // The product arm runs the ordinary production client in a process whose ambient
    // HOME/XDG_CONFIG_HOME carry the preload: its private launch must not execute it.
    const product = actor(dir, 'ambient', {}, ambientEnv);
    expect((await product.result()).vector.length).toBeGreaterThan(0);
    expect(readFileSync(sentinel, 'utf8')).toBe(before);
    console.log('CP093 preload controls', JSON.stringify({ explicitControl: before, globalOnly: before,
      product: readFileSync(sentinel, 'utf8'), scope: 'global runtime preload premise does not apply to this pinned launch', owner: snapshot(dir) }));
  } finally {
    await terminate(dir);
  }
}, 60000);
