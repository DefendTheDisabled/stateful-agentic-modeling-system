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

import type {
  EmbeddingProvider,
  EmbeddingDevice,
  AttributedEmbedding,
  AttributedEmbeddings,
  EmbeddingStartRefusalCause,
  ExecutionBinding,
  EmbeddingAttribution, EmbeddingMode, QueryEmbeddingMiss, ReportedEmbedding,
} from '../types.js';
import { isExecutionBinding, EXECUTION_BINDINGS } from '../types.js';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL_ID, DEFAULT_EMBEDDING_DEVICE } from '../constants.js';
import { samsDebug } from '../core/debug.js';
// CP-063 Phase D: the broker composition. A STATIC import, and that is what keeps
// `createBrokerEmbeddingProviders` synchronous — the whole reason the rollback path needed a
// lazy wrapper. It costs the host the broker CLIENT closure (pure by §9.1 item 21: no model
// package, no FFI at load time, no realm guard), never the model itself.
import { composeProductionBroker, type ProductionBrokerOptions } from '../embedding/broker/production.js';
import { registerSpaceContext } from '../embedding/space-query.js';
import type { ExecutionProvider } from '../embedding/broker/execution-profile.js';
import { createRetryableBrokerProviders, type LocalBrokerNotice } from '../embedding/broker/provider.js';
// DD-09's degradation machinery. Reused rather than reimplemented: the episode semantics
// (first failure enters CP-062's condition, later ones absorbed) are subtle enough that a
// parallel implementation would be a second thing to keep correct.
import { AvailabilitySeam, BrokerRealmMirror, CORE_REALM_HOOKS } from '../embedding/broker/availability.js';
import { getEmbeddingRealmGuard } from './embedding-process-guard.js';
import { buildHasNomicGpu, cpuOnlySetupAction, platformDefaultEmbeddingMode, type EmbeddingModeKey } from '../embedding/mode.js';
import type { DefaultSelectionSnapshot } from '../embedding/default-selection.js';
import { dirname } from 'node:path';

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
 * {@link EmbeddingProvider.embedDocument} with the binding that produced the vector —
 * CP-063 §13.1a (I), for the four scalar durable-write sites.
 *
 * ## The fallback records nothing rather than guessing
 *
 * A provider without `embedDocumentAttributed` still produces a perfectly good vector; what it
 * cannot supply is which binding produced it. Returning `binding: null` makes the writer store
 * no attribution row, so the vector reads as `unknown` — the same status as pre-CP-063
 * history, and the only reading the evidence supports. The tempting alternative — asking the
 * provider afterwards — is exactly what §13.1a (I) forbids: `servedBinding()` reports the
 * CURRENT connection, which a GPU→CPU latch can have moved after the vector was produced.
 *
 * ## Untabled bindings are discarded here, once
 *
 * The broker's `BindingId` spans the full `${ExecutionProvider}/${Dtype}` product; only two of
 * those are tabled in `PROFILE_BINDINGS` and admitted by the `vector_attribution` CHECK. An
 * untabled label is narrowed away at this one boundary, so no call site has to remember to do
 * it and no false binding can reach the database.
 */
export async function embedDocumentAttributed(
  provider: EmbeddingProvider,
  text: string,
): Promise<AttributedEmbedding> {
  if (provider.embedDocumentAttributed) {
    const attributed = await provider.embedDocumentAttributed(text);
    return { ...narrowOne(attributed.vector, attributed.binding, attributed.attribution),
      ...(attributed.miss ? { miss: attributed.miss } : {}),
      ...(attributed.vector === null && attributed.failureClass ? { failureClass: attributed.failureClass } : {}) };
  }
  return { vector: await provider.embedDocument(text), binding: null, attribution: null };
}

export async function embedQueryAttributed(provider: EmbeddingProvider, text: string): Promise<AttributedEmbedding & { readonly miss?: QueryEmbeddingMiss }> {
  if (provider.embedQueryAttributed) {
    const value = await provider.embedQueryAttributed(text);
    return { ...narrowOne(value.vector, value.binding, value.attribution),
      ...(value.miss ? { miss: value.miss } : {}) };
  }
  const vector = await provider.embedQuery(text);
  return { vector, binding: null, attribution: null, ...(vector === null ? { miss: 'refused' as const } : {}) };
}

