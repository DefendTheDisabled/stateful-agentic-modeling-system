/**
 * Tests — Embedding Provider (§4.5)
 */

import { describe, test, expect, beforeEach } from 'bun:test';
import {
  MockEmbeddingProvider,
  createEmbeddingProvider,
  embedDocumentBatch,
  InProcessEmbeddingProvider,
  UnavailableEmbeddingProvider,
} from '../../src/write/embedding.js';
import { NomicEmbeddingProvider } from '../../src/write/embedding-core.js';
import { platformDefaultEmbeddingMode } from '../../src/embedding/mode.js';
import { EMBEDDING_DIMENSIONS } from '../../src/constants.js';
import type { EmbeddingProvider, EmbeddingUnavailableReason } from '../../src/types.js';
import { getEmbeddingRealmGuard } from '../../src/write/embedding-process-guard.js';
import { getEmbeddingAvailability } from '../../src/core/embedding-health.js';
import { samsDebug } from '../../src/core/debug.js';
import { MODEL_CACHE_AVAILABLE, stageModelCache } from '../fixtures/embedding-broker/worker-fixture.js';

interface CapturedDiagnostic {
  event: string;
  payload: Record<string, unknown>;
}

/**
 * Captures `samsDebug` emissions by value (§12.6 / P-11 / P-21).
 *
 * A spy rather than log-file parsing, deliberately: §12.6 requires "exact
 * bounded values for every permitted field", and the log stringifies payloads
 * through `formatData`. Capturing the object preserves the real values and
 * lets the exact permitted field SET be pinned, so an added field fails.
 *
 * Assigning these methods is safe — `samsDebug` is an ordinary object whose
 * properties are writable. That is NOT true of a module namespace binding,
 * which reports `writable: true` and still throws on assignment.
 */
function captureSamsDebug(): { calls: CapturedDiagnostic[]; restore: () => void } {
  const calls: CapturedDiagnostic[] = [];
  const original = { warn: samsDebug.warn, info: samsDebug.info };
  const record = (event: string, payload?: Record<string, unknown>): void => {
    calls.push({ event, payload: payload ?? {} });
  };
  samsDebug.warn = (_component: string, event: string, payload?: Record<string, unknown>) => record(event, payload);
  samsDebug.info = (_component: string, event: string, payload?: Record<string, unknown>) => record(event, payload);
  return {
    calls,
    restore: () => { samsDebug.warn = original.warn; samsDebug.info = original.info; },
  };
}

/**
 * Enables debug for the duration of a test (R-04(5), P-11/P-21).
 *
 * §7.2 L1001 requires positive appearance of every permitted field UNDER ITS
 * ENABLING CONDITION. `maxTruncatedUtf16Units` is debug-gated, so asserting it
 * absent with debug OFF — which these tests previously did — establishes
 * nothing about the field the census permits.
 *
 * `samsDebug.configure({debug:true})` only ever sets the flag true, so there is
 * no supported path back. The flag lives on `globalThis.__samsDebugState`, and
 * saving/restoring it directly is what keeps the change scoped to one test.
 */
function enableDebugForTest(): { restore: () => void } {
  const state = (globalThis as unknown as {
    __samsDebugState?: { debugEnabled: boolean };
  }).__samsDebugState;
  const prior = state?.debugEnabled ?? false;
  if (state !== undefined) state.debugEnabled = true;
  return {
    restore: () => { if (state !== undefined) state.debugEnabled = prior; },
  };
}

/**
 * The availability condition as produced by the REAL health module (C-08),
 * projected to null-when-available. The guard holds no copy of the condition.
 *
 * `reason` is {@link EmbeddingUnavailableReason} **imported**, not the two
 * members inlined — see the same note in
 * `tests/write/embedding-process-guard.test.ts`. CP-063 B3 and Rev 51 D-7
 * widened the union; the inlined copy claimed an authority over the set
 * that belongs to `types.ts`, and both reason assertions below still pin their
 * exact member at the assertion site.
 */
function condition(): { reason: EmbeddingUnavailableReason } | null {
  const current = getEmbeddingAvailability();
  return current.available ? null : { reason: current.reason };
}

