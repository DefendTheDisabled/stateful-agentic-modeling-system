import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { feature, optionalSourceModule } from '../fixtures/cp106-runtime/contracts.js';
import { elect, freshEndpointName, type ElectionDependencies } from '../../src/embedding/broker/election.js';
import * as failureRecord from '../../src/embedding/broker/failure-record.js';
import type { GpuRecoveryRecord } from '../../src/embedding/broker/failure-record.js';
import { Supervisor, resolveStartBinding, type WorkerHost, type SupervisorDiagnostic } from '../../src/embedding/broker/supervisor.js';
import * as clientModule from '../../src/embedding/broker/client.js';
import { BrokerEmbeddingProvider, createBrokerProviders, createRetryableBrokerProviders } from '../../src/embedding/broker/provider.js';
import { linuxStartupDetail } from '../../src/embedding/broker/custody-backend.js';
import { AvailabilitySeam, BrokerRealmMirror } from '../../src/embedding/broker/availability.js';
import { buildComparedCore, profileFollowVerdict } from '../../src/embedding/broker/execution-profile.js';
import { FrameReader, encodeResponseFrame } from '../../src/embedding/broker/framing.js';
import { PROOF_DOMAIN_SERVER, PROTOCOL_VERSION, computeProof, encodeHandshakeServerProof,
  encodeHealthObject, generateNonce, generateToken, encodeSuccessHeader, encodeVectorPayload,
  encodeFailureHeader } from '../../src/embedding/broker/protocol.js';
import * as embeddingModule from '../../src/write/embedding.js';
import { getEmbeddingRealmGuard } from '../../src/write/embedding-process-guard.js';
import { getEmbeddingAvailability, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { withSemanticUnavailable } from '../../src/embedding/visibility.js';
import { hybridSearch } from '../../src/read/search.js';
import { writerDb, seedState } from '../fixtures/cp106-writer-fixture.js';

const { initialGenerations, readGenerations, writeGenerations, writeSupervisorExit, readSupervisorExit, writeToken, writeEndpoint } = failureRecord;
const advanceGpuRecovery = feature<typeof failureRecord.advanceGpuRecovery>(failureRecord, 'advanceGpuRecovery');
const readGpuRecovery = feature<typeof failureRecord.readGpuRecovery>(failureRecord, 'readGpuRecovery');
const writeGpuRecovery = feature<typeof failureRecord.writeGpuRecovery>(failureRecord, 'writeGpuRecovery');
const loadGpuRecoverySnapshot = feature<typeof failureRecord.loadGpuRecoverySnapshot>(failureRecord, 'loadGpuRecoverySnapshot');
const incidentModule = await optionalSourceModule('src/embedding/broker/gpu-incidents.ts');
type Incidents = typeof import('../../src/embedding/broker/gpu-incidents.js');
const appendGpuIncident = feature<Incidents['appendGpuIncident']>(incidentModule, 'appendGpuIncident');
const GpuStderrClassifier = feature<Incidents['GpuStderrClassifier']>(incidentModule, 'GpuStderrClassifier');
const makeGpuIncident = feature<Incidents['makeGpuIncident']>(incidentModule, 'makeGpuIncident');
const readGpuIncidents = feature<Incidents['readGpuIncidents']>(incidentModule, 'readGpuIncidents');
const summarizeGpuIncidents = feature<Incidents['summarizeGpuIncidents']>(incidentModule, 'summarizeGpuIncidents');
const { BrokerClient } = clientModule;
type BrokerClient = InstanceType<typeof clientModule.BrokerClient>;
const measuredEstablishmentPatienceMs = feature<typeof clientModule.measuredEstablishmentPatienceMs>(clientModule, 'measuredEstablishmentPatienceMs');
const modeModule = await optionalSourceModule('src/embedding/mode.ts');
type Modes = typeof import('../../src/embedding/mode.js');
const embeddingDeviceChain = feature<Modes['embeddingDeviceChain']>(modeModule, 'embeddingDeviceChain');
const resolveEmbeddingMode = feature<Modes['resolveEmbeddingMode']>(modeModule, 'resolveEmbeddingMode');
const { embedDocumentAttributed, embedDocumentBatchAttributed, InProcessEmbeddingProvider } = embeddingModule;
const embedQueryAttributed = feature<typeof embeddingModule.embedQueryAttributed>(embeddingModule, 'embedQueryAttributed');

const root = createIsolatedTestDir('cp106-broker');
const BOUND = { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 };
const gpu = buildComparedCore({ model: 'nomic-ai/nomic-embed-text-v1.5', modelArtifactManifest: 'sha256:gpu',
  tokenizerArtifactManifest: 'sha256:tokenizer', queryPrefix: 'search_query: ', documentPrefix: 'search_document: ',
  pooling: 'mean', normalize: true, dimensions: 768, dtype: 'fp16', executionProvider: 'webgpu',
  transformersVersion: '4.0.1', onnxruntimeVersion: '1.24.3', os: 'windows', arch: 'x64' });
const cpu = buildComparedCore({ ...gpu, dtype: 'q8', executionProvider: 'cpu', modelArtifactManifest: 'sha256:cpu' });
const vector = () => { const v = new Float32Array(768); v[0] = 1; return v; };
const sleep = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));
let ordinal = 0;
function directory(name: string) { const dir = join(root, `${++ordinal}-${name}`); mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; }
function electionRig(name: string) {
  const dir = directory(name), boot = Date.now() - 1_000_000;
  let now = Date.now();
  const spawns: string[] = [];
  const deps: ElectionDependencies = { lock: { tryAcquire: async () => ({ release: async () => {} }) },
    liveness: { recordedSupervisor: async () => ({ liveness: 'dead', detail: 'synthetic dead tree' }) },
    spawn: async request => { spawns.push(request.executionProvider); },
    failureBound: BOUND, nowMs: () => now, bootEpochMs: () => boot };
  const request = { runtimeDirectory: dir, executionProvider: 'webgpu' as const, lockWaitMs: 1 };
  const fail = (generation = 1) => {
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: generation, generationsClosed: generation - 1 });
    writeSupervisorExit(dir, 'gpu_context_lost');
  };
  return { dir, boot, deps, request, spawns, fail, now: () => now, setNow: (n: number) => { now = n; } };
}

