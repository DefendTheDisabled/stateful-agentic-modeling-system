/**
 * CP-063 Phase D pass 2 — the provider spy the dynamic producer census drives.
 *
 * Authored: Partner-Opus 2026-09-05T21:24-05:00 (CP-063 Rev 48, §7.2c pass 2).
 *
 * Authorized at §7.2c as `sams/tests/fixtures/embedding-broker/broker-spy.ts` (**new**),
 * paired with `embedding-broker-producer-census-dynamic.test.ts`. Its absence until now was
 * deliberate rather than an oversight: Rev 30 removed the spy from the Stage-A set because
 * *"the spy belongs with the dynamic census it serves, which is now Phase D"* — recorded in
 * `service-class-fixtures.ts`, which replaced it there.
 *
 * ## Why a spy, when `service-class-fixtures.ts` already exists
 *
 * The two fixtures prove **opposite directions of the same edge** and neither substitutes for
 * the other:
 *
 * - `service-class-fixtures.ts` is a stand-in for a *call site*. It holds a real provider and
 *   calls it, and the assertion reads the **wire**: does the façade carry the class the caller
 *   selected? That is façade → wire, and it is deliberately *not* a spy ("a spy would observe
 *   the call, whereas the property under test is what reaches the wire").
 * - This file is a stand-in for a *provider*. A **real** producer calls it, and the assertion
 *   reads which instance recorded the call: call site → provider. That is the direction §7.2c
 *   reserves for Phase D — *"Phase D asserts what the real, newly-wired call sites actually
 *   do."*
 *
 * ## Why this is not just two `MockEmbeddingProvider`s
 *
 * `MockEmbeddingProvider` already records calls (`embedDocumentCalls`, `embedQueryCalls`,
 * `embedDocumentBatchCalls`), and two instances of it would be distinguishable. It was
 * weighed and rejected for one structural reason and one practical one.
 *
 * The structural reason controls: `MockEmbeddingProvider` is exported from
 * `src/write/embedding.ts` — the **host** embedding module. The broker test population keeps
 * that module out of its closure by design (§9.1 item 21); `service-class-fixtures.ts`
 * restates the provider interface structurally rather than importing `src/types.ts` for
 * exactly this reason, and **no broker test or broker fixture in the tree imports
 * `MockEmbeddingProvider`** — measured, not assumed, at authoring. A broker fixture that
 * imported the host embedding module would be the first, and would erode the boundary pass 1
 * was built to establish.
 *
 * The practical reason: three parallel arrays lose cross-method ordering, and an anonymous
 * mock cannot name itself in a failure message. This spy keeps **one ordered log** and a
 * caller-supplied `label`, so a census failure reports *which* handle was called and *in what
 * order* rather than two unequal numbers.
 *
 * ## Why the spy does not know its own service class
 *
 * A spy that declared `serviceClass: 'background'` would let an arm pass by echoing the spy's
 * own claim rather than observing the wiring. The spy therefore carries only an opaque
 * `label`; **the test decides which label it wires as foreground and which as background**,
 * and the discrimination comes from the two instances being distinct objects. This is the
 * same anti-circularity discipline that keeps `service-class-fixtures.ts` ignorant of
 * `serviceClass`.
 *
 * ## Why the default vectors are non-null
 *
 * A drain handed a provider that returns `null` writes nothing and preserves pending — which
 * is indistinguishable, from the database alone, from a drain that never called the provider
 * at all. Non-null by default keeps *"the provider was called"* and *"the drain did work"*
 * separable. `nullFor` exists to exercise the null/pending route deliberately, as its own arm
 * with its own control.
 */

import type { ProducerFacingProvider } from './service-class-fixtures.js';

/**
 * Mirrors `EMBEDDING_DIMENSIONS` from `src/constants.ts`, restated rather than imported.
 *
 * Every other fixture in this directory imports only from `src/embedding/broker/*`; a host
 * import here would be the first, and would erode the boundary this fixture exists to respect
 * (see the header). `service-class-fixtures.ts` sets the local precedent by restating the
 * provider interface for the same reason.
 *
 * A restatement can drift from its original, so the dynamic census pins this constant equal to
 * the real one — drift fails a test rather than silently producing wrong-width vectors.
 */
