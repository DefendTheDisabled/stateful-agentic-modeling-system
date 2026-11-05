/**
 * CP-063 Stage A — the model worker.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 4).
 * Frozen by: CP-063 §3.5.1, §4.8 step 6, §4.8a, §4.10, §7.2a.
 *
 * ## The worker hosts model residency by REUSING the sole governed resolver
 *
 * Rev 32 §7.2a chose Option A: this file does **not** resolve `@huggingface/transformers`,
 * `onnxruntime-node` or `onnxruntime-common` itself. It imports `write/embedding-core.ts` —
 * the single `ALLOWED_IMPORTER` of CP-062's module-ownership census — by the literal relative
 * specifier `../../write/embedding-core.js`, and constructs `NomicEmbeddingProvider`.
 * Each model-owning realm instantiates the same resolver and CP-062 containment locally.
 *
 * **CP-063 Phase D moved the target, not the mechanism.** Through Stage B this specifier was
 * `../../write/embedding.js`. Phase D extracted the ORT-resident class out of that module so
 * the plugin host could stop carrying it (§7.3, §12.2), and `ALLOWED_IMPORTER` moved with the
 * class. Nothing about the gate, the ordering below, or the resolver's identity changed —
 * this worker still reaches the model through exactly one governed string literal.
 *
 * ## Startup ORDER is a correctness property, not a style preference
 *
 * 1. **Reserve stdout** before anything else. stdout is the protocol channel (§4.8a); a
 *    single stray write corrupts the frame stream.
 * 2. **Wait for the release frame `go`** — see below. Nothing governed loads before it.
 * 3. **Validate the health carrier** with the standalone `validateEmbeddingHealthSingleton()`
 *    so an incompatible occupant fails loudly here rather than making CP-062 availability
 *    writes silently inert.
 * 4. **Only then** `await import('../../write/embedding-core.js')`.
 *
 * ## The release gate, and the invariant it is standing in for (§4.11.1a)
 *
 * §4.11.1a step 8 spawns the worker **suspended** so that no descendant can be created
 * before the inner job exists. Stage-A pass 6 measured that this is unrealizable alongside
 * §4.8a's inherited-stdio transport: the only custody-compatible spawn path passes a zeroed
 * `STARTUPINFOW` (`dwFlags = 0`, no `STARTF_USESTDHANDLES`) with `bInheritHandles = 0`, so a
 * custody-spawned worker inherits **no stdio** and can neither be heard nor addressed
 * (evidence §21.2).
 *
 * The gated start substitutes **quiescence for suspension**: the supervisor spawns with
 * `Bun.spawn` and piped stdio, assigns the child to the inner job, reads that assignment
 * back with `IsProcessInJob`, and only then writes `go`. Between spawn and `go` this process
 * creates nothing, so the window suspension existed to close is closed just as tightly, and
 * every descendant is still inside the inner job from creation — which is what keeps
 * inner-job death verification (`readJobProcessIds` → zero) a sound proof of descendant
 * death rather than a proof about the direct child only.
 *
 * **That quiescence is a static property of this file, and is asserted as one.** A worker
 * that merely *waits politely* would be a convention; what makes it an invariant is that
 * this module's import closure provably reaches no `child_process`, `Bun.spawn`, `spawnSync`
 * or `execFile`, proven with a seeded control that must fail. The gate and the assertion are
 * one mechanism in two halves — neither is sufficient alone, and the assertion is the half
 * that survives a future import.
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

import { isAbsolute, join } from 'node:path';
import { cpus } from 'node:os';
import { DOCUMENT_PREFIX, QUERY_PREFIX } from '../text-preparation.js';

import {
  EXIT_TERMINAL_GUARD,
  EXIT_WORKER_BAD_PROFILE,
  EXIT_WORKER_CLEAN,
  EXIT_WORKER_FATAL,
  EXIT_WORKER_PROTOCOL,
  WORKER_MODELS_ROOT_FLAG,
  fatalLine,
  markFatal,
} from './constants.js';
import {
  FrameReader,
  FramingError,
  encodeResponseFrame,
  writeFrame,
  type ByteSink,
  type FramingErrorReason,
} from './framing.js';
import {
  decodeUtf8Strict,
  encodeFailureHeader,
  encodeSuccessHeader,
  encodeVectorPayload,
  parseEmbeddingRequestBytes,
  parseWorkerRelease,
  recoverRequestId,
  type EmbeddingRequest,
  type FailureReason,
  type WorkerReleaseFrame,
} from './protocol.js';
import {
  RUNTIME_DEFAULT_SESSION_OPTIONS,
  WORKER_PROFILE_FLAG,
  buildComparedCore,
  canonicalComparedCore,
  closureDigest,
  modelClosureFor,
  parseProfileBinding,
  readDependencyVersion,
  readHostLogicalProcessorsFor,
  resolveLoadedNativeInferenceBuild,
  resolveNativeInferenceBuild,
  archNameFor,
  osNameFor,
  type OnnxComparedCore as ComparedCore,
  type ProfileBinding,
  type OnnxWorkerRuntimeFacts as WorkerRuntimeFacts,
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
/**
 * The model closure is **per binding** and lives in `execution-profile.ts` — see
 * {@link modelClosureFor}. Stage A's literal `['config.json', 'onnx/model_quantized.onnx']`
 * here was correct only for CPU/q8 and silently wrong for WebGPU/fp16, which loads
 * `onnx/model_fp16.onnx`.
 */