describe('CP106 G-SCHED — real election and durable boundaries', () => {
  test('first initial failure: client elects only once; read-only snapshot exposes the uncounted marker so pump can initiate reconciliation', async () => {
    const r = electionRig('first-initial-failure'); let elections = 0;
    const client = new BrokerClient({ runtimeDirectory: r.dir, expectedProfile: gpu }, {
      availability: new AvailabilitySeam(), nowMs: () => Date.now(),
      connect: async () => { throw new Error('no endpoint for failed initial worker'); },
      autoStart: { supervisorEntry: 'unused', workerEntry: 'unused', cacheRoot: root, buildIdentity: 'cp106',
        executionProvider: 'webgpu', lockWaitMs: 1, startWaitMs: 10, startPollMs: 1, failureBound: BOUND },
      electOverride: async () => { elections++; r.fail(); return { status: 'started', endpoint: 'unused' }; },
    });
    expect(await client.embed({ kind: 'document', texts: ['pending state row'], serviceClass: 'background' })).toEqual([null]);
    expect(elections).toBe(1); expect(readGpuRecovery(r.dir).status).toBe('absent');
    const before = readFileSync(join(r.dir, 'generations'), 'utf8');
    const snapshot = loadGpuRecoverySnapshot(r.dir, { nowMs: r.now(), bootEpochMs: r.boot });
    expect(snapshot.record).toBeNull(); expect(snapshot.state).toBe('recovering');
    expect(snapshot.pendingFailure?.generation).toBe(1); expect(snapshot.needsReconciliation).toBe(true);
    expect(snapshot.earliestRetryAtMs).toBeLessThanOrEqual(r.now());
    expect(readGpuRecovery(r.dir).status).toBe('absent'); expect(readFileSync(join(r.dir, 'generations'), 'utf8')).toBe(before);
    // The pump now makes a real ordinary call; its elector, NOT the loader,
    // records failure1 and refuses this attempt until the first30-second wait.
    expect((await elect(r.request, r.deps)).status).toBe('gpu_blocked');
    expect(loadGpuRecoverySnapshot(r.dir, { nowMs: r.now(), bootEpochMs: r.boot }).pendingFailure).toBeNull();
    await client.close();
  });
  test('count once; polling leaves the deadline AND record bytes/mtime unchanged; due election is GPU', async () => {
    const r = electionRig('poll'); r.fail();
    expect((await elect(r.request, r.deps)).status).toBe('gpu_blocked');
    const read = readGpuRecovery(r.dir); expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('schedule absent');
    expect(read.record.consecutiveFailures).toBe(1);
    expect(read.record.nextAttemptAtMs).toBe(r.now() + 30_000);
    const path = join(r.dir, 'gpu-recovery'); const bytes = readFileSync(path, 'utf8');
    utimesSync(path, new Date(2000), new Date(2000)); const mtime = statSync(path).mtimeMs;
    for (let i = 0; i < 12; i++) expect((await elect(r.request, r.deps)).status).toBe('gpu_blocked');
    expect(readFileSync(path, 'utf8')).toBe(bytes); expect(statSync(path).mtimeMs).toBe(mtime);
    r.setNow(read.record.nextAttemptAtMs);
    expect((await elect(r.request, r.deps)).status).toBe('elected'); expect(r.spawns).toEqual(['webgpu']);
    expect(readGenerations(r.dir).status).toBe('ok');
  });
  for (const boundary of ['recovery', 'generations', 'marker_cleared'] as const) {
    test(`crash after ${boundary}: re-entry counts the same supervisor exactly once`, async () => {
      const r = electionRig(boundary); r.fail();
      await expect(elect(r.request, { ...r.deps, afterReconcileWrite: at => {
        if (at === boundary) throw new Error('injected boundary interruption');
      } })).rejects.toThrow('injected');
      expect((await elect(r.request, r.deps)).status).toBe('gpu_blocked');
      const read = readGpuRecovery(r.dir); expect(read.status).toBe('ok');
      if (read.status === 'ok') { expect(read.record.consecutiveFailures).toBe(1); expect(read.record.countedGeneration).toBe(1); }
      expect(readSupervisorExit(r.dir).status).toBe('absent');
    });
  }
  test('delays repeat forever; stable service resets, idle elapsed time does not; needs attention at four', () => {
    const r = electionRig('pure'); let record: GpuRecoveryRecord | null = null;
    for (let k = 1; k <= 8; k++) {
      record = advanceGpuRecovery(record, r.now(), r.boot, { generationsOpened: k, servedStable: false });
      expect(record.nextAttemptAtMs - r.now()).toBe(k === 1 ? 30_000 : k === 2 ? 120_000 : 600_000);
      r.setNow(r.now() + 1_000_000);
    }
    const reset = advanceGpuRecovery(record, r.now(), r.boot, { generationsOpened: 9, servedStable: true });
    expect(reset.consecutiveFailures).toBe(1);
    const idle = advanceGpuRecovery(record, r.now(), r.boot, { generationsOpened: 9, servedStable: false });
    expect(idle.consecutiveFailures).toBe(9);
    writeGpuRecovery(r.dir, idle);
    writeGenerations(r.dir, { ...initialGenerations(), generationsOpened: 9, generationsClosed: 9 });
    expect(loadGpuRecoverySnapshot(r.dir, { nowMs: r.now(), bootEpochMs: r.boot }).state).toBe('needs_attention');
    const reboot = advanceGpuRecovery(record, r.now(), r.boot + 120_001, { generationsOpened: 10 });
    expect(reboot.consecutiveFailures).toBe(1);
  });
  test('preboot marker is consumed without counting; same-boot control waits; explicit bypass works', async () => {
    const r = electionRig('preboot'); r.fail();
    utimesSync(join(r.dir, 'supervisor-exit'), new Date(r.boot - 1), new Date(r.boot - 1));
    expect((await elect(r.request, r.deps)).status).toBe('elected');
    const same = electionRig('sameboot'); same.fail();
    expect((await elect(same.request, same.deps)).status).toBe('gpu_blocked');
    expect((await elect({ ...same.request, userAuthorizedGpu: true }, same.deps)).status).toBe('elected');
  });
  test('invalid recovery is rewritten, unreadable recovery refuses; malformed generations still refuses', async () => {
    const r = electionRig('invalid'); writeFileSync(join(r.dir, 'gpu-recovery'), '{"bad":true}', { mode: 0o600 }); // private, so Linux reads its content
    expect((await elect(r.request, r.deps)).status).toBe('elected'); expect(readGpuRecovery(r.dir).status).toBe('ok');
    const u = electionRig('unreadable'); u.fail();
    writeGpuRecovery(u.dir, advanceGpuRecovery(null, u.now(), u.boot, { generationsOpened: 1 }));
    expect((await elect(u.request, { ...u.deps, verifyAcl: path => !path.endsWith('gpu-recovery') })).status).toBe('records_unusable');
    const g = electionRig('bad-generations'); writeFileSync(join(g.dir, 'generations'), 'broken', { mode: 0o600 });
    expect((await elect(g.request, g.deps)).status).toBe('records_unusable');
  });
  test('live winner/lost race writes nothing; killed supervisor is unclean, not scheduled GPU failure', async () => {
    const r = electionRig('race'); r.fail();
    const original = readFileSync(join(r.dir, 'generations'), 'utf8');
    expect((await elect(r.request, { ...r.deps, liveness: { recordedSupervisor: async () => ({ liveness: 'alive', detail: 'winner' }) } })).status).toBe('lost_race');
    expect(readFileSync(join(r.dir, 'generations'), 'utf8')).toBe(original); expect(readGpuRecovery(r.dir).status).toBe('absent');
    const killed = electionRig('killed');
    writeGenerations(killed.dir, { ...initialGenerations(), generationsOpened: 1 });
    expect((await elect(killed.request, killed.deps)).status).toBe('elected');
    const read = readGenerations(killed.dir); if (read.status !== 'ok') throw new Error('missing generation');
    expect(read.record.failureCount).toBe(1); expect(readGpuRecovery(killed.dir).status).toBe('absent');
  });
});

