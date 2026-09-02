/**
 * CP-063 Stage A — the model worker.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 4).
 * Frozen by: CP-063 §3.5.1, §4.8 step 6, §4.8a, §4.10, §7.2a.
 *
 * ## The worker hosts model residency by REUSING the sole governed resolver
 *
 * Rev 32 §7.2a chose Option A: this file does **not** resolve `@huggingface/transformers`,
 * `onnxruntime-node` or `onnxruntime-common` itself. It imports `write/embedding.ts` — the
 * single `ALLOWED_IMPORTER` of CP-062's landed module-ownership census — by the literal
 * relative specifier `../../write/embedding.js`, and constructs `NomicEmbeddingProvider`.
 * Each model-owning realm instantiates the same resolver and CP-062 containment locally.
 *
 * ## Startup ORDER is a correctness property, not a style preference
 *
 * 1. **Reserve stdout** before anything else. stdout is the protocol channel (§4.8a); a
 *    single stray write corrupts the frame stream.
 * 2. **Validate the health carrier** with the standalone `validateEmbeddingHealthSingleton()`
 *    so an incompatible occupant fails loudly here rather than making CP-062 availability
 *    writes silently inert.
 * 3. **Only then** `await import('../../write/embedding.js')`.
 *
 * A **static** import of that module is forbidden because ESM hoisting would load the
 * governed stack before step 1 ran. A **computed** specifier is forbidden because the landed
 * census fails closed on unanalyzable imports. Both constraints are live, and the first is
 * the dangerous one: **A0 measured ORT printing to *stderr*, not stdout**, so a hoisting
 * regression would NOT be caught by the stdout-purity check. The parity test therefore
 * asserts this file's static import closure mechanically, with a calibration arm.
 *
 * ## Guard contract
 *
 * After **every** scalar null or any-null batch, and before accepting another dispatch, the
 * worker reads the realm guard and calls only `isTerminal()` — which is in the landed audited
 * `GUARD_CONTRACT_METHODS` allowlist. `getTerminalReason()` and `getTerminalSignal()` are
 * absent from that allowlist and are never called. **No computed guard access anywhere**: the
 * census asserts its `unanalyzable` set is empty and fails closed.
 *
 * ## Two watchdogs, one remedy (§4.10, DD-20)
 *
 * The worker is a **reporter**. CP-062's classification-capable inference-stall deadline runs
 * inside the provider's own realm and records `ownership_stall`; this worker owns no competing
 * timer and never terminates itself on a deadline. The **supervisor's** custody deadline is
 * authoritative, because only the supervisor holds the inner-job termination remedy. Reversing
 * that would let the supervisor kill first and destroy the more specific worker-side
 * classification.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { EXIT_TERMINAL_GUARD, EXIT_WORKER_CLEAN } from './constants.js';
import { FrameReader, encodeResponseFrame, writeFrame, type ByteSink } from './framing.js';
import {
  encodeFailureHeader,
  encodeSuccessHeader,
  encodeVectorPayload,
  parseEmbeddingRequestBytes,
  type EmbeddingRequest,
  type FailureReason,
} from './protocol.js';
import {
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  buildComparedCore,
  canonicalComparedCore,
  closureDigest,
  readDependencyVersion,
  resolveNativeInferenceBuild,
  archNameFor,
  osNameFor,
  type ComparedCore,
  type NativeInferenceBuild,
} from './execution-profile.js';
import { reserveStdoutForProtocol, type ReservedStdout } from './worker-transport.js';
// Neither of the two below reaches `write/embedding.ts`: the guard imports constants, debug,
// embedding-health and types; embedding-health imports types, embedding-operational-log and
// `node:util`. Verified by the closure assertion named above.
import { validateEmbeddingHealthSingleton } from '../../core/embedding-health.js';
import { getEmbeddingRealmGuard } from '../../write/embedding-process-guard.js';

/* ------------------------------------------------------------------------- */
/* Model artifact closures (§3.5.1)                                           */
/* ------------------------------------------------------------------------- */

const MODEL_ID = 'nomic-ai/nomic-embed-text-v1.5';
const MODEL_CLOSURE = ['config.json', 'onnx/model_quantized.onnx'];
const TOKENIZER_CLOSURE = ['tokenizer.json', 'tokenizer_config.json'];