const TOKENIZER_CLOSURE = ['tokenizer.json', 'tokenizer_config.json'];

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
  readonly runtimeFacts: WorkerRuntimeFacts;
}

/* ------------------------------------------------------------------------- */
/* The worker's command line (B1)                                             */
/* ------------------------------------------------------------------------- */

/**
 * The binding flag and the explicit absolute model-root flag (CP-stm-097 A).
 *
 * **A separate contract from the supervisor's five flags, deliberately.** §7.2b's `launch.ts`
 * row requires *"five supervisor flags"* preserved while the selected provider/profile is
 * carried through the launch contract; `BuildLaunchOptions.scriptArgs` is the channel that
 * already exists for a *child's* argv, and it is appended after the script path so it never
 * touches the interpreter's flags. Adding a sixth supervisor flag would have carried the
 * binding on the wrong process's command line — the supervisor does not load a model.
 *
 * {@link WORKER_PROFILE_FLAG} itself lives in `execution-profile.ts`, beside the format and
 * parse functions that render and read its value, because the *host* must write the same
 * spelling this parser reads and `worker.ts` is a forbidden import for the host's closure.
 */
export type WorkerArgumentsResult =
  | { readonly ok: true; readonly binding: ProfileBinding; readonly modelsRoot: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Parse `--profile <provider>/<dtype> --models-root <absolute-path>`, exactly.
 *
 * **Total, pure, and separated from the process for the same reason
 * `parseSupervisorArguments` is** — every refusal here is drivable without a spawn, so a
 * refusal that only a process arm could reach is not a refusal anyone tests.
 *
 * The refusal set, and why each member is a refusal rather than a tolerance:
 *
 * - **Absent.** This is the one the whole flag exists for. Stage A's worker constructed
 *   `NomicEmbeddingProvider('cpu')` unconditionally, so a supervisor that failed to state a
 *   binding still got a working CPU worker — and a *GPU* supervisor that failed to state one
 *   would have got a CPU worker publishing a CPU profile while its operator believed it had a
 *   GPU. There is no default here, because the safe-looking default is exactly the silent
 *   substitution §4.11.6's posture reasoning cannot survive.
 * - **Unknown flag.** Refused, not ignored — `parseSupervisorArguments`' reasoning applies
 *   unchanged: a future caller passing an argument this build does not understand would
 *   otherwise get a worker that starts anyway, configured differently than the caller believed.
 * - **Missing value, or a value that is itself the flag.** `--profile --profile` must not bind
 *   a profile literally named `--profile`.
 * - **Repeated.** Two bindings on one command line is an ambiguity, and picking either is a
 *   guess.
 * - **Untabled pair.** `webgpu/q8` is two valid union members and not a binding this broker
 *   accepts; {@link parseProfileBinding} consults the sole `PROFILE_BINDINGS` table, so the
 *   worker cannot accept a pair the client could never match.
 */
export function parseWorkerArguments(argv: readonly string[]): WorkerArgumentsResult {
  let seen: string | null = null;
  let modelsRoot: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (flag !== WORKER_PROFILE_FLAG && flag !== WORKER_MODELS_ROOT_FLAG) {
      return { ok: false, reason: 'unknown argument' };
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      return { ok: false, reason: `${flag} requires a value` };
    }
    if (flag === WORKER_PROFILE_FLAG) {
      if (seen !== null) return { ok: false, reason: `${flag} given more than once` };
      seen = value;
    } else {
      if (modelsRoot !== null) return { ok: false, reason: `${flag} given more than once` };
      if (!isAbsolute(value) || value.includes('\0')) {
        return { ok: false, reason: 'models root must be an absolute path' };
      }
      modelsRoot = value;
    }
    i += 1;
  }

  if (seen === null) return { ok: false, reason: `missing required argument ${WORKER_PROFILE_FLAG}` };
  const binding = parseProfileBinding(seen);
  if (binding === null) return { ok: false, reason: 'profile is not a tabled provider/dtype binding' };
  if (modelsRoot === null) return { ok: false, reason: `missing required argument ${WORKER_MODELS_ROOT_FLAG}` };
  return { ok: true, binding, modelsRoot };
}