function supervisorRig(provider: 'webgpu' | 'cpu', failStart = false) {
  let fire = () => {}; const starts: string[] = [], events: SupervisorDiagnostic[] = [], incidents: string[] = [];
  let blocked = false;
  const host: WorkerHost = { state: () => 'ready', generation: () => 'a'.repeat(32),
    executionProfile: () => provider === 'cpu' ? cpu : gpu, runtimeFacts: () => null,
    executionProvider: () => provider, blockGpuProfile: () => { blocked = true; },
    ensureStarted: async () => { if (blocked) throw new Error('blocked'); starts.push(provider); if (failStart) throw new Error('no device'); },
    onUnexpectedDeath: handler => { fire = handler; },
    dispatch: () => new Promise(() => {}), terminate: async () => ({ terminated: true, deathVerified: true }) };
  const supervisor = new Supervisor({ runtimeDirectory: root, endpoint: 'unused', buildIdentity: 'cp106', singletonScope: null,
    custodyDeadlineMs: 5 }, { worker: host, nowMs: () => Date.now(), channel: {} as never,
    diagnostic: event => { events.push(event); }, gpuIncident: (exit, step) => { incidents.push(`${exit}/${step}`); } });
  return { supervisor, starts, events, incidents, fire: () => fire() };
}
describe('CP106 G-FI1/2/3 — supervisor with injected host (no GPU)', () => {
  test('one immediate replacement; second death is terminal GPU failure, no CPU and no later start', async () => {
    const r = supervisorRig('webgpu'); await r.supervisor.startInitialWorker();
    r.fire(); await sleep(); expect(r.starts).toEqual(['webgpu', 'webgpu']);
    r.fire(); await sleep(); expect(r.starts).toEqual(['webgpu', 'webgpu']);
    expect(r.supervisor.terminalCondition()).toBe('gpu_context_lost');
    r.fire(); await sleep(); await expect(r.supervisor.startInitialWorker()).rejects.toThrow();
    expect(r.starts).toEqual(['webgpu', 'webgpu']);
    expect(r.incidents).toContain('crash/service_failed'); expect(r.events).not.toContain('gpu_fallback_cpu');
    const c = supervisorRig('cpu'); await c.supervisor.startInitialWorker(); c.fire(); await sleep(); c.fire(); await sleep();
    expect(c.starts).toEqual(['cpu', 'cpu', 'cpu']); expect(c.supervisor.terminalCondition()).toBeNull();
  });
  test('initial failure is ONE attempt and GPU terminal; CPU control remains markerless/nonterminal', async () => {
    const r = supervisorRig('webgpu', true); await expect(r.supervisor.startInitialWorker()).rejects.toThrow();
    expect(r.starts).toEqual(['webgpu']); expect(r.supervisor.durableExitClass()).toBe('gpu_context_lost');
    expect(r.incidents).toEqual(['start_failed/service_failed']);
    const c = supervisorRig('cpu', true); await expect(c.supervisor.startInitialWorker()).rejects.toThrow();
    expect(c.starts).toEqual(['cpu']); expect(c.supervisor.durableExitClass()).toBeNull();
  });
  test('replacement exhaustion stays within four total loads and never gives GPU failure the CPU cooldown class', async () => {
    const r = supervisorRig('webgpu'); await r.supervisor.startInitialWorker();
    // Change only the injected start, after the initial READY.
    const host = (r.supervisor as unknown as { deps: { worker: WorkerHost } }).deps.worker;
    host.ensureStarted = async () => { r.starts.push('webgpu'); throw new Error('replacement load fails'); };
    r.fire(); await sleep();
    expect(r.starts).toHaveLength(4); expect(r.supervisor.durableExitClass()).toBe('gpu_context_lost');
    expect(r.incidents.filter(value => value.startsWith('start_failed/'))).toHaveLength(3);
    const c = supervisorRig('cpu'); await c.supervisor.startInitialWorker();
    (c.supervisor as unknown as { deps: { worker: WorkerHost } }).deps.worker.ensureStarted = async () => { throw new Error('CPU fails'); };
    c.fire(); await sleep(); expect(c.supervisor.durableExitClass()).toBe('failure_bound_reached');
  });
  test('custody-deadline kills are classified failures and second hang enters scheduled-exit posture', async () => {
    const r = supervisorRig('webgpu'); await r.supervisor.startInitialWorker();
    const dispatch = (r.supervisor as unknown as { dispatchWithCustodyDeadline(texts: string[], kind: 'query'): Promise<unknown> }).dispatchWithCustodyDeadline.bind(r.supervisor);
    // The production deadline is unref'd: this synthetic host has no live pipe
    // to keep Bun's loop alive. A bounded, REF'D watchdog supplies that fixture
    // obligation and turns any genuine stall into a failing test, not a hang.
    const bounded = () => Promise.race([dispatch(['synthetic'], 'query'), sleep(250).then(() => { throw new Error('fixture deadline did not fire'); })]);
    expect(await bounded()).toBe('custody_deadline'); await sleep();
    expect(await bounded()).toBe('custody_deadline'); await sleep();
    expect(r.incidents).toContain('custody_deadline/service_failed'); expect(r.supervisor.durableExitClass()).toBe('gpu_context_lost');
  });
});

