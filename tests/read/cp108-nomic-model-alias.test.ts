import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { bindingMatchesSpace, labelFor, QWEN3_8B_ATTRIBUTION, QWEN3_8B_SPACE,
  spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { queryVector } from '../../src/embedding/query.js';
import type { EmbeddingProvider } from '../../src/types.js';

const manifests = { modelArtifactManifest: 'cp106-model-a', tokenizerArtifactManifest: 'cp106-tokenizer-a' };
const digest = createHash('sha256').update(JSON.stringify([
  manifests.modelArtifactManifest, manifests.tokenizerArtifactManifest, 768, 'tp1',
])).digest('hex').slice(0, 16);

describe('CP108 preserves the incumbent ONNX model naming contract', () => {
  for (const binding of ['webgpu/fp16', 'cpu/q8'] as const) {
    const precision = binding === 'cpu/q8' ? 'q8' : 'fp16';
    for (const modelId of ['nomic-ai/nomic-embed-text-v1.5', 'nomic-embed-text-v1.5', 'fixture']) {
      test(`${binding}: legacy ID ${modelId} retains its label and supplied metadata`, () => {
        const label = `${modelId.split('/').at(-1)}/${precision}/tp1`;
        const space = spaceFromAttribution({ ...manifests, binding }, 768, modelId);
        expect(space).toMatchObject({ kind: 'produced', modelId, label, spaceId: `${label}@${digest}`,
          dimensions: 768, textPreparation: 'tp1' });
        expect(labelFor(binding, modelId)).toBe(label);
        expect(bindingMatchesSpace(binding, space!)).toBe(true);
        expect(bindingMatchesSpace(binding, { modelId, label: `wrong/${precision}/tp1` })).toBe(false);
      });
    }
    test(`${binding}: a short-ID attributed provider still supplies a usable query`, async () => {
      const vector = new Float32Array(768); vector[0] = 1;
      const provider: EmbeddingProvider = {
        modelId: 'nomic-embed-text-v1.5', dimensions: 768,
        embeddingMode: binding === 'cpu/q8' ? 'cpu_only' : 'gpu',
        embedQuery: async () => vector, embedDocument: async () => vector,
        embedDocumentBatch: async texts => texts.map(() => vector),
        embedQueryAttributed: async () => ({ vector, binding, attribution: { ...manifests, binding } }),
      };
      const result = await queryVector(provider, 'alias compatibility', 'sams_search');
      expect(result.vector).toBe(vector);
      expect(result.space?.spaceId).toBe(spaceFromAttribution({ ...manifests, binding })!.spaceId);
      expect(result).not.toHaveProperty('meaning_skipped');
    });
  }

  test('the engine binding still refuses a confusable short or foreign model ID', () => {
    expect(spaceFromAttribution(QWEN3_8B_ATTRIBUTION, 1024, QWEN3_8B_SPACE.modelId)).toEqual(QWEN3_8B_SPACE);
    for (const modelId of ['Qwen3-Embedding-8B', 'Qwen3-Embedding-8B-GGUF', 'other/Qwen3-Embedding-8B-GGUF']) {
      expect(spaceFromAttribution(QWEN3_8B_ATTRIBUTION, 1024, modelId)).toBeNull();
      expect(bindingMatchesSpace('llamacpp-cuda/q8_0', { label: QWEN3_8B_SPACE.label, modelId })).toBe(false);
    }
    expect(spaceFromAttribution(QWEN3_8B_ATTRIBUTION, 768)).toBeNull();
    expect(spaceFromAttribution({ ...QWEN3_8B_ATTRIBUTION, modelArtifactManifest: 'wrong' })).toBeNull();
  });
});