export const SPY_DIMENSIONS = 768;

/** One recorded invocation, in call order across all three methods. */
export interface SpyCall {
  readonly method: 'embedQuery' | 'embedDocument' | 'embedDocumentBatch';
  /** The exact texts the producer passed, in the order it passed them. */
  readonly texts: readonly string[];
}

export interface ProviderSpy extends ProducerFacingProvider {
  /** Opaque tag chosen by the test. The spy attaches no meaning to it. */
  readonly label: string;
  /** Every call, in order, across all three methods. */
  readonly calls: readonly SpyCall[];
  /** Calls of one method only, in order. */
  callsOf(method: SpyCall['method']): readonly SpyCall[];
  /** Every text this spy was asked to embed, flattened in call order. */
  texts(): string[];
  reset(): void;
}

export interface SpyOptions {
  readonly dimensions?: number;
  readonly modelId?: string;
  /** Return `null` for texts matching this predicate, to exercise the pending route. */
  readonly nullFor?: (text: string) => boolean;
}

/**
 * A deterministic, content-derived vector.
 *
 * Deterministic so an arm can assert the *same* text produced the *same* vector through two
 * different routes; content-derived so two different texts do not collide and mask a
 * mis-routed call.
 */
function vectorFor(text: string, dimensions: number): Float32Array {
  const vector = new Float32Array(dimensions);
  let hash = 2_166_136_261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619);
  }
  for (let i = 0; i < dimensions; i += 1) {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    vector[i] = ((hash >>> 0) % 2_000) / 1_000 - 1;
  }
  return vector;
}

export function createProviderSpy(label: string, options: SpyOptions = {}): ProviderSpy {
  const dimensions = options.dimensions ?? SPY_DIMENSIONS;
  const calls: SpyCall[] = [];
  const isNull = options.nullFor ?? (() => false);
  const one = (text: string): Float32Array | null =>
    isNull(text) ? null : vectorFor(text, dimensions);

  return {
    label,
    dimensions,
    modelId: options.modelId ?? `spy:${label}`,
    calls,
    callsOf(method) {
      return calls.filter((call) => call.method === method);
    },
    texts() {
      return calls.flatMap((call) => [...call.texts]);
    },
    reset() {
      calls.length = 0;
    },
    async embedQuery(text: string) {
      calls.push({ method: 'embedQuery', texts: [text] });
      return one(text);
    },
    async embedDocument(text: string) {
      calls.push({ method: 'embedDocument', texts: [text] });
      return one(text);
    },
    async embedDocumentBatch(texts: string[]) {
      calls.push({ method: 'embedDocumentBatch', texts: [...texts] });
      return texts.map((text) => one(text));
    },
  };
}

/**
 * Two distinct spies, shaped like the `EmbeddingProviderPair` a host holds.
 *
 * The property names say which handle the *host* would put where; the spies themselves remain
 * unlabelled as to class (see the header). Returning two genuinely distinct objects is the
 * whole mechanism — an implementation that collapsed the pair would make every routing arm
 * built on this fixture vacuous, which is why the census asserts non-identity before it
 * asserts routing.
 */
export function createSpyPair(options: SpyOptions = {}): {
  readonly foreground: ProviderSpy;
  readonly background: ProviderSpy;
} {
  return {
    foreground: createProviderSpy('foreground', options),
    background: createProviderSpy('background', options),
  };
}

/** The labels of every spy in `pair` that recorded at least one call, sorted. */
export function recordedLabels(pair: {
  readonly foreground: ProviderSpy;
  readonly background: ProviderSpy;
}): string[] {
  return [pair.foreground, pair.background]
    .filter((spy) => spy.calls.length > 0)
    .map((spy) => spy.label)
    .sort();
}
