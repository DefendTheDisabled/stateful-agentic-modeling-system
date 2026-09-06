/**
 * Module 2 — Embedding Generation, the HOST-FACING surface (§4.5)
 *
 * What a SAMS host process may hold without owning a model: the `EmbeddingProvider` type,
 * the deterministic mock, the provider-agnostic batch helper, and the factory.
 *
 * ## This module deliberately does not contain the model
 *
 * `NomicEmbeddingProvider` lived here until CP-063 Phase D moved it to
 * `write/embedding-core.ts`. The reason is host purity: five host modules import this file —
 * `plugin/index.ts`, `files/indexer.ts`, `lifecycle/state-entry-backfill.ts`,
 * `session/session-embeddings.ts`, and the `src/index.ts` barrel — and while three of them
 * only ever wanted {@link embedDocumentBatch}, a static import of the model owner put ONNX
 * Runtime in every one of their graphs (§7.3, §12.2).
 *
 * **The one rule this module keeps:** nothing here may statically import
 * `./embedding-core.js`. The in-process provider is reached by a string-literal dynamic
 * import inside {@link InProcessEmbeddingProvider}, and `tests/static/embedding-host-purity.test.ts`
 * fails closed if a static edge ever appears — with a seeded control proving the assertion
 * can fail, since an absence that has never been observed to fail is not evidence.
 *
 * ⚠ EmbeddingProvider is async — Promise<Float32Array | null> (HM-01-007)
 * ⚠ Task prefixes are applied by the model provider, never by a caller or a façade (HM-01-006)
 */

import type { EmbeddingProvider, EmbeddingDevice } from '../types.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID, DEFAULT_EMBEDDING_DEVICE } from '../constants.js';
import { samsDebug } from '../core/debug.js';
// CP-063 Phase D: the broker composition. A STATIC import, and that is what keeps
// `createBrokerEmbeddingProviders` synchronous — the whole reason the rollback path needed a
// lazy wrapper. It costs the host the broker CLIENT closure (pure by §9.1 item 21: no model
// package, no FFI at load time, no realm guard), never the model itself.
import { composeProductionBroker } from '../embedding/broker/production.js';
import type { ExecutionProvider } from '../embedding/broker/execution-profile.js';
import { getEmbeddingRealmGuard } from './embedding-process-guard.js';

// Re-export the interface from types
export type { EmbeddingProvider };

/**
 * Mock embedding provider for testing.
 * Uses deterministic vectors from mock-embeddings.ts data or a hash-based generator.
 */
export class MockEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = 'mock-embed-test';

  private documentEmbeddings: Map<string, Float32Array> = new Map();
  private queryEmbeddings: Map<string, Float32Array> = new Map();

  /** Track calls for testing */
  embedDocumentCalls: string[] = [];
  embedQueryCalls: string[] = [];
  /** Track batch calls for testing (CP-025) */
  embedDocumentBatchCalls: string[][] = [];

  /** Configurable behavior */
  shouldReturnNull = false;
  private delayMs = 0;

  /**
   * Register a known embedding for a content string.
   */
  registerDocumentEmbedding(text: string, embedding: Float32Array): void {
    this.documentEmbeddings.set(text, embedding);
  }

  /**
   * Register a known embedding for a query string.
   */
  registerQueryEmbedding(text: string, embedding: Float32Array): void {
    this.queryEmbeddings.set(text, embedding);
  }

  /**
   * Set artificial delay (ms) to simulate model latency.
   */
  setDelay(ms: number): void {
    this.delayMs = ms;
  }

  async embedDocument(text: string): Promise<Float32Array | null> {
    this.embedDocumentCalls.push(text);
    if (this.shouldReturnNull) return null;
    if (this.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.delayMs));
    }

    // Check for registered embedding (text without prefix — callers pass raw text)
    const registered = this.documentEmbeddings.get(text);
    if (registered) return registered;

    // Generate a deterministic vector from the text
    return generateDeterministicVector(`doc:${text}`);
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    this.embedQueryCalls.push(text);
    if (this.shouldReturnNull) return null;
    if (this.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.delayMs));
    }

    const registered = this.queryEmbeddings.get(text);
    if (registered) return registered;

    return generateDeterministicVector(`query:${text}`);
  }

  /** Batch embed — processes individually for testing (CP-025) */
  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    this.embedDocumentBatchCalls.push([...texts]);
    if (this.shouldReturnNull) return texts.map(() => null);
    if (this.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.delayMs));
    }

    const results: (Float32Array | null)[] = [];
    for (const text of texts) {
      const registered = this.documentEmbeddings.get(text);
      results.push(registered ?? generateDeterministicVector(`doc:${text}`));
    }
    return results;
  }
}