/**
 * {@link embedDocumentBatch} with EACH vector's own binding — CP-063 §13.1a (I), for the four
 * batch drain sites.
 *
 * Per-item, not per-call: a batch is partitioned by `MAX_BATCH_ITEMS`, and a GPU→CPU latch can
 * land between partitions, so one binding for the whole call would have to lie about one half.
 *
 * The returned arrays are always the same length as `texts`; a provider that violated that is
 * treated as reporting nothing, because a misaligned bindings array would attribute vectors to
 * each other's bindings — silently, and in the wrong direction.
 */
export async function embedDocumentBatchAttributed(
  provider: EmbeddingProvider,
  texts: string[],
): Promise<AttributedEmbeddings> {
  if (texts.length === 0) return { vectors: [], bindings: [], attributions: [] };

  if (provider.embedDocumentBatchAttributed) {
    const attributed = await provider.embedDocumentBatchAttributed(texts);
    const vectors = attributed.vectors;
    if (vectors.length === texts.length && attributed.bindings.length === vectors.length) {
      const narrowed = vectors.map((v, i) => narrowOne(v, attributed.bindings[i],
        attributed.attributions?.length === vectors.length ? attributed.attributions[i] : null));
      return {
        vectors: narrowed.map(v => v.vector),
        bindings: narrowed.map(v => v.binding),
        attributions: narrowed.map(v => v.attribution ?? null),
        // CP-stm-111 v0.5.1: the drains' single-item retry reads this; it is meaningful only when all are null.
        ...(attributed.failureClass && vectors.every(v => v === null) ? { failureClass: attributed.failureClass } : {}),
      };
    }
    samsDebug.warn('embedding', 'attributed batch length mismatch — attribution discarded', {
      requested: texts.length,
      vectors: vectors.length,
      bindings: attributed.bindings.length,
    });
    return { vectors, bindings: vectors.map(() => null), attributions: vectors.map(() => null) };
  }

  const vectors = await embedDocumentBatch(provider, texts);
  return { vectors, bindings: vectors.map(() => null), attributions: vectors.map(() => null) };
}

let unknownBindingVectors = 0;
/** Content-free process diagnostic; one count per discarded vector, including batch items. */
export function embeddingAttributionDiagnostics(): { readonly unknownBindingVectors: number } {
  return { unknownBindingVectors };
}

/** One vector's attribution, with closed producing-vocabulary narrowing applied.
 * Numerical admission is a separate gate: CP-121's Linux label is known but unadmitted until G1.
 */