/* ------------------------------------------------------------------------- */
/* Provider surface, structurally typed                                       */
/* ------------------------------------------------------------------------- */

/**
 * Structural type for the dynamically imported provider.
 *
 * Declared rather than imported as a type, because a `import type` from
 * `write/embedding-core.ts` would be erased at runtime but is still a resolution the static
 * census sees — and keeping this file's governed surface to the single dynamic literal is the
 * whole point of Option A.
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

/* ------------------------------------------------------------------------- */
/* Main                                                                       */
/* ------------------------------------------------------------------------- */

export interface WorkerOptions {
  /**
   * The binding this worker is being asked to host — **required, never defaulted**.
   *
   * The entrypoint supplies it from {@link parseWorkerArguments}; an in-process caller
   * supplies it directly. There is no `?? 'cpu'` anywhere below: see
   * {@link parseWorkerArguments} for why the absent case is a refusal.
   */
  readonly binding: ProfileBinding;
  /** Required actual model root, shared by the offline loader and closure digests. */
  readonly modelsRoot: string;
  /** Where to look for dependency manifests when reporting versions. */
  readonly packageRoot?: string;
  /** Environment the host fact is read from. Defaults to `process.env`. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

type WorkerPhase = 'awaiting_release' | 'running' | 'closed';

export async function runWorker(options: WorkerOptions): Promise<void> {
  /**
   * **A runtime guard beside the type, because the type does not reach every caller.**
   *
   * `WorkerOptions.binding` is required, which settles it for TypeScript call sites. Two
   * landed arms in `embedding-broker-availability.test.ts` invoke `runWorker()` from a string
   * evaluated inside a spawned child, where no typechecker runs; without this an omitted
   * binding would reach `new NomicEmbeddingProvider(undefined)`.
   *
   * The message names **profile** explicitly so it cannot be mistaken for the health-carrier
   * throw those arms are about. That is not cosmetic: an arm asserting only *"it threw"* is
   * satisfied by any throw, and adding a new pre-gate throw to this function is exactly how a
   * landed arm silently stops testing what it names.
   */
  const requested = (options as Partial<WorkerOptions>).binding;
  if (requested === undefined || parseProfileBinding(`${requested.executionProvider}/${requested.dtype}`) === null) {
    // Marked, not wrapped: the message is what the two `embedding-broker-availability`
    // arms named above assert on, and it stays exactly as it was. The mark only decides
    // which of `FATAL_CLASSES` the entrypoint's stderr line names (§13.5.1).
    throw markFatal(new Error('worker requires a tabled profile binding; none was supplied'), 'bad_argument');
  }
  if (requested.executionProvider === 'llamacpp-cuda' || requested.executionProvider === 'llamacpp-vulkan') {
    throw markFatal(new Error('engine binding requires worker-llama'), 'bad_argument');
  }
  if (process.platform === 'linux' && requested.executionProvider !== 'cpu') {
    throw markFatal(new Error('linux_provider_unqualified'), 'bad_argument');
  }
  const modelsRoot = options.modelsRoot;
  if (typeof modelsRoot !== 'string' || !isAbsolute(modelsRoot) || modelsRoot.includes('\0')) {
    throw markFatal(new Error('worker requires an absolute models root'), 'bad_argument');
  }