// CP-062: the realm guard is a realm singleton, so one test's owned or terminal
// realm would otherwise refuse admission in every later test. The child/test
// realm reset (C-01, G-10) clears the live watchdog handle, the availability
// condition, and all realm state between tests.
beforeEach(() => {
  getEmbeddingRealmGuard().resetForTests();
});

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

  // Circuit breaker (§6.5 step 3), offline. A local stub that rejects replaces pipeline acquisition, the only path to
  // `pipeline(...)`: no model is resolved, loaded or downloaded, and the real provider, realm guard and breaker
  // accounting run unchanged. Rejection, threshold, open duration and network silence are each asserted.
  test('returns null when model unavailable (circuit breaker)', async () => {
    // Import before substituting: Transformers captures fetch on first import and has its own env.fetch afterward.
    const { env: modelEnv } = await import('@huggingface/transformers');
    const realFetch = globalThis.fetch;
    const realModelFetch = modelEnv.fetch;
    const diagnostics = captureSamsDebug();
    let fetchAttempts = 0;
    const denyNetwork = (): never => {
      fetchAttempts++;
      throw new Error('network access is not allowed in this test');
    };
    const denyFetch = Object.assign(async () => denyNetwork(), { preconnect: denyNetwork });
    try {
      globalThis.fetch = denyFetch;
      modelEnv.fetch = denyFetch;
      // Calibrate both routes with a data URL (no network even if the tripwire is disconnected).
      const probe = 'data:,network-tripwire-control';
      await expect(globalThis.fetch(probe)).rejects.toThrow('network access is not allowed in this test');
      await expect(modelEnv.fetch(probe)).rejects.toThrow('network access is not allowed in this test');
      expect(fetchAttempts).toBe(2);
      fetchAttempts = 0;

      const provider = new NomicEmbeddingProvider();
      const internals = provider as any;
      let acquisitions = 0;
      internals.acquirePipeline = async () => {
        acquisitions++;
        throw new Error('local stub: pipeline acquisition rejected');
      };

      // Rejection and threshold: two failures leave the breaker closed; the third opens it for the 60 s cooldown.
      const r1 = await provider.embedDocument('test1');
      const r2 = await provider.embedDocument('test2');
      expect([acquisitions, internals.consecutiveFailures, internals.disabledUntil]).toEqual([2, 2, 0]);
      const beforeThird = Date.now();
      const r3 = await provider.embedDocument('test3');
      const afterThird = Date.now();
      expect([acquisitions, internals.consecutiveFailures]).toEqual([3, 3]);
      // Open duration: exactly the cooldown, counted from the failure that reached the threshold.
      expect(internals.disabledUntil).toBeGreaterThanOrEqual(beforeThird + 60_000);
      expect(internals.disabledUntil).toBeLessThanOrEqual(afterThird + 60_000);

      // Open: no acquisition is attempted for any call inside the cooldown, whichever method asks.
      const r4 = await provider.embedDocument('test4');
      const r5 = await provider.embedQuery('test5');
      expect(acquisitions).toBe(3);
      expect([r1, r2, r3, r4, r5].every(r => r === null)).toBe(true);
      const scalar = diagnostics.calls.filter(call => call.event.startsWith('embedding_scalar_'));
      expect(scalar.map(call => call.event)).toEqual([
        'embedding_scalar_synchronous_error', 'embedding_scalar_synchronous_error', 'embedding_scalar_synchronous_error',
        'embedding_scalar_breaker_open', 'embedding_scalar_breaker_open']);
      expect(scalar.map(call => call.payload.consecutiveFailures)).toEqual([1, 2, 3, 3, 3]);

      // Open duration, the other end: once the cooldown has elapsed (moved into the past, not waited for) one retry
      // is admitted and the failure count restarts, so the breaker is not permanently open.
      internals.disabledUntil = Date.now() - 1;
      const r6 = await provider.embedDocument('test6');
      expect(r6).toBeNull();
      expect([acquisitions, internals.consecutiveFailures, internals.disabledUntil]).toEqual([4, 1, 0]);
    } finally {
      globalThis.fetch = realFetch;
      modelEnv.fetch = realModelFetch;
      diagnostics.restore();
    }
    expect(fetchAttempts).toBe(0);
  }, 30000); // 30s: the first call loads the transformers and onnxruntime modules (no model, no network)

  // Test that a working model produces valid embeddings. It runs only with the marked public model copy
  // (SAMS_TEST_PUBLIC_MODELS_ROOT), staged into this run's cache: the in-process provider would otherwise download
  // the model from the network into the run's shared cache, where later files then find it (release item C).
  // Opting in names a machine that is meant to embed with that copy, so a null result is a failure here, not a skip.
  test.skipIf(!MODEL_CACHE_AVAILABLE)('produces embeddings when model is available', async () => {
    stageModelCache();
    const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
    const result = await provider.embedDocument('test embedding text');
    expect(result).not.toBeNull();
    expect(result).toBeInstanceOf(Float32Array);
    const vector = result as Float32Array;
    expect(vector.length).toBe(EMBEDDING_DIMENSIONS);
    expect(vector.every(Number.isFinite)).toBe(true);
    // Verify L2 normalized (magnitude ≈ 1.0)
    let norm = 0;
    for (let i = 0; i < vector.length; i++) norm += vector[i] * vector[i];
    expect(Math.abs(Math.sqrt(norm) - 1.0)).toBeLessThan(0.01);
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
    (provider as any).getPipelineForOwner = async () => pipe;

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
    (provider as any).getPipelineForOwner = async () => pipe;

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
    (provider as any).getPipelineForOwner = async () => pipe;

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
    (provider as any).getPipelineForOwner = async () => pipe;

    const texts = Array.from({ length: 32 }, (_, i) => `${i}-` + 'x'.repeat(2048));
    const results = await provider.embedDocumentBatch(texts);

    expect(results).toHaveLength(32);
    expect(results.every(r => r instanceof Float32Array)).toBe(true);
    expect(calls.map(batch => batch.length)).toEqual([32]);
  });
});