/**
 * Generate a deterministic 768-dim vector from a seed string.
 * Uses a simple hash-based approach for reproducibility.
 */
function generateDeterministicVector(seed: string, dimensions: number = EMBEDDING_DIMENSIONS): Float32Array {
  const vec = new Float32Array(dimensions);
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  for (let i = 0; i < dimensions; i++) {
    hash = ((hash * 1103515245 + 12345) & 0x7fffffff);
    vec[i] = (hash / 0x7fffffff) * 2 - 1;
  }
  // L2 normalize
  let norm = 0;
  for (let i = 0; i < dimensions; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dimensions; i++) vec[i] /= norm;
  }
  return vec;
}

/**
 * Embed multiple texts using batch API if available, sequential fallback otherwise (CP-025 §2.3).
 * Returns array of same length as input.
 */
export async function embedDocumentBatch(
  provider: EmbeddingProvider,
  texts: string[],
): Promise<(Float32Array | null)[]> {
  if (texts.length === 0) return [];

  // Use native batch if available
  if (provider.embedDocumentBatch) {
    return provider.embedDocumentBatch(texts);
  }

  // Sequential fallback
  const results: (Float32Array | null)[] = [];
  for (const text of texts) {
    results.push(await provider.embedDocument(text));
  }
  return results;
}

/**
 * The in-process model provider, loaded on demand — CP-063 §14.2's explicit rollback mode.
 *
 * ## Why a wrapper rather than a direct construction
 *
 * `createEmbeddingProvider` is synchronous and returns `EmbeddingProvider`, and its one
 * production call site (`plugin/index.ts`) is synchronous too. Reaching the extracted core
 * requires `import()`, which is not. Making the factory `async` would have changed every
 * caller and the public barrel signature; loading the core statically would have defeated the
 * extraction outright. Deferring construction to the first actual embedding call is what
 * satisfies both: the host pays for ONNX Runtime only if it genuinely embeds in-process.
 *
 * ## What is preserved exactly
 *
 * - **Realm-guard configuration timing.** `NomicEmbeddingProvider`'s constructor calls
 *   `getEmbeddingRealmGuard().configure()`, and CP-062 fixes plugin initialization order
 *   around provider construction. This constructor makes the same call, so the guard leaves
 *   `unconfigured` at the same point in startup it always did. `configure()` is idempotent
 *   (`if (this.state === 'unconfigured') this.state = 'idle'`), so the inner provider's own
 *   call later is a no-op rather than a second transition.
 * - **`dimensions` and `modelId` are synchronous.** Both are fixed facts about the model, not
 *   about a loaded session, so they are answered from constants without loading anything.
 *   `embedding-host-purity.test.ts` asserts they equal the core class's own values, so the
 *   two cannot drift apart silently.
 * - **Null on failure, never a rejection.** Every SAMS caller depends on
 *   `Promise<Float32Array | null>` (see the core's AUDIT FINDING 14 note). A failed dynamic
 *   import is a failure like any other, so it returns null / all-null rather than escaping as
 *   a rejected promise and bypassing the callers' FTS-only degradation.
 *
 * `activeDevice` reports null until the core has loaded, which is exactly what the core
 * itself reports before its first successful acquisition.
 */
export class InProcessEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = EMBEDDING_MODEL_ID;

  private readonly device: EmbeddingDevice;
  private inner: EmbeddingProvider | null = null;
  private loading: Promise<EmbeddingProvider | null> | null = null;

  constructor(device: EmbeddingDevice = DEFAULT_EMBEDDING_DEVICE) {
    this.device = device;
    getEmbeddingRealmGuard().configure();
  }

  get activeDevice(): string | null {
    return (this.inner as { activeDevice?: string | null } | null)?.activeDevice ?? null;
  }

  /**
   * Resolve the core once, and never throw.
   *
   * The in-flight promise is shared so two concurrent first calls construct one provider —
   * the core's realm guard admits one operation at a time, but two provider INSTANCES would
   * each carry their own circuit breaker and pipeline, which is a different object graph than
   * the host had before this change.
   */
  private async load(): Promise<EmbeddingProvider | null> {
    if (this.inner !== null) return this.inner;
    if (this.loading !== null) return this.loading;
    // String literal, deliberately: the module-ownership census fails closed on a computed or
    // interpolated specifier, because no static pass can resolve one.
    this.loading = import('./embedding-core.js')
      .then((core) => {
        this.inner = new core.NomicEmbeddingProvider(this.device);
        return this.inner;
      })
      .catch(() => null)
      .finally(() => { this.loading = null; });
    return this.loading;
  }

  async embedDocument(text: string): Promise<Float32Array | null> {
    const inner = await this.load();
    return inner === null ? null : inner.embedDocument(text);
  }

  async embedQuery(text: string): Promise<Float32Array | null> {
    const inner = await this.load();
    return inner === null ? null : inner.embedQuery(text);
  }

  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    const inner = await this.load();
    if (inner === null) return texts.map(() => null);
    return embedDocumentBatch(inner, texts);
  }
}

