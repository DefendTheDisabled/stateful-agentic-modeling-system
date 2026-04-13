/**
 * Tests — Embedding Provider (§4.5)
 */

import { describe, test, expect } from 'bun:test';
import { MockEmbeddingProvider, NomicEmbeddingProvider, createEmbeddingProvider, embedDocumentBatch } from '../../src/write/embedding.js';
import { EMBEDDING_DIMENSIONS } from '../../src/constants.js';
import type { EmbeddingProvider } from '../../src/types.js';

describe('MockEmbeddingProvider', () => {
  test('embedDocument returns a Float32Array of correct dimensions', async () => {
    const provider = new MockEmbeddingProvider();
    const result = await provider.embedDocument('test content');
    expect(result).not.toBeNull();
    expect(result).toBeInstanceOf(Float32Array);
    expect(result!.length).toBe(EMBEDDING_DIMENSIONS);
  });

  test('embedQuery returns a Float32Array of correct dimensions', async () => {
    const provider = new MockEmbeddingProvider();
    const result = await provider.embedQuery('test query');
    expect(result).not.toBeNull();
    expect(result).toBeInstanceOf(Float32Array);
    expect(result!.length).toBe(EMBEDDING_DIMENSIONS);
  });

  test('embedDocument is deterministic for same input', async () => {
    const provider = new MockEmbeddingProvider();
    const r1 = await provider.embedDocument('same content');
    const r2 = await provider.embedDocument('same content');
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    for (let i = 0; i < r1!.length; i++) {
      expect(r1![i]).toBe(r2![i]);
    }
  });

  test('different inputs produce different embeddings', async () => {
    const provider = new MockEmbeddingProvider();
    const r1 = await provider.embedDocument('first content');
    const r2 = await provider.embedDocument('second content');
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    let equal = true;
    for (let i = 0; i < r1!.length; i++) {
      if (r1![i] !== r2![i]) { equal = false; break; }
    }
    expect(equal).toBe(false);
  });

  test('tracks embedDocument calls', async () => {
    const provider = new MockEmbeddingProvider();
    expect(provider.embedDocumentCalls).toHaveLength(0);
    await provider.embedDocument('text one');
    await provider.embedDocument('text two');
    expect(provider.embedDocumentCalls).toHaveLength(2);
    expect(provider.embedDocumentCalls[0]).toBe('text one');
    expect(provider.embedDocumentCalls[1]).toBe('text two');
  });

  test('tracks embedQuery calls', async () => {
    const provider = new MockEmbeddingProvider();
    await provider.embedQuery('query one');
    expect(provider.embedQueryCalls).toHaveLength(1);
    expect(provider.embedQueryCalls[0]).toBe('query one');
  });

  test('shouldReturnNull flag causes null returns', async () => {
    const provider = new MockEmbeddingProvider();
    provider.shouldReturnNull = true;
    const docResult = await provider.embedDocument('text');
    const queryResult = await provider.embedQuery('text');
    expect(docResult).toBeNull();
    expect(queryResult).toBeNull();
  });

  test('registered embeddings override generated ones', async () => {
    const provider = new MockEmbeddingProvider();
    const custom = new Float32Array(EMBEDDING_DIMENSIONS).fill(0.5);
    provider.registerDocumentEmbedding('special text', custom);

    const result = await provider.embedDocument('special text');
    expect(result).toBe(custom);

    // Different text still gets generated
    const other = await provider.embedDocument('other text');
    expect(other).not.toBe(custom);
  });

  test('dimensions property returns 768', () => {
    const provider = new MockEmbeddingProvider();
    expect(provider.dimensions).toBe(768);
  });

  test('modelId returns mock identifier', () => {
    const provider = new MockEmbeddingProvider();
    expect(provider.modelId).toBe('mock-embed-test');
  });
});

