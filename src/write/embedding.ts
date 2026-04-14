/**
 * Module 2 — Embedding Generation (§4.5)
 * EmbeddingProvider interface and NomicEmbeddingProvider implementation.
 *
 * ⚠ EmbeddingProvider is async — Promise<Float32Array | null> (HM-01-007)
 * ⚠ Task prefixes required — search_document: for indexing, search_query: for retrieval (HM-01-006)
 * ⚠ Circuit breaker: 3 consecutive failures → disable for 60s, then retry
 * ⚠ Device fallback chain: auto → CUDA → DML (Windows) → CPU
 */

import type { EmbeddingProvider, EmbeddingDevice } from '../types.js';
import { EMBEDDING_DOCUMENT_TIMEOUT_MS, EMBEDDING_QUERY_TIMEOUT_MS, EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_DEVICE, EMBEDDING_MAX_BATCH_SIZE } from '../constants.js';
import { samsDebug } from '../core/debug.js';

const DOCUMENT_EMBED_PREFIX = 'search_document: ';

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
const MAX_CHARS_PER_TEXT = 2048;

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

// Re-export the interface from types
export type { EmbeddingProvider };

/**
 * Nomic-embed-text-v1.5 embedding provider via @huggingface/transformers v3+.
 * Prepends task prefixes: search_document: for embedDocument, search_query: for embedQuery.
 * Returns null on timeout or circuit breaker open.
 *
 * Device selection:
 * - 'auto': tries CUDA → DML (Windows only) → CPU (cross-platform fallback)
 * - 'cuda': NVIDIA CUDA (requires CUDA Toolkit + cuDNN)
 * - 'dml': DirectML (Windows only, works with Game Ready drivers)
 * - 'cpu': ONNX Runtime CPU (requires AVX2+, graceful null on Sandy Bridge etc.)
 */
export class NomicEmbeddingProvider implements EmbeddingProvider {
  readonly dimensions = EMBEDDING_DIMENSIONS;
  readonly modelId = 'nomic-ai/nomic-embed-text-v1.5';

  private pipeline: any = null;
  private pipelinePromise: Promise<any> | null = null;
  private consecutiveFailures = 0;
  private disabledUntil: number = 0;
  private static readonly MAX_CONSECUTIVE_FAILURES = 3;
  private static readonly CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;

  /** Configured device preference */
  private readonly deviceConfig: EmbeddingDevice;
  /** The device that actually loaded successfully (set after init) */
  private _activeDevice: string | null = null;
  get activeDevice(): string | null { return this._activeDevice; }

  constructor(device: EmbeddingDevice = DEFAULT_EMBEDDING_DEVICE) {
    this.deviceConfig = device;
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
    switch (this.deviceConfig) {
      case 'auto':
        // WebGPU first (cross-platform), then platform-specific GPU, then CPU
        if (process.platform === 'win32') return ['webgpu', 'dml', 'cpu'];
        if (process.platform === 'linux') return ['webgpu', 'cuda', 'cpu'];
        return ['webgpu', 'cpu']; // macOS
      case 'webgpu':
        return ['webgpu', 'cpu'];
      case 'cuda':
        // CUDA only available on Linux — on Windows, fall through to WebGPU/DML
        if (process.platform === 'win32') {
          samsDebug.warn('embedding',
            'CUDA not available on Windows via onnxruntime-node — using WebGPU/DML instead');
          return ['webgpu', 'dml', 'cpu'];
        }
        return ['cuda', 'cpu'];
      case 'dml':
        return ['dml', 'cpu'];
      case 'cpu':
        return ['cpu'];
      default:
        return ['cpu'];
    }
  }