/**
 * Resolve the model cache exactly as `write/embedding.ts` does.
 *
 * This is a deliberate mirror, including the `||` (not `??`), so an empty `XDG_CACHE_HOME`
 * falls through on both sides. A divergence here would make the worker digest a different
 * closure than the provider loads — which A1 would surface as a *parity* failure when it is
 * really an attribution error, and the A3-before-A1 ordering exists precisely to keep those
 * distinguishable.
 */
export function resolveModelsRoot(): string {
  const cacheBase = process.env.XDG_CACHE_HOME
    || (process.platform === 'win32'
      ? (process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'))
      : join(homedir(), '.cache'));
  return join(cacheBase, 'sams', 'models');
}

/* ------------------------------------------------------------------------- */
/* READY — PROVISIONAL frame shape                                            */
/* ------------------------------------------------------------------------- */

/**
 * PROVISIONAL, and deliberately not placed in `protocol.ts`.
 *
 * §4.4's health handshake changes with Rev 33's possession-proof replacement, and READY sits
 * adjacent to it. `protocol.ts`'s request/response schemas are pinned by §4.5/§4.6 and are
 * what A1 exercises; this frame is a Stage-A internal report from worker to supervisor and is
 * unpinned. It is response-shaped so `framing.ts` derives a zero payload length from it
 * (`status !== 'ok'`), needing no second framing discipline.
 */
export const WORKER_READY_STATUS = 'ready';

export interface WorkerReadyFrame {
  readonly status: typeof WORKER_READY_STATUS;
  readonly executionProfile: ComparedCore;
  readonly canonicalProfile: string;
  readonly runtimeFacts: { readonly nativeInferenceBuild: NativeInferenceBuild };
}

/* ------------------------------------------------------------------------- */
/* Provider surface, structurally typed                                       */
/* ------------------------------------------------------------------------- */

/**
 * Structural type for the dynamically imported provider.
 *
 * Declared rather than imported as a type, because a `import type` from
 * `write/embedding.ts` would be erased at runtime but is still a resolution the static census
 * sees — and keeping this file's governed surface to the single dynamic literal is the whole
 * point of Option A.
 */
export interface ModelProvider {
  readonly modelId: string;
  readonly dimensions: number;
  readonly activeDevice: string | null;
  embedQuery(text: string): Promise<Float32Array | null>;
  embedDocument(text: string): Promise<Float32Array | null>;
  embedDocumentBatch(texts: string[]): Promise<(Float32Array | null)[]>;
}

/* ------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* ------------------------------------------------------------------------- */

export type DispatchOutcome =
  | { readonly kind: 'ok'; readonly vectors: Float32Array[] }
  | { readonly kind: 'failure'; readonly reason: FailureReason }
  | { readonly kind: 'terminal' };

/**
 * Run one request, then compose CP-062's outcome into broker behaviour (§4.8a, §4.10).
 *
 * **All-or-none is enforced here** (DD-18). The provider's batch path can return a
 * partially-null array; a partial success is not a public shape, so any null at all yields a
 * failure carrying no vector body. Encoding an all-null batch as `ok` would recreate exactly
 * the silent-total-stall this broker exists to prevent.
 */
export async function dispatch(provider: ModelProvider, request: EmbeddingRequest): Promise<DispatchOutcome> {
  let produced: (Float32Array | null)[];

  try {
    if (request.kind === 'query') {
      produced = [await provider.embedQuery(request.texts[0]!)];
    } else if (request.kind === 'document') {
      produced = [await provider.embedDocument(request.texts[0]!)];
    } else {
      produced = await provider.embedDocumentBatch([...request.texts]);
    }
  } catch {
    // A throw is not a null: it is not a path the guard classifies, and its message could
    // carry caller text, which §4.1 forbids crossing this boundary.
    return { kind: 'failure', reason: 'worker_failed' };
  }

  const anyNull = produced.length !== request.texts.length || produced.some((v) => v === null);

  if (anyNull) {
    // The ONLY guard method this worker calls, accessed literally.
    if (getEmbeddingRealmGuard().isTerminal()) return { kind: 'terminal' };
    return { kind: 'failure', reason: 'model_unavailable' };
  }

  return { kind: 'ok', vectors: produced as Float32Array[] };
}

/**
 * Permissively recover a `requestId` from a frame that FAILED strict parsing, for the sole
 * purpose of correlating the rejection back to the caller.
 *
 * This is deliberately not a parse and grants the frame nothing — the request is still
 * rejected as `invalid_request`. It exists because a rejection the peer cannot correlate is
 * indistinguishable from no answer at all.
 *
 * The recovered value is re-validated against §4.5's own bound (1–64 printable ASCII) before
 * it is echoed, so a malformed frame cannot use this path to reflect arbitrary bytes back
 * across the boundary.
 */
export function recoverRequestId(bytes: Uint8Array): string | null {
  // Lossy decoding is acceptable here and nowhere else: the frame is already rejected, and
  // the only question is which outstanding request to answer.
  const text = Buffer.from(bytes).toString('utf8').slice(0, 4096);
  const m = /"requestId"\s*:\s*"([\x20-\x7e]{1,64})"/.exec(text);
  return m === null ? null : m[1]!;
}

/* ------------------------------------------------------------------------- */
/* Main                                                                       */
/* ------------------------------------------------------------------------- */

export interface WorkerOptions {
  /** Overridable so a fixture can point at its isolated closure; defaults to the same
   *  resolution the provider performs. */
  readonly modelsRoot?: string;
  /** Where to look for dependency manifests when reporting versions. */
  readonly packageRoot?: string;
}

export async function runWorker(options: WorkerOptions = {}): Promise<void> {
  // ---- 1. stdout becomes the protocol channel, BEFORE any governed import --------------
  const reserved: ReservedStdout = reserveStdoutForProtocol();

  // ---- 2. the health carrier must be compatible, and must fail LOUDLY if not -----------
  validateEmbeddingHealthSingleton();

  // ---- 3. the sole governed resolver, by string literal, after the redirect ------------
  const embeddingModule = await import('../../write/embedding.js');
  const provider = new embeddingModule.NomicEmbeddingProvider('cpu') as unknown as ModelProvider;

  // Warm the runtime so `activeDevice` is resolved rather than assumed. `auto` fallback
  // across WebGPU/fp16, DML/fp16 and CPU/q8 is real provider behaviour, so a profile that
  // reported the *requested* device would be a claim the worker never checked.
  await provider.embedDocument('warmup');

  const modelsRoot = options.modelsRoot ?? resolveModelsRoot();
  const artifactBase = join(modelsRoot, ...MODEL_ID.split('/'));
  const packageRoot = options.packageRoot ?? join(import.meta.dir, '..', '..', '..');

  const os = osNameFor();
  const arch = archNameFor();
  if (os === null || arch === null) throw new Error(`unsupported platform ${process.platform}/${process.arch}`);

  const transformersVersion = readDependencyVersion(
    join(packageRoot, 'node_modules', '@huggingface', 'transformers', 'package.json'), 'version');
  const onnxruntimeVersion = readDependencyVersion(
    join(packageRoot, 'node_modules', 'onnxruntime-node', 'package.json'), 'version');
  if (transformersVersion === null || onnxruntimeVersion === null) {
    throw new Error('could not read dependency versions from package manifests');
  }

  const profile = buildComparedCore({
    model: provider.modelId,
    modelArtifactManifest: closureDigest(artifactBase, MODEL_CLOSURE),
    tokenizerArtifactManifest: closureDigest(artifactBase, TOKENIZER_CLOSURE),
    queryPrefix: 'search_query: ',
    documentPrefix: 'search_document: ',
    pooling: 'mean',
    normalize: true,
    dimensions: provider.dimensions,
    dtype: 'q8',
    executionProvider: 'cpu',
    sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
    transformersVersion,
    onnxruntimeVersion,
    os,
    arch,
  });

  // `activeDevice` is asserted, not assumed: a silent fallback would mislabel every vector.
  if (provider.activeDevice !== 'cpu') {
    throw new Error(`expected activeDevice cpu, resolved ${String(provider.activeDevice)}`);
  }

  const canonicalProfile = canonicalComparedCore(profile);

  // ---- 4. the protocol loop over inherited stdio --------------------------------------
  const sink: ByteSink = {
    write: (chunk: Uint8Array) => reserved.writeProtocol(chunk),
    once: (event: 'drain', listener: () => void) => process.stdout.once(event, listener),
  };

  const ready: WorkerReadyFrame = {
    status: WORKER_READY_STATUS,
    executionProfile: profile,
    canonicalProfile,
    runtimeFacts: { nativeInferenceBuild: resolveNativeInferenceBuild(packageRoot) },
  };
  await writeFrame(sink, encodeResponseFrame(JSON.stringify(ready)));

  const reader = new FrameReader('request');
  const pending: Buffer[] = [];
  let pumping = false;
  let admitting = true;
  let terminalExit = false;

  const respondFailure = async (requestId: string, reason: FailureReason): Promise<void> => {
    await writeFrame(sink, encodeResponseFrame(encodeFailureHeader(requestId, null, reason)));
  };

  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      // §4.8a: at most ONE dispatch is in flight at a time, which is what bounds the
      // in-flight state on this boundary to a single request.
      while (pending.length > 0) {
        const bytes = pending.shift()!;
        if (!admitting) return;

        const parsed = parseEmbeddingRequestBytes(bytes);
        if (!parsed.ok) {
          // A rejection MUST be correlatable, or the peer waits forever.
          //
          // An earlier version answered with the literal id `'unparsed'`. That is worse than
          // either real option: the client's waiter for the real id never resolves, the
          // response is discarded as uncorrelatable, and a strict-parse rejection — the most
          // ordinary failure there is — becomes an indefinite hang. Measured: a 2,049-character
          // item (one over §4.5's bound) hung the client for its full 120 s deadline while the
          // worker sat idle with empty stderr.
          //
          // So recover the id permissively for correlation ONLY; the frame is still rejected.
          // If even that fails the frame is unattributable, and §4.6 makes an unusable frame
          // connection-fatal — closing is correct, because it fails every outstanding request
          // fast instead of stranding one.
          const recovered = recoverRequestId(bytes);
          if (recovered === null) {
            process.stderr.write('worker: unattributable frame; closing (§4.6)\n');
            admitting = false;
            return;
          }
          await respondFailure(recovered, 'invalid_request');
          continue;
        }
        const request = parsed.value;

        // Exact canonical-string equality (§3.5.1). No vector body on mismatch (§9.1 item 3).
        if (canonicalComparedCore(request.executionProfile) !== canonicalProfile) {
          await respondFailure(request.requestId, 'profile_mismatch');
          continue;
        }

        const outcome = await dispatch(provider, request);

        if (outcome.kind === 'terminal') {
          // §4.8a: emit no `ok` and no ordinary-null response, stop admission, exit nonzero
          // under the broker-private `terminal_guard` class. The supervisor maps that exit
          // and every outstanding request to `worker_failed`.
          admitting = false;
          terminalExit = true;
          return;
        }
        if (outcome.kind === 'failure') {
          await respondFailure(request.requestId, outcome.reason);
          continue;
        }

        await writeFrame(sink, encodeResponseFrame(
          encodeSuccessHeader(request.requestId, null, outcome.vectors.length),
          encodeVectorPayload(outcome.vectors),
        ));
      }
    } finally {
      pumping = false;
      if (terminalExit) process.exit(EXIT_TERMINAL_GUARD);
    }
  };

  process.stdin.on('data', (chunk: Uint8Array) => {
    if (!admitting) return;
    try {
      reader.push(chunk);
      for (const frame of reader.drain()) pending.push(frame.jsonBytes);
    } catch (e) {
      // Every framing error on this boundary is connection-fatal (§4.6).
      process.stderr.write(`worker: framing fatal: ${String(e)}\n`);
      process.exit(EXIT_TERMINAL_GUARD);
    }
    void pump();
  });

  await new Promise<void>((resolve) => {
    process.stdin.on('end', () => { resolve(); });
    process.stdin.on('close', () => { resolve(); });
  });
}

/* ------------------------------------------------------------------------- */
/* Entrypoint                                                                 */
/* ------------------------------------------------------------------------- */

// Run only when executed directly, so the module stays importable by tests without
// spawning a protocol loop.
if (import.meta.main) {
  runWorker()
    .then(() => { process.exit(EXIT_WORKER_CLEAN); })
    .catch((e: unknown) => {
      // Diagnostics go to stderr; stdout is protocol bytes and nothing else (§4.8a).
      process.stderr.write(`worker: fatal: ${String(e)}\n`);
      process.exit(EXIT_TERMINAL_GUARD);
    });
}