function narrowOne(vector: Float32Array | null, binding: unknown, attribution?: EmbeddingAttribution | null): AttributedEmbedding {
  if (vector === null) return { vector: null, binding: null, attribution: null };
  if (binding === null || binding === undefined) return { vector, binding: null, attribution: null };
  if (isExecutionBinding(binding)) return { vector, binding,
    attribution: attribution?.binding === binding && typeof attribution.modelArtifactManifest === 'string'
      && attribution.modelArtifactManifest.length > 0 && typeof attribution.tokenizerArtifactManifest === 'string'
      && attribution.tokenizerArtifactManifest.length > 0 ? attribution : null };
  // A binding outside the admission vocabulary is a provenance claim SAMS never characterized. The vector is
  // discarded rather than returned unattributed, and warned about with the label withheld — the vocabulary is
  // closed, so an unexpected value is a defect to investigate, not content to log.
  unknownBindingVectors++;
  samsDebug.warn('embedding', 'untabled execution binding reported — vector discarded', {
    tabled: EXECUTION_BINDINGS.length,
    unknownBindingVectors,
  });
  return { vector: null, binding: null, attribution: null };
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
  readonly embeddingMode: EmbeddingMode;
  readonly embeddingModeSource: string;
  readonly embeddingModeAnomaly?: string;

  private readonly device: EmbeddingDevice;
  private inner: EmbeddingProvider | null = null;
  private loading: Promise<EmbeddingProvider | null> | null = null;
  get lastProducedAttribution(): EmbeddingAttribution | null { return this.inner?.lastProducedAttribution ?? null; }

  constructor(device: EmbeddingDevice = DEFAULT_EMBEDDING_DEVICE,
    mode: EmbeddingMode = 'gpu', source = 'default', anomaly?: string) {
    this.device = device;
    this.embeddingMode = mode;
    this.embeddingModeSource = source;
    this.embeddingModeAnomaly = anomaly;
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
        this.inner = new core.NomicEmbeddingProvider(this.device, undefined, this.embeddingMode);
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

  async embedDocumentAttributed(text: string): Promise<AttributedEmbedding> {
    const inner = await this.load();
    return inner ? embedDocumentAttributed(inner, text) : { vector: null, binding: null, attribution: null };
  }

  async embedQueryAttributed(text: string): Promise<ReportedEmbedding & { readonly miss?: QueryEmbeddingMiss }> {
    const inner = await this.load();
    return inner ? embedQueryAttributed(inner, text)
      : { vector: null, binding: null, attribution: null, miss: 'refused' };
  }

  async embedDocumentBatchAttributed(texts: string[]): Promise<AttributedEmbeddings> {
    const inner = await this.load();
    return inner ? embedDocumentBatchAttributed(inner, texts)
      : { vectors: texts.map(() => null), bindings: texts.map(() => null), attributions: texts.map(() => null),
        failureClass: 'service' };
  }
}

/**
 * The DEGRADED provider — CP-063 DD-09 and §4.10's no-automatic-fallback rule.
 *
 * ## Why a broker that cannot be composed does NOT become the in-process model
 *
 * This is the correction Rev 48 makes explicit, and it is a safety property rather than a
 * preference. `embedding_broker_enabled: true` is a statement that this host does **not** load
 * ONNX Runtime. If a composition refusal silently constructed {@link InProcessEmbeddingProvider}
 * instead, the single decision the whole CP exists to enforce would be reversed by a
 * *circumstance* — a missing model closure, a non-Windows host — with no operator act and no
 * signal. §4.10 already applies the same rule inside the broker: GPU loss selects the tabled
 * CPU worker, never the local model.
 *
 * So the rollback is a **config act and only a config act**: `embedding_broker_enabled: false`.
 * Runtime failure degrades instead, and degradation here means exactly what it means everywhere
 * else in SAMS — null / all-null, which every call site already reads as FTS-only or pending.
 *
 * ## The condition is made VISIBLE, not merely returned
 *
 * Returning nulls silently would leave CP-062's readers reporting a healthy semantic path while
 * nothing could embed. Each caller-visible failure therefore emits exactly one typed event on
 * the seam (§9.1 item 20), and a {@link BrokerRealmMirror} over that seam enters CP-062's live
 * condition once as `broker_cannot_start` (CP-stm-092 P7) and absorbs the rest. The typed cause
 * is on the provider itself from construction ({@link UnavailableEmbeddingProvider.startRefusal}).
 *
 * This reuses the broker's own proven machinery rather than a parallel path, which matters
 * because the episode semantics are subtle: first failure enters, later failures are absorbed,
 * and a success would clear. No success ever arrives here, so the condition correctly persists
 * for this provider's lifetime; a later session that can compose starts clean.
 *
 * ## The empty batch emits nothing, and that is deliberate
 *
 * `embedDocumentBatch([])` wrote no request and failed nothing —
 * {@link BrokerEmbeddingProvider.embedDocumentBatchAttributed} makes the same exception for the
 * same reason. Emitting there would report the broker unavailable on a call that succeeded
 * vacuously.
 */
export class UnavailableEmbeddingProvider implements EmbeddingProvider {
  /** No model is served; never advertise nomic (or another space) as this provider's identity. */
  readonly dimensions = 0;
  readonly modelId = 'unavailable';
  readonly setup_action?: string;
  /**
   * CP-stm-092 P7: the refusal's typed cause, known at construction, so `sams_status` and search
   * metadata report it before any embed has entered the realm condition. Absent when a caller
   * constructs the provider without a cause.
   */
  readonly startRefusal?: { readonly reason: 'broker_cannot_start'; readonly cause: EmbeddingStartRefusalCause };

  private readonly seam: AvailabilitySeam;

  constructor(seam: AvailabilitySeam, cause?: EmbeddingStartRefusalCause, modeKey?: EmbeddingModeKey, modeFile?: string) {
    this.seam = seam;
    if (cause !== undefined) this.startRefusal = Object.freeze({ reason: 'broker_cannot_start', cause } as const);
    if (cause === 'gpu_unsupported_platform' || cause === 'linux_provider_unqualified') this.setup_action = cpuOnlySetupAction(modeKey, modeFile);
  }

  /**
   * One typed event per caller-visible failed call. `unreachable` is §4.3's own reason for
   * "nothing serving could be reached", which is precisely a composition that produced no
   * client. The mirror retains that private reason in diagnosis while its configured host
   * reason tells readers truthfully that this refused provider cannot recover in-process.
   */
  private fail(): null {
    this.seam.emit('unreachable');
    return null;
  }

  async embedDocument(_text: string): Promise<Float32Array | null> {
    return this.fail();
  }

  async embedQuery(_text: string): Promise<Float32Array | null> {
    return this.fail();
  }

  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    if (texts.length === 0) return [];
    this.fail();
    return texts.map(() => null);
  }
}