describe('CP106 G-INCIDENT and mode-paired controls', () => {
  test('split patterns and no-newline burst classify without retaining payload; bounded log rotates', () => {
    for (const [message, cause] of [
      ['out of GPU memory', 'gpu_out_of_memory'], ['DXGI_ERROR_DEVICE_REMOVED', 'device_removed'],
      ['DXGI_ERROR_DEVICE_HUNG', 'device_hung'], ['driver timed out', 'driver_timeout'],
      ['no compatible adapter', 'adapter_unavailable'], ['WebGPU internal failure', 'other_gpu_runtime'],
      ['allocation succeeded; device ready', 'none'],
    ] as const) {
      const c = new GpuStderrClassifier(), split = Math.floor(message.length / 2);
      c.feed(Buffer.from(message.slice(0, split))); c.feed(Buffer.from(message.slice(split)));
      expect(c.snapshot().cause).toBe(cause); expect(c.retainedBytes).toBeLessThanOrEqual(256);
    }
    const classifier = new GpuStderrClassifier();
    expect(classifier.startupPhase()).toBe('loading');
    classifier.feed(Buffer.from('worker: gpu_phase=warmup\n'));
    expect(classifier.startupPhase()).toBe('warmup');
    classifier.feed(Buffer.from('C:\\Users\\SENTINEL user dxgi_error_device_'));
    classifier.feed(Buffer.from('removed\nworker: fatal: device_mismatch\n'));
    expect(classifier.snapshot()).toEqual({ cause: 'device_removed', fatalClass: 'device_mismatch' });
    classifier.feed(new Uint8Array(2_000_000).fill(120)); expect(classifier.retainedBytes).toBeLessThanOrEqual(256);
    const dir = directory('incidents'); const at = Date.now();
    const line = makeGpuIncident({ workerGeneration: 'a'.repeat(32), binding: 'webgpu/fp16', phase: 'serving',
      readyAtMs: at - 900_000, requestsServed: 1, inFlight: { kind: 'query', items: 1, longest: '1-512' },
      exitCode: 70, fatalClass: 'device_mismatch', cause: classifier.snapshot().cause },
      { at, bootEpochMs: at - 1_000_000, generationsOpened: 1, exitClass: 'terminal_guard', step: 'service_failed', freeBytes: 3 * 2 ** 30 });
    expect(line.servedStable).toBe(true);
    expect(makeGpuIncident({ workerGeneration: null, binding: 'webgpu/fp16', phase: 'idle', readyAtMs: at - 900_000,
      requestsServed: 0, inFlight: null, exitCode: null, fatalClass: 'unknown', cause: 'none' },
      { at, bootEpochMs: at - 1_000_000, generationsOpened: 1, exitClass: 'crash', step: 'retried' }).servedStable).toBe(false);
    for (let i = 0; i < 650; i++) expect(appendGpuIncident(dir, { ...line, at: at + i })).toBe(true);
    const bytes = readFileSync(join(dir, 'gpu-incidents.jsonl'), 'utf8') + readFileSync(join(dir, 'gpu-incidents.jsonl.1'), 'utf8');
    expect(bytes).not.toContain('SENTINEL'); expect(bytes).not.toContain('Users');
    expect(statSync(join(dir, 'gpu-incidents.jsonl')).size).toBeLessThanOrEqual(262_144);
    expect(statSync(join(dir, 'gpu-incidents.jsonl.1')).size).toBeLessThanOrEqual(262_144);
    expect(readGpuIncidents(dir).unreadable).toBe(false); expect(summarizeGpuIncidents(dir, at + 1000).earlierHistory).toBe('not_retained');
    expect(summarizeGpuIncidents(dir, at + 1000)).not.toHaveProperty('incidents');
  });
  test('global/custom only; project CPU ignored; absent mode never infers CPU; no CPU chain or cross-class follow', () => {
    expect(resolveEmbeddingMode({ project: { embedding_broker_execution_provider: 'cpu' }, platform: 'win32' })).toMatchObject({ mode: 'gpu', source: 'default' });
    expect(resolveEmbeddingMode({ project: { embedding_broker_execution_provider: 'cpu' } }).anomaly).toContain('computer setting');
    expect(resolveEmbeddingMode({ global: { embedding_broker_execution_provider: 'cpu' } }).mode).toBe('cpu_only');
    expect(resolveEmbeddingMode({ global: { embedding_broker_execution_provider: 'cpu' }, custom: { embedding_broker_execution_provider: 'webgpu' } }).mode).toBe('gpu');
    // CP-stm-106 G1 M2: the computer layers choose the controlling key. A computer-level in-process transport with a
    // CPU device is CPU-only; the merged (possibly project) transport flag alone no longer selects the device key.
    expect(resolveEmbeddingMode({ global: { embedding_broker_enabled: false, embedding_device: 'cpu' } }).mode).toBe('cpu_only');
    expect(resolveEmbeddingMode({ global: { embedding_device: 'cpu' }, brokerEnabled: false, platform: 'win32' })).toMatchObject({ mode: 'gpu', source: 'default' });
    expect(embeddingDeviceChain('gpu', 'auto')).toEqual(['webgpu']); expect(embeddingDeviceChain('cpu_only')).toEqual(['cpu']);
    expect(resolveStartBinding('webgpu', 'blocked', false)).toEqual({ provider: 'webgpu', fellBackToCpu: false });
    expect(profileFollowVerdict(gpu, cpu)).toEqual({ status: 'refused', reason: 'mode_mismatch' });
    expect(profileFollowVerdict(cpu, gpu, 'cpu_only')).toEqual({ status: 'refused', reason: 'mode_mismatch' });
    expect(profileFollowVerdict(gpu, cpu, 'cpu_only')).toEqual({ status: 'refused', reason: 'mode_mismatch' });
    expect(profileFollowVerdict(cpu, cpu)).toEqual({ status: 'refused', reason: 'mode_mismatch' });
    expect(profileFollowVerdict(cpu, cpu, 'cpu_only')).toEqual({ status: 'identical' });
    expect(profileFollowVerdict(gpu, gpu)).toEqual({ status: 'identical' });
  });
  test('fresh-window episode uses mirror token and clears only on a real successful vector', async () => {
    const seam = new AvailabilitySeam(); const entered: number[][] = [], cleared: number[][] = [];
    const mirror = new BrokerRealmMirror(seam, { enterUnavailable: (_reason, token, generation) => {
      entered.push([token, generation]); return { transition: 'entered' } as never;
    }, clearUnavailable: (token, generation) => { cleared.push([token, generation]); return true; } });
    mirror.registerRecoveryIncident(); mirror.registerRecoveryIncident(); expect(entered).toHaveLength(1); expect(cleared).toHaveLength(0);
    const client = { expectedProfile: () => gpu, embed: async () => [null] } as unknown as BrokerClient;
    const provider = new BrokerEmbeddingProvider(client, 'foreground', mirror);
    await provider.embedQuery('miss'); expect(cleared).toHaveLength(0);
    client.embed = async () => [vector()]; await provider.embedQuery('success');
    expect(cleared).toEqual(entered); mirror.detach();
  });
  test('patience formula is measured/capped, not an invented production increase', () => {
    expect(measuredEstablishmentPatienceMs(1000)).toBe(3000);
    expect(measuredEstablishmentPatienceMs(2832)).toBe(3540);
    expect(measuredEstablishmentPatienceMs(4000)).toBe(5000);
    expect(measuredEstablishmentPatienceMs(20_000)).toBe(10_000);
  });
});

