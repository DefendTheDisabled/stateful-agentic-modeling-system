/**
 * Module 2 — Embedding Generation, the MODEL-RESIDENT CORE (§4.5)
 *
 * `NomicEmbeddingProvider` — the one SAMS source file permitted to resolve a governed
 * model specifier (`@huggingface/transformers`, `onnxruntime-*`). Extracted from
 * `write/embedding.ts` by CP-063 Phase D.
 *
 * ## Why this file exists
 *
 * CP-063 moves embedding compute into a separate broker process, and the property that
 * makes that worth doing is HOST PURITY: an ordinary OpenCode process running the SAMS
 * plugin should not load ONNX Runtime at all. Before this extraction the model
 * implementation and the host-facing factory shared one module, so every host importer of
 * `write/embedding.ts` — `plugin/index.ts`, `files/indexer.ts`,
 * `lifecycle/state-entry-backfill.ts`, `session/session-embeddings.ts`, and the package
 * barrel — carried the model owner in its static graph (§7.3, §12.2). Splitting the file is
 * what lets the host keep the parts it actually uses (the mock, the batch helper, the
 * factory) while the ORT-resident class is reachable only through an explicit dynamic
 * import.
 *
 * Exactly two paths import this module:
 *   - `embedding/broker/worker.ts`, which owns the model inside the broker; and
 *   - `write/embedding.ts`'s in-process rollback provider (§14.2), by dynamic import only.
 *
 * `tests/static/embedding-module-ownership.test.ts` pins the first property as its
 * `ALLOWED_IMPORTER`. `tests/static/embedding-host-purity.test.ts` pins the second by
 * asserting this file is absent from the plugin entrypoint's LOAD-TIME closure — the
 * distinction being that a dynamic-import edge does not make a process pay for the module,
 * and a static one does.
 *
 * ## What did not change, and why that was the constraint
 *
 * Nothing below this header. The class, its helpers and its module constants are moved
 * byte-for-byte from `write/embedding.ts`. CP-063's F1 claim is that broker vectors are
 * BITWISE equal to the incumbent's, and A1/B1 measured that against exactly this code; a
 * tidy-up taken during the move would have invalidated the evidence rather than preserved
 * it. The §-references below therefore still point at CP-062, whose contract this class
 * implements and which this extraction does not reopen.
 * CP-stm-097 Part A subsequently adds broker-only explicit-root/offline loading below;
 * the default in-process constructor still uses the original cache/download route.
 *
 * ⚠ EmbeddingProvider is async — Promise<Float32Array | null> (HM-01-007)
 * ⚠ Task prefixes required — search_document: for indexing, search_query: for retrieval (HM-01-006)
 * ⚠ Circuit breaker: 3 consecutive failures → disable for 60s, then retry
 * ⚠ Device fallback chain: auto → WebGPU → DML (Windows) / CUDA (Linux) → CPU
 *
 * CP-062: every public operation is admitted by the realm guard BEFORE any
 * mutating breaker query, pipeline join, payload-bearing wait, factory, or
 * `pipe(...)` call. Exactly one admitted operation owns the model-owning realm
 * at a time; every nonowner returns existing null/all-null immediately rather
 * than queueing or joining. Diagnostics carry only typed enumerations, opaque
 * identifiers, and bounded integers — never raw errors, input text, or paths.
 */

import type { EmbeddingProvider, EmbeddingDevice, EmbeddingMode, EmbeddingAttribution, ReportedEmbedding, ReportedEmbeddings } from '../types.js';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { closureDigest, modelClosureFor, bindingForProvider } from '../embedding/broker/execution-profile.js';
import { embeddingDeviceChain } from '../embedding/mode.js';
import { vectorContractViolation } from '../embedding/broker/protocol.js';
import { DOCUMENT_PREFIX as DOCUMENT_EMBED_PREFIX, QUERY_PREFIX, MAX_CHARS_PER_TEXT,
  prepareDocumentInput, prepareQueryInput } from '../embedding/text-preparation.js';
import { EMBEDDING_DOCUMENT_TIMEOUT_MS, EMBEDDING_QUERY_TIMEOUT_MS, EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_DEVICE, EMBEDDING_MAX_BATCH_SIZE } from '../constants.js';
import { samsDebug } from '../core/debug.js';
import {
  classifyEmbeddingError,
  getEmbeddingRealmGuard,
  type ClassifierContext,
  type EmbeddingRealmGuard,
  type LoggingOwnershipFailure,
} from './embedding-process-guard.js';


/**
 * Maximum characters per text input for embedding.
 * nomic-embed-text-v1.5 has a 512-token context window for optimal embeddings.
 * ~4 chars per token average → 2048 chars ≈ 512 tokens.
 *
 * The transformers.js v4 pipeline IGNORES max_length for feature-extraction,
 * so we must pre-truncate texts before passing them to the pipeline.
 * Without this, long texts create massive attention buffers that exceed
 * WebGPU's 2GB buffer limit on batch inference.
 */

/**
 * WebGPU has a 2GB single-buffer limit. Batch inference pads each item to the
 * longest sequence in the sub-batch, so memory pressure tracks roughly with
 * batch_size × longest_text_length, not just total characters.
 *
 * Budgeting against 8 fully-truncated texts keeps worst-case 2048-char inputs
 * within the known-safe range, while still allowing larger batches for shorter
 * texts (e.g. 32×512-char texts).
 */
const WEBGPU_BATCH_CHAR_BUDGET = 8 * MAX_CHARS_PER_TEXT;

/** Sentinel for a won timeout race. A resolved `null` is a real pipeline value. */
const TIMED_OUT = Symbol('sams.embedding.timeout');

/** Broker-only: load the actual profiled root, never an SDK-selected cache/download. */
export interface BrokerModelOptions {
  readonly modelsRoot: string;
  /** Closed stderr phase observation, not a protocol/health schema change. */
  readonly onPhase?: (phase: 'loading' | 'warmup') => void;
}

// ─── Typed diagnostic helpers (§7.1) ─────────────────────────

/**
 * Coarse, bounded, nonnegative elapsed-duration bucket. Debug mode only.
 * Content-free by construction: an exponential index, never a raw millisecond
 * count that could correlate with input.
 */
function durationBucket(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(20, Math.floor(Math.log2(ms)) + 1);
}