/** A conflicting initialization owns no realm seam/mirror and cannot change another project's health. */
export class LocalUnavailableEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = 0;
  readonly modelId = 'unavailable';
  readonly localUnavailable = { reason: 'broker_composition_refused', detail: 'realm_composition_conflict' } as const;
  async embedDocument(_text: string): Promise<null> { return null; }
  async embedQuery(_text: string): Promise<null> { return null; }
  async embedDocumentBatch(texts: string[]): Promise<null[]> { return texts.map(() => null); }
}

/** Linux GPU mode owns no nomic realm. This local placeholder never emits a health event. */
export class NomicGpuPlatformPlaceholder implements EmbeddingProvider {
  readonly dimensions = 0;
  readonly modelId = 'unavailable';
  readonly platformUnavailable = 'nomic has no GPU build on this platform' as const;
  async embedDocument(_text: string): Promise<null> { return null; }
  async embedQuery(_text: string): Promise<null> { return null; }
  async embedDocumentBatch(texts: string[]): Promise<null[]> { return texts.map(() => null); }
}

/**
 * The broker's slice of `SamsConfig`, restated structurally.
 *
 * Deliberately **not** `import type { SamsConfig } from '../plugin/config.js'`. A type-only
 * import is erased at emit but is still an edge the purity walkers traverse (evidence §23.4),
 * and `write/` depending on `plugin/` inverts the layering — `plugin/index.ts` already imports
 * this module. Naming the fields it actually reads also makes the dependency honest: the
 * factory does not need a whole config, and a test can drive it without building one.
 *
 * `embedding_device` is here because Rev 48 scopes it precisely: it *"controls only the
 * explicit disabled-broker fallback"*. It reaches the in-process provider and nothing else —
 * the broker's binding comes from `embedding_broker_execution_provider`, whose vocabulary is
 * two-valued rather than five.
 */
export interface EmbeddingProviderSelection {
  readonly embedding_mode?: EmbeddingMode;
  readonly embedding_mode_source?: string;
  readonly embedding_mode_anomaly?: string;
  readonly embedding_default_selection?: DefaultSelectionSnapshot;
  /** CP-stm-106 G1 M3: the computer key controlling the mode (from resolveEmbeddingMode), named by the CPU-only setup action. */
  readonly embedding_mode_key?: EmbeddingModeKey;
  /** CP-stm-106 G1 M3-L: the computer configuration file whose layer set the mode, named by the setup action. */
  readonly embedding_mode_config_file?: string;
  readonly embedding_device: EmbeddingDevice;
  readonly embedding_broker_enabled: boolean;
  readonly embedding_broker_execution_provider: ExecutionProvider;
  /**
   * §4.9's idle window, forwarded to the broker composition and from there onto the supervisor
   * command line. It reaches the in-process rollback path not at all — that provider has no
   * supervisor to retire.
   */
  readonly embedding_broker_idle_shutdown_ms: number;
}