describe('createEmbeddingProvider (CP-063 Rev 48 — one pair, and only config selects the model)', () => {
  test('disabled returns the IN-PROCESS pair — §14.2 rollback', () => {
    const pair = createEmbeddingProvider({
      embedding_device: 'cpu',
      // The computer's mode, as config resolution always supplies it (embedding/mode.ts).
      embedding_mode: platformDefaultEmbeddingMode(),
      embedding_broker_enabled: false,
      embedding_broker_execution_provider: 'cpu',
      // Present because the selection type requires it, not because these arms read it: the
      // idle window reaches the supervisor a broker composition elects, and the disabled path
      // composes none. Its own arms live in the argv and config suites.
      embedding_broker_idle_shutdown_ms: 300_000,
    });

    expect(pair.foreground).toBeInstanceOf(InProcessEmbeddingProvider);
    // ONE instance serving both classes. The in-process model has no service class to
    // distinguish, and two instances would mean two resident models, two circuit breakers and
    // two pipelines — a different object graph than SAMS had before CP-063, which is exactly
    // what a rollback must not be.
    expect(pair.foreground).toBe(pair.background);

    expect(pair.foreground.dimensions).toBe(EMBEDDING_DIMENSIONS);
    expect(typeof pair.foreground.embedDocument).toBe('function');
    expect(typeof pair.foreground.embedQuery).toBe('function');
  });

  test('ENABLED never yields the local model, whether it composes or degrades (DD-09)', () => {
    // **The invariant is stated in the form that holds in BOTH environments, and an earlier
    // draft of this arm did not.** It asserted `toBeInstanceOf(UnavailableEmbeddingProvider)`,
    // which is true only when composition refuses. That is what happens in a fresh isolated
    // cache (measured), but earlier tests in THIS file stage a real model closure, so here
    // composition can genuinely succeed and return a broker façade — and the assertion failed
    // for a reason that had nothing to do with the property it names.
    //
    // What DD-09 actually claims is a NEGATIVE: `embedding_broker_enabled: true` must never
    // reach the in-process model. Composed or degraded, that holds. The positive identification
    // of the degraded provider is pinned where the refusal is deterministic —
    // `tests/integration/embedding-broker-production.test.ts`.
    const pair = createEmbeddingProvider({
      embedding_device: 'cpu',
      // The computer's mode, as config resolution always supplies it (embedding/mode.ts).
      embedding_mode: platformDefaultEmbeddingMode(),
      embedding_broker_enabled: true,
      embedding_broker_execution_provider: 'cpu',
      embedding_broker_idle_shutdown_ms: 300_000,
    });

    // Behaviour alone could not make this assertion: `InProcessEmbeddingProvider` also answers
    // null when its model fails to load, so "returns null" is satisfied by both and would not
    // tell them apart. The type is what distinguishes "no model in this process" from
    // "fell back to the model".
    expect(pair.foreground).not.toBeInstanceOf(InProcessEmbeddingProvider);
    expect(pair.background).not.toBeInstanceOf(InProcessEmbeddingProvider);
  });

  test('the two configs reach DIFFERENT providers — the flag is genuinely read', () => {
    // Without this pair, the arms above could both be satisfied by a factory that returned one
    // thing regardless of its input.
    const disabled = createEmbeddingProvider({
      embedding_device: 'cpu',
      // The computer's mode, as config resolution always supplies it (embedding/mode.ts).
      embedding_mode: platformDefaultEmbeddingMode(),
      embedding_broker_enabled: false,
      embedding_broker_execution_provider: 'cpu',
      // Present because the selection type requires it, not because these arms read it: the
      // idle window reaches the supervisor a broker composition elects, and the disabled path
      // composes none. Its own arms live in the argv and config suites.
      embedding_broker_idle_shutdown_ms: 300_000,
    });
    const enabled = createEmbeddingProvider({
      embedding_device: 'cpu',
      // The computer's mode, as config resolution always supplies it (embedding/mode.ts).
      embedding_mode: platformDefaultEmbeddingMode(),
      embedding_broker_enabled: true,
      embedding_broker_execution_provider: 'cpu',
      embedding_broker_idle_shutdown_ms: 300_000,
    });

    expect(disabled.foreground).toBeInstanceOf(InProcessEmbeddingProvider);
    expect(enabled.foreground).not.toBeInstanceOf(InProcessEmbeddingProvider);
    // The two branches are genuinely different objects, so neither is a shared default.
    expect(disabled.foreground).not.toBe(enabled.foreground);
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

// ─── CP-062 §12.2 — observable boundary and late settlement ──

interface PipeCall {
  input: unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/** A pipeline whose every invocation is settled explicitly by the test. */
function controlledPipe(): { fn: (input: unknown, options?: unknown) => Promise<unknown>; calls: PipeCall[] } {
  const calls: PipeCall[] = [];
  const fn = (input: unknown): Promise<unknown> =>
    new Promise<unknown>((resolve, reject) => { calls.push({ input, resolve, reject }); });
  return { fn, calls };
}

const scalarTensor = (): unknown => ({ data: new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1) });
const batchTensor = (count: number): unknown => ({
  dims: [count, EMBEDDING_DIMENSIONS],
  data: new Float32Array(count * EMBEDDING_DIMENSIONS).fill(0.1),
});

function attachPipe(
  provider: NomicEmbeddingProvider,
  pipe: (input: unknown, options?: unknown) => Promise<unknown>,
  device = 'webgpu',
): void {
  (provider as any)._activeDevice = device;
  (provider as any).getPipelineForOwner = async () => pipe;
}

const failureCount = (provider: NomicEmbeddingProvider): number => (provider as any).consecutiveFailures;
const disabledUntilOf = (provider: NomicEmbeddingProvider): number => (provider as any).disabledUntil;
const ownedToken = (): number | null => getEmbeddingRealmGuard().describeWatchdogSlot()?.token ?? null;
const settleMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 5));
};

/**
 * Strip comments so a source-scanning assertion tests USE, not MENTION. The
 * guard's doc comments deliberately name the constructs it does NOT use — a
 * `Worker` it does not coordinate, a `FinalizationRegistry` it does not create —
 * so a predicate over raw text reports the exact opposite of the truth.
 * Defined locally rather than imported, because importing the guard suite would
 * register its tests into this run.
 */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('CP-062 §12.2 — observable-boundary and late-settlement behaviour', () => {
  test('L-01 timer wins after pipe invocation: one timeout failure, token retained', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);

    const result = await provider.embedQuery('hello');

    expect(result).toBeNull();
    // Exactly one existing timeout failure is recorded.
    expect(failureCount(provider)).toBe(1);
    expect(pipe.calls).toHaveLength(1);
    // The timer did NOT cancel pipe(...) and did NOT release ownership.
    const token = ownedToken();
    expect(token).not.toBeNull();
    expect(guard.owns(token!)).toBe(true);
  });

  test('L-02 late success after the timer is discarded and never calls recordSuccess', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);

    await provider.embedQuery('hello');
    const before = { failures: failureCount(provider), disabled: disabledUntilOf(provider) };

    pipe.calls[0]!.resolve(scalarTensor());
    await settleMicrotasks();

    // The already-recorded timeout failure is neither removed nor reset.
    expect(failureCount(provider)).toBe(before.failures);
    expect(disabledUntilOf(provider)).toBe(before.disabled);
    // Token returns to idle because the realm is non-terminal.
    expect(guard.getState()).toBe('idle');
    expect(condition()).toBeNull();
  });

  test('L-03 late generic rejection is absorbed with no second failure and no unhandled rejection', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);
    const unhandled: unknown[] = [];
    const listener = (event: PromiseRejectionEvent): void => { unhandled.push(event.reason); };
    globalThis.addEventListener?.('unhandledrejection', listener as EventListener);

    try {
      await provider.embedQuery('hello');
      expect(failureCount(provider)).toBe(1);

      pipe.calls[0]!.reject(new Error('generic late failure'));
      await settleMicrotasks();

      expect(failureCount(provider)).toBe(1); // failureAccounted prevents a second count
      expect(guard.isTerminal()).toBe(false);
      expect(guard.getState()).toBe('idle');
      expect(unhandled).toHaveLength(0);
    } finally {
      globalThis.removeEventListener?.('unhandledrejection', listener as EventListener);
    }
  });

  test('L-04 late exact WebGPU loss is terminal regardless of the prior timeout count', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);

    await provider.embedQuery('hello');
    expect(failureCount(provider)).toBe(1);

    pipe.calls[0]!.reject(new Error('ORT session run failed: [Device] is lost'));
    await settleMicrotasks();

    expect(guard.isTerminal()).toBe(true);
    expect(guard.getTerminalReason()).toBe('webgpu_device_lost');
    // No ADDITIONAL generic count beyond the timeout already recorded.
    expect(failureCount(provider)).toBe(1);
    // The current operation's direct pipeline reference is promoted and fenced,
    // and SAMS called zero dispose/release to get there.
    expect(guard.getTerminalRetainedCount()).toBeGreaterThanOrEqual(1);
    expect(condition()!.reason).toBe('terminal_device_loss');

    // Every future provider call returns null without new construction/inference.
    const callsBefore = pipe.calls.length;
    expect(await provider.embedQuery('again')).toBeNull();
    expect(await provider.embedDocument('again')).toBeNull();
    expect(await provider.embedDocumentBatch(['a', 'b'])).toEqual([null, null]);
    expect(pipe.calls).toHaveLength(callsBefore);
  });

  test('L-05 a never-settling operation keeps the realm busy with no count or native call', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);

    await provider.embedQuery('first');
    const token = ownedToken()!;
    const before = { failures: failureCount(provider), disabled: disabledUntilOf(provider) };

    const second = await provider.embedQuery('second');

    expect(second).toBeNull();
    expect(guard.owns(token)).toBe(true);
    // No additional breaker count and no additional native invocation.
    expect(failureCount(provider)).toBe(before.failures);
    expect(disabledUntilOf(provider)).toBe(before.disabled);
    expect(pipe.calls).toHaveLength(1);
    // Only settlement could release the token; recovery is process replacement.
    expect(guard.getState()).toBe('owned');
  });

  test('L-06 no timer/terminal/condition guarantee is claimed for a blocked event loop', async () => {
    const source = await Bun.file(
      new URL('../../src/write/embedding-process-guard.ts', import.meta.url),
    ).text();
    // Calibrate the instrument: a real use and a comment naming the same
    // construct must produce OPPOSITE results.
    expect(codeOnly('const w = new Worker(url);')).toContain('Worker');
    expect(codeOnly('// does not coordinate another Bun Worker')).not.toContain('Worker');

    // The watchdog is an ordinary event-loop timer with no worker, thread, or
    // signal-based fallback, so a blocked loop simply cannot run it. §1.8 limit
    // 4 and §16.1 criterion 45 record that as a disclosed coverage boundary, and
    // no test in this suite asserts coverage there.
    expect(/Worker|worker_threads|Atomics\.wait|child_process/.test(codeOnly(source))).toBe(false);
  });

  test('L-07 initialization has no deadline: slow acquisition neither times out nor counts', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    let resolved = false;
    (provider as any).getPipelineForOwner = () => new Promise(() => { /* never settles */ });

    void provider.embedQuery('slow init').then(() => { resolved = true; });
    await new Promise(resolve => setTimeout(resolve, 400)); // 2× the query timeout

    // DD-04 preserved exactly: construction runs until it settles or the process
    // is replaced. CP-062 adds observability, never an initialization timeout.
    expect(resolved).toBe(false);
    expect(failureCount(provider)).toBe(0);
    expect(disabledUntilOf(provider)).toBe(0);
  });

  test('L-08 third timeout opens the breaker and never settles: >60s admits nothing', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const second = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    const otherPipe = controlledPipe();
    attachPipe(provider, pipe.fn);
    attachPipe(second, otherPipe.fn);

    // Two timeouts that DO settle, so each releases the realm token.
    await provider.embedQuery('one');
    pipe.calls[0]!.resolve(scalarTensor());
    await settleMicrotasks();
    await provider.embedQuery('two');
    pipe.calls[1]!.resolve(scalarTensor());
    await settleMicrotasks();
    expect(failureCount(provider)).toBe(2);

    // Third timeout opens the breaker, and its promise never settles.
    await provider.embedQuery('three');
    expect(failureCount(provider)).toBe(3);
    const openedUntil = disabledUntilOf(provider);
    expect(openedUntil).toBeGreaterThan(0);
    const token = ownedToken()!;

    // Represent elapsed cooldown by rewinding the deadline into the past — the
    // observable equivalent of advancing monotonic time beyond 60 seconds,
    // without a 60-second wall-clock wait.
    (provider as any).disabledUntil = Date.now() - 1;
    const rewound = disabledUntilOf(provider);
    const callsBefore = pipe.calls.length;
    const otherCallsBefore = otherPipe.calls.length;

    const laterSame = await provider.embedQuery('after cooldown');
    const laterOther = await second.embedQuery('other provider');

    // Both fail PURE admission as busy, before any breaker helper with side
    // effects. This is the non-vacuous discriminator: had either call reached
    // the mutating cooldown helper, elapsed cooldown would have reset
    // consecutiveFailures to 0.
    expect(laterSame).toBeNull();
    expect(laterOther).toBeNull();
    expect(failureCount(provider)).toBe(3);
    expect(disabledUntilOf(provider)).toBe(rewound);
    expect(failureCount(second)).toBe(0);
    expect(disabledUntilOf(second)).toBe(0);
    // No getPipeline/pipelinePromise join, payload wait, or native call.
    expect(pipe.calls).toHaveLength(callsBefore);
    expect(otherPipe.calls).toHaveLength(otherCallsBefore);
    // Only late settlement of the third promise could release the token.
    expect(guard.owns(token)).toBe(true);
  });

  test('R-03 a synchronous batch acquisition throw resolves all-null and never rejects', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    (provider as any)._activeDevice = 'webgpu';
    // Synchronous, not a rejected promise: with only try/finally this escaped
    // as a REJECTED public Promise, breaking the all-null contract.
    (provider as any).getPipelineForOwner = () => {
      throw new Error('sync batch acquisition failure');
    };

    // TWO items deliberately — a single-item batch short-circuits to
    // `embedDocument` at embedding.ts:861 and would exercise the scalar path.
    const results = await provider.embedDocumentBatch(['a', 'b']);

    expect(results).toEqual([null, null]);
    expect(failureCount(provider)).toBe(1);
    // The token released; the realm is not stranded.
    expect(guard.getState()).toBe('idle');
  });

  test('R-03 a synchronous exact device loss in batch becomes terminal, not generic', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    // A pipe that throws SYNCHRONOUSLY. Before the fix the batch catch recorded
    // a generic P-22 failure and never invoked the classifier, so the realm
    // stayed idle and nonterminal — the exact case CP-062 exists to contain,
    // arriving through the batch door instead of the scalar one.
    attachPipe(provider, (() => {
      throw new Error('ORT session run failed: [Device] is lost');
    }) as unknown as (input: unknown, options?: unknown) => Promise<unknown>);

    const results = await provider.embedDocumentBatch(['a', 'b']);

    expect(results).toEqual([null, null]);
    expect(guard.isTerminal()).toBe(true);
    expect(guard.getTerminalReason()).toBe('webgpu_device_lost');
    // Exact classified loss takes NO generic count (§6.7, §6.9).
    expect(failureCount(provider)).toBe(0);
    expect(condition()!.reason).toBe('terminal_device_loss');
  });

  test('R-03 invokeObservable converts a synchronous throw into a rejected promise', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const invoke = (fn: () => unknown): Promise<unknown> =>
      (provider as any).invokeObservable(fn);

    // Positive: a synchronous throw must become a REJECTION, not propagate.
    let rejected: unknown = null;
    await invoke(() => { throw new Error('sync failure'); }).catch((e: unknown) => { rejected = e; });
    expect(rejected).toBeInstanceOf(Error);
    expect((rejected as Error).message).toBe('sync failure');

    // Confusable negative: an ordinary value must pass through unchanged, so
    // the helper is not simply swallowing everything.
    await expect(invoke(() => 'ok')).resolves.toBe('ok');
    // And an already-async rejection is preserved rather than double-wrapped.
    await expect(invoke(() => Promise.reject(new Error('async failure')))).rejects.toThrow('async failure');

    // AUDIT N-02 - the discriminating pair this test could not previously make.
    //
    // The 6.8 classifier deliberately inspects PRIMITIVE STRING roots, so a
    // synchronous `throw '[Device] is lost'` carries a supported exact signal.
    // The wrapper used to coerce any non-Error into
    // `Error('synchronous invocation failure')`, destroying it: the synchronous
    // path left the realm NONTERMINAL while the otherwise identical rejected
    // primitive Promise terminalized correctly. Exercising only `Error` values
    // is exactly why the old test stayed green through the regression.
    let syncPrimitive: unknown = 'not-rejected';
    await invoke(() => { throw '[Device] is lost'; }).catch((e: unknown) => { syncPrimitive = e; });
    let asyncPrimitive: unknown = 'not-rejected';
    await invoke(() => Promise.reject('[Device] is lost')).catch((e: unknown) => { asyncPrimitive = e; });

    expect(syncPrimitive).toBe('[Device] is lost');
    expect(asyncPrimitive).toBe('[Device] is lost');
    // The property that actually failed: the two invocation paths agree.
    expect(syncPrimitive).toBe(asyncPrimitive);
    // And specifically NOT coerced to an Error, which is what erased the signal.
    expect(syncPrimitive).not.toBeInstanceOf(Error);
  });

  test('L-09 one admission token spans planning, every recursive split, and assembly', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const tokens: Array<number | null> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const pipe = async (input: unknown): Promise<unknown> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      tokens.push(ownedToken());
      await Promise.resolve();
      inFlight--;
      return batchTensor((input as string[]).length);
    };
    attachPipe(provider, pipe);

    const texts = Array.from({ length: 32 }, (_, i) => `${i}-` + 'x'.repeat(2048));
    // Debug ON, so the permitted debug-gated field is actually emitted.
    const debug = enableDebugForTest();
    const capture = captureSamsDebug();
    // Calibrate the instrument before trusting it: a live call is captured, a
    // call after restore is not. Same path, opposite results.
    samsDebug.warn('embedding', 'calibration_probe', { a: 1 });
    expect(capture.calls.some(c => c.event === 'calibration_probe')).toBe(true);

    const results = await provider.embedDocumentBatch(texts);
    capture.restore();
    samsDebug.warn('embedding', 'after_restore_probe', {});
    expect(capture.calls.some(c => c.event === 'after_restore_probe')).toBe(false);

    // §12.6 / P-21 — positive appearance and EXACT bounded values for every
    // permitted field, plus absence of every forbidden source value.
    const planned = capture.calls.filter(c => c.event === 'embedding_webgpu_planned_split');
    expect(planned).toHaveLength(1);
    const p21 = planned[0]!.payload;
    expect(p21.requestedBatchSize).toBe(32);
    expect(p21.plannedBatchSizes).toEqual([8, 8, 8, 8]);
    expect(typeof p21.charBudget).toBe('number');
    expect(p21.charBudget as number).toBeGreaterThan(0);
    debug.restore();
    // The exact permitted set — an added field fails here rather than silently
    // widening the typed privacy boundary.
    expect(Object.keys(p21).sort())
      .toEqual(['charBudget', 'maxTruncatedUtf16Units', 'plannedBatchSizes', 'requestedBatchSize']);
    // R-04(5) — POSITIVE appearance under its enabling condition, with the
    // bounded value §7.1 permits (0–2,048 UTF-16 units). Asserting it absent
    // with debug off, as this did before, established nothing about the field.
    expect('maxTruncatedUtf16Units' in p21).toBe(true);
    const p21Units = p21.maxTruncatedUtf16Units as number;
    expect(Number.isInteger(p21Units)).toBe(true);
    expect(p21Units).toBeGreaterThanOrEqual(0);
    expect(p21Units).toBeLessThanOrEqual(2048);
    // No input content reaches the payload, though the texts are full of it.
    expect(JSON.stringify(p21).includes('xxxx')).toBe(false);

    expect(results).toHaveLength(32);
    expect(results.every(vector => vector instanceof Float32Array)).toBe(true);
    // Planner produced four sub-batches of eight.
    expect(tokens).toHaveLength(4);
    // Exactly one admission token spanned all of them — never released and
    // reacquired between planning levels or sub-batches.
    expect(new Set(tokens.map(t => t ?? -1)).size).toBe(1);
    expect(tokens[0]).not.toBeNull();
    // No overlapping sub-batch Promise: strictly sequential dispatch.
    expect(maxInFlight).toBe(1);
    // The token releases only after every opaque Promise settled and results
    // were assembled.
    expect(guard.getState()).toBe('idle');
  });

  test('L-09 a recursive overflow split stays under the same token', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const tokens: Array<number | null> = [];
    const sizes: number[] = [];
    const pipe = async (input: unknown): Promise<unknown> => {
      const inputs = input as string[];
      tokens.push(ownedToken());
      sizes.push(inputs.length);
      if (inputs.length > 8) {
        throw new Error('WebGPU validation failed. Buffer size (2820134400) exceeds the max buffer size limit (2147483648).');
      }
      return batchTensor(inputs.length);
    };
    attachPipe(provider, pipe);

    // Debug ON, so the permitted debug-gated field is actually emitted.
    const debug = enableDebugForTest();
    const capture = captureSamsDebug();
    const texts = Array.from({ length: 16 }, (_, i) => `${i}-` + 'x'.repeat(1000));
    const results = await provider.embedDocumentBatch(texts);
    capture.restore();

    // §12.6 / P-11 — positive appearance and EXACT bounded values.
    const overflow = capture.calls.filter(c => c.event === 'embedding_webgpu_overflow_split');
    expect(overflow).toHaveLength(1);
    const p11 = overflow[0]!.payload;
    expect(p11.batchSize).toBe(16);
    expect(p11.nextBatchSizes).toEqual([8, 8]);
    debug.restore();
    expect(Object.keys(p11).sort())
      .toEqual(['batchSize', 'maxTruncatedUtf16Units', 'nextBatchSizes']);
    // R-04(5) — POSITIVE appearance under its enabling condition, bounded to
    // the 0–2,048 UTF-16 units §7.1 permits for the two split diagnostics.
    expect('maxTruncatedUtf16Units' in p11).toBe(true);
    const p11Units = p11.maxTruncatedUtf16Units as number;
    expect(Number.isInteger(p11Units)).toBe(true);
    expect(p11Units).toBeGreaterThanOrEqual(0);
    expect(p11Units).toBeLessThanOrEqual(2048);
    // The raw WebGPU error is a genuine confusable negative here: that exact
    // text really is thrown and really does pass through the classifier, so
    // asserting its absence from the payload discriminates rather than passing
    // vacuously.
    const p11Serialized = JSON.stringify(p11);
    expect(p11Serialized.includes('Buffer size')).toBe(false);
    expect(p11Serialized.includes('2820134400')).toBe(false);
    expect(p11Serialized.includes('xxxx')).toBe(false);

    expect(results).toHaveLength(16);
    expect(sizes).toEqual([16, 8, 8]);
    expect(new Set(tokens.map(t => t ?? -1)).size).toBe(1);
  });

  test('L-11 a foreground query behind slow background work degrades without breaker mutation', async () => {
    const guard = getEmbeddingRealmGuard();
    const background = new NomicEmbeddingProvider('webgpu');
    const foreground = new NomicEmbeddingProvider('webgpu');
    const backgroundPipe = controlledPipe();
    const foregroundPipe = controlledPipe();
    attachPipe(background, backgroundPipe.fn);
    attachPipe(foreground, foregroundPipe.fn);

    // Background batch owns the realm and has not settled.
    const pending = background.embedDocumentBatch(['alpha', 'beta', 'gamma']);
    await settleMicrotasks();
    const token = ownedToken()!;

    // Foreground query arrives behind it and returns existing null degradation
    // immediately — no queue, no join, no native call, no breaker mutation.
    const query = await foreground.embedQuery('urgent');
    expect(query).toBeNull();
    expect(foregroundPipe.calls).toHaveLength(0);
    expect(failureCount(foreground)).toBe(0);
    expect(disabledUntilOf(foreground)).toBe(0);
    expect(guard.owns(token)).toBe(true);

    // The background owner releases only on actual settlement.
    backgroundPipe.calls[0]!.resolve(batchTensor(3));
    const results = await pending;
    await settleMicrotasks();
    expect(results).toHaveLength(3);
    expect(guard.getState()).toBe('idle');

    // Once released, a later foreground call is admitted normally.
    void foreground.embedQuery('now admitted');
    await settleMicrotasks();
    expect(foregroundPipe.calls.length).toBeGreaterThan(0);
  });

  // L-10 (content-free concurrency baseline probe) is the §1.6 pre-change
  // characterization. It is a RELEASE prerequisite, not an implementation
  // blocker, and it must characterize the UNMODIFIED provider — so it is run
  // against a pristine checkout rather than here. Deliberately not simulated:
  // a mocked probe would answer nothing about whether native calls serialize,
  // interfere, or genuinely overlap.
});