  /**
   * Get or create the transformers pipeline (lazy, non-blocking).
   * Tries each device in the fallback chain until one succeeds.
   * After loading, performs a warmup inference to trigger device-specific
   * compilation (DML graph compilation, CUDA kernel loading) before returning.
   * Without warmup, the first real call would likely timeout because DML
   * compilation can take 5-30 seconds on a cold start.
   * Returns null if all devices fail (triggers FTS5-only degradation).
   */
  private async getPipeline(): Promise<any> {
    if (this.pipeline) return this.pipeline;
    if (this.pipelinePromise) return this.pipelinePromise;

    this.pipelinePromise = (async () => {
      const deviceChain = this.getDeviceChain();

      // Configure transformers.js environment BEFORE any pipeline creation.
      try {
        const hfModule = await import('@huggingface/transformers');
        const hfEnv = hfModule.env;
        const { join } = await import('node:path');
        const { homedir } = await import('node:os');

        // Suppress ALL console output from transformers.js and onnxruntime.
        // transformers.js logLevel 40 = error-only (default 30 = warn).
        // onnxruntime env.logLevel 'error' suppresses native C++ stdout warnings.
        hfEnv.logLevel = 40;
        try {
          const ort = require('onnxruntime-node');
          ort.env.logLevel = 'error';
        } catch { /* ort may not be directly importable */ }

        // Stable model cache directory outside node_modules/
        const cacheBase = process.env.XDG_CACHE_HOME
          || (process.platform === 'win32'
            ? (process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'))
            : join(homedir(), '.cache'));
        hfEnv.cacheDir = join(cacheBase, 'sams', 'models');
        samsDebug.info('embedding', 'Model cache directory set', { cacheDir: hfEnv.cacheDir });
      } catch {
        samsDebug.warn('embedding', 'Failed to configure transformers.js env');
      }

      for (const device of deviceChain) {
        try {
          const { pipeline } = await import('@huggingface/transformers');

          // fp16 is GPU-optimized (SimplifiedLayerNormFusion, etc.) and fails on
          // the CPU execution provider. Use q8 for CPU — full integer quantization
          // that the CPU EP handles natively. Both produce 768-dim normalized vectors.
          const dtype = device === 'cpu' ? 'q8' : 'fp16';

          const pipe = await pipeline('feature-extraction', this.modelId, {
            dtype,
            device,
          } as any);

          // Warmup inference: absorbs device-specific compilation cost.
          // DML graph compilation on first inference can take 5-30s.
          // Without warmup, the first real embedDocument() call would timeout
          // at 2s, trip the circuit breaker, and silently fail all subsequent calls.
          const warmupStart = Date.now();
          try {
            await pipe('search_document: warmup', { pooling: 'mean', normalize: true });
            const warmupMs = Date.now() - warmupStart;
            samsDebug.info('embedding', 'Warmup inference complete', {
              device,
              warmupMs,
            });
          } catch (warmupErr) {
            const warmupMs = Date.now() - warmupStart;
            samsDebug.warn('embedding', 'Warmup failed — device loads model but cannot run inference', {
              device,
              warmupMs,
              error: warmupErr instanceof Error ? warmupErr.message : String(warmupErr),
            });
            // Device can load model but not infer — try next device
            continue;
          }

          this.pipeline = pipe;
          this._activeDevice = device;
          samsDebug.info('embedding', 'Embedding model loaded successfully', {
            model: this.modelId,
            device,
            dtype,
            configuredDevice: this.deviceConfig,
          });
          return this.pipeline;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (deviceChain.indexOf(device) < deviceChain.length - 1) {
            samsDebug.info('embedding', `Device '${device}' unavailable, trying next in chain`, {
              error: errMsg,
              remaining: deviceChain.slice(deviceChain.indexOf(device) + 1),
            });
          } else {
            samsDebug.info('embedding', 'Embedding model unavailable — operating in FTS5-only mode', {
              error: errMsg,
              triedDevices: deviceChain,
            });
          }
        }
      }

      // All devices failed — FTS5-only degradation
      this.pipelinePromise = null;
      return null;
    })();

    return this.pipelinePromise;
  }

  /**
   * Check if circuit breaker is open (too many consecutive failures).
   */
  private isCircuitBreakerOpen(): boolean {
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

  /**
   * Record a failure and potentially trip the circuit breaker.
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
        texts: truncatedTexts.map(text => `${DOCUMENT_EMBED_PREFIX}${text}`),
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

      currentTexts.push(`${DOCUMENT_EMBED_PREFIX}${truncated}`);
      currentLengths.push(textLength);
      currentLongest = Math.max(currentLongest, textLength);
    }

    if (currentTexts.length > 0) {
      batches.push({ texts: currentTexts, lengths: currentLengths });
    }

    return batches;
  }

  private async executeDocumentBatch(
    pipe: any,
    prefixedTexts: string[],
  ): Promise<Float32Array[]> {
    const timeoutMs = this.getBatchTimeoutMs(prefixedTexts.length);

    const result = await Promise.race([
      pipe(prefixedTexts, { pooling: 'mean', normalize: true }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);

    if (result === null) {
      throw new Error(`Batch embedding timed out after ${timeoutMs}ms`);
    }

    const dims = this.dimensions;
    if (result.dims[0] !== prefixedTexts.length || result.dims[1] !== dims) {
      throw new Error(
        `Batch output dimensions mismatch: expected [${prefixedTexts.length}, ${dims}], got [${result.dims.join(', ')}]`
      );
    }

    const flatData: Float32Array = result.data instanceof Float32Array
      ? result.data
      : new Float32Array(result.data);

    if (flatData.length !== prefixedTexts.length * dims) {
      throw new Error(
        `Batch output flat data size mismatch: expected ${prefixedTexts.length * dims}, got ${flatData.length}`
      );
    }

    const vectors: Float32Array[] = [];
    for (let i = 0; i < prefixedTexts.length; i++) {
      vectors.push(new Float32Array(flatData.buffer, flatData.byteOffset + i * dims * 4, dims));
    }
    return vectors;
  }

  private async executeDocumentBatchWithFallback(
    pipe: any,
    prefixedTexts: string[],
    lengths: number[],
  ): Promise<Float32Array[]> {
    try {
      return await this.executeDocumentBatch(pipe, prefixedTexts);
    } catch (err) {
      if (this.isWebGpuBufferOverflow(err) && prefixedTexts.length > 1) {
        const splitAt = Math.ceil(prefixedTexts.length / 2);
        samsDebug.warn('embedding', 'WebGPU batch exceeded safe buffer size — splitting batch', {
          batchSize: prefixedTexts.length,
          maxTextLength: Math.max(...lengths),
          nextBatchSizes: [splitAt, prefixedTexts.length - splitAt],
          error: err instanceof Error ? err.message : String(err),
        });

        const left = await this.executeDocumentBatchWithFallback(
          pipe,
          prefixedTexts.slice(0, splitAt),
          lengths.slice(0, splitAt),
        );
        const right = await this.executeDocumentBatchWithFallback(
          pipe,
          prefixedTexts.slice(splitAt),
          lengths.slice(splitAt),
        );
        return [...left, ...right];
      }

      throw err;
    }
  }

  /**
   * Core embedding logic with timeout and circuit breaker.
   */
  private async embed(text: string, prefix: string, timeoutMs: number): Promise<Float32Array | null> {
    if (this.isCircuitBreakerOpen()) {
      samsDebug.warn('embedding', 'Circuit breaker open — embedding skipped', {
        disabledUntil: this.disabledUntil,
        consecutiveFailures: this.consecutiveFailures,
      });
      return null;
    }

    try {
      const pipe = await this.getPipeline();
      if (!pipe) {
        samsDebug.warn('embedding', 'Pipeline unavailable — embedding skipped');
        this.recordFailure();
        return null;
      }

      // Pre-truncate text — transformers.js v4 ignores max_length for feature-extraction
      const truncatedText = this.truncateDocumentText(text);

      // Race inference against timeout
      const result = await Promise.race([
        pipe(`${prefix}${truncatedText}`, { pooling: 'mean', normalize: true }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);

      if (result === null) {
        // Timeout
        samsDebug.warn('embedding', 'Embedding timed out', { timeoutMs, textLength: text.length });
        this.recordFailure();
        return null;
      }

      // Extract Float32Array from pipeline output
      const data = result.data ?? result?.tolist?.()[0];
      if (!data) {
        samsDebug.warn('embedding', 'Malformed pipeline output — no data extracted');
        this.recordFailure();
        return null;
      }

      const vec = data instanceof Float32Array ? data : new Float32Array(data);
      this.recordSuccess();
      return vec;
    } catch (err) {
      samsDebug.warn('embedding', 'Inference error', {
        error: err instanceof Error ? err.message : String(err),
        textLength: text.length,
      });
      this.recordFailure();
      return null;
    }
  }

  /** Embed document text for indexing (prefix: search_document: ) */
  async embedDocument(text: string): Promise<Float32Array | null> {
    return this.embed(text, DOCUMENT_EMBED_PREFIX, EMBEDDING_DOCUMENT_TIMEOUT_MS);
  }

  /** Embed query text for retrieval (prefix: search_query: ) */
  async embedQuery(text: string): Promise<Float32Array | null> {
    return this.embed(text, 'search_query: ', EMBEDDING_QUERY_TIMEOUT_MS);
  }

  /**
   * Batch embed multiple document texts in a single GPU dispatch (CP-025).
   * The transformers.js pipeline natively accepts string[] — this sends all
   * texts to the GPU in one call, amortizing CPU↔GPU dispatch overhead.
   *
   * Circuit breaker applies per-batch: one failed batch = one failure count.
   * Timeout: capped affine formula — min(2000 + 500 * ceil(N/16), 8000).
   *
   * @param texts - Array of raw text strings (no prefix — method prepends search_document:)
   * @returns Array of Float32Array | null, same length as input
   */
  async embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]> {
    if (texts.length === 0) return [];
    if (texts.length === 1) return [await this.embedDocument(texts[0])];

    // Safety clamp — callsites should already limit, but enforce ceiling here
    if (texts.length > EMBEDDING_MAX_BATCH_SIZE) {
      samsDebug.warn('embedding', 'Batch size clamped', { requested: texts.length, max: EMBEDDING_MAX_BATCH_SIZE });
    }
    const effectiveTexts = texts.length > EMBEDDING_MAX_BATCH_SIZE
      ? texts.slice(0, EMBEDDING_MAX_BATCH_SIZE)
      : texts;

    if (this.isCircuitBreakerOpen()) {
      samsDebug.warn('embedding', 'Circuit breaker open — batch embedding skipped', {
        batchSize: effectiveTexts.length,
      });
      return texts.map(() => null);  // Return null for ALL original texts
    }

    try {
      const pipe = await this.getPipeline();
      if (!pipe) {
        this.recordFailure();
        return texts.map(() => null);
      }

      const vectors: (Float32Array | null)[] = [];

      const truncatedTexts = effectiveTexts.map(text => this.truncateDocumentText(text));
      const plannedBatches = this.planDocumentBatches(truncatedTexts);

      if (this.isWebGpuActive() && plannedBatches.length > 1) {
        samsDebug.info('embedding', 'WebGPU batch split for safe inference', {
          requestedBatchSize: effectiveTexts.length,
          plannedBatchSizes: plannedBatches.map(batch => batch.texts.length),
          maxTextLength: Math.max(...truncatedTexts.map(text => text.length), 0),
          charBudget: WEBGPU_BATCH_CHAR_BUDGET,
        });
      }

      for (const batch of plannedBatches) {
        const batchVectors = await this.executeDocumentBatchWithFallback(pipe, batch.texts, batch.lengths);
        for (const vector of batchVectors) {
          vectors.push(vector);
        }
      }

      // If we clamped, pad remaining positions with null
      while (vectors.length < texts.length) {
        vectors.push(null);
      }

      this.recordSuccess();
      return vectors;
    } catch (err) {
      samsDebug.warn('embedding', 'Batch inference error', {
        error: err instanceof Error ? err.message : String(err),
        batchSize: effectiveTexts.length,
        activeDevice: this.activeDevice,
      });
      this.recordFailure();
      return texts.map(() => null);
    }
  }
}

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
 * Factory function to create the default embedding provider.
 * Accepts optional device config from sams.json (default: 'auto').
 */
export function createEmbeddingProvider(device?: EmbeddingDevice): EmbeddingProvider {
  return new NomicEmbeddingProvider(device ?? DEFAULT_EMBEDDING_DEVICE);
}