/**
 * Factory function to create the host's embedding providers — **one pair, always**.
 *
 * ## Three outcomes, and only one of them loads a model into this process
 *
 * | Config | Result | Loads ORT here? |
 * |---|---|---|
 * | `enabled: true`, composable | the broker façades over one shared client | no |
 * | `enabled: true`, refused | {@link UnavailableEmbeddingProvider} — all-null, one typed event | **no** |
 * | `enabled: false` | the in-process pair (§14.2 rollback) | yes, lazily |
 *
 * The middle row is the one Rev 48 corrects and the one the runtime census discriminates: an
 * automatic fallback would put the core — and ONNX Runtime — into a host that had asked not to
 * have it. See {@link UnavailableEmbeddingProvider}.
 *
 * ## Why a PAIR rather than one provider
 *
 * §4.5 carries the foreground/background service class **on the instance**, so that a call site
 * cannot forget it: obtaining a façade requires naming a class, and there is no setter. The
 * factory therefore hands back both, and each producer is wired to the one its latency context
 * requires (§7.2c). One shared client underneath, never two — two would take two of §4.4's
 * sixteen pre-handshake slots and let the classes observe different generations.
 *
 * Never throws: {@link composeProductionBroker} is total and this function adds no failure.
 *
 * ## The second parameter, and why it is not a config key
 *
 * `overrides` carries composition inputs a **caller** owns rather than the operator: today the
 * one field is the model-cache root, which `composeProductionBroker` otherwise resolves from
 * `XDG_CACHE_HOME`. Production passes nothing (`plugin/index.ts:485`), so the production path
 * is byte-identical to the revision before this parameter existed, and an arm pins that call
 * site's exact text.
 *
 * It is deliberately **not** a `sams.json` key. The root is not an operator decision — it is
 * where the model already is — and a config key would invite two answers to one question. The
 * caller that needs it is the one that must force `model_artifacts_absent` deterministically:
 * `resolveModelsRoot` reads a `PROTECTED_ENV_KEYS` member, so the alternative to this
 * parameter is a test writing `process.env.XDG_CACHE_HOME`, which CP-061's
 * `state-management-transition` DI arm exists to forbid.
 *
 * Typed as a `Pick` of {@link ProductionBrokerOptions} rather than a fresh interface, so the
 * field cannot drift from the option it is spread into.
 */
/**
 * The factory's refusal branch (CP-stm-092 P7), for every non-conflict composition refusal.
 *
 * Exported so each of the five causes can be driven through the exact code the factory runs;
 * only `model_artifacts_absent`, `untabled_provider` and (off Windows) `unsupported_platform`
 * can be forced through `createEmbeddingProvider` itself.
 *
 * DD-09: degrade, never substitute the local model. One seam and one mirror are shared by both
 * members, for the reason `createBrokerProviders` shares them: availability is a property of the
 * broker, not of the class that observed it, and two mirrors would each open an episode for one
 * outage. The mirror enters `broker_cannot_start` (class `operator_change`) on the first failed
 * embed; the cause is on the provider from construction.
 */
export function refusedEmbeddingProviderPair(cause: EmbeddingStartRefusalCause): EmbeddingProviderPair {
  // The cause is recorded so the two no-vector states — refused composition and a broker that is
  // simply down — stay distinguishable in diagnosis rather than only in outcome.
  samsDebug.info('embedding', `broker cannot start (${cause}) - degrading, NOT falling back to in-process`, {
    reason: cause,
  });
  const seam = new AvailabilitySeam();
  new BrokerRealmMirror(seam, CORE_REALM_HOOKS, 'broker_cannot_start');
  const degraded = new UnavailableEmbeddingProvider(seam, cause);
  return { foreground: degraded, background: degraded };
}