// ─── CP-062 §6.7 — exact breaker accounting table ────────────

describe('CP-062 §6.7 — generic-breaker and late-settlement accounting', () => {
  test('threshold and cooldown remain exactly 3 consecutive failures and 60,000ms', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);

    for (let attempt = 1; attempt <= 3; attempt++) {
      await provider.embedQuery(`attempt ${attempt}`);
      pipe.calls[attempt - 1]!.resolve(scalarTensor());
      await settleMicrotasks();
      expect(failureCount(provider)).toBe(attempt);
      if (attempt < 3) expect(disabledUntilOf(provider)).toBe(0);
    }
    const cooldown = disabledUntilOf(provider) - Date.now();
    expect(cooldown).toBeGreaterThan(59_000);
    expect(cooldown).toBeLessThanOrEqual(60_000);
  });

  test('normal timely success calls recordSuccess and resets the counter', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    (provider as any).consecutiveFailures = 2;
    attachPipe(provider, async () => scalarTensor());

    const result = await provider.embedQuery('fast');
    expect(result).toBeInstanceOf(Float32Array);
    expect(failureCount(provider)).toBe(0);
    expect(disabledUntilOf(provider)).toBe(0);
  });

  test('generic rejection before the timer records exactly one failure', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    attachPipe(provider, async () => { throw new Error('ordinary runtime failure'); });

    expect(await provider.embedQuery('boom')).toBeNull();
    expect(failureCount(provider)).toBe(1);
    expect(getEmbeddingRealmGuard().isTerminal()).toBe(false);
  });

  test('malformed pipeline output records exactly one failure', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    attachPipe(provider, async () => ({ nothing: true }));

    expect(await provider.embedQuery('malformed')).toBeNull();
    expect(failureCount(provider)).toBe(1);
  });

  test('all-device acquisition exhaustion records once after the chain, not per attempt', async () => {
    const provider = new NomicEmbeddingProvider('auto');
    // Acquisition returns null only after the whole device chain is exhausted.
    (provider as any).getPipelineForOwner = async () => null;

    expect(await provider.embedQuery('no devices')).toBeNull();
    expect(failureCount(provider)).toBe(1);
  });

  test('a realm-busy caller changes neither consecutiveFailures nor disabledUntil', async () => {
    const guard = getEmbeddingRealmGuard();
    const owner = new NomicEmbeddingProvider('webgpu');
    const other = new NomicEmbeddingProvider('webgpu');
    const ownerPipe = controlledPipe();
    const otherPipe = controlledPipe();
    attachPipe(owner, ownerPipe.fn);
    attachPipe(other, otherPipe.fn);
    (other as any).consecutiveFailures = 2;
    (other as any).disabledUntil = 12345;

    void owner.embedDocument('long running');
    await settleMicrotasks();
    expect(guard.getState()).toBe('owned');

    expect(await other.embedQuery('busy')).toBeNull();
    expect(await other.embedDocumentBatch(['a', 'b'])).toEqual([null, null]);

    expect(failureCount(other)).toBe(2);
    expect(disabledUntilOf(other)).toBe(12345);
    expect(otherPipe.calls).toHaveLength(0);
  });

  test('a realm-terminal caller changes neither consecutiveFailures nor disabledUntil', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);
    (provider as any).consecutiveFailures = 1;
    (provider as any).disabledUntil = 999;

    guard.enterTerminal('device_lost_bracketed');

    expect(await provider.embedQuery('terminal')).toBeNull();
    expect(await provider.embedDocument('terminal')).toBeNull();
    expect(await provider.embedDocumentBatch(['a', 'b', 'c'])).toEqual([null, null, null]);

    expect(failureCount(provider)).toBe(1);
    expect(disabledUntilOf(provider)).toBe(999);
    expect(pipe.calls).toHaveLength(0);
  });

  test('a logging-ownership failure records one failure per public operation and invokes no pipe', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    const pipe = controlledPipe();
    attachPipe(provider, pipe.fn);
    (provider as any).assertLoggingOwnership = async () => ({ ok: false, reason: 'module_identity_mismatch' });

    expect(await provider.embedQuery('blocked')).toBeNull();
    expect(failureCount(provider)).toBe(1);
    // No factory/pipe invocation occurred.
    expect(pipe.calls).toHaveLength(0);

    expect(await provider.embedQuery('blocked again')).toBeNull();
    expect(failureCount(provider)).toBe(2);
    expect(pipe.calls).toHaveLength(0);
  });

  test('an all-null batch result preserves original length and discards partial splits', async () => {
    const provider = new NomicEmbeddingProvider('webgpu');
    let call = 0;
    attachPipe(provider, async (input: unknown) => {
      call++;
      // The first sub-batch succeeds; the second fails generically. The public
      // result must still be original-length all-null (C-07).
      if (call === 1) return batchTensor((input as string[]).length);
      throw new Error('second sub-batch failed');
    });

    const texts = Array.from({ length: 32 }, (_, i) => `${i}-` + 'x'.repeat(2048));
    const results = await provider.embedDocumentBatch(texts);

    expect(results).toHaveLength(32);
    expect(results.every(vector => vector === null)).toBe(true);
    expect(failureCount(provider)).toBe(1);
  });
});