/**
 * Bounded cooldown-remaining bucket. Replaces the absolute `disabledUntil`
 * wall-clock value, which §7.1 forbids in any diagnostic payload.
 */
function cooldownRemainingBucket(remainingMs: number): number {
  return durationBucket(remainingMs);
}

/**
 * The maximum ALREADY-TRUNCATED UTF-16 unit count, bounded to 0–2048. This is
 * the only input-length field CP-062 permits, and only at the two WebGPU
 * planning/split sites, because it is required to verify the `N × longest`
 * safety decision. Debug mode only.
 */
function boundedMaxTextUnits(lengths: readonly number[]): number {
  let longest = 0;
  for (const length of lengths) if (length > longest) longest = length;
  return Math.max(0, Math.min(MAX_CHARS_PER_TEXT, longest));
}

/** Fields included only when debug logging is enabled (§7.1). */
function debugOnly(fields: Record<string, unknown>): Record<string, unknown> {
  return samsDebug.enabled ? fields : {};
}

/**
 * Nomic-embed-text-v1.5 embedding provider via @huggingface/transformers v3+.
 * Prepends task prefixes: search_document: for embedDocument, search_query: for embedQuery.
 * Returns null on timeout, circuit breaker open, realm busy, or realm terminal.
 *
 * Device selection:
 * - 'auto': tries WebGPU → DML (Windows) / CUDA (Linux) → CPU (cross-platform fallback)
 * - 'webgpu': cross-platform GPU execution provider, then CPU
 * - 'cuda': NVIDIA CUDA (Linux only via onnxruntime-node; Windows falls through to WebGPU/DML)
 * - 'dml': DirectML (Windows only, works with Game Ready drivers)
 * - 'cpu': ONNX Runtime CPU (requires AVX2+, graceful null on Sandy Bridge etc.)
 */