/**
 * Factory function to create the default embedding provider.
 * Accepts optional device config from sams.json (default: 'auto').
 *
 * Returns the **in-process** provider — CP-063 §14.2's rollback mode, and the path taken
 * whenever the broker is disabled or cannot be composed. The broker pair is selected by
 * {@link createBrokerEmbeddingProviders}, which the caller consults first; see the note there
 * for why the selection is a sibling function rather than a flag on this one.
 */
export function createEmbeddingProvider(device?: EmbeddingDevice): EmbeddingProvider {
  return new InProcessEmbeddingProvider(device ?? DEFAULT_EMBEDDING_DEVICE);
}

/**
 * The two providers a host holds under CP-063: §4.5's foreground and background façades.
 *
 * Typed as plain `EmbeddingProvider`s so every producer call site keeps the type it already
 * had. The only thing that changes at a call site is **which of the two it is handed**, which
 * is precisely §4.5's *"provider selection, not a call-shape change."*
 */
export interface EmbeddingProviderPair {
  readonly foreground: EmbeddingProvider;
  readonly background: EmbeddingProvider;
}

/**
 * The broker's slice of `SamsConfig`, restated structurally.
 *
 * Deliberately **not** `import type { SamsConfig } from '../plugin/config.js'`. A type-only
 * import is erased at emit but is still an edge the purity walkers traverse (evidence §23.4),
 * and `write/` depending on `plugin/` inverts the layering — `plugin/index.ts` already imports
 * this module. Naming the two fields it actually reads also makes the dependency honest: this
 * function does not need a whole config, and a test can drive it without building one.
 */
export interface BrokerSelection {
  readonly embedding_broker_enabled: boolean;
  readonly embedding_broker_execution_provider: ExecutionProvider;
}

/**
 * Select the broker façades, or `null` to fall back to the in-process provider.
 *
 * ## Why this is a sibling of `createEmbeddingProvider` rather than a flag on it
 *
 * Three constraints meet here, and only this shape satisfies all three:
 *
 *   1. **`createEmbeddingProvider(device?)` is synchronous and returns ONE provider.** §4.5
 *      needs *two* façades over *one* client — two handshakes would take two of §4.4's sixteen
 *      pre-handshake slots and let the classes observe different generations. A function
 *      returning a single provider cannot express a shared pair without module-level mutable
 *      state, which is ambient coupling a test cannot reset.
 *   2. **The construction site's call form is load-bearing.**
 *      `tests/plugin/embedding-visibility.test.ts` locates
 *      `createEmbeddingProvider(resolvedConfig.embedding_device)` by exact literal to assert
 *      CP-062's frozen order — health validation precedes provider construction. Adding a
 *      second argument there would break the anchor for a reason unrelated to the property.
 *   3. **The signature is public API.** `src/index.ts` re-exports this module; widening
 *      `createEmbeddingProvider` would change the package surface for every consumer.
 *
 * So the flag is read here, the rollback constructor keeps its exact meaning and signature,
 * and the caller writes `pair?.foreground ?? createEmbeddingProvider(...)`.
 *
 * ## `null` has two causes and they are not the same
 *
 * Disabled (`embedding_broker_enabled: false`) is a **choice** — §14.2's rollback. A refusal
 * from {@link composeProductionBroker} is a **circumstance**: not Windows, an untabled
 * provider, unreadable dependency manifests, or — the one that will fire most — the model
 * closure not yet on disk, since a client cannot digest artifacts that do not exist. Both
 * yield the in-process provider, which is correct for both, and the refusal reason is logged
 * so the two are distinguishable in diagnosis rather than only in outcome.
 *
 * Never throws: composition is total, and this function adds no failure of its own.
 */
export function createBrokerEmbeddingProviders(config: BrokerSelection): EmbeddingProviderPair | null {
  if (!config.embedding_broker_enabled) {
    samsDebug.debug('embedding', 'broker disabled by config — using the in-process provider');
    return null;
  }

  const result = composeProductionBroker({
    executionProvider: config.embedding_broker_execution_provider,
  });

  if (!result.ok) {
    samsDebug.info('embedding', 'broker unavailable — using the in-process provider', {
      reason: result.reason,
    });
    return null;
  }

  return {
    foreground: result.composition.providers.foreground,
    background: result.composition.providers.background,
  };
}