// ─── AUDIT FINDING 14 — synchronous throw must not reject the public promise ──
//
// `embed()` lost its outer `catch` and kept only a `finally`. Every ANTICIPATED
// failure still returned null, so ordinary tests passed — but a SYNCHRONOUS
// throw from any seam escaped as a rejected Promise, breaking the
// `Promise<Float32Array | null>` contract (§11.1 null-on-failure, §11.3 item 18)
// and bypassing containment, breaker accounting, and the availability condition.
//
// CALIBRATION. Each case asserts THREE things, not one:
//   (a) the seam actually ran        — without this, a stub that is never
//                                      reached would make "resolved to null"
//                                      vacuously true;
//   (b) the promise did NOT reject   — the property under test, captured via a
//                                      sentinel rather than a bare `resolves`,
//                                      so a rejection is reported not swallowed;
//   (c) the resolved value is null   — the contract callers depend on.
// Against the unfixed source (b) and (c) both fail; against the fix all three
// pass. The suite can therefore fail, which is what makes its passing evidence.
describe('CP-062 audit finding 14 — synchronous throws resolve null, never reject', () => {
  interface Attempt { seamRan: boolean; rejected: unknown; value: unknown; }

  async function attempt(install: (p: any, mark: () => void) => void): Promise<Attempt> {
    const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
    let seamRan = false;
    install(provider as any, () => { seamRan = true; });
    let rejected: unknown;
    const value = await (provider as any).embedQuery('finding-14 probe')
      .catch((e: unknown) => { rejected = e ?? new Error('rejected with falsy value'); return 'REJECTED'; });
    return { seamRan, rejected, value };
  }

  function expectContractHeld(result: Attempt): void {
    expect(result.seamRan).toBe(true);      // (a) non-vacuity
    expect(result.rejected).toBeUndefined(); // (b) no rejection
    expect(result.value).toBeNull();         // (c) null contract
  }

  test('a synchronous throw from bindLoggingOwnership resolves null', async () => {
    expectContractHeld(await attempt((p, mark) => {
      p.bindLoggingOwnership = () => { mark(); throw new Error('sync bind failure'); };
    }));
  });

  test('a synchronous throw from getPipelineForOwner resolves null', async () => {
    expectContractHeld(await attempt((p, mark) => {
      p.bindLoggingOwnership = async () => {};
      p.getPipelineForOwner = () => { mark(); throw new Error('sync acquisition failure'); };
    }));
  });

  test('a synchronous throw from assertLoggingOwnership resolves null', async () => {
    expectContractHeld(await attempt((p, mark) => {
      p.bindLoggingOwnership = async () => {};
      p.getPipelineForOwner = async () => (() => ({ data: new Float32Array(768) }));
      p.assertLoggingOwnership = () => { mark(); throw new Error('sync ownership failure'); };
    }));
  });

  test('a synchronous throw from the pipe(...) invocation itself resolves null', async () => {
    expectContractHeld(await attempt((p, mark) => {
      p.bindLoggingOwnership = async () => {};
      p.assertLoggingOwnership = async () => ({ ok: true });
      // Throws when INVOKED, before any promise exists — so observeSettlement
      // never sees it and only the outer catch can contain it.
      p.getPipelineForOwner = async () => (() => { mark(); throw new Error('sync pipe failure'); });
    }));
  });

  test('a throwing tolist() during output extraction resolves null', async () => {
    expectContractHeld(await attempt((p, mark) => {
      p.bindLoggingOwnership = async () => {};
      p.assertLoggingOwnership = async () => ({ ok: true });
      p.getPipelineForOwner = async () => (() => ({
        tolist: () => { mark(); throw new Error('sync tolist failure'); },
      }));
    }));
  });

  test('a Float32Array construction failure resolves null', async () => {
    expectContractHeld(await attempt((p, mark) => {
      p.bindLoggingOwnership = async () => {};
      p.assertLoggingOwnership = async () => ({ ok: true });
      // -1 is truthy, so it passes the malformed-output guard, then makes
      // `new Float32Array(-1)` throw RangeError.
      p.getPipelineForOwner = async () => (() => { mark(); return { data: -1 }; });
    }));
  });

  test('the realm token is released after a synchronous throw', async () => {
    const guard = getEmbeddingRealmGuard();
    await attempt((p, mark) => {
      p.bindLoggingOwnership = () => { mark(); throw new Error('sync bind failure'); };
    });
    // The `finally` still runs, so a later operation can be admitted. A leaked
    // token would make the realm permanently busy.
    const admission = guard.admit('inference');
    expect(admission.admitted).toBe(true);
  });
});