  // ---- 1. stdout becomes the protocol channel, BEFORE any governed import --------------
  const reserved: ReservedStdout = reserveStdoutForProtocol();

  const sink: ByteSink = {
    write: (chunk: Uint8Array) => reserved.writeProtocol(chunk),
    once: (event: 'drain', listener: () => void) => process.stdout.once(event, listener),
  };

  // Linux-only, model-free and statically visible. Never install these guards
  // in the plugin host/supervisor and never replace the Windows release bytes.
  const linuxBootstrap = process.platform === 'linux' ? await import('./linux-bootstrap.js') : null;
  const linuxPrepared = linuxBootstrap?.prepareLinuxWorker() ?? null;
  if (linuxPrepared && !linuxPrepared.ok) {
    if (linuxPrepared.refusal) await writeFrame(sink, encodeResponseFrame(JSON.stringify(linuxPrepared.refusal)));
    throw markFatal(new Error('linux_worker_sandbox_unavailable'), 'provider_construction_failed');
  }
  let linuxRelease: import('./linux-bootstrap.js').LinuxWorkerRelease | null = null;

  /* ----------------------------------------------------------------------- */
  /* 2. ONE reader, ONE stdin listener, phase-routed (§4.11.1a release gate)   */
  /* ----------------------------------------------------------------------- */

  /**
   * **A second reader here would be a data-loss bug, not a style choice.**
   *
   * `FrameReader.drain()` yields *every* complete frame already buffered. A supervisor is
   * free to coalesce the release frame and a first request into one write — §4.6 explicitly
   * permits it, and `supervisor.ts` documents the mirror-image hazard on its own boundary.
   * If the gate used its own reader and the main loop then constructed a fresh one, every
   * byte that arrived in the same chunk as `go` would be dropped on the floor, and the
   * symptom would be a request that silently never completes.
   *
   * So: one reader for the process's whole life, one `data` listener, and the *phase*
   * decides how each drained frame is interpreted.
   */
  const reader = new FrameReader('request');
  const pending: Uint8Array[] = [];
  let phase: WorkerPhase = 'awaiting_release';
  let pumping = false;
  let terminalExit = false;

  // Assigned only after the gate opens; `pump` refuses to run until they are.
  let provider: ModelProvider | null = null;
  let canonicalProfile: string | null = null;
  let workerGeneration: string | null = null;

  const die = (code: number, message: string): void => {
    phase = 'closed';
    // Diagnostics go to stderr; stdout is protocol bytes and nothing else (§4.8a).
    try { process.stderr.write(`worker: ${message}\n`); } catch { /* never fatal */ }
    process.exit(code);
  };

  const respondFailure = async (requestId: string, reason: FailureReason): Promise<void> => {
    await writeFrame(sink, encodeResponseFrame(encodeFailureHeader(requestId, workerGeneration, reason)));
  };

