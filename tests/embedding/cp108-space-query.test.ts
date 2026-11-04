/** CP-stm-108 C10/C10a: per-space query health and providerForSpace's reasons, model-free.
 * Controls: nomic in outage while the 8B is healthy, and the reverse; a declared 8B outage before and after
 * CP-106's retry deadline (ISC 13856); cold start is not an outage (ISC 13809).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { queryVector } from '../../src/embedding/query.js';
import { enterUnavailable, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceAvailabilityHooks, spaceHealth, tagSpaceProvider }
  from '../../src/embedding/space-health.js';
import { providerForSpace, registerSpaceContext, spaceProviders, spaceServableHere } from '../../src/embedding/space-query.js';
import { composeSpaceBroker, LLAMA_START_WAIT_MS, spaceBrokerPrecondition, spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { PROTOCOL_VERSION } from '../../src/embedding/broker/protocol.js';
import { AvailabilitySeam, BrokerRealmMirror, CORE_REALM_HOOKS } from '../../src/embedding/broker/availability.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { writeSpaceRefusal } from '../../src/embedding/broker/space-refusal.js';
import { __resetEmbeddingBrokerSlotForTests, lookupSpaceBrokerSlot } from '../../src/embedding/broker/realm-slot.js';
import { advanceGpuRecovery, initialGenerations, machineBootEpochMs, writeGenerations, writeGpuRecovery }
  from '../../src/embedding/broker/failure-record.js';
import { QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE, NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { bindingAdmitted } from '../../src/embedding/broker/binding-admissions.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const NO_LOG = { logMiss: () => {} };
function unit(n: number): Float32Array { const v = new Float32Array(n); v[0] = 1; return v; }
/** A provider whose call either yields a vector or misses (null, refused). */
function fake(kind: '8b' | 'nomic', yields: boolean): EmbeddingProvider {
  const p = { embeddingMode: 'gpu', modelId: kind === '8b' ? 'Qwen/Qwen3-Embedding-8B-GGUF' : 'nomic-ai/nomic-embed-text-v1.5',
    dimensions: kind === '8b' ? 1024 : 768,
    embedQuery: async () => null, embedDocument: async () => null, embedDocumentBatch: async () => [],
    embedQueryAttributed: async () => yields && kind === '8b'
      ? { vector: unit(1024), binding: 'llamacpp-cuda/q8_0', attribution: QWEN3_8B_ATTRIBUTION }
      : { vector: null, binding: null, attribution: null, miss: 'refused' } } as unknown as EmbeddingProvider;
  if (kind === '8b') tagSpaceProvider(p, QWEN3_8B_SPACE.spaceId);
  return p;
}
afterEach(() => { resetEmbeddingHealthForTests(); resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

describe('CP108 C10a: query-loss context is the provider\'s own space', () => {
  test('nomic in outage, 8B healthy: an 8B call succeeds and an 8B miss does not report nomic\'s outage', async () => {
    expect(enterUnavailable('broker_unavailable', 1, 1).transition).toBe('entered');
    const ok = await queryVector(fake('8b', true), 'q', 'sams_search', NO_LOG);
    expect(ok.vector).not.toBeNull(); expect(ok.space?.spaceId).toBe(QWEN3_8B_SPACE.spaceId);
    const miss = await queryVector(fake('8b', false), 'q', 'sams_search', NO_LOG);
    expect(miss.semantic_unavailable).toBeUndefined();
    expect(miss.meaning_skipped).toEqual({ reason: 'query_embedding_missed', detail: 'refused' });
    // Positive control through the same path: nomic's own miss DOES report nomic's outage.
    const nomic = await queryVector(fake('nomic', false), 'q', 'sams_search', NO_LOG);
    expect(nomic.semantic_unavailable?.reason).toBe('broker_unavailable');
  });
  test('8B in outage, nomic healthy: the 8B miss reports the 8B outage; nomic is untouched', async () => {
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 7);
    expect(spaceHealth(QWEN3_8B_SPACE.spaceId).state).toBe('outage');
    const miss = await queryVector(fake('8b', false), 'q', 'sams_search', NO_LOG);
    expect(miss.semantic_unavailable?.reason).toBe('broker_unavailable');
    const nomic = await queryVector(fake('nomic', false), 'q', 'sams_search', NO_LOG);
    expect(nomic.semantic_unavailable).toBeUndefined();
    expect(nomic.meaning_skipped?.reason).toBe('query_embedding_missed');
  });
  test('recovery: the keyed clear restores the 8B cell; a foreign key cannot clear it', () => {
    const hooks = spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId);
    hooks.enterUnavailable('broker_unavailable', 3, 9);
    expect(hooks.clearUnavailable(3, 8)).toBe(false);
    expect(spaceHealth(QWEN3_8B_SPACE.spaceId).state).toBe('outage');
    expect(hooks.clearUnavailable(3, 9)).toBe(true);
    expect(spaceHealth(QWEN3_8B_SPACE.spaceId).state).toBe('ready');
  });
  test('a served vector moves a cold 8B cell to ready through the broker mirror; a failure does not; nomic hooks have no produced step', () => {
    const id = QWEN3_8B_SPACE.spaceId;
    const seam = new AvailabilitySeam();
    const mirror = new BrokerRealmMirror(seam, spaceAvailabilityHooks(id));
    expect(spaceHealth(id).state).toBe('starting');
    mirror.recordSuccess();
    expect(spaceHealth(id).state).toBe('ready');
    // Confusable negative: a second cold cell that only sees a failure enters outage, never ready.
    mirror.detach(); resetSpaceHealthForTests();
    const failing = new BrokerRealmMirror(seam, spaceAvailabilityHooks(id));
    seam.emit('unavailable');
    expect(spaceHealth(id).state).toBe('outage');
    // Its success clears the keyed episode (ready); an unservable cell stays unservable on success.
    failing.recordSuccess();
    expect(spaceHealth(id).state).toBe('ready');
    setSpaceUnservable(id, 'model_setup_refused');
    failing.recordSuccess();
    expect(spaceHealth(id).state).toBe('unservable');
    failing.detach();
    expect(CORE_REALM_HOOKS.produced).toBeUndefined();
  });
});