// --- AUDIT FINDING MF-10 - preflight failure must not leak generation metadata
//
// `acquirePipeline` calls openGeneration()/noteAttemptedDevice() BEFORE the
// logging preflight, creating an `initializing` record whose weak placeholder
// always dereferences to undefined. pruneDeadGenerations() deliberately SKIPS
// every `initializing` record, so a preflight failure that returned without
// deleting it leaked one permanently, per failure - unbounded accumulation
// (section 11.3 item 12; 16.1 criteria 7, 8, 20).
//
// The committed logging-failure test attaches a pipeline first, so
// getPipelineForOwner returns immediately and acquirePipeline never runs. It
// therefore exercises neither preflight path - which is why this defect
// survived a green suite.
//
// CALIBRATION: with the unregisterGeneration call removed from the acquisition
// path, `repeated` below climbs to 12 and the test fails; with the fix it stays
// at 0. The positive control asserts the provider still degrades correctly
// (null result, exactly one accounted failure), so a provider that simply never
// opened a generation could not pass.
describe('CP-062 audit finding MF-10 - no generation metadata survives a preflight failure', () => {
  test('an acquisition preflight failure leaves no generation behind', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
    // No attachPipe: acquirePipeline MUST run, which is what the committed
    // test skipped.
    (provider as any).assertLoggingOwnership = async () => ({ ok: false, reason: 'module_identity_mismatch' });

    expect(guard.getLiveGenerationCount()).toBe(0);

    const result = await provider.embedDocument('preflight failure probe');

    // Positive control: the provider really did run the acquisition path and
    // degraded correctly, so "zero generations" is not vacuous.
    expect(result).toBeNull();
    expect(failureCount(provider)).toBe(1);

    // The property under test.
    expect(guard.getLiveGenerationCount()).toBe(0);
  });

  test('repeated preflight failures do not accumulate - the unbounded path', async () => {
    const guard = getEmbeddingRealmGuard();
    const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
    (provider as any).assertLoggingOwnership = async () => ({ ok: false, reason: 'module_identity_mismatch' });

    for (let attempt = 0; attempt < 12; attempt += 1) {
      // The breaker opens after 3, which changes the return path but not the
      // acquisition path being exercised on the first attempts.
      await provider.embedDocument(`repeat ${attempt}`);
    }

    const repeated = guard.getLiveGenerationCount();
    expect(repeated).toBe(0);

    // And pruning cannot rescue it: `initializing` records are skipped by
    // design, so cleanliness here must come from the unregister, not the prune.
    expect(guard.pruneDeadGenerations()).toBe(0);
    expect(guard.getLiveGenerationCount()).toBe(0);
  });
});

