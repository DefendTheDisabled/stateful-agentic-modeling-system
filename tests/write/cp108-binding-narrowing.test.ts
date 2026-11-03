import { describe, expect, test } from 'bun:test';
import type { EmbeddingProvider } from '../../src/types.js';
import { AvailabilitySeam } from '../../src/embedding/broker/availability.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { embedDocumentAttributed, embedDocumentBatchAttributed, embeddingAttributionDiagnostics,
  LocalUnavailableEmbeddingProvider, UnavailableEmbeddingProvider } from '../../src/write/embedding.js';

const vector = new Float32Array([1, 0]);
function provider(binding: string | null): EmbeddingProvider {
  return { modelId: 'fixture', dimensions: 2, embedDocument: async () => vector, embedQuery: async () => vector,
    embedDocumentAttributed: async () => ({ vector, binding, attribution: binding === QWEN3_8B_ATTRIBUTION.binding ? QWEN3_8B_ATTRIBUTION : null }),
    embedDocumentBatchAttributed: async texts => ({ vectors: texts.map(() => vector), bindings: texts.map(() => binding) }) };
}
describe('CP-108 loud unknown binding and no false unavailable identity', () => {
  test('admitted llama attribution survives; absent attribution remains backward-compatible', async () => {
    expect(await embedDocumentAttributed(provider('llamacpp-cuda/q8_0'), 'one'))
      .toEqual({ vector, binding: 'llamacpp-cuda/q8_0', attribution: QWEN3_8B_ATTRIBUTION });
    expect(await embedDocumentAttributed(provider(null), 'one')).toEqual({ vector, binding: null, attribution: null });
  });
  test('unknown non-null scalar/batch bindings discard vectors and count once per vector, not twice', async () => {
    const before = embeddingAttributionDiagnostics().unknownBindingVectors;
    expect(await embedDocumentAttributed(provider('not-admitted'), 'one')).toEqual({ vector: null, binding: null, attribution: null });
    expect(await embedDocumentBatchAttributed(provider('not-admitted'), ['two', 'three']))
      .toEqual({ vectors: [null, null], bindings: [null, null], attributions: [null, null] });
    expect(embeddingAttributionDiagnostics().unknownBindingVectors - before).toBe(3);
  });
  test('unavailable providers advertise no served model or vector width', async () => {
    for (const unavailable of [new LocalUnavailableEmbeddingProvider(), new UnavailableEmbeddingProvider(new AvailabilitySeam())]) {
      expect(unavailable.modelId).toBe('unavailable'); expect(unavailable.dimensions).toBe(0);
      expect(await unavailable.embedDocument('text')).toBeNull();
      expect(await unavailable.embedDocumentBatch(['one', 'two'])).toEqual([null, null]);
    }
  });
});