describe('NomicEmbeddingProvider', () => {
  test('has correct dimensions and modelId', () => {
    const provider = new NomicEmbeddingProvider();
    expect(provider.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(provider.modelId).toBe('nomic-ai/nomic-embed-text-v1.5');
  });

  // Note: actual embedding tests require the model to be downloaded.
  // Circuit breaker test uses a non-existent model to force failure.
  test('returns null when model unavailable (circuit breaker)', async () => {
    // Use a non-existent model to guarantee pipeline failure,
    // regardless of whether the real model is cached on disk.
    const provider = new NomicEmbeddingProvider();
    // Override modelId to force pipeline failure
    (provider as any).modelId = 'nonexistent/model-does-not-exist';
    (provider as any).pipeline = null;
    (provider as any).pipelinePromise = null;
    // After 3 consecutive failures, circuit breaker opens
    const r1 = await provider.embedDocument('test1');
    const r2 = await provider.embedDocument('test2');
    const r3 = await provider.embedDocument('test3');
    // Circuit breaker should now be open — this one returns immediately
    const r4 = await provider.embedDocument('test4');
    // All should be null since model not available
    // (r4 should be null from circuit breaker without even trying)
    expect([r1, r2, r3, r4].every(r => r === null)).toBe(true);
  }, 30000); // 30s timeout — first 3 calls may each take time trying to load model

  // Test that a working model produces valid embeddings (requires downloaded model)
  test('produces embeddings when model is available', async () => {
    const provider = new NomicEmbeddingProvider('cpu');
    const result = await provider.embedDocument('test embedding text');
    // On machines with AVX2+ and model cached, this should produce a vector.
    // On machines without (Sandy Bridge), this returns null — skip assertion.
    if (result !== null) {
      expect(result).toBeInstanceOf(Float32Array);
      expect(result.length).toBe(EMBEDDING_DIMENSIONS);
      // Verify L2 normalized (magnitude ≈ 1.0)
      let norm = 0;
      for (let i = 0; i < result.length; i++) norm += result[i] * result[i];
      expect(Math.abs(Math.sqrt(norm) - 1.0)).toBeLessThan(0.01);
    }
  }, 60000);

  test('splits long WebGPU batches into safe sub-batches', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const calls: string[][] = [];

    const pipe = async (inputs: string[]) => {
      calls.push([...inputs]);
      return {
        dims: [inputs.length, EMBEDDING_DIMENSIONS],
        data: new Float32Array(inputs.length * EMBEDDING_DIMENSIONS).fill(1),
      };
    };

    (provider as any)._activeDevice = 'webgpu';
    (provider as any).getPipeline = async () => pipe;

    const texts = Array.from({ length: 32 }, (_, i) => `${i}-` + 'x'.repeat(2048));
    const results = await provider.embedDocumentBatch(texts);

    expect(results).toHaveLength(32);
    expect(results.every(r => r instanceof Float32Array)).toBe(true);
    expect(calls.map(batch => batch.length)).toEqual([8, 8, 8, 8]);
  });

  test('keeps short WebGPU batches intact for throughput', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const calls: string[][] = [];

    const pipe = async (inputs: string[]) => {
      calls.push([...inputs]);
      return {
        dims: [inputs.length, EMBEDDING_DIMENSIONS],
        data: new Float32Array(inputs.length * EMBEDDING_DIMENSIONS).fill(1),
      };
    };

    (provider as any)._activeDevice = 'webgpu';
    (provider as any).getPipeline = async () => pipe;

    const texts = Array.from({ length: 32 }, (_, i) => `${i}-` + 'x'.repeat(400));
    const results = await provider.embedDocumentBatch(texts);

    expect(results).toHaveLength(32);
    expect(results.every(r => r instanceof Float32Array)).toBe(true);
    expect(calls.map(batch => batch.length)).toEqual([32]);
  });

  test('falls back to smaller WebGPU batches on overflow error', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const calls: string[][] = [];

    const pipe = async (inputs: string[]) => {
      calls.push([...inputs]);
      if (inputs.length > 8) {
        throw new Error('WebGPU validation failed. Buffer size (2820134400) exceeds the max buffer size limit (2147483648).');
      }
      return {
        dims: [inputs.length, EMBEDDING_DIMENSIONS],
        data: new Float32Array(inputs.length * EMBEDDING_DIMENSIONS).fill(1),
      };
    };

    (provider as any)._activeDevice = 'webgpu';
    (provider as any).getPipeline = async () => pipe;

    const texts = Array.from({ length: 16 }, (_, i) => `${i}-` + 'x'.repeat(1000));
    const results = await provider.embedDocumentBatch(texts);

    expect(results).toHaveLength(16);
    expect(results.every(r => r instanceof Float32Array)).toBe(true);
    expect(calls.map(batch => batch.length)).toEqual([16, 8, 8]);
  });

  test('does not reduce long batches on non-WebGPU devices', async () => {
    const provider = new NomicEmbeddingProvider('dml');
    const calls: string[][] = [];

    const pipe = async (inputs: string[]) => {
      calls.push([...inputs]);
      return {
        dims: [inputs.length, EMBEDDING_DIMENSIONS],
        data: new Float32Array(inputs.length * EMBEDDING_DIMENSIONS).fill(1),
      };
    };

    (provider as any)._activeDevice = 'dml';
    (provider as any).getPipeline = async () => pipe;

    const texts = Array.from({ length: 32 }, (_, i) => `${i}-` + 'x'.repeat(2048));
    const results = await provider.embedDocumentBatch(texts);

    expect(results).toHaveLength(32);
    expect(results.every(r => r instanceof Float32Array)).toBe(true);
    expect(calls.map(batch => batch.length)).toEqual([32]);
  });
});