  const pump = async (): Promise<void> => {
    // Frames may legitimately arrive between `go` and READY — the model load is seconds
    // long. They queue, and this is what refuses to touch them until the provider exists.
    if (pumping || provider === null || canonicalProfile === null) return;
    pumping = true;
    try {
      // §4.8a: at most ONE dispatch is in flight at a time, which is what bounds the
      // in-flight state on this boundary to a single request.
      while (pending.length > 0) {
        const bytes = pending.shift()!;
        if (phase !== 'running') return;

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
            die(EXIT_WORKER_PROTOCOL, 'unattributable frame; closing (§4.6)');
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
          //
          // This is the ONLY path that may exit under that class — see `EXIT_WORKER_PROTOCOL`
          // in `constants.ts` for why sharing it with framing and startup failures made the
          // §13.3 row-16 arm unable to fail.
          phase = 'closed';
          terminalExit = true;
          return;
        }
        if (outcome.kind === 'failure') {
          await respondFailure(request.requestId, outcome.reason);
          continue;
        }

        await writeFrame(sink, encodeResponseFrame(
          encodeSuccessHeader(request.requestId, workerGeneration, outcome.vectors.length),
          encodeVectorPayload(outcome.vectors),
        ));
      }
    } finally {
      pumping = false;
      if (terminalExit) process.exit(EXIT_TERMINAL_GUARD);
    }
  };

  /**
   * Resolves with the release frame, or with `null` if stdin closed before one arrived.
   *
   * A close before release is **not** a protocol violation: it is what a supervisor that
   * died or gave up during startup looks like from here. The worker did nothing wrong, and
   * §4.11.5's write-ahead `generationsOpened` is what records that failure — so this exits
   * clean rather than manufacturing a fault the worker did not commit.
   */
  let openGate: ((frame: Pick<WorkerReleaseFrame, 'workerGeneration'> | null) => void) | null = null;
  const released = new Promise<Pick<WorkerReleaseFrame, 'workerGeneration'> | null>((resolve) => { openGate = resolve; });

  let finishRun: (() => void) | null = null;
  const finished = new Promise<void>((resolve) => { finishRun = resolve; });

  const onStdinEnd = (): void => {
    if (phase === 'awaiting_release') openGate?.(null);
    phase = 'closed';
    finishRun?.();
  };

  const onStdinData = (chunk: Uint8Array): void => {
    if (phase === 'closed') return;

    let frames: ReturnType<FrameReader['drain']>;
    try {
      reader.push(chunk);
      frames = reader.drain();
    } catch (e) {
      // Every framing error on this boundary is connection-fatal (§4.6).
      //
      // **The closed `FramingErrorReason`, never `String(e)`.** This line used to serialise
      // the caught value, and `FramingError`'s message is `${reason}: ${detail}` — a `detail`
      // built from what the *peer* sent. §13.5.1 forbids application-level output of raw
      // errors, and B4 measured the sibling defect at the entrypoint firing for real. The
      // reason is a five-value union owned by `framing.ts`, so it carries the diagnosis
      // without carrying the peer's bytes; `worker-host.ts` already reports its own framing
      // fatals this way (`onFatal`), and this makes the two boundaries agree.
      const reason: FramingErrorReason | 'unknown' = e instanceof FramingError ? e.reason : 'unknown';
      die(EXIT_WORKER_PROTOCOL, `framing fatal: ${reason}`);
      return;
    }

    // No per-frame `phase === 'closed'` re-check here, and its absence is deliberate: the
    // only path that closes the phase inside this loop is `die()`, and every `die()` call
    // site returns immediately. `tsc` proved the check unreachable (TS2367), and a guard
    // that cannot fire is not defence in depth — it is a line that reads like a safeguard
    // while establishing nothing, which is the failure mode this codebase keeps finding.
    for (const frame of frames) {
      if (phase === 'awaiting_release') {
        // §4.5 requires REJECTING malformed UTF-8 rather than substituting U+FFFD.
        const text = decodeUtf8Strict(frame.jsonBytes);
        if (!text.ok) {
          die(EXIT_WORKER_PROTOCOL, 'release frame is not valid UTF-8');
          return;
        }
        if (linuxBootstrap) {
          linuxRelease = linuxBootstrap.parseLinuxWorkerRelease(text.value);
          if (!linuxRelease || !linuxPrepared?.ok
            || !linuxBootstrap.acceptLinuxWorkerRelease(linuxRelease, linuxPrepared)) {
            die(EXIT_WORKER_PROTOCOL, 'first frame is not the identity-bound release gate');
            return;
          }
          phase = 'running';
          openGate?.({ workerGeneration: linuxRelease.workerGeneration });
          continue;
        }
        const release = parseWorkerRelease(text.value);
        if (!release.ok) {
          // The worker is released by `go` and nothing else. A supervisor that sent anything
          // first has not performed the custody handshake, and serving it would defeat the
          // gate this frame exists to be.
          //
          // **`release.detail` is dropped, and it is the sharpest case in this file.**
          // `exactKeys` composes `unknown field: ${k}` from a key the *peer* chose, and
          // `parseStrictObject` composes `duplicate field: ${duplicate}` the same way — so
          // this line wrote peer-supplied bytes to stderr verbatim, before any handshake,
          // from a process that has not authenticated its supervisor. The literal below
          // still names the gate that refused, which is the whole diagnosis; which field was
          // wrong is the peer's own knowledge and §13.5.1 does not permit repeating it.
          die(EXIT_WORKER_PROTOCOL, 'first frame is not the release gate');
          return;
        }
        phase = 'running';
        openGate?.(release.value);
        continue;
      }

      pending.push(frame.jsonBytes);
    }

    if (phase === 'running') void pump();
  };

  process.stdin.on('data', onStdinData);
  process.stdin.on('end', onStdinEnd);
  process.stdin.on('close', onStdinEnd);

  /**
   * Detach every listener this function attached.
   *
   * **This exists because the gate introduced a real leak, found by a test that timed out
   * rather than failed.** Before the gate, a `runWorker()` that threw during health
   * validation threw *before* any listener existed, so the process fell off the end of the
   * event loop and exited. Now the stdin listener is attached first — and an attached stdin
   * `data` listener keeps the loop alive, so a throwing `runWorker()` left its caller hanging
   * forever instead of propagating.
   *
   * Production never saw it: `import.meta.main` calls `process.exit` on the catch path, which
   * masks the leak entirely. It surfaced only where `runWorker` is called as an ordinary
   * function. That asymmetry is the point — the leak was invisible in the configuration that
   * ships and fatal in the one that tests, so fixing it in the caller would have left the
   * function's contract quietly false.
   */
  const detachStdin = (): void => {
    process.stdin.off('data', onStdinData);
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinEnd);
    // **`off()` alone does NOT release the loop, and pass 9 measured it.** Attaching a `data`
    // listener puts the stream in flowing mode; removing the listener does not take it back
    // out, so stdin stays referenced and the process is still held. Pass 7 fixed the leak
    // with the three `off` calls above and cited the availability arm as evidence — but that
    // arm calls `child.stdin.end()`, and an EOF'd stdin lets the loop drain with or without
    // this function. The fix was validated by a test that would have passed without it.
    //
    // Measured under a harness that discriminates: a child with no listener exits in ~61 ms,
    // one with an undetached listener does not exit in 6 s, and a throwing `runWorker()` did
    // not exit in 20 s until this line existed.
    //
    // Safe on every path. `detachStdin` runs in a `finally`, so it also fires on the ordinary
    // return — where the worker has already finished reading and pausing costs nothing.
    process.stdin.pause();
  };

  try {
    /* --------------------------------------------------------------------- */
    /* 3. THE GATE — nothing governed, and no process, exists before this line */
    /* --------------------------------------------------------------------- */

    if (linuxPrepared?.ok) await writeFrame(sink, encodeResponseFrame(JSON.stringify(linuxPrepared.ack)));
    const release = await released;
    if (release === null) return;
    workerGeneration = release.workerGeneration;

    // ---- 4. the health carrier must be compatible, and must fail LOUDLY if not ---------
    validateEmbeddingHealthSingleton();

    // ---- 5. the sole governed resolver, by string literal, after the redirect ----------
    //
    // **`requested.executionProvider`, not a literal — that is the B1 change.** Stage A wrote
    // `'cpu'` here, which made "which binding is this worker?" true by construction and
    // therefore unfalsifiable: every arm asserting the worker reported CPU was satisfied by a
    // worker that could not have reported anything else. The device now comes from the
    // command line, so the assertion below can fail.
    // **Two classes, because they are two diagnoses.** An import that throws says this build
    // is broken; a provider that will not construct or warm says the model closure or the
    // runtime is. B4's `I-fatal` arm drove the second (a truncated ONNX), and the entrypoint
    // that reports it now names a class rather than serialising the exception (§13.5.1). The
    // exception object itself is untouched — `markFatal` marks, it does not wrap — so every
    // in-process caller still sees the original message and stack.
    if (linuxBootstrap && (!linuxPrepared?.ok || !linuxRelease
      || !linuxBootstrap.acceptLinuxWorkerRelease(linuxRelease, linuxPrepared))) {
      throw markFatal(new Error('linux_model_permission_changed'), 'provider_construction_failed');
    }
    const embeddingModule = await import('../../write/embedding-core.js')
      .catch((e: unknown) => { throw markFatal(e, 'import_failed'); });

    let activeProvider: ModelProvider;
    try {
      activeProvider = new embeddingModule.NomicEmbeddingProvider(
        requested.executionProvider, { modelsRoot, onPhase: phase => {
          if (requested.executionProvider !== 'cpu') {
            try { process.stderr.write(`worker: gpu_phase=${phase}\n`); } catch { /* diagnostics cannot fail a load */ }
          }
        } }, requested.executionProvider === 'cpu' ? 'cpu_only' : 'gpu') as unknown as ModelProvider;

      // Warm the runtime so `activeDevice` is resolved rather than assumed. `auto` fallback
      // across WebGPU/fp16, DML/fp16 and CPU/q8 is real provider behaviour, so a profile that
      // reported the *requested* device would be a claim the worker never checked.
      await activeProvider.embedDocument('warmup');
    } catch (e) {
      throw markFatal(e, 'provider_construction_failed');
    }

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
      model: activeProvider.modelId,
      // **Per binding, not a literal** — B1. `modelClosureFor` throws on an untabled binding,
      // so this cannot digest one binding's artifacts under another's name; and because the
      // requested binding is what selects the closure, a WebGPU/fp16 worker now digests the
      // fp16 ONNX it actually loads rather than the quantized file it never opens.
      modelArtifactManifest: closureDigest(artifactBase, modelClosureFor(requested)),
      tokenizerArtifactManifest: closureDigest(artifactBase, TOKENIZER_CLOSURE),
      queryPrefix: QUERY_PREFIX,
      documentPrefix: DOCUMENT_PREFIX,
      pooling: 'mean',
      normalize: true,
      dimensions: activeProvider.dimensions,
      // Both from the ONE requested binding, never re-derived here. Deriving the dtype
      // independently would put a second resolution rule beside `PROFILE_BINDINGS` and let
      // the profile the worker publishes drift from the profile it was asked for — the
      // builder/validator drift §3.5.1 keeps one table to prevent. `buildComparedCore` still
      // throws on an untabled pair, so this cannot publish a binding the table does not hold.
      dtype: requested.dtype,
      executionProvider: requested.executionProvider,
      // Freeze row 4: **both** bindings declare `runtime_default` for both session options,
      // and no `session_options` pass-through is authorized. The realized host fact travels
      // as `runtimeFacts.hostLogicalProcessors` below instead.
      sessionOptions: RUNTIME_DEFAULT_SESSION_OPTIONS,
      transformersVersion,
      onnxruntimeVersion,
      os,
      arch,
    });

    // `activeDevice` is asserted, not assumed: a silent fallback would mislabel every vector.
    //
    // **Now compared against the REQUESTED device rather than the literal `'cpu'`**, which is
    // what makes it an assertion at all on the GPU path: `auto` fallback across WebGPU/fp16,
    // DML/fp16 and CPU/q8 is real provider behaviour, so a `webgpu` worker that silently
    // resolved to CPU would otherwise publish a WebGPU profile over CPU vectors — a
    // mislabelling the client cannot detect, because the profile it compares would match.
    if (activeProvider.activeDevice !== requested.executionProvider) {
      // The message is unchanged — it is content-free and it is what an in-process caller
      // reads. The mark is what the entrypoint's stderr line will name; B4 caught this exact
      // throw reaching stderr as `Error: expected activeDevice cpu, resolved null`.
      throw markFatal(new Error(
        `expected activeDevice ${requested.executionProvider}, `
        + `resolved ${String(activeProvider.activeDevice)}`), 'device_mismatch');
    }

    // §3.5.1 Rev-42 / freeze row 4: the realized host fact, read AFTER load and warmup, from
    // the environment ORT's default derives from. Absent or malformed is a startup failure
    // rather than a substituted neighbouring measurement — see `readHostLogicalProcessors`.
    const hostLogicalProcessors = readHostLogicalProcessorsFor(os, options.environment ?? process.env, () => cpus().length);
    if (hostLogicalProcessors === null) {
      throw new Error(os === 'linux' ? 'OS logical-CPU enumeration is absent or not a positive integer'
        : 'NUMBER_OF_PROCESSORS is absent or not a positive integer');
    }

    /* --------------------------------------------------------------------- */
    /* 6. READY, then release the frames that queued during the model load    */
    /* --------------------------------------------------------------------- */

    // Publishing these two is what arms `pump`; it refuses to interpret a queued frame until
    // both exist, so a request that arrived coalesced with `go` waits for the model rather
    // than being dispatched against a provider that is still loading.
    canonicalProfile = canonicalComparedCore(profile);
    provider = activeProvider;

    // §3.5.1 / §13.5.1: `nativeInferenceBuild` is **load-resolved** — the native bytes this
    // process actually mapped — with the manifest observation as its cross-check.
    //
    // Read HERE, after the governed import and warmup, because that is the only point at which
    // the loader has anything to report: called earlier it would truthfully find no ORT mapped
    // and degrade, which is the safe direction but not the measurement.
    //
    // **Degradation is to the weaker LABEL, never to a stronger-looking one.** If the loader
    // view is unavailable this publishes the `manifest_resolved` observation under its own
    // name, so a reader can always tell which claim they hold; §13.5.1 forbids relabelling a
    // manifest selection as loaded identity, and the two are distinct union members precisely
    // so that rule is enforced by the type rather than by prose.
    const manifestBuild = resolveNativeInferenceBuild(packageRoot);
    const loadedBuild = resolveLoadedNativeInferenceBuild(manifestBuild);
    const nativeInferenceBuild = loadedBuild.resolution === 'load_resolved'
      ? loadedBuild
      : manifestBuild;

    const ready: WorkerReadyFrame = {
      status: WORKER_READY_STATUS,
      executionProfile: profile,
      canonicalProfile,
      runtimeFacts: {
        nativeInferenceBuild,
        hostLogicalProcessors,
      },
    };
    await writeFrame(sink, encodeResponseFrame(JSON.stringify(ready)));

    // Anything buffered between `go` and READY is dispatched now. Without this the worker
    // would sit idle holding a request it had already accepted — the frames are in `pending`,
    // and nothing else will call `pump` until the *next* chunk arrives.
    void pump();

    await finished;
  } finally {
    // Runs on the ordinary return, on an early return when stdin closed before release, and
    // on every throw. See {@link detachStdin} for the leak this closes and why production
    // could never have surfaced it.
    detachStdin();
    if (linuxPrepared?.ok) linuxPrepared.parent.close();
  }
}

