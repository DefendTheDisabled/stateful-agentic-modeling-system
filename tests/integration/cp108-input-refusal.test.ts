import { describe, expect, test } from 'bun:test';
import { createBrokerProviders } from '../../src/embedding/broker/provider.js';
import { AvailabilitySeam, type RealmAvailabilityHooks } from '../../src/embedding/broker/availability.js';
import type { BrokerClient, CallAttribution, CallEvents } from '../../src/embedding/broker/client.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/execution-profile.js';
import type { RequestKind } from '../../src/embedding/broker/protocol.js';
import { embedDocumentAttributed, embedDocumentBatchAttributed } from '../../src/write/embedding.js';
import { queryVector } from '../../src/embedding/query.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';

/** Provider/wrapper seam only; transport and native worker qualification are separate. */
function rig(outcomes: readonly ('ok' | 'input_refused' | 'model_unavailable')[]) {
  const health: string[] = [], requests: number[] = [];
  const seam = new AvailabilitySeam();
  let episode = 0;
  const hooks: RealmAvailabilityHooks = {
    enterUnavailable: () => { health.push('unavailable'); return { transition: 'entered', episodeEpoch: ++episode, toastClaimed: false }; },
    clearUnavailable: () => { health.push('restored'); return true; },
  };
  const vector = new Float32Array(1024); vector[0] = 1;
  // Intentionally replace only the transport-facing client for this seam test.
  const client = {
    expectedProfile: () => buildLlamaComparedCore(), embeddingMode: 'gpu',
    servedBinding: () => 'llamacpp-cuda/q8_0',
    embed: async (request: { kind: RequestKind; texts: readonly string[] }, _call: CallEvents, attribution: CallAttribution) => {
      const which = outcomes[requests.length] ?? 'ok'; requests.push(request.texts.length);
      if (which !== 'ok') { attribution.failure = which; return request.texts.map(() => null); }
      attribution.binding = 'llamacpp-cuda/q8_0'; attribution.attribution = QWEN3_8B_ATTRIBUTION;
      return request.texts.map(() => vector);
    },
  } as unknown as BrokerClient;
  const pair = createBrokerProviders(client, seam, hooks);
  pair.foreground.registerGpuRecoveryEpisode?.(); // Make false recovery observable.
  health.length = 0;
  return { pair, health, requests, seam };
}

describe('CP108 S8 provider/wrapper refusal seam, ISC 13856', () => {
  test('scalar and batch wrappers preserve the explicit class without clearing existing health', async () => {
    const one = rig(['input_refused']);
    expect(await embedDocumentAttributed(one.pair.foreground, 'long')).toMatchObject({
      vector: null, binding: null, attribution: null, failureClass: 'input_too_long',
    });
    expect(one.health).toEqual([]);
    const batch = rig(['input_refused']);
    expect(await embedDocumentBatchAttributed(batch.pair.background, ['long', 'short'])).toEqual({
      vectors: [null, null], bindings: [null, null], attributions: [null, null], failureClass: 'input_too_long',
    });
    expect(batch.health).toEqual([]);
  });

  for (const count of [129, 130]) {
    test(`refusal after an earlier successful partition discards the whole ${count}-item call`, async () => {
      const r = rig(['ok', 'input_refused']);
      const result = await embedDocumentBatchAttributed(r.pair.background, Array(count).fill('text'));
      expect(result.vectors).toHaveLength(count);
      expect(result.vectors.every(v => v === null)).toBe(true);
      expect(result.bindings.every(v => v === null)).toBe(true);
      expect(result.attributions?.every(v => v === null)).toBe(true);
      expect(result.failureClass).toBe('input_too_long');
      expect(r.requests).toEqual([128, count - 128]);
      expect(r.health).toEqual([]); // No false recovery from the discarded first partition.
    });
  }

  test('confusable success really restores health through the same mirror and partition path', async () => {
    const r = rig(['ok', 'ok']);
    const result = await embedDocumentBatchAttributed(r.pair.background, Array(130).fill('text'));
    expect(result.vectors.every(v => v?.length === 1024)).toBe(true);
    expect(result.failureClass).toBeUndefined();
    expect(r.health).toEqual(['restored']);
  });

  test('a query input refusal stays call-local without changing realm health', async () => {
    const r = rig(['input_refused']);
    const misses: string[] = [];
    const result = await queryVector(r.pair.foreground, 'long', 'sams_search', {
      availability: () => undefined, logMiss: (_kind, detail) => { misses.push(detail); },
    });
    expect(result.meaning_skipped).toEqual({ reason: 'query_embedding_missed', detail: 'input_too_long' });
    expect(result.semantic_unavailable).toBeUndefined();
    expect(misses).toEqual(['input_too_long']);
    expect(r.health).toEqual([]);
  });
});