describe('createEmbeddingProvider', () => {
  test('returns an EmbeddingProvider', () => {
    const provider = createEmbeddingProvider();
    expect(provider).toBeDefined();
    expect(provider.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(typeof provider.embedDocument).toBe('function');
    expect(typeof provider.embedQuery).toBe('function');
  });
});

// ─── CP-025: Batch Embedding Tests ──────────────────────────

describe('MockEmbeddingProvider.embedDocumentBatch (CP-025)', () => {
  test('returns array of same length as input', async () => {
    const mock = new MockEmbeddingProvider();
    const results = await mock.embedDocumentBatch!(['text1', 'text2', 'text3']);
    expect(results).toHaveLength(3);
    results.forEach(r => expect(r).toBeInstanceOf(Float32Array));
  });

  test('returns null array when shouldReturnNull is true', async () => {
    const mock = new MockEmbeddingProvider();
    mock.shouldReturnNull = true;
    const results = await mock.embedDocumentBatch!(['text1', 'text2']);
    expect(results).toEqual([null, null]);
  });

  test('tracks batch calls separately from individual calls', async () => {
    const mock = new MockEmbeddingProvider();
    await mock.embedDocumentBatch!(['a', 'b']);
    await mock.embedDocument('c');
    expect(mock.embedDocumentBatchCalls).toHaveLength(1);
    expect(mock.embedDocumentBatchCalls[0]).toEqual(['a', 'b']);
    expect(mock.embedDocumentCalls).toEqual(['c']);
  });

  test('empty input returns empty array', async () => {
    const mock = new MockEmbeddingProvider();
    const results = await mock.embedDocumentBatch!([]);
    expect(results).toEqual([]);
  });

  test('single-item batch returns correct result', async () => {
    const mock = new MockEmbeddingProvider();
    const results = await mock.embedDocumentBatch!(['single']);
    expect(results).toHaveLength(1);
    expect(results[0]).toBeInstanceOf(Float32Array);
  });

  test('returns deterministic vectors matching embedDocument', async () => {
    const mock = new MockEmbeddingProvider();
    const batchResults = await mock.embedDocumentBatch!(['hello', 'world']);
    const singleResult1 = await mock.embedDocument('hello');
    const singleResult2 = await mock.embedDocument('world');

    // Batch results should match individual embedDocument results
    expect(batchResults[0]!.length).toBe(singleResult1!.length);
    expect(batchResults[1]!.length).toBe(singleResult2!.length);
    for (let i = 0; i < batchResults[0]!.length; i++) {
      expect(batchResults[0]![i]).toBe(singleResult1![i]);
      expect(batchResults[1]![i]).toBe(singleResult2![i]);
    }
  });
});

describe('embedDocumentBatch helper (CP-025)', () => {
  test('uses batch method when available', async () => {
    const mock = new MockEmbeddingProvider();
    const results = await embedDocumentBatch(mock, ['a', 'b', 'c']);
    expect(mock.embedDocumentBatchCalls).toHaveLength(1);
    expect(mock.embedDocumentCalls).toHaveLength(0);
    expect(results).toHaveLength(3);
  });

  test('falls back to sequential when batch not available', async () => {
    const calls: string[] = [];
    const provider: EmbeddingProvider = {
      dimensions: 768,
      modelId: 'test',
      embedDocument: async (text: string) => {
        calls.push(text);
        // Generate a simple deterministic vector
        const vec = new Float32Array(768);
        for (let i = 0; i < 768; i++) vec[i] = text.charCodeAt(0) / 255;
        return vec;
      },
      embedQuery: async () => new Float32Array(768),
      // No embedDocumentBatch method
    };
    const results = await embedDocumentBatch(provider, ['a', 'b']);
    expect(results).toHaveLength(2);
    expect(calls).toEqual(['a', 'b']);
    results.forEach(r => expect(r).toBeInstanceOf(Float32Array));
  });

  test('returns empty array for empty input', async () => {
    const mock = new MockEmbeddingProvider();
    const results = await embedDocumentBatch(mock, []);
    expect(results).toEqual([]);
  });
});