export class NomicEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = 'nomic-ai/nomic-embed-text-v1.5';

  private pipeline: any = null;
  private pipelinePromise: Promise<any> | null = null;
  /** The admitted operation that owns `pipelinePromise`; never joined by another. */
  private pipelinePromiseOwner: number | null = null;
  private consecutiveFailures = 0;
  private disabledUntil: number = 0;
  private static readonly MAX_CONSECUTIVE_FAILURES = 3;
  private static readonly CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;

  /** Configured device preference */
  private readonly deviceConfig: EmbeddingDevice;
  private readonly brokerModelPath: string | null;
  readonly embeddingMode: EmbeddingMode;
  private readonly brokerOptions?: BrokerModelOptions;
  private loadedAttribution: EmbeddingAttribution | null = null;
  private lastProducedAttributionValue: EmbeddingAttribution | null = null;
  get lastProducedAttribution(): EmbeddingAttribution | null { return this.lastProducedAttributionValue; }
  /** The device that actually loaded successfully (set after init) */
  private _activeDevice: string | null = null;
  get activeDevice(): string | null { return this._activeDevice; }

  constructor(device: EmbeddingDevice = DEFAULT_EMBEDDING_DEVICE, broker?: BrokerModelOptions,
    mode: EmbeddingMode = 'gpu') {
    if (broker !== undefined && (typeof broker.modelsRoot !== 'string'
      || !isAbsolute(broker.modelsRoot) || broker.modelsRoot.includes('\0'))) {
      throw new Error('broker requires an absolute models root');
    }
    this.deviceConfig = device;
    this.embeddingMode = mode;
    this.brokerOptions = broker;
    this.brokerModelPath = broker === undefined ? null : join(broker.modelsRoot, ...this.modelId.split('/'));
    getEmbeddingRealmGuard().configure();
  }

  /**
   * Build the ordered list of devices to try based on config and platform.
   *
   * onnxruntime-node 1.24+ EP availability by platform (npm package):
   *   Windows x64: WebGPU, DML, CPU
   *   Linux x64:   WebGPU, CUDA (requires cuDNN v12), CPU
   *   macOS:       WebGPU, CPU (CoreML available but not via transformers.js)
   *
   * WebGPU is the cross-platform GPU EP (works on all three platforms).
   * DML is Windows-only. CUDA is Linux-only in the npm package.
   * CUDA is NOT available on Windows via npm — the onnxruntime.dll on Windows
   * is built without the CUDA execution provider.
   */
  private getDeviceChain(): string[] {
    return embeddingDeviceChain(this.embeddingMode, this.deviceConfig);
  }

  // ─── Module identity and log-level ownership (§6.4, C-06) ──

  /**
   * Bind the exact in-memory Transformers and ORT module objects to the realm
   * guard, and configure the model cache. Runs once per realm, before the first
   * factory/ORT session construction.
   */
  private async bindLoggingOwnership(guard: EmbeddingRealmGuard, token: number): Promise<void> {
    if (guard.isLoggingOwnershipBound()) return;
    try {
      const hfModule = await import('@huggingface/transformers');
      const ortModule = await import('onnxruntime-node');
      const { homedir } = await import('node:os');

      const hfEnv = (hfModule as unknown as { env: Record<string, unknown> }).env;
      const logLevel = (hfModule as unknown as { LogLevel: Record<string, number> }).LogLevel;
      const ortEnv = (ortModule as unknown as { env: Record<string, unknown> }).env;

      if (this.brokerModelPath !== null) {
        // Transformers 4.0.1 consults caches BEFORE the absolute local path.
        // Disable all model-cache substitution and remote lookup in the worker.
        // No cacheDir/localModelPath derivation from child XDG_CACHE_HOME is used.
        hfEnv.allowLocalModels = true;
        hfEnv.allowRemoteModels = false;
        hfEnv.useFSCache = false;
        hfEnv.useBrowserCache = false;
        hfEnv.useCustomCache = false;
        hfEnv.experimental_useCrossOriginStorage = false;
        if (!this.brokerLoaderReady(hfEnv)) throw new Error('broker loader setup failed');
      } else {
        // Explicit in-process rollback retains its existing cache/download behavior.
        const cacheBase = process.env.XDG_CACHE_HOME
          || (process.platform === 'win32'
            ? (process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'))
            : join(homedir(), '.cache'));
        hfEnv.cacheDir = join(cacheBase, 'sams', 'models');
      }

      // AUDIT N-03: bind ownership ONLY after every setup step has succeeded.
      //
      // Binding previously preceded the `cacheDir` assignment, so a throwing
      // assignment emitted P-03 and left ownership BOUND. The later preflight
      // then passed against the already-bound objects and the model factory was
      // invoked after a setup failure — contrary to this class's own §6.4
      // contract that setup failure invokes no factory/pipe.
      //
      // Binding last makes the failure state explicit through existing
      // machinery rather than a new flag: an unbound guard fails the preflight
      // with `not_bound`, which already blocks factory/pipe and accounts
      // exactly one failure for the admitted operation.
      guard.bindLoggingOwnership({
        transformers: hfModule as unknown as object,
        transformersEnv: hfEnv,
        // LogLevel.NONE (50) exported by that exact Transformers module instance.
        // Setting it propagates to the directly imported ORT module's env as
        // 'fatal', which 6.4 step 4 independently reads back.
        logLevelNone: logLevel.NONE,
        ort: ortModule as unknown as object,
        ortEnv,
      });
      // Site 2 — allowlisted rewrite: the resolved cacheDir is removed completely.
      samsDebug.info('embedding', 'embedding_cache_configured', { operation: token });
    } catch {
      // Site 3 — allowlisted rewrite: typed template plus opaque operation ID
      // only. The caught object is never inspected, logged, or coerced.
      samsDebug.warn('embedding', 'embedding_logging_setup_failed', { operation: token });
    }
  }

  private brokerLoaderReady(env: Record<string, unknown>): boolean {
    return env.allowLocalModels === true && env.allowRemoteModels === false
      && env.useFSCache === false && env.useBrowserCache === false && env.useCustomCache === false
      && env.experimental_useCrossOriginStorage === false;
  }

  /**
   * §6.4 — run immediately before EVERY factory invocation and every
   * warmup/scalar/batch/sub-batch `pipe(...)` invocation. Fails closed: on
   * identity, setup, or either read-back failure, no factory/pipe is invoked
   * and exactly one failure is accounted for the already-admitted public
   * operation (§6.7).
   *
   * MF-06 RESOLVED by Rev 25/26 — through DELETION, not wiring. The former
   * per-invocation integrity comparison is gone, and with it `expectedIntegrity`,
   * `setExpectedIntegrity()`, and the `integrity_mismatch` reason code. §12.5
   * item 10 now forbids all of them by name, and §6.2 states the guard holds
   * "no expected digest, integrity string, raw path, or `exclusivity-proof
   * state` field".
   *
   * The defect was that both operands derived `transformers:${hfEnv.version}`
   * from the same live module, so the check could never fail — an assertion
   * whose passing was not evidence of the property it named. The CP was the
   * defective party: it demanded a comparison against "evidence frozen by the
   * passing release census" while defining no channel by which that evidence
   * could reach a running process (§10.8 forbids a config key; the census
   * record is a relay document).
   *
   * Rev 26 §6.4 separates three previously-conflated layers: configured-build,
   * plugin, lock and runtime-bundle digests are EXTERNAL release evidence;
   * module objects are captured at BIND time; and only identity plus log-level
   * read-back run per invocation. Rev 26 also discloses the residual this
   * leaves — a running process cannot self-detect that its resident closure has
   * diverged from the audited census. That provenance property is owned by
   * release discipline and re-census, not by runtime code, and is distinct from
   * the suppression property these checks do prove.
   */
  private async assertLoggingOwnership(
    guard: EmbeddingRealmGuard,
  ): Promise<{ ok: true } | { ok: false; reason: LoggingOwnershipFailure }> {
    try {
      const hfModule = await import('@huggingface/transformers');
      const ortModule = await import('onnxruntime-node');
      if (this.brokerModelPath !== null
        && !this.brokerLoaderReady((hfModule as unknown as { env: Record<string, unknown> }).env)) {
        return { ok: false, reason: 'setup_failed' };
      }
      return guard.assertLoggingOwnership({
        transformers: hfModule as unknown as object,
        ort: ortModule as unknown as object,
      });
    } catch {
      // Never log the setup exception itself.
      return { ok: false, reason: 'setup_failed' };
    }
  }

  // ─── Pipeline acquisition (§6.3, §6.5) ────────────────────

  /**
   * Get or create the transformers pipeline for the ADMITTED owner.
   *
   * Construction is realm-owned from before any factory/payload-bearing wait
   * until its Promise settles, and has no new deadline (DD-04): initialization
   * and model download remain outside any active timeout. What CP-062 adds is
   * only that nonsettlement becomes observable through the ownership watchdog.
   *
   * No concurrent public caller may join an initialization Promise owned by
   * another operation — a non-null `pipelinePromise` whose ownership does not
   * match is an invariant violation/busy condition, not a shared wait (§6.5).
   */
  private async getPipelineForOwner(guard: EmbeddingRealmGuard, token: number): Promise<any> {
    if (this.pipeline) return this.pipeline;
    if (this.pipelinePromise !== null && this.pipelinePromiseOwner !== token) return null;
    if (this.pipelinePromise !== null) return this.pipelinePromise;

    this.pipelinePromiseOwner = token;
    this.pipelinePromise = this.acquirePipeline(guard, token);
    try {
      return await this.pipelinePromise;
    } finally {
      this.pipelinePromise = null;
      this.pipelinePromiseOwner = null;
    }
  }

  /**
   * Invokes a native/dependency call so a SYNCHRONOUS throw becomes a rejected
   * Promise (R-03).
   *
   * Every `observeSettlement(...)` call site evaluates its invocation argument
   * BEFORE the guard receives anything. A synchronous throw therefore escaped
   * observation, classification, breaker accounting and generation cleanup —
   * the exact device-loss case included, since `observeSettlement` is what
   * classifies a rejection. Routing invocation through here makes the
   * synchronous and asynchronous paths identical from the guard's point of
   * view, so the existing `!ok` branches perform cleanup unchanged.
   */
  private invokeObservable<T>(invoke: () => T): Promise<T> {
    try {
      return Promise.resolve(invoke());
    } catch (err) {
      // AUDIT N-02: preserve the thrown value EXACTLY, whatever its type.
      //
      // This previously coerced a non-`Error` throw into
      // `new Error('synchronous invocation failure')`, which destroyed the
      // signal it exists to carry: the §6.8 classifier deliberately inspects
      // primitive string roots, so a synchronous `throw '[Device] is lost'`
      // was replaced by a generic Error and the realm stayed NONTERMINAL —
      // while the otherwise identical rejected primitive Promise terminalized.
      // The coercion contradicted this method's own purpose, stated above, of
      // making the synchronous and asynchronous paths identical to the guard.
      return Promise.reject(err);
    }
  }

  private async acquirePipeline(guard: EmbeddingRealmGuard, token: number): Promise<any> {
    this.brokerOptions?.onPhase?.('loading');
    const deviceChain = this.getDeviceChain();

    for (const device of deviceChain) {
      // Rule 7 — every provider call consults realm terminal state before
      // construction/warmup/inference.
      if (guard.isTerminal()) return null;

      // Rule 1 — set attemptedDevice BEFORE invoking construction for this device.
      const generation = guard.openGeneration();
      guard.noteAttemptedDevice(generation, device);
      guard.setOperationGeneration(token, generation);
      guard.advancePhase(token, 'factory');

      const constructionContext: ClassifierContext = {
        kind: 'construction', attemptedDevice: device, activeDevice: null,
      };

      // fp16 is GPU-optimized (SimplifiedLayerNormFusion, etc.) and fails on
      // the CPU execution provider. Use q8 for CPU — full integer quantization
      // that the CPU EP handles natively. Both produce 768-dim normalized vectors.
      const dtype = device === 'cpu' ? 'q8' : 'fp16';

      const ownership = await this.assertLoggingOwnership(guard);
      if (!ownership.ok) {
        samsDebug.warn('embedding', 'embedding_logging_ownership_failed', {
          reason: ownership.reason, operation: token, generation,
        });
        // AUDIT FINDING MF-10 — delete the metadata this attempt created.
        // `openGeneration()`/`noteAttemptedDevice()` above registered an
        // `initializing` record whose weak placeholder always dereferences to
        // undefined, and `pruneDeadGenerations()` deliberately SKIPS every
        // `initializing` record. Returning without this leaked one permanently
        // per preflight failure — unbounded accumulation, §11.3 item 12.
        guard.unregisterGeneration(generation);
        return null;
      }

      const { pipeline } = await import('@huggingface/transformers');
      // R-03 — the factory INVOCATION is evaluated before `observeSettlement`
      // sees anything, so a synchronous throw would skip observation,
      // classification and the `initializing` generation cleanup below.
      const construction = this.invokeObservable(() =>
        (pipeline as unknown as (...args: unknown[]) => Promise<unknown>)(
          'feature-extraction', this.brokerModelPath ?? this.modelId,
          { dtype, device, ...(this.brokerModelPath === null ? {} : { local_files_only: true }) } as unknown,
        ));
      const constructed = await guard.observeSettlement(token, construction, constructionContext);

      if (!constructed.ok) {
        if (guard.isTerminal()) return null;
        // Rule 11 — no concrete pipeline was returned, so SAMS has no object to
        // register, retain, release, or otherwise control. A documented residual.
        guard.noteConstructionResidual(generation);
        const remaining = deviceChain.slice(deviceChain.indexOf(device) + 1);
        if (remaining.length > 0) {
          // Site 7 — allowlisted rewrite: fixed template, finite device enums.
          // The interpolated device name and the raw error are both removed.
          samsDebug.info('embedding', 'embedding_device_unavailable_trying_next', {
            attemptedDevice: device, remaining,
          });
        } else {
          // Site 8 — allowlisted rewrite: attempted-device count/enums only.
          samsDebug.info('embedding', 'embedding_all_devices_unavailable', {
            triedDevices: deviceChain, triedCount: deviceChain.length,
          });
        }
        continue;
      }

      const pipe = constructed.value as any;

      // Rule 2 — register the concrete pipeline weakly IMMEDIATELY, before warmup.
      guard.registerGeneration(generation, pipe as object, device);
      guard.attachOperationPipeline(token, pipe);
      guard.advancePhase(token, 'warmup');
      this.brokerOptions?.onPhase?.('warmup');

      // Warmup inference: absorbs device-specific compilation cost.
      // DML graph compilation on first inference can take 5-30s.
      // Without warmup, the first real embedDocument() call would timeout
      // at 2s, trip the circuit breaker, and silently fail all subsequent calls.
      const warmupStart = Date.now();
      const warmupContext: ClassifierContext = {
        kind: 'warmup', attemptedDevice: device, activeDevice: null,
      };
      const warmupOwnership = await this.assertLoggingOwnership(guard);
      if (!warmupOwnership.ok) {
        samsDebug.warn('embedding', 'embedding_logging_ownership_failed', {
          reason: warmupOwnership.reason, operation: token, generation,
        });
        // AUDIT FINDING MF-10 — the concrete pipeline was registered at
        // `registerGeneration` above, so this failure must unregister it just
        // as the genuine warmup failure below does. Leaving it behind kept
        // warmup metadata contrary to the generic-failure cleanup rule
        // (§6.3 rule 6; §16.1 criteria 7 and 8).
        guard.unregisterGeneration(generation);
        return null;
      }
      // R-03 — same hazard as the factory: a synchronous throw from `pipe(...)`
      // would leave the concrete generation registered above and skip
      // classification. This is also the seam that makes P-08 reachable, which
      // my round-7 ledger wrongly called impossible.
      const warmup = guard.observeSettlement(
        token,
        this.invokeObservable(() => pipe(prepareDocumentInput('warmup'), { pooling: 'mean', normalize: true })),
        warmupContext,
      );
      const warmedUp = await warmup;

      if (!warmedUp.ok) {
        if (guard.isTerminal()) return null;
        // Site 5 — allowlisted rewrite: device, opaque IDs, duration bucket.
        // The raw error is removed.
        samsDebug.warn('embedding', 'embedding_warmup_failed', {
          device, operation: token, generation,
          ...debugOnly({ durationBucket: durationBucket(Date.now() - warmupStart) }),
        });
        // Rule 6 — unregister the failed generation's weak metadata AFTER
        // settlement, preserving baseline local-reference lifetime. No guard
        // strong retention is added and no release/dispose is called.
        guard.unregisterGeneration(generation);
        continue;
      }

      // Site 4 — allowlisted rewrite: device plus bounded elapsed bucket.
      samsDebug.info('embedding', 'embedding_warmup_complete', {
        device,
        ...debugOnly({ durationBucket: durationBucket(Date.now() - warmupStart) }),
      });

      if (guard.isTerminal()) return null;
      guard.markGenerationReady(generation, device);
      this.pipeline = pipe;
      this._activeDevice = device;
      // Immutable for this one loaded pipeline. Failed identification leaves
      // vectors unattributed/pending, never a guessed manifest from a later call.
      try {
        const binding = bindingForProvider(device as 'cpu' | 'webgpu');
        const root = this.brokerModelPath ?? join(process.env.XDG_CACHE_HOME
          || (process.platform === 'win32' ? (process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'))
            : join(homedir(), '.cache')), 'sams', 'models', ...this.modelId.split('/'));
        this.loadedAttribution = binding ? Object.freeze({ binding: `${binding.executionProvider}/${binding.dtype}`,
          modelArtifactManifest: closureDigest(root, modelClosureFor(binding)),
          tokenizerArtifactManifest: closureDigest(root, ['tokenizer.json', 'tokenizer_config.json']) }) : null;
      } catch { this.loadedAttribution = null; }
      // Site 6 — allowlisted rewrite: fixed model ID, device, dtype, configured
      // device enum. No path or artifact location.
      samsDebug.info('embedding', 'embedding_model_loaded', {
        model: this.modelId, device, dtype, configuredDevice: this.deviceConfig,
      });
      return this.pipeline;
    }

    // All devices failed — FTS5-only degradation
    return null;
  }

  // ─── Circuit breaker (§6.5 step 3) ────────────────────────

  /**
   * PURE snapshot — never mutates, so it is safe to call from any context.
   * Split from the admitted transition below because §6.5 forbids a busy or
   * terminal caller from resetting cooldown through a mutating helper.
   */
  private isCircuitBreakerOpenPure(): boolean {
    if (this.consecutiveFailures < NomicEmbeddingProvider.MAX_CONSECUTIVE_FAILURES) return false;
    return Date.now() < this.disabledUntil;
  }

  /**
   * Admitted transition — ONLY the realm owner may reach this, and only it may
   * perform the ordinary cooldown reset (§6.5 step 4, §6.7).
   */
  private isCircuitBreakerOpenAdmitted(): boolean {
    if (this.consecutiveFailures < NomicEmbeddingProvider.MAX_CONSECUTIVE_FAILURES) {
      return false;
    }
    // Check cooldown
    if (Date.now() >= this.disabledUntil) {
      // Reset and allow retry
      this.consecutiveFailures = 0;
      this.disabledUntil = 0;
      return false;
    }
    return true;
  }

  private cooldownRemaining(): number {
    return Math.max(0, this.disabledUntil - Date.now());
  }

  /**
   * Record a failure and potentially trip the circuit breaker.
   * Threshold and cooldown are unchanged: exactly three consecutive failures
   * and 60 seconds (§6.7).
   */
  private recordFailure(): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= NomicEmbeddingProvider.MAX_CONSECUTIVE_FAILURES) {
      this.disabledUntil = Date.now() + NomicEmbeddingProvider.CIRCUIT_BREAKER_COOLDOWN_MS;
    }
  }

  /**
   * Record a success — resets failure counter.
   */
  private recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  /** Account exactly one failure for this operation, never twice (§6.7). */
  private accountFailureOnce(guard: EmbeddingRealmGuard, token: number): void {
    if (guard.isFailureAccounted(token)) return;
    this.recordFailure();
    guard.markFailureAccounted(token);
  }

  private truncateDocumentText(text: string): string {
    return text.length > MAX_CHARS_PER_TEXT ? text.substring(0, MAX_CHARS_PER_TEXT) : text;
  }

  private getBatchTimeoutMs(batchSize: number): number {
    return Math.min(2000 + 500 * Math.ceil(batchSize / 16), 8000);
  }

  private isWebGpuActive(): boolean {
    return this.activeDevice === 'webgpu';
  }

  private isWebGpuBufferOverflow(error: unknown): boolean {
    if (!this.isWebGpuActive()) return false;
    const message = error instanceof Error ? error.message : String(error);
    // Match buffer-overflow-specific validation errors only — not all WebGPU validation errors.
    // A shader compilation or bind group mismatch should NOT trigger batch bisection.
    return /exceeds the max buffer size limit/i.test(message)
      || /buffer size \(\d+\) exceeds/i.test(message)
      || /max buffer size/i.test(message);
  }

  private planDocumentBatches(truncatedTexts: string[]): Array<{ texts: string[]; lengths: number[] }> {
    if (truncatedTexts.length === 0) return [];

    if (!this.isWebGpuActive()) {
      return [{
        texts: truncatedTexts.map(prepareDocumentInput),
        lengths: truncatedTexts.map(text => text.length),
      }];
    }

    const batches: Array<{ texts: string[]; lengths: number[] }> = [];
    let currentTexts: string[] = [];
    let currentLengths: number[] = [];
    let currentLongest = 0;

    for (const truncated of truncatedTexts) {
      const textLength = Math.max(truncated.length, 1);
      const nextSize = currentTexts.length + 1;
      const nextLongest = Math.max(currentLongest, textLength);
      const exceedsBudget = nextSize * nextLongest > WEBGPU_BATCH_CHAR_BUDGET;
      const exceedsMaxBatch = nextSize > EMBEDDING_MAX_BATCH_SIZE;

      if (currentTexts.length > 0 && (exceedsBudget || exceedsMaxBatch)) {
        batches.push({ texts: currentTexts, lengths: currentLengths });
        currentTexts = [];
        currentLengths = [];
        currentLongest = 0;
      }

      currentTexts.push(prepareDocumentInput(truncated));
      currentLengths.push(textLength);
      currentLongest = Math.max(currentLongest, textLength);
    }

    if (currentTexts.length > 0) {
      batches.push({ texts: currentTexts, lengths: currentLengths });
    }

    return batches;
  }

  /**
   * Execute one sub-batch under the SAME admission token. The token is never
   * released or reacquired between planning levels or sub-batches, and
   * sub-batches are never dispatched concurrently (§6.5).
   */
  private async executeDocumentBatch(
    guard: EmbeddingRealmGuard,
    token: number,
    pipe: any,
    prefixedTexts: string[],
  ): Promise<Float32Array[]> {
    const timeoutMs = this.getBatchTimeoutMs(prefixedTexts.length);
    const context: ClassifierContext = {
      kind: 'inference', attemptedDevice: null, activeDevice: this._activeDevice,
    };

    const ownership = await this.assertLoggingOwnership(guard);
    if (!ownership.ok) {
      throw new Error('sams_embedding_logging_ownership_failed');
    }

    // §6.5 step 7 — invoke and attach fulfillment/rejection handlers immediately.
    const settled = guard.observeSettlement(
      token,
      Promise.resolve(pipe(prefixedTexts, { pooling: 'mean', normalize: true })),
      context,
    );

    const raced = await Promise.race([
      settled,
      new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), timeoutMs)),
    ]);

    if (raced === TIMED_OUT) {
      // The timer does not cancel `pipe(...)`; the token remains owned until the
      // opaque Promise actually settles (§6.6).
      guard.notePublicTimeout(token);
      throw new Error('sams_embedding_batch_timeout');
    }
    if (!raced.ok) throw raced.error;

    const result = raced.value as any;
    const dims = this.dimensions;
    if (result.dims[0] !== prefixedTexts.length || result.dims[1] !== dims) {
      // Site 13 companion — typed static: no dimensions or raw result.
      throw new Error('sams_embedding_batch_dimension_mismatch');
    }

    const flatData: Float32Array = result.data instanceof Float32Array
      ? result.data
      : new Float32Array(result.data);

    if (flatData.length !== prefixedTexts.length * dims) {
      throw new Error('sams_embedding_batch_flat_size_mismatch');
    }

    const vectors: Float32Array[] = [];
    for (let i = 0; i < prefixedTexts.length; i++) {
      vectors.push(new Float32Array(flatData.buffer, flatData.byteOffset + i * dims * 4, dims));
    }
    return vectors;
  }

  private async executeDocumentBatchWithFallback(
    guard: EmbeddingRealmGuard,
    token: number,
    pipe: any,
    prefixedTexts: string[],
    lengths: number[],
  ): Promise<Float32Array[]> {
    try {
      return await this.executeDocumentBatch(guard, token, pipe, prefixedTexts);
    } catch (err) {
      // Exact device loss takes precedence over overflow handling: if the guard
      // has gone terminal, never split and never retry (§6.8 precedence).
      if (guard.isTerminal()) throw err;

      if (this.isWebGpuBufferOverflow(err) && prefixedTexts.length > 1) {
        const splitAt = Math.ceil(prefixedTexts.length / 2);
        // Site 9 — allowlisted rewrite: batch counts, next counts, and the
        // debug-only bounded max truncated UTF-16 unit count, which is justified
        // solely to verify the native safety split. The raw error is removed.
        samsDebug.warn('embedding', 'embedding_webgpu_overflow_split', {
          batchSize: prefixedTexts.length,
          nextBatchSizes: [splitAt, prefixedTexts.length - splitAt],
          ...debugOnly({ maxTruncatedUtf16Units: boundedMaxTextUnits(lengths) }),
        });

        const left = await this.executeDocumentBatchWithFallback(
          guard, token, pipe,
          prefixedTexts.slice(0, splitAt),
          lengths.slice(0, splitAt),
        );
        const right = await this.executeDocumentBatchWithFallback(
          guard, token, pipe,
          prefixedTexts.slice(splitAt),
          lengths.slice(splitAt),
        );
        return [...left, ...right];
      }

      throw err;
    }
  }

  /**
   * Core embedding logic with realm admission, timeout, and circuit breaker.
   */
  private async embed(text: string, prefix: string, timeoutMs: number): Promise<Float32Array | null> {
    const guard = getEmbeddingRealmGuard();

    // §6.5 step 1 — pure terminal/ownership inspection and admission BEFORE any
    // mutating breaker query, getPipeline(), pipelinePromise join, payload wait,
    // factory, or pipe. Step 2 — a busy or terminal caller returns immediately
    // and mutates nothing.
    const admission = guard.admit(this.pipeline ? 'inference' : 'factory');
    if (!admission.admitted) return null;
    const token = admission.token;

    try {
      // §6.5 steps 3–4 — only the admitted owner inspects the breaker, and only
      // it may perform the ordinary cooldown reset.
      if (this.isCircuitBreakerOpenAdmitted()) {
        // Site 10 — allowlisted rewrite: failure count plus bounded
        // cooldown-remaining bucket. The absolute `disabledUntil` is removed.
        samsDebug.warn('embedding', 'embedding_scalar_breaker_open', {
          consecutiveFailures: this.consecutiveFailures,
          cooldownRemainingBucket: cooldownRemainingBucket(this.cooldownRemaining()),
        });
        return null;
      }

      // §6.4 — the closed-world ownership interval begins BEFORE the first
      // factory/ORT session construction and covers every later invocation, so
      // binding happens at the start of the public operation rather than only
      // during acquisition. Idempotent per realm.
      await this.bindLoggingOwnership(guard, token);

      const pipe = await this.getPipelineForOwner(guard, token);
      if (!pipe) {
        if (guard.isTerminal()) return null;
        // Site 11 — retained static: fixed template only.
        samsDebug.warn('embedding', 'embedding_pipeline_unavailable');
        // All-device acquisition exhaustion records exactly once, after the full
        // device chain — not once per attempt (§6.7).
        this.accountFailureOnce(guard, token);
        return null;
      }
      if (guard.isTerminal()) return null;

      guard.advancePhase(token, 'inference');
      guard.attachOperationPipeline(token, pipe);

      // §6.5 step 6 — object identity, NONE set/read-back, and exact
      // directly imported ORT `env.logLevel === 'fatal'`, immediately before the
      // invocation. Fails closed with exactly one accounted failure.
      const ownership = await this.assertLoggingOwnership(guard);
      if (!ownership.ok) {
        samsDebug.warn('embedding', 'embedding_logging_ownership_failed', {
          reason: ownership.reason, operation: token,
        });
        this.accountFailureOnce(guard, token);
        return null;
      }

      // Pre-truncate text — transformers.js v4 ignores max_length for feature-extraction
      const truncatedText = this.truncateDocumentText(text);
      const context: ClassifierContext = {
        kind: 'inference', attemptedDevice: null, activeDevice: this._activeDevice,
      };
      const started = Date.now();

      // §6.5 step 7 — invoke, then attach handlers immediately. The guard's
      // settlement handler is attached before the race below, so its terminal
      // classification has already been applied when this code inspects it.
      const settled = guard.observeSettlement(
        token,
        Promise.resolve(pipe(prefix === QUERY_PREFIX ? prepareQueryInput(truncatedText)
          : prepareDocumentInput(truncatedText), { pooling: 'mean', normalize: true })),
        context,
      );

      // Race inference against the existing timeout — placement preserved (§6.6).
      const raced = await Promise.race([
        settled,
        new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), timeoutMs)),
      ]);

      if (raced === TIMED_OUT) {
        guard.notePublicTimeout(token);
        this.accountFailureOnce(guard, token);
        // Site 12 — allowlisted rewrite: timeout class/configured budget, opaque
        // operation ID, duration bucket. `textLength` is removed as unnecessary.
        samsDebug.warn('embedding', 'embedding_scalar_timeout', {
          timeoutBudgetMs: timeoutMs, operation: token,
          ...debugOnly({ durationBucket: durationBucket(Date.now() - started) }),
        });
        return null;
      }

      if (!raced.ok) {
        if (guard.isTerminal()) {
          // Exact classified WebGPU loss: realm terminal, no generic count.
          return null;
        }
        this.accountFailureOnce(guard, token);
        // Site 14 — allowlisted rewrite: finite classifier result, device,
        // opaque IDs, failure count. The raw error and `textLength` are removed.
        samsDebug.warn('embedding', 'embedding_scalar_inference_error', {
          classification: 'generic', device: this._activeDevice, operation: token,
          consecutiveFailures: this.consecutiveFailures,
        });
        return null;
      }

      // Extract Float32Array from pipeline output
      const result = raced.value as any;
      const data = result?.data ?? result?.tolist?.()[0];
      if (!data) {
        // Site 13 — retained typed static: fixed reason only, no dimensions or
        // raw result.
        samsDebug.warn('embedding', 'embedding_malformed_output');
        this.accountFailureOnce(guard, token);
        return null;
      }

      // A late result from a fenced generation is never published (§6.9 step 5).
      if (guard.isTerminal()) return null;

      const vec = data instanceof Float32Array ? data : new Float32Array(data);
      this.recordSuccess();
      if (this.loadedAttribution && vectorContractViolation([vec], { normalize: true }) === null) {
        this.lastProducedAttributionValue = this.loadedAttribution;
      }
      return vec;
    } catch (err) {
      // AUDIT FINDING 14 - restores the baseline `catch` this method lost.
      //
      // Every ANTICIPATED failure above returns null explicitly, but a
      // SYNCHRONOUS throw has no such path: `getPipelineForOwner`, the factory,
      // warmup, the `pipe(...)` invocation itself, `result?.tolist?.()[0]`, or
      // `new Float32Array(data)` can all throw before any promise exists. With
      // only a `finally`, such a throw escaped as a REJECTED PROMISE - breaking
      // the `Promise<Float32Array | null>` contract every SAMS caller depends
      // on (11.1's null-on-failure row, 11.3 item 18) and bypassing containment,
      // breaker accounting, and the availability condition entirely.
      //
      // `observeSettlement` classifies rejections of the opaque promise, but it
      // never sees a synchronous throw, so this path must classify for itself -
      // otherwise a real device loss raised synchronously would be absorbed as
      // an ordinary error and skip terminal containment.
      if (guard.isTerminal()) {
        // Containment already ran and already accounted for it (6.7).
        return null;
      }

      const classification = classifyEmbeddingError(err, {
        kind: 'inference', attemptedDevice: null, activeDevice: this._activeDevice,
      });

      if (classification.kind === 'webgpu_device_lost') {
        // Exact classified WebGPU loss: realm terminal, NO generic count (6.7,
        // 6.9). Fencing, promotion and the condition are the guard's to apply.
        guard.enterTerminal(classification.signal, token);
        return null;
      }

      this.accountFailureOnce(guard, token);
      // Typed diagnostic only - the raw error never reaches a payload (7.1).
      samsDebug.warn('embedding', 'embedding_scalar_synchronous_error', {
        classification: 'generic', device: this._activeDevice, operation: token,
        consecutiveFailures: this.consecutiveFailures,
      });
      return null;
    } finally {
      // The provider will invoke no further opaque promise under this token.
      // Ownership releases only if every promise it actually invoked has settled
      // and the realm is non-terminal — so a never-settling operation retains
      // the realm until process replacement (§6.5, §6.6).
      guard.completeOperation(token);
    }
  }

  /** Embed document text for indexing (prefix: search_document: ) */
  async embedDocument(text: string): Promise<Float32Array | null> {
    return this.embed(text, DOCUMENT_EMBED_PREFIX, EMBEDDING_DOCUMENT_TIMEOUT_MS);
  }

  /** Embed query text for retrieval (prefix: search_query: ) */
  async embedQuery(text: string): Promise<Float32Array | null> {
    return this.embed(text, QUERY_PREFIX, EMBEDDING_QUERY_TIMEOUT_MS);
  }

  async embedDocumentAttributed(text: string): Promise<ReportedEmbedding> {
    const vector = await this.embedDocument(text);
    const attribution = vector === null ? null : this.loadedAttribution;
    return { vector, binding: attribution?.binding ?? null, attribution };
  }
  async embedQueryAttributed(text: string): Promise<ReportedEmbedding & { miss?: 'refused' }> {
    const vector = await this.embedQuery(text);
    const attribution = vector === null ? null : this.loadedAttribution;
    return { vector, binding: attribution?.binding ?? null, attribution,
      ...(vector === null ? { miss: 'refused' as const } : {}) };
  }
  async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    const vectors = await this.embedDocumentBatch(texts);
    const attribution = this.loadedAttribution;
    return { vectors, bindings: vectors.map(v => v === null ? null : attribution?.binding ?? null),
      attributions: vectors.map(v => v === null ? null : attribution) };
  }

  /**
   * Batch embed multiple document texts in a single GPU dispatch (CP-025).
   * The transformers.js pipeline natively accepts string[] — this sends all
   * texts to the GPU in one call, amortizing CPU↔GPU dispatch overhead.
   *
   * Circuit breaker applies per-batch: one failed batch = one failure count.
   * Timeout: capped affine formula — min(2000 + 500 * ceil(N/16), 8000).
   *
   * CP-062: ONE admission token owns the entire batch operation — initial
   * safety planning, every recursive max-buffer split, every sequential
   * sub-batch Promise, and result assembly/discard. The token is never released
   * or reacquired between planning levels or sub-batches.
   *
   * @param texts - Array of raw text strings (no prefix — method prepends search_document:)
   * @returns Array of Float32Array | null, same length as input
   */
  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    if (texts.length === 0) return [];
    if (texts.length === 1) return [await this.embedDocument(texts[0])];

    const guard = getEmbeddingRealmGuard();
    const admission = guard.admit(this.pipeline ? 'inference' : 'factory');
    if (!admission.admitted) return texts.map(() => null);
    const token = admission.token;

    // Hoisted so the outer catch below can report the effective item count.
    let effectiveTexts: string[] = texts;

    try {
      // Safety clamp — callsites should already limit, but enforce ceiling here
      if (texts.length > EMBEDDING_MAX_BATCH_SIZE) {
        // Site 15 — allowlisted rewrite: requested and maximum ITEM counts only.
        // These are scheduler/provider bounds, not content lengths.
        samsDebug.warn('embedding', 'embedding_batch_size_clamped', {
          requested: texts.length, max: EMBEDDING_MAX_BATCH_SIZE,
        });
      }
      effectiveTexts = texts.length > EMBEDDING_MAX_BATCH_SIZE
        ? texts.slice(0, EMBEDDING_MAX_BATCH_SIZE)
        : texts;

      if (this.isCircuitBreakerOpenAdmitted()) {
        // Site 16 — allowlisted rewrite: effective item count, failure count,
        // bounded cooldown-remaining bucket. No absolute time.
        samsDebug.warn('embedding', 'embedding_batch_breaker_open', {
          batchSize: effectiveTexts.length,
          consecutiveFailures: this.consecutiveFailures,
          cooldownRemainingBucket: cooldownRemainingBucket(this.cooldownRemaining()),
        });
        return texts.map(() => null);  // Return null for ALL original texts
      }

      // §6.4 — bind before any invocation, not only during acquisition.
      await this.bindLoggingOwnership(guard, token);

      const pipe = await this.getPipelineForOwner(guard, token);
      if (!pipe) {
        if (guard.isTerminal()) return texts.map(() => null);
        this.accountFailureOnce(guard, token);
        return texts.map(() => null);
      }
      if (guard.isTerminal()) return texts.map(() => null);

      guard.advancePhase(token, 'inference');
      guard.attachOperationPipeline(token, pipe);

      const vectors: (Float32Array | null)[] = [];

      const truncatedTexts = effectiveTexts.map(text => this.truncateDocumentText(text));
      const plannedBatches = this.planDocumentBatches(truncatedTexts);

      if (this.isWebGpuActive() && plannedBatches.length > 1) {
        // Site 17 — allowlisted rewrite: requested/planned item counts, fixed
        // char budget, and the debug-only bounded max truncated UTF-16 unit
        // count, justified solely to verify the `N × longest` planner decision.
        samsDebug.info('embedding', 'embedding_webgpu_planned_split', {
          requestedBatchSize: effectiveTexts.length,
          plannedBatchSizes: plannedBatches.map(batch => batch.texts.length),
          charBudget: WEBGPU_BATCH_CHAR_BUDGET,
          ...debugOnly({
            maxTruncatedUtf16Units: boundedMaxTextUnits(truncatedTexts.map(text => text.length)),
          }),
        });
      }

      for (const batch of plannedBatches) {
        // Sequential only: the next sub-batch is invoked only after the
        // previous sub-batch's opaque Promise has settled (§6.5).
        const batchVectors = await this.executeDocumentBatchWithFallback(
          guard, token, pipe, batch.texts, batch.lengths,
        );
        for (const vector of batchVectors) {
          vectors.push(vector);
        }
      }

      if (guard.isTerminal()) return texts.map(() => null);

      // If we clamped, pad remaining positions with null
      while (vectors.length < texts.length) {
        vectors.push(null);
      }

      this.recordSuccess();
      if (this.loadedAttribution && vectors.some(v => v !== null && vectorContractViolation([v], { normalize: true }) === null)) {
        this.lastProducedAttributionValue = this.loadedAttribution;
      }
      return vectors;
    } catch (err) {
      // AUDIT FINDING R-03. This method previously had only `try/finally`, and
      // its single inner catch recorded a generic P-22 failure without ever
      // CLASSIFYING. Two distinct defects followed:
      //
      //  1. a synchronous throw or rejection from `bindLoggingOwnership`,
      //     `getPipelineForOwner`, truncation or planning escaped as a REJECTED
      //     PROMISE, breaking the `Promise<(Float32Array | null)[]>` contract
      //     every SAMS caller depends on (§11.1's null-on-failure row, §11.3
      //     item 18) and bypassing containment entirely;
      //  2. a synchronous `[Device] is lost` from the batch pipe returned
      //     all-null while leaving the realm IDLE and NONTERMINAL — the exact
      //     case CP-062 exists to contain, arriving through the other door.
      //     The scalar path has classified since the MF-14 fix; batch never did,
      //     because that fix confirmed batch RETAINED its catch and stopped
      //     there without checking whether the catch classified.
      //
      // One outer catch now spans acquisition, planning and every sub-batch, so
      // the diagnostic census keeps exactly one P-22 emission site rather than
      // gaining a second (§7.2's re-census obligation).
      if (guard.isTerminal()) {
        // Exact device loss or generic operational batch failure returns
        // original-length all-null and discards partial split results (C-07).
        return texts.map(() => null);
      }

      const classification = classifyEmbeddingError(err, {
        kind: 'inference', attemptedDevice: null, activeDevice: this._activeDevice,
      });
      if (classification.kind === 'webgpu_device_lost') {
        // Exact classified WebGPU loss: realm terminal, NO generic count
        // (§6.7, §6.9). Fencing, promotion and the availability condition are
        // the guard's to apply, exactly as on the scalar path.
        guard.enterTerminal(classification.signal, token);
        return texts.map(() => null);
      }

      this.accountFailureOnce(guard, token);
      // Site 18 — allowlisted rewrite: finite classifier result, active
      // device, item count, opaque IDs, failure count. The raw error is
      // removed and no input length appears.
      samsDebug.warn('embedding', 'embedding_batch_inference_error', {
        classification: 'generic',
        activeDevice: this._activeDevice,
        batchSize: effectiveTexts.length,
        operation: token,
        consecutiveFailures: this.consecutiveFailures,
      });
      return texts.map(() => null);
    } finally {
      guard.completeOperation(token);
    }
  }
}