class MemorySocket extends EventEmitter {
  peer!: MemorySocket; closed = false;
  write(bytes: Uint8Array): boolean { const copy = bytes.slice(); queueMicrotask(() => { if (!this.peer.closed) this.peer.emit('data', copy); }); return true; }
  destroy() { if (this.closed) return; this.closed = true; this.emit('close'); if (!this.peer.closed) this.peer.destroy(); }
}
const clients: BrokerClient[] = []; afterAll(async () => { for (const c of clients) await c.close(); });
function memoryPeer(name: string, options: { delay?: number; refused?: boolean; answer?: 'timeout' | 'queue_full' } = {}) {
  const dir = directory(name), token = generateToken(), endpoint = freshEndpointName(dir);
  writeToken(dir, token); writeEndpoint(dir, endpoint);
  const seam = new AvailabilitySeam(); const failures: string[] = []; seam.subscribe(value => failures.push(value.reason));
  let requests = 0, flights = 0;
  const client = new BrokerClient({ runtimeDirectory: dir, expectedProfile: gpu, foregroundEstablishmentPatienceMs: 10,
    handshakeTimeoutMs: 1000 }, { nowMs: () => Date.now(), availability: seam,
    connect: async () => {
      const a = new MemorySocket(), b = new MemorySocket(); a.peer = b; b.peer = a;
      const reader = new FrameReader('request'); let nonceC = '', nonceS = '', admitted = false;
      b.on('data', bytes => { reader.push(bytes); for (;;) { const frame = reader.next(); if (!frame) return;
        const message = JSON.parse(frame.json); flights++;
        if (!nonceC) { nonceC = message.nonce_c; nonceS = generateNonce();
          b.write(encodeResponseFrame(encodeHandshakeServerProof(nonceS, computeProof(token, PROOF_DOMAIN_SERVER, nonceC, nonceS)))); }
        else if (!admitted) { admitted = true; const send = () => { if (!b.closed) b.write(encodeResponseFrame(encodeHealthObject({
          protocolVersion: PROTOCOL_VERSION, buildIdentity: 'cp106-test', singletonScope: null, workerGeneration: 'a'.repeat(32), state: 'ready',
          executionProfile: options.refused ? { ...gpu, modelArtifactManifest: 'sha256:other' } : gpu,
          runtimeFacts: { nativeInferenceBuild: { resolution: 'manifest_resolved' } } })) ); };
          if (options.delay) setTimeout(send, options.delay); else send(); }
        else { requests++; b.write(options.answer ? encodeResponseFrame(encodeFailureHeader(message.requestId, 'a'.repeat(32), options.answer))
          : encodeResponseFrame(encodeSuccessHeader(message.requestId, 'a'.repeat(32), 1), encodeVectorPayload([vector()]))); }
      } }); return a as never;
    } });
  clients.push(client);
  return { client, seam, failures, requests: () => requests, flights: () => flights, providers: createBrokerProviders(client, seam) };
}
describe('CP106 query attribution and abandonment (real client/protocol, in-memory transport)', () => {
  test('observed metadata: shared facades cache only real successful results, never READY or a failed call', async () => {
    const options: { answer?: 'timeout' | 'queue_full' } = {};
    const r = memoryPeer('observed-success', options);
    expect(r.providers.foreground.lastProducedAttribution).toBeNull();
    expect(r.providers.background.lastProducedAttribution).toBeNull(); expect(r.flights()).toBe(0);
    const result = await r.providers.foreground.embedQueryAttributed('real successful result');
    expect(result.vector).not.toBeNull(); expect(result.attribution).not.toBeNull();
    expect(r.providers.foreground.lastProducedAttribution).toBe(result.attribution);
    expect(r.providers.background.lastProducedAttribution).toBe(result.attribution);
    expect(Object.isFrozen(result.attribution)).toBe(true);
    options.answer = 'timeout'; await r.providers.background.embedDocumentAttributed('later failed result');
    expect(r.providers.foreground.lastProducedAttribution).toBe(result.attribution);
    const noSuccess = memoryPeer('observed-failure', { answer: 'queue_full' });
    await noSuccess.providers.foreground.embedQueryAttributed('failed first result');
    expect(noSuccess.client.servedProfile()).not.toBeNull(); // READY is known, but no vector exists
    expect(noSuccess.providers.foreground.lastProducedAttribution).toBeNull();
    expect(noSuccess.providers.background.lastProducedAttribution).toBeNull();
  });
  test('observed metadata: deferred getter does no initialization and forwards successful shared metadata', async () => {
    const r = memoryPeer('observed-deferred'); let compositions = 0;
    const pair = createRetryableBrokerProviders({ modelId: gpu.model, dimensions: 768,
      initialDetail: linuxStartupDetail('linux_runtime_directory_unavailable', true),
      compose: () => { compositions++; return { kind: 'ready', providers: r.providers }; } });
    expect(pair.foreground.lastProducedAttribution).toBeNull(); expect(pair.background.lastProducedAttribution).toBeNull();
    expect(compositions).toBe(0); expect(r.flights()).toBe(0);
    const result = await pair.background.embedQueryAttributed('real successful result');
    expect(result.vector).not.toBeNull(); expect(compositions).toBe(1);
    expect(pair.foreground.lastProducedAttribution).toBe(result.attribution);
    expect(pair.background.lastProducedAttribution).toBe(result.attribution);
  });
  test('observed metadata: rollback exposes only successful model-result metadata without initializing from the getter', async () => {
    const { NomicEmbeddingProvider } = await import('../../src/write/embedding-core.js');
    const guard = getEmbeddingRealmGuard(); guard.resetForTests();
    try {
      const loaded = Object.freeze({ binding: 'cpu/q8', modelArtifactManifest: 'synthetic-model', tokenizerArtifactManifest: 'synthetic-tokenizer' });
      const core = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
      let successful = false, calls = 0;
      const pipe = async () => { calls++; return { data: successful ? vector() : null }; };
      const internals = core as any;
      internals.loadedAttribution = loaded; internals._activeDevice = 'cpu';
      internals.bindLoggingOwnership = async () => {};
      internals.assertLoggingOwnership = async () => ({ ok: true }); // no native runtime in this getter unit control
      internals.getPipelineForOwner = async () => pipe;
      const rollback = new InProcessEmbeddingProvider('cpu', 'cpu_only'); (rollback as any).inner = core;
      expect(core.lastProducedAttribution).toBeNull(); expect(rollback.lastProducedAttribution).toBeNull(); expect(calls).toBe(0);
      expect(await rollback.embedQuery('failed model result')).toBeNull(); expect(rollback.lastProducedAttribution).toBeNull();
      successful = true; const result = await rollback.embedDocumentAttributed('successful model result');
      expect(result.vector).not.toBeNull(); expect(result.attribution).toBe(loaded);
      expect(core.lastProducedAttribution).toBe(loaded); expect(rollback.lastProducedAttribution).toBe(loaded);
      expect(calls).toBe(2);
    } finally { guard.resetForTests(); }
  });
  test('delayed success exposes service_starting without any episode; next successful result carries exact manifests', async () => {
    const r = memoryPeer('delayed-success', { delay: 40 });
    const miss = await r.providers.foreground.embedQueryAttributed('raw query');
    expect(miss.vector).toBeNull(); expect(miss.attribution).toBeNull(); expect(miss.miss).toBe('service_starting'); expect(r.failures).toEqual([]);
    await sleep(70); expect(r.failures).toEqual([]);
    const ok = await r.providers.foreground.embedQueryAttributed('next query');
    expect(ok.attribution).toEqual({ binding: 'webgpu/fp16', modelArtifactManifest: 'sha256:gpu', tokenizerArtifactManifest: 'sha256:tokenizer' });
    expect(ok.miss).toBeUndefined(); expect(r.requests()).toBe(1); expect(r.flights()).toBeGreaterThanOrEqual(3);
  });
  test('abandonment never suppresses delayed refusal episode', async () => {
    const r = memoryPeer('delayed-refusal', { delay: 40, refused: true });
    expect((await r.providers.foreground.embedQueryAttributed('raw')).miss).toBe('service_starting'); expect(r.failures).toEqual([]);
    await sleep(70); expect(r.failures).toEqual(['refused_profile']); expect(r.requests()).toBe(0);
  });
  for (const reason of ['timeout', 'queue_full'] as const) test(`${reason} has per-call detail AND the existing episode event`, async () => {
    const r = memoryPeer(reason, { answer: reason });
    const result = await r.providers.foreground.embedQueryAttributed('raw');
    expect(result.miss).toBe(reason); expect(result.attribution).toBeNull(); expect(r.failures).toEqual([reason]);
  });
  for (const reason of ['timeout', 'queue_full'] as const) test(`U3 S4 row 8: real ${reason} response carries per-call loss and episode in the same search output`, async () => {
    resetEmbeddingHealthForTests();
    const r = memoryPeer(`output-${reason}`, { answer: reason }), db = writerDb(); seedState(db, 'search specimen');
    const mirror = new BrokerRealmMirror(r.seam), provider = new BrokerEmbeddingProvider(r.client, 'foreground', mirror);
    try {
      const raw = await hybridSearch(db, { query: 'specimen' }, provider,
        { project_id: 'cp106', project_uuid: 'c1060000-0000-4000-8000-000000000001', session_index: 1, current_phase: null }, true, null);
      const out = withSemanticUnavailable(raw, provider);
      expect(out.meaning_skipped).toMatchObject({ reason: 'query_embedding_missed', detail: reason });
      expect(out.semantic_unavailable).toMatchObject({ reason: 'broker_unavailable' });
      expect(r.failures).toEqual([reason]); expect(getEmbeddingAvailability().available).toBe(false);
    } finally { mirror.detach(); db.close(); resetEmbeddingHealthForTests(); }
  });
  test('batch partitions keep SAME-CALL manifests; legacy provider without attributed capability supplies null', async () => {
    let calls = 0;
    const client = { expectedProfile: () => gpu, embed: async (request: { texts: string[] }, _events: unknown, out: { binding: string; attribution: unknown }) => {
      calls++; out.binding = 'webgpu/fp16'; out.attribution = { binding: 'webgpu/fp16', modelArtifactManifest: `manifest-${calls}`, tokenizerArtifactManifest: `tokenizer-${calls}` };
      return request.texts.map(vector);
    }, servedBinding: () => { throw new Error('later sample forbidden'); } } as unknown as BrokerClient;
    const provider = new BrokerEmbeddingProvider(client, 'background');
    const result = await provider.embedDocumentBatchAttributed(Array.from({ length: 257 }, () => 'raw'));
    expect(result.attributions?.map(a => a?.modelArtifactManifest)).toEqual([
      ...Array(128).fill('manifest-1'), ...Array(128).fill('manifest-2'), 'manifest-3']);
    const legacy = { dimensions: 768, modelId: 'legacy', embedQuery: async () => vector(), embedDocument: async () => vector() };
    expect((await embedDocumentAttributed(legacy, 'raw')).attribution).toBeNull();
    expect((await embedQueryAttributed(legacy, 'raw')).attribution).toBeNull();
    expect((await embedDocumentBatchAttributed(legacy, ['a', 'b'])).attributions).toEqual([null, null]);
  });
});