describe('CP108 providerForSpace reasons (no process starts: composition is lazy)', () => {
  const root = () => { const r = join(createIsolatedTestDir('cp108-space-query'), 'R'); mkdirSync(r, { recursive: true }); return r; };
  const tool = (mode: 'gpu' | 'cpu_only' = 'gpu') => ({ embeddingMode: mode, modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);

  test('nomic space: the tool-layer provider itself, in its own mode only', () => {
    const t = tool();
    expect(providerForSpace(t, `${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`).provider).toBe(t);
    expect(providerForSpace(tool('cpu_only'), `${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`))
      .toEqual({ provider: null, reason: 'space_unavailable_here' });
  });
  test('the 8B without a broker context (disabled/refused) or in CPU-only mode is space_unavailable_here', () => {
    expect(providerForSpace(tool(), QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'space_unavailable_here' });
    const cpu = tool('cpu_only'); registerSpaceContext([cpu], { embeddingMode: 'cpu_only', runtimeRoot: root() });
    expect(providerForSpace(cpu, QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'space_unavailable_here' });
  });
  test('an unknown space, or a mismatched full ID of the 8B label, is not served', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    expect(providerForSpace(t, 'Qwen3-Embedding-8B/q8_0/tq1@0000000000000000')).toEqual({ provider: null, reason: 'binding_not_admitted' });
  });
  test.skipIf(process.platform !== 'win32')('setup refusal and capacity are sticky reasons, not outages', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    setSpaceUnservable(QWEN3_8B_SPACE.spaceId, 'insufficient_gpu_memory');
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
  });
  test.skipIf(process.platform !== 'win32')('cold start is not an outage: a provider is returned and tagged with its space', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    const got = providerForSpace(t, QWEN3_8B_SPACE.spaceId);
    expect(got.provider).not.toBeNull(); expect('attempt' in got).toBe(false);
    expect(got.provider!.modelId).toBe('Qwen/Qwen3-Embedding-8B-GGUF'); expect(got.provider!.dimensions).toBe(1024);
    // realmShared: one composition per space, foreground for questions, background for drains.
    const pair = spaceProviders(t, QWEN3_8B_SPACE.spaceId);
    expect(pair.foreground).not.toBeNull(); expect(pair.background).not.toBe(pair.foreground);
  });
  test.skipIf(process.platform !== 'win32')('declared outage: no provider before the CP-106 deadline; after it, an ordinary call starts the attempt (ISC 13856)', () => {
    const r = root(), t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: true });
    const dir = spaceRuntimeDirectory(r, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true });
    const now = Date.now();
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1 });
    writeGpuRecovery(dir, advanceGpuRecovery(null, now, machineBootEpochMs(now), { generationsOpened: 1 }));
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
    // No pending drain work and no timer: only this search's own call can start recovery.
    expect(spaceProviders(t, QWEN3_8B_SPACE.spaceId, now + 1_000)).toEqual({ foreground: null, background: null, reason: 'gpu_recovering' });
    const due = spaceProviders(t, QWEN3_8B_SPACE.spaceId, now + 30_001);
    expect(due.foreground).not.toBeNull();
    expect('attempt' in due && due.attempt).toBe('recovery');
  });
});

