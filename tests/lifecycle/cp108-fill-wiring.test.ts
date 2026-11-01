/** CP-stm-108 stream F item 1: the production resolver the family drain and the pre-switch integrity sample use.
 * Drains are background work (ISC 14014): they must get the space's BACKGROUND provider, never the foreground one
 * questions use. Nomic's path is unchanged (the tool-layer provider itself). Model-free: composition is lazy.
 * Calibration: the foreground provider of the same composition is the confusable negative; the test fails if the
 * resolver returns it (as the earlier providerForSpace wiring did).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSpaceProviderResolver } from '../../src/lifecycle/space-migration.js';
import { providerForSpace, registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, setSpaceUnservable } from '../../src/embedding/space-health.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const root = () => { const r = join(createIsolatedTestDir('cp108-fill-wiring'), 'R'); mkdirSync(r, { recursive: true }); return r; };
const tool = (mode: 'gpu' | 'cpu_only' = 'gpu') => ({ embeddingMode: mode, modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);
afterEach(() => { resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

describe('CP108 F1: drains use the background provider', () => {
  test.skipIf(process.platform !== 'win32')('the 8B: background provider of the shared composition, not the foreground', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root(), realmShared: true });
    const pair = spaceProviders(t, QWEN3_8B_SPACE.spaceId);
    expect(pair.background).not.toBeNull(); expect(pair.foreground).not.toBeNull();
    expect(pair.background).not.toBe(pair.foreground);
    const got = defaultSpaceProviderResolver(t)(QWEN3_8B_SPACE.spaceId);
    expect(got.provider).toBe(pair.background!);
    // The confusable negative: the query path's provider is the foreground one, which the drain must not get.
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId).provider).toBe(pair.foreground!);
    expect(got.provider).not.toBe(providerForSpace(t, QWEN3_8B_SPACE.spaceId).provider);
    expect(got.provider!.dimensions).toBe(1024);
  });
  test.skipIf(process.platform !== 'win32')('the same background provider whichever nomic provider of the pair the caller holds', () => {
    const fg = tool(), bg = tool(); registerSpaceContext([fg, bg], { embeddingMode: 'gpu', runtimeRoot: root(), realmShared: true });
    const a = defaultSpaceProviderResolver(fg)(QWEN3_8B_SPACE.spaceId).provider;
    const b = defaultSpaceProviderResolver(bg)(QWEN3_8B_SPACE.spaceId).provider;
    expect(a).not.toBeNull(); expect(a).toBe(b);
  });
  test('nomic: unchanged, the tool-layer provider itself in its own mode; CPU-only refuses the GPU label', () => {
    const t = tool();
    expect(defaultSpaceProviderResolver(t)(`${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`).provider).toBe(t);
    expect(defaultSpaceProviderResolver(tool('cpu_only'))(`${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`))
      .toEqual({ provider: null, reason: 'space_unavailable_here' });
  });
  test('reasons pass through: no context, unservable, no base provider', () => {
    expect(defaultSpaceProviderResolver(tool())(QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'space_unavailable_here' });
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    setSpaceUnservable(QWEN3_8B_SPACE.spaceId, 'insufficient_gpu_memory');
    expect(defaultSpaceProviderResolver(t)(QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
    expect(defaultSpaceProviderResolver(null)(QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'binding_not_admitted' });
  });
});