/* ------------------------------------------------------------------------- */
/* Entrypoint                                                                 */
/* ------------------------------------------------------------------------- */

// Run only when executed directly, so the module stays importable by tests without
// spawning a protocol loop.
if (import.meta.main) {
  // **The command line is read before stdin is ever consulted, and before stdout is
  // reserved.** A worker that cannot know which binding it is has nothing to say on the
  // protocol channel, so refusing here costs no frame and leaves no half-configured process
  // holding a pipe. It also keeps the refusal exit class unreachable from any later path:
  // once this returns `ok`, `EXIT_WORKER_BAD_PROFILE` can no longer be produced, which is
  // what lets an arm assert *"exited 76 ⇒ the command line was rejected"* and mean it.
  const parsed = parseWorkerArguments(process.argv.slice(2));
  if (!parsed.ok) {
    // stderr, never stdout — stdout is protocol bytes and nothing else (§4.8a), and it has
    // not been reserved yet in any case.
    process.stderr.write(`worker: ${parsed.reason}\n`);
    process.exit(EXIT_WORKER_BAD_PROFILE);
  }

  runWorker({ binding: parsed.binding, modelsRoot: parsed.modelsRoot })
    .then(() => { process.exit(EXIT_WORKER_CLEAN); })
    .catch((e: unknown) => {
      // Diagnostics go to stderr; stdout is protocol bytes and nothing else (§4.8a).
      //
      // **NOT `terminal_guard`.** A startup throw — an unconstructable provider, an
      // unsupported platform, an unreadable manifest — is not the realm guard reporting
      // terminal, and §4.10 gives that class the WebGPU device-loss consequence. Sharing one
      // exit code between them let an ordinary startup failure present as a lost GPU context
      // and block the §4.11.6 posture; it also made any arm asserting "exited 70 ⇒ the guard
      // was terminal" satisfiable by a worker that never reached the guard.
      //
      // **`fatalLine`, never `String(e)` — this is the site B4 caught firing.** The class
      // comes from `FATAL_CLASSES` and nothing else, so these bytes are bounded by
      // construction rather than by a sanitiser that would have to anticipate every
      // dependency's message. The composition lives in `constants.ts` precisely so a fixture
      // can drive the production expression instead of a copy of it (§13.5.1).
      process.stderr.write(fatalLine('worker', e));
      process.exit(EXIT_WORKER_FATAL);
    });
}
