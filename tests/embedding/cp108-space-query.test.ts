/** CP-stm-108 C10/C10a: per-space query health and providerForSpace's reasons, model-free.
 * Controls: nomic in outage while the 8B is healthy, and the reverse; a declared 8B outage before and after
 * CP-106's retry deadline (ISC 13856); cold start is not an outage (ISC 13809).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { queryVector } from '../../src/embedding/query.js';
import { enterUnavailable, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceAvailabilityHooks, spaceHealth, tagSpaceProvider }
  from '../../src/embedding/space-health.js';
import { providerForSpace, registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { advanceGpuRecovery, initialGenerations, machineBootEpochMs, writeGenerations, writeGpuRecovery }
  from '../../src/embedding/broker/failure-record.js';
import { QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE, NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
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
  test('setup refusal and capacity are sticky reasons, not outages', () => {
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