describe('CP108 spaceServableHere: sticky conditions park, transient ones do not (stream B canServe)', () => {
  const root = () => { const r = join(createIsolatedTestDir('cp108-servable'), 'R'); mkdirSync(r, { recursive: true }); return r; };
  const tool = (mode: 'gpu' | 'cpu_only' = 'gpu') => ({ embeddingMode: mode, modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);
  const NOMIC = `${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`;
  const served = { servable: true } as const;

  test('nomic: servable in its own mode; the same label from a CPU-only provider is not', () => {
    expect(spaceServableHere(tool(), NOMIC)).toEqual(served);
    expect(spaceServableHere(tool('cpu_only'), NOMIC)).toEqual({ servable: false, reason: 'space_unavailable_here' });
  });
  test.skipIf(process.platform !== 'win32')('8B: servable with a GPU broker context; the same provider shape without one, or CPU-only, is not', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual(served);
    expect(spaceServableHere(tool(), QWEN3_8B_SPACE.spaceId)).toEqual({ servable: false, reason: 'space_unavailable_here' });
    const cpu = tool('cpu_only'); registerSpaceContext([cpu], { embeddingMode: 'cpu_only', runtimeRoot: root() });
    expect(spaceServableHere(cpu, QWEN3_8B_SPACE.spaceId)).toEqual({ servable: false, reason: 'space_unavailable_here' });
  });
  test.skipIf(process.platform !== 'win32')('the exact 8B ID is servable; a mismatched digest of the same label and an unadmitted U are not', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual(served);
    expect(spaceServableHere(t, 'Qwen3-Embedding-8B/q8_0/tq1@0000000000000000')).toEqual({ servable: false, reason: 'binding_not_admitted' });
    const u3 = tool(); registerSpaceContext([u3], { embeddingMode: 'gpu', runtimeRoot: root(), unitItems: 3 as never });
    expect(spaceServableHere(u3, QWEN3_8B_SPACE.spaceId)).toEqual({ servable: false, reason: 'binding_not_admitted' });
  });
  test.skipIf(process.platform !== 'win32')('servability composes nothing; providerForSpace composes the realm, idle-retiring after 30 minutes', () => {
    const r = root(), t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: true });
    const lookup = () => lookupSpaceBrokerSlot(QWEN3_8B_SPACE.spaceId, PROTOCOL_VERSION, spaceRuntimeDirectory(r, QWEN3_8B_SPACE),
      buildLlamaComparedCore(1));
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual(served);
    expect(lookup().kind).toBe('empty');
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId).provider).not.toBeNull();
    const slot = lookup();
    expect(slot.kind).toBe('compatible');
    expect(slot.kind === 'compatible' && slot.slot.options.idleShutdownMs).toBe(1_800_000);
    expect(LLAMA_START_WAIT_MS).toBe(180_000);
  });
  test.skipIf(process.platform !== 'win32')('an unshared context composes once (one client per process, as the supervisor admits); a new context composes anew', () => {
    // Two clients in one process would meet the supervisor's one-connection-per-plugin-process rule
    // (§5, honest-duplicate refusal): the second's calls end all-null. Shared contexts reuse the realm slot.
    const r = root(), t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: false });
    const first = spaceProviders(t, QWEN3_8B_SPACE.spaceId), second = spaceProviders(t, QWEN3_8B_SPACE.spaceId);
    expect(first.foreground).not.toBeNull();
    expect(second.foreground).toBe(first.foreground); expect(second.background).toBe(first.background);
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId).provider).toBe(first.foreground);
    // No slot was installed for the unshared context.
    expect(lookupSpaceBrokerSlot(QWEN3_8B_SPACE.spaceId, PROTOCOL_VERSION, spaceRuntimeDirectory(r, QWEN3_8B_SPACE),
      buildLlamaComparedCore(1)).kind).toBe('empty');
    // Confusable: a separately registered context is a separate composition.
    const t2 = tool(); registerSpaceContext([t2], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: false });
    expect(spaceProviders(t2, QWEN3_8B_SPACE.spaceId).foreground).not.toBe(first.foreground);
  });
  test.skipIf(process.platform !== 'win32')('production entries are supervisor-main.ts and worker-llama.ts; the native-arm seams replace them only when given', () => {
    const r = root();
    const entries = (options: Parameters<typeof composeSpaceBroker>[1]) => {
      const composed = composeSpaceBroker(QWEN3_8B_SPACE, options);
      if (!composed.ok) throw new Error(composed.reason);
      const autoStart = (composed.composition.client as unknown as { deps: { autoStart: { supervisorEntry: string; workerEntry: string } } }).deps.autoStart;
      return [basename(autoStart.supervisorEntry), basename(autoStart.workerEntry)];
    };
    expect(entries({ embeddingMode: 'gpu', runtimeRoot: r })).toEqual(['supervisor-main.ts', 'worker-llama.ts']);
    expect(entries({ embeddingMode: 'gpu', runtimeRoot: r, supervisorEntry: join(r, 'arms-supervisor.ts'), workerEntry: join(r, 'fault-worker.ts') }))
      .toEqual(['arms-supervisor.ts', 'fault-worker.ts']);
  });
  test('the static precondition admits x64 platform AND model pair (CP121 owns the Linux release row)', () => {
    expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, { embeddingMode: 'gpu' }, { os: 'win32', arch: 'x64' })).toBeNull();
    expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, { embeddingMode: 'gpu' }, { os: 'linux', arch: 'x64' }))
      .toBe(bindingAdmitted('llamacpp-cuda-linux/q8_0', QWEN3_8B_SPACE.label) ? null : 'binding_not_admitted');
    expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, { embeddingMode: 'gpu' }, { os: 'win32', arch: 'arm64' })).toBe('space_unavailable_here');
    expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, { embeddingMode: 'gpu' }, { os: 'linux', arch: 'arm64' })).toBe('space_unavailable_here');
    expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, { embeddingMode: 'gpu' }, { os: 'darwin', arch: 'x64' })).toBe('space_unavailable_here');
  });
  test.skipIf(process.platform !== 'win32')('setup refusal and a card too small are unservable; the in-process cell says so', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    setSpaceUnservable(QWEN3_8B_SPACE.spaceId, 'model_setup_refused');
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual({ servable: false, reason: 'model_setup_refused' });
    resetSpaceHealthForTests();
    setSpaceUnservable(QWEN3_8B_SPACE.spaceId, 'insufficient_gpu_memory');
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual({ servable: false, reason: 'insufficient_gpu_memory' });
  });
  test.skipIf(process.platform !== 'win32')('a declared outage under CP-106 recovery stays servable while providerForSpace withholds the provider', () => {
    const r = root(), t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: true });
    const dir = spaceRuntimeDirectory(r, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true });
    const now = Date.now();
    writeGenerations(dir, { ...initialGenerations(), generationsOpened: 4 });
    // Four out-of-memory incidents, one per generation: the realm needs attention and its next attempt is minutes away.
    let rec = null as Parameters<typeof advanceGpuRecovery>[0];
    for (let k = 0; k < 4; k++) rec = advanceGpuRecovery(rec, now, machineBootEpochMs(now), { generationsOpened: k + 1 });
    writeGpuRecovery(dir, rec!);
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'gpu_needs_attention' });
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual(served);
  });
  test.skipIf(process.platform !== 'win32')('a declared outage whose realm recorded a capacity refusal is unservable (confusable with the outage above)', () => {
    const r = root(), t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: r, realmShared: true });
    const dir = spaceRuntimeDirectory(r, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true });
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual(served);
    writeSpaceRefusal(dir, { kind: 'insufficient_gpu_memory', cause: 'none', totalMiB: 11264, needMiB: 11676 }, Date.now(), []);
    expect(spaceServableHere(t, QWEN3_8B_SPACE.spaceId)).toEqual({ servable: false, reason: 'insufficient_gpu_memory' });
  });
});