// Edited by: Assistant-Sonnet 2026-10-09T23:36-05:00 - CP-stm-080 integration-preservation arms, authored for Partner-GPT.
if (!MODEL_CACHE_AVAILABLE) {
  console.warn('[CP-stm-080] REPORTED SKIP: real-provider unit-norm test - no explicit marked public model input (SAMS_TEST_PUBLIC_MODELS_ROOT)');
}
describe('CP-stm-080 C1 premise: real-provider vectors are unit length', () => {
  function expectUnit(path: string, vector: Float32Array | null): void {
    if (vector === null) throw new Error(`${path}: the provider returned null - load or timeout failure, not a passing norm check`);
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector.length).toBe(EMBEDDING_DIMENSIONS);
    expect(vector.every(Number.isFinite)).toBe(true);
    const deviation = Math.abs(Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0)) - 1);
    expect({ path, deviation: deviation < 1e-5 ? 0 : deviation }).toEqual({ path, deviation: 0 });
  }
  test.skipIf(!MODEL_CACHE_AVAILABLE)(
    'scalar query, scalar document and batch vectors have L2 norm 1 within 1e-5 [requires the CPU/q8 model closure; reported skip when absent]',
    async () => {
      stageModelCache();
      const provider = new NomicEmbeddingProvider('cpu', undefined, 'cpu_only');
      try {
        expectUnit('scalar document', await provider.embedDocument('Night light dimming schedule for the monitor panel.'));
        const queryText = 'screen gets darker in the evening';
        let query: Float32Array | null = null;
        for (let attempt = 0; attempt < 3 && query === null; attempt++) {
          if (attempt > 0) await Bun.sleep(1_000);
          query = await provider.embedQuery(queryText);
        }
        expectUnit('scalar query', query);
        const batch = await provider.embedDocumentBatch([
          'Night light dimming schedule for the monitor panel.',
          'Warm colour temperature profile for late hours.',
          'Invoice export job for the accounting team.',
        ]);
        expect(batch).toHaveLength(3);
        batch.forEach((vector, index) => expectUnit(`batch[${index}]`, vector));
      } finally { getEmbeddingRealmGuard().resetForTests(); }
    },
    180_000,
  );
});