export function createEmbeddingProvider(
  config: EmbeddingProviderSelection,
  overrides?: Pick<ProductionBrokerOptions, 'modelsRoot'>,
  onLocalNotice?: LocalBrokerNotice,
): EmbeddingProviderPair {
  const mode = config.embedding_mode ?? config.embedding_default_selection?.selection.mode ?? platformDefaultEmbeddingMode();
  const source = config.embedding_mode_source ?? 'default';
  const anomaly = config.embedding_mode_anomaly;
  const snapshot = config.embedding_default_selection;
  const spaceSelectionOptions = {
    ...(snapshot?.selection.launchSelection ? { llamaSelection: snapshot.selection.launchSelection } : {}),
    ...(snapshot ? { gpuTimingRoot: dirname(snapshot.facts.recordPath) } : {}),
  };
  const describe = (pair: EmbeddingProviderPair): EmbeddingProviderPair => {
    for (const provider of new Set([pair.foreground, pair.background])) {
      if (provider.embeddingMode === undefined) Object.defineProperties(provider, {
        embeddingMode: { value: mode, enumerable: true }, embeddingModeSource: { value: source, enumerable: true },
        embeddingModeAnomaly: { value: anomaly, enumerable: true },
      });
      if (config.embedding_default_selection && provider.embeddingDefaultSelection === undefined) {
        Object.defineProperty(provider, 'embeddingDefaultSelection', { value: config.embedding_default_selection, enumerable: true });
      }
    }
    return pair;
  };
  if (!config.embedding_broker_enabled) {
    // §14.2's rollback, reached ONLY here — by an explicit operator choice in sams.json.
    //
    // ONE instance exposed as both members, deliberately. The in-process model has no service
    // class to distinguish, and a second instance would mean a second resident model, a second
    // circuit breaker and a second pipeline — a different object graph than SAMS had before
    // CP-063, which is exactly what a rollback must not be.
    samsDebug.info('embedding', 'broker disabled by config — in-process rollback (§14.2)');
    // CP-stm-106 G1 M2: the in-process transport runs in the computer's mode (config derives its device from the
    // mode). Where this build has no GPU binding on this platform (embedding/mode.ts), it cannot honour GPU mode:
    // refuse it visibly with the broker's named reason rather than try an unqualified device.
    if (mode === 'gpu' && !buildHasNomicGpu(process.platform)) {
      const local = new UnavailableEmbeddingProvider(new AvailabilitySeam(), 'gpu_unsupported_platform', config.embedding_mode_key,
        config.embedding_mode_config_file);
      return describe({ foreground: local, background: local });
    }
    const inProcess = new InProcessEmbeddingProvider(config.embedding_device ?? DEFAULT_EMBEDDING_DEVICE, mode, source, anomaly);
    return describe({ foreground: inProcess, background: inProcess });
  }

  if (process.platform === 'linux' && mode === 'gpu' && config.embedding_broker_execution_provider === 'webgpu') {
    const pair = { foreground: new NomicGpuPlatformPlaceholder(), background: new NomicGpuPlatformPlaceholder() };
    registerSpaceContext([pair.foreground, pair.background], { embeddingMode: mode, realmShared: overrides === undefined,
      ...spaceSelectionOptions,
      ...(overrides?.modelsRoot === undefined ? {} : { modelsRoot: overrides.modelsRoot }) });
    return describe(pair);
  }

  const result = composeProductionBroker({
    realmShared: overrides === undefined,
    executionProvider: config.embedding_broker_execution_provider,
    embeddingMode: mode, embeddingModeSource: source, embeddingModeAnomaly: anomaly,
    idleShutdownMs: config.embedding_broker_idle_shutdown_ms,
    // Spread rather than named field-by-field: `overrides` is a `Pick` of the very type being
    // built, so every member it can hold is one this call may legally carry, and `undefined`
    // spreads to nothing — leaving the object identical to the two-field literal it was.
    ...overrides,
  });

  if (!result.ok) {
    if ('startupDetail' in result) {
      const deferred = createRetryableBrokerProviders({ modelId: EMBEDDING_MODEL_ID, dimensions: EMBEDDING_DIMENSIONS,
        embeddingMode: mode, embeddingModeSource: source, embeddingModeAnomaly: anomaly,
        initialDetail: result.startupDetail, onLocalNotice, compose: () => {
          const retried = result.retry();
          if (retried.ok) return { kind: 'ready', providers: retried.composition.providers };
          if ('startupDetail' in retried) return { kind: 'retry', detail: retried.startupDetail };
          return { kind: 'conflict' };
        } });
      return describe(deferred);
    }
    if ('conflict' in result) {
      samsDebug.info('embedding', 'local broker composition conflict — realm client retained', {
        reason: result.conflict, diagnostic: result.diagnostic,
      });
      const local = new LocalUnavailableEmbeddingProvider();
      return describe({ foreground: local, background: local });
    }
    if (result.reason === 'linux_provider_unqualified' || result.reason === 'gpu_unsupported_platform') {
      const local = new UnavailableEmbeddingProvider(new AvailabilitySeam(), result.reason, config.embedding_mode_key,
        config.embedding_mode_config_file);
      return describe({ foreground: local, background: local }); // NO realm mirror/toast for this local policy refusal
    }
    return describe(refusedEmbeddingProviderPair(result.reason));
  }

  // CP-stm-108 C10: this pair may reach another space's realm through providerForSpace, with the same
  // computer mode, model root and sharing rule. Composition stays lazy; nothing starts here.
  registerSpaceContext([result.composition.providers.foreground, result.composition.providers.background], {
    embeddingMode: mode, realmShared: overrides === undefined,
    ...spaceSelectionOptions,
    ...(overrides?.modelsRoot === undefined ? {} : { modelsRoot: overrides.modelsRoot }),
  });
  return describe({
    foreground: result.composition.providers.foreground,
    background: result.composition.providers.background,
  });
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
