/**
 * CP-063 Stage A — the production `WorkerHost`: the gated worker start, and the bridge from
 * a custodied process to the §4.8a protocol channel.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 37 + the Rev-38 dispositions this pass
 * records, Stage-A pass 8).
 * Frozen by: §4.8 steps 5–7, §4.8a (transport and the `go` gate), §4.10 (crash, hang,
 * custody deadline, GPU posture), §4.11.1a steps 7–10 (the two-level topology and the
 * assignment readbacks), §4.11.2 (a setter's return value is not evidence).
 *
 * ## Why this is a module of its own, and not `supervisor.ts`
 *
 * §7.2a names `supervisor.ts` as the default owner and permits a split *"only if source
 * demonstrates a structural need and the landed revision records the resulting 21-module
 * count."* The need is structural and there are three parts to it:
 *
 * 1. **`supervisor.ts` must not acquire a static binding import.** The host needs a
 *    `CustodyBackend`, and the only implementation `dlopen`s kernel32 at module scope. Put
 *    the wiring in `supervisor.ts` and every test that constructs a `Supervisor` loads FFI,
 *    and the module stops importing on a non-Windows host. Here the backend arrives as the
 *    *interface*, so this file is platform-neutral like every other consumer of it.
 * 2. **The purity boundary stays legible.** §9.1 items 7/21 are about a closure. A host that
 *    lives inside `supervisor.ts` makes "what did the supervisor's closure grow?" a question
 *    about a diff rather than about a file. As a module it is one edge, and the purity suite
 *    asserts that edge exists rather than inferring it.
 * 3. **The existing stub hosts must keep working.** `account-boundary` and `producer-census`
 *    inject their own `WorkerHost`s precisely so §9.1 item 9's behavioural arms can run a
 *    live verifier on a real pipe with **no** model process. A production host inside
 *    `supervisor.ts` would sit in the same file as the seam it is supposed to be one
 *    implementation of.
 *
 * This file imports `worker-transport.ts`, the custody backend **interface**, `launch.ts`,
 * `protocol.ts`, `constants.ts` and the `WorkerHost` types — and **never `worker.ts`**,
 * which would drag CP-062's health carrier and the governed resolver into the supervisor's
 * closure and fail items 7/21 outright.
 *
 * ## The gated start (§4.11.1a steps 8–10), and what replaced suspension
 *
 * Rev 36 spawned the worker **suspended** so no descendant could exist before the nesting
 * did. Pass 6 measured that this cannot coexist with §4.8a's inherited-stdio transport: the
 * custody spawn passes a zeroed `STARTUPINFOW` with `bInheritHandles = 0`, so a
 * custody-spawned worker has no stdio and its READY frame reaches nothing (evidence §21.2).
 *
 * Rev 37 swaps the mechanism and keeps the invariant:
 *
 *     Bun.spawn (piped stdio)  →  adopt into a FRESH inner job  →  readbacks  →  `go`
 *
 * Between spawn and `go` the worker performs no application work at all, and that is not a
 * convention: `tests/static/embedding-broker-worker-quiescence.test.ts` proves over
 * `worker.ts`'s whole import closure that no process-creation API is reachable from it. So
 * the descendant window `CREATE_SUSPENDED` existed to close is closed by quiescence, and
 * **every worker descendant is born inside the inner job** — which is what keeps
 * "`readJobProcessIds` → zero" a sound proof of *descendant* death rather than a statement
 * about the direct child.
 *
 * The residual is explicit (§4.8a): this invariant rests on a protocol gate plus a static
 * check over code we own, rather than on kernel suspension of the worker itself.
 *
 * ## Three readbacks, and what each one actually discriminates
 *
 * §4.11.2 is categorical that *"a setter's return value is not evidence"*, so nothing here
 * trusts an assignment's return. But the readbacks are not interchangeable, and describing
 * them as one check would overclaim:
 *
 * - **worker-in-inner TRUE** — the assignment took effect at all.
 * - **supervisor-in-inner FALSE** — the property that makes selective termination *safe*.
 *   Lose it and `TerminateJobObject(inner)` kills the supervisor too, silently restoring the
 *   single-job design §4.11.1a replaced. This is the one an incorrect implementation loses
 *   without any test noticing.
 * - **worker-in-OUTER TRUE** — the identity check. Adoption addresses a **PID**, and a PID
 *   is not an identity. §4.11.1a puts our child in the outer job from birth by automatic
 *   association, so outer membership separates *a descendant of this supervisor* from any
 *   foreign process that might hold the PID. The backend's start-time window rejects a
 *   *pre-existing* process; only this rejects a *freshly recycled* one.
 *
 * The first two are re-asked here even though `adoptWorkerGeneration` already asserted them
 * internally. That is deliberate rather than redundant: `containsProcess` was widened at
 * step 2 specifically so a caller can **re-ask the OS at assertion time** instead of
 * accepting a boolean the implementation recorded during construction — which would let the
 * implementation grade its own homework.
 *
 * ## Fail closed, and who kills what
 *
 * Assignment or any readback failing means: kill the child **by the handle we hold**, record
 * a nesting failure, start no model work, return no custody object (§4.11.1a step 10). The
 * child is inside the outer job from birth, so even a kill that raced would leave it
 * contained by outer kill-on-close. `adoptWorkerGeneration` deliberately does **not**
 * terminate on failure — the caller created the process and owns that decision — so the kill
 * lives here, once, at the one site that holds the `Bun.spawn` handle.
 */

import { llamaSelectionArguments, isLlamaProvider, llamaBindingFor, type LlamaLaunchSelection } from './llama-selection.js';
import {
  EXIT_TERMINAL_GUARD,
  EXIT_WORKER_CLEAN,
  SUPERVISOR_CUSTODY_DEADLINE_MS,
  TREE_DEATH_VERIFICATION_MS,
  TREE_DEATH_VERIFICATION_POLL_MS,
  TREE_TERMINATION_EXIT_CODE,
  WORKER_MODELS_ROOT_FLAG,
  WORKER_REPLACEMENT_BOUND,
  WORKER_STDERR_COUNT_CAP_BYTES,
} from './constants.js';
import type {
  BrokerCustodyBackend,
  BrokerWorkerGenerationCustody,
  ProcessIdentity,
  ProcessLiveness,
  TreeAddress,
  WorkerGenerationCustody,
} from './custody-backend.js';
/**
 * **A VALUE import, new at Stage B, and the closure cost is stated rather than discovered.**
 *
 * Through Stage A this was `import type` only. B1 needs two runtime facts here — the tabled
 * binding for a requested provider, and whether READY's report matches it — and both must come
 * from the **one** `PROFILE_BINDINGS` table, or this file becomes a second resolution
 * authority and the drift §3.5.1 keeps one table to prevent is reintroduced at the exact seam
 * that formats the worker's argv.
 *
 * What it adds to this module's runtime closure is `execution-profile.ts` and its
 * `node:crypto` / `node:fs` / `node:path` imports. What it does **not** add is any forbidden
 * edge: §9.1 items 7/21 forbid `@huggingface/transformers`, `onnxruntime-*`,
 * `src/write/embedding.ts` and `src/embedding/broker/worker.ts`, and
 * `execution-profile.ts` is itself one of item 21's *client-path roots* — a module the purity
 * suite already asserts pure, precisely because §4.8 step 1 requires a client to compute the
 * compared core without loading ORT. The suite is re-run rather than reasoned about.
 */
import {
  WORKER_PROFILE_FLAG,
  bindingForProvider,
  formatProfileBinding,
  isPositiveInteger,
  isLlamaComparedCore,
  profileBindingsEqual,
  type ComparedCore,
  type ExecutionProvider,
  type ProfileBinding,
  type WorkerRuntimeFacts,
} from './execution-profile.js';
import { FramingError, encodeRequestFrame, type ByteSink, type DecodedFrame } from './framing.js';
import { buildBrokerLaunchSpec, interpreterProofMatches, type InterpreterProof } from './launch.js';
import {
  MAX_TEXT_CHARS,
  PROTOCOL_VERSION,
  decodeVectorPayload,
  encodeEmbeddingRequest,
  encodeWorkerRelease,
  encodeServerGo,
  generateNonce,
  parseServerGuarded,
  parseServerGo,
  serverGoMatches,
  parseResponseHeader,
  type EmbeddingRequest,
  type RequestKind,
  type WorkerState,
} from './protocol.js';
import type { WorkerDispatchOutcome, WorkerHost } from './supervisor.js';
import { FramedChannel, type ReadableByteSource } from './worker-transport.js';
import { GpuStderrClassifier, inFlightSummary, type GpuWorkerFailureFacts, type GpuInFlight } from './gpu-incidents.js';
import type { SpaceRefusal } from './space-refusal.js';

/* ------------------------------------------------------------------------- */
/* The worker's READY frame, structurally rather than by import               */
/* ------------------------------------------------------------------------- */

/**
 * READY's shape, declared here rather than imported from `worker.ts`.
 *
 * Importing the type would import the module, and `worker.ts` is a **forbidden source** for
 * the supervisor closure (§9.1 item 7): it statically reaches CP-062's health carrier and
 * the realm guard. A `import type` is erased at runtime but is still an edge the purity
 * walker traverses, so it would fail the static half of item 7 — correctly.
 *
 * The duplication is bounded and deliberate, and the wire is the contract either way: §4.8a
 * pins this frame, and the host validates every field it consumes rather than trusting the
 * declaration to match.
 */
export interface WorkerReadyFacts {
  readonly status: 'ready';
  readonly executionProfile: ComparedCore;
  readonly canonicalProfile: string;
  readonly runtimeFacts: WorkerRuntimeFacts;
}

/** The worker's READY status literal, duplicated for the same reason as the type above. */
const WORKER_READY = 'ready';

/** READY's exact key set — extra or missing keys are a protocol violation, not a variation. */
const WORKER_READY_KEYS = ['canonicalProfile', 'executionProfile', 'runtimeFacts', 'status'] as const;

/**
 * Validate a READY frame instead of casting to it.
 *
 * The comment on {@link WorkerReadyFacts} says the host *"validates every field it consumes
 * rather than trusting the declaration to match."* Until pass 16 it did not: the READY branch
 * cast the parsed object and wrote `profile`, `canonicalProfile` and `runtimeFacts` straight
 * onto the generation. Those three are what the supervisor advertises in its health object and
 * what `dispatch` sends as the request's `executionProfile` for the generation's whole life,
 * so an unchecked one is not a cosmetic defect — a READY whose `executionProfile` was absent
 * left `generation.profile` undefined while `state` became `'ready'`, and the only thing
 * standing between that and a dispatch was `dispatch`'s own null check.
 *
 * **Exact keys**, matching how `protocol.ts` treats every pinned header: an unexpected key
 * means the peer is speaking a protocol this build does not pin, and accepting the subset it
 * shares is how a version skew becomes a silent behaviour difference.
 *
 * What this deliberately does **not** do is recompute `canonicalComparedCore(executionProfile)`
 * and compare it to `canonicalProfile`. That check is strictly stronger — it would catch a
 * worker whose two self-descriptions disagree — but it needs a *value* import of
 * `execution-profile.js`, and both `supervisor.ts` and this module import that module
 * type-only today. Adding it would put a new module in the supervisor's runtime closure, which
 * §9.1 item 7's purity evidence characterizes and Stage B freezes. Queued for Rev 40 with that
 * cost named, rather than taken silently here.
 */
function parseWorkerReadyFacts(header: Record<string, unknown>): WorkerReadyFacts | null {
  const keys = Object.keys(header).sort();
  if (keys.length !== WORKER_READY_KEYS.length) return null;
  if (!keys.every((k, i) => k === WORKER_READY_KEYS[i])) return null;

  if (header.status !== WORKER_READY) return null;
  if (typeof header.canonicalProfile !== 'string' || header.canonicalProfile.length === 0) return null;
  if (typeof header.executionProfile !== 'object' || header.executionProfile === null) return null;
  if (typeof header.runtimeFacts !== 'object' || header.runtimeFacts === null) return null;

  // **The two binding fields are VALIDATED here, not read off the cast downstream.**
  //
  // `startGeneration` compares this report's binding against the one it requested. Reading
  // `.executionProvider` off an unchecked cast would make that comparison
  // `undefined !== 'webgpu'` for a READY that carries no binding at all — which *refuses*,
  // and refuses for a reason that is not the one the check names. A mismatch and a malformed
  // frame are different facts about the worker, and a check that cannot tell them apart
  // reports the wrong one whenever the second occurs.
  const core = header.executionProfile as Record<string, unknown>;
  if (core.profileVersion !== '2' && core.profileVersion !== '3') return null;
  if (core.profileVersion === '3' && !isLlamaComparedCore(core)) return null;
  if (typeof core.executionProvider !== 'string' || typeof core.dtype !== 'string') return null;

  // §7.2b: *"strict validation and publication of post-load `hostLogicalProcessors`"*. Strict
  // is the operative word — freeze row 4 makes a missing or malformed fact invalidate the
  // parity arm, so a READY that omits it is not a READY this host may accept and then
  // advertise. `nativeInferenceBuild` is checked as present rather than by shape: its own
  // union already carries an explicit `not_applicable` arm for the ambiguous case, so shape
  // validation belongs to whoever consumes that union, not to this admission gate.
  const facts = header.runtimeFacts as Record<string, unknown>;
  if (!isPositiveInteger(facts.hostLogicalProcessors)) return null;
  if (typeof facts.nativeInferenceBuild !== 'object' || facts.nativeInferenceBuild === null) return null;

  return {
    status: WORKER_READY,
    executionProfile: header.executionProfile as ComparedCore,
    canonicalProfile: header.canonicalProfile,
    runtimeFacts: header.runtimeFacts as WorkerRuntimeFacts,
  };
}

/**
 * The binding a READY frame reports, as a comparable value.
 *
 * Separated from {@link parseWorkerReadyFacts} because the two answer different questions:
 * that one asks *"is this a well-formed READY?"*, this one asks *"which binding does it
 * claim?"*. Folding them together would make one `null` mean both, and the host's two
 * refusals — `worker emitted an invalid READY frame` and a binding mismatch — must stay
 * distinguishable, because only the second says anything about the requested profile.
 */
function readyBinding(facts: WorkerReadyFacts): ProfileBinding {
  return {
    executionProvider: facts.executionProfile.executionProvider,
    dtype: facts.executionProfile.dtype,
  };
}

/* ------------------------------------------------------------------------- */
/* Diagnostics — content-free (§4.1, §9.1 item 10)                            */
/* ------------------------------------------------------------------------- */

export type WorkerHostDiagnostic =
  | 'worker_spawned'
  | 'worker_adopted'
  | 'nesting_failure'
  | 'outer_membership_unverified'
  | 'worker_released'
  | 'worker_ready'
  /** CP-stm-108 follow-up: the once-after-READY Windows working-set trim failed; harmless, the worker keeps serving. */
  | 'worker_trim_failed'
  | 'worker_ready_timeout'
  | 'worker_exited'
  | 'worker_terminated'
  | 'worker_death_unverified'
  | 'stale_frame_rejected'
  /**
   * A well-formed READY from the CURRENT generation that reports a binding this host did not
   * request (§3.5.1, B1).
   *
   * **Its own name, and not `stale_frame_rejected`.** That event means *"a frame from a
   * superseded generation"* — a frame this host is right to ignore because a newer worker
   * owns the model. This is the opposite situation: the frame is from the live generation,
   * it is well-formed, and it is exactly the frame the host was waiting for — it simply
   * describes a worker that is not the one requested. Reporting it as stale would say the
   * host received a late frame, when what happened is that the profile selection did not
   * take effect; those two lead a diagnosis in opposite directions.
   *
   * It is also not §4.6's `profile_mismatch`. That is a **wire failure reason** on the
   * request path — a *client's* compared core disagreeing with a running worker's, answered
   * with no vector body. This is the **start** path, before any request exists, and
   * `supervisor.ts` is explicit that merging two vocabularies makes an arm asserting one
   * satisfiable by the other.
   */
  | 'worker_binding_mismatch'
  | 'replacement_bound_reached'
  /**
   * A start that failed after adoption was unwound: the child killed by handle, death
   * verified, inner job disposed, no generation left installed.
   *
   * Named distinctly from `nesting_failure` because the two causes are different — a custody
   * topology that could not be formed, versus a worker that formed one and never reported
   * READY — and from the supervisor's own `worker_start_failed` because the two vocabularies
   * are deliberately separate (`supervisor.ts`: merging them would make an arm that asserts
   * *"the supervisor emitted X"* satisfiable by the host emitting something else).
   */
  | 'worker_start_unwound'
  /**
   * Freeze row 18's content-free stderr fact for a generation that has **ended**.
   *
   * Emitted at exit rather than only exposed live, because a count that dies with its
   * generation reports nothing about the case it exists for: a worker that spewed and was
   * replaced is precisely what is worth knowing, and by the time anyone asks,
   * `generationState` is the *successor*. {@link BrokerWorkerHost.stderrCounters} answers
   * about the current worker; this answers about one that is gone.
   *
   * The detail carries a byte count and an overflow bit and nothing else — never a chunk,
   * never a decoded line (§13.5.1, §4.8 item 10).
   */
  | 'worker_stderr';

/**
 * A typed operational fact plus a **bounded, content-free** detail.
 *
 * §9.1 item 10 puts text, vectors, token IDs and `T` in the never-log set; §13.1a (J) leaves
 * the path prohibition in force. Nothing here carries request material, and the detail is a
 * short mechanism string — never a payload, never a path.
 */
export type WorkerHostDiagnosticSink = (event: WorkerHostDiagnostic, detail?: string) => void;

/* ------------------------------------------------------------------------- */
/* Configuration                                                              */
/* ------------------------------------------------------------------------- */

export interface WorkerHostConfig {
  readonly gpuTimingRoot?: string;
  readonly llamaUnitItems?: 1 | 2 | 4 | 8;
  readonly llamaSelection?: LlamaLaunchSelection;
  readonly artifactReceiptPath?: string;
  /** Absolute path of `worker.ts`. Named rather than derived so a fixture can point at the
   *  same entry the production supervisor uses without this module resolving paths. */
  readonly workerEntry: string;
  /**
   * The execution provider this host requests of its workers — **required, not defaulted**.
   *
   * §7.2b gives `supervisor.ts` *"GPU worker selection"*, and this is the seam that selection
   * travels through. Through Stage A there was none: `RunSupervisorOptions.executionProvider`
   * existed for §4.11.6's posture gate but was never forwarded here, and `worker.ts`
   * constructed `'cpu'` unconditionally — so a supervisor whose posture gate had just
   * *permitted* a GPU worker started a CPU one, and nothing anywhere disagreed.
   *
   * Required rather than `?? 'cpu'` because a defaulting host reinstates that exact silence
   * one level up. The dtype is not carried alongside it: a provider is what a supervisor
   * selects, and {@link bindingForProvider} resolves the pair from the one table, at one site,
   * so the argv the worker receives and the binding this host later cross-checks cannot drift.
   */
  readonly executionProvider: ExecutionProvider;
  /** The fixed safe working directory (§4.8 step 4). */
  readonly workingDirectory: string;
  /** The explicit model-cache/artifact root (§4.8 step 4). */
  readonly cacheRoot: string;
  readonly interpreterPath?: string;
  /** Executing-supervisor receipt, or an explicit override qualified before counted startup. */
  readonly interpreterProof: InterpreterProof;
  /**
   * The child's environment.
   *
   * Production leaves this undefined and `launch.ts`'s allowlist applies. **Every Stage-A
   * real-process fixture supplies `buildCurrentIsolatedChildEnvironment()` instead** (§7.2a):
   * `XDG_CACHE_HOME` is a PROTECTED_ENV_KEY, so a child built through the production helper
   * would face an empty cache and download ~131 MB.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /** §4.8 step 7's READY deadline. */
  readonly readyDeadlineMs?: number;
  /** §4.10's bounded replacement. Exceeding it publishes unavailable and stops replacing. */
  readonly replacementBound?: number;
  readonly custodyDeadlineMs?: number;
  /**
   * How long {@link BrokerWorkerHost.settledLiveness} retries an `unanswerable` liveness
   * reading before returning it as the verdict. Defaults to
   * {@link TREE_DEATH_VERIFICATION_MS}.
   *
   * Exposed so **both** branches are drivable inside a test's own patience: a subject that
   * settles within the bound reaches `dead`, and one that never settles reaches
   * `unanswerable` without a sixty-second wait. A bound that could only ever succeed would
   * make the standing-`unanswerable` outcome unreachable and asserted by nothing.
   */
  readonly livenessVerificationMs?: number;
  /**
   * How long a channel close waits for `child.exited` before classifying the death
   * **unverified** (§4.10). Defaults to {@link EXIT_CLASSIFICATION_GRACE_MS}.
   *
   * Exposed so both branches are drivable: a child that exits reaches its class, and a child
   * whose exit never arrives reaches the third value. A grace that could only ever succeed
   * would make "unverified" an unreachable state asserted by nothing.
   */
  readonly exitClassificationGraceMs?: number;
  /**
   * How long a nesting-failure kill waits for `child.exited` before it asks the OS directly
   * (§4.11.1a step 10). Defaults to {@link NESTING_FAILURE_KILL_GRACE_MS}.
   *
   * Exposed for the same reason as the grace above: a fixture that refuses to die must be
   * able to reach the still-alive verdict inside a test's budget, or the branch that reports
   * it is asserted by nothing.
   */
  readonly nestingFailureKillGraceMs?: number;
  /** CP-stm-108 follow-up: delay from READY to the one Windows server working-set trim. The trim is a synchronous kernel
   * call that walks the working set (71 ms for the 0.6B; about 0.5 s inferred for the 8B), so it waits until the request
   * that caused the start has been served. Tests set 0. */
  readonly serverTrimDelayMs?: number;
}

/**
 * The window a channel close allows `child.exited` before the death is classed unverified.
 *
 * **A pin, not a measurement.** Pass 11 measured the ordering that makes it necessary —
 * stdout's close beats `child.exited` **2/2** across exits 70 and 73 — but not the
 * distribution of the gap. 250 ms is chosen to sit under §4.7's smallest client budget
 * (`EMBEDDING_QUERY_TIMEOUT_MS` = 200 ms is already lost by the time a worker dies) while
 * being orders of magnitude above an ordinary process-exit notification. Queued for Rev 39.
 */
const EXIT_CLASSIFICATION_GRACE_MS = 250;

/**
 * The window a nesting-failure kill allows `child.exited` before asking the OS directly.
 *
 * Longer than the classification grace above, and for a different reason: that one races a
 * death already in progress, while this one has just *issued* the kill and must allow the
 * process to be torn down. 2,000 ms matches {@link BrokerWorkerHost.stop}'s existing wait for
 * a clean exit, so the two shutdown paths do not disagree about how long a Windows process
 * takes to die. Exceeding it is not a failure — it is the third value.
 */
const NESTING_FAILURE_KILL_GRACE_MS = 2_000;

/** The process-creation seam. Production is `Bun.spawn`; a fixture substitutes to drive the
 *  fail-closed arms without needing a process that fails to be adoptable on demand. */
export interface SpawnedChild {
  readonly pid: number;
  readonly stdin: { write(chunk: Uint8Array): number; flush(): number | Promise<number>; end(): void };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(code?: number): void;
}

export type SpawnWorkerFn = (params: {
  readonly commandLine: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}) => SpawnedChild;

export interface WorkerHostDependencies {
  readonly custody: BrokerCustodyBackend;
  /**
   * The OUTER tree this supervisor lives in, for the identity readback.
   *
   * `null` means *"no outer tree to verify against"* and is a **test seam, not a
   * production shape**: a supervisor started through §4.11.1a always has one. When it is
   * null the check is skipped and `outer_membership_unverified` is emitted, so a skipped
   * identity check can never read as a passed one (§13.5.2 — a check that never ran is not
   * a negative result).
   */
  readonly outerTree: TreeAddress | null;
  /** This supervisor's own identity, for the supervisor-not-in-inner assertion. */
  readonly supervisorIdentity: ProcessIdentity;
  readonly nowMs: () => number;
  readonly diagnostic?: WorkerHostDiagnosticSink;
  readonly spawn?: SpawnWorkerFn;
}

/* ------------------------------------------------------------------------- */
/* stdio adapters — Bun's shapes are not Node's, and the difference is real   */
/* ------------------------------------------------------------------------- */

/**
 * Adapt Bun's `FileSink` to §4.6's {@link ByteSink}.
 *
 * **The backpressure story is stated rather than implied, because the interface promises a
 * handshake this sink does not have.** Node's `Writable.write()` returns `false` when its
 * buffer is full and later emits `drain`; `writeFrame` is built on exactly that. Bun's
 * `FileSink` has neither — `write()` returns the byte count it buffered and there is no
 * `drain` event to subscribe to.
 *
 * So `write()` reports `true` (the sink accepted the bytes) and `once('drain')` is never
 * invoked. That is not a silent weakening: it is what the transport has always done. The
 * fixture has written frames this way through A1's bitwise parity and the §8.3 transport
 * proof, **including a 393,216-byte payload round-trip**, so buffering-without-drain is a
 * measured property of this boundary rather than an assumption. Recorded for Rev 38 so
 * §4.8a's "identical discipline to §4.6" is read with this one exception visible.
 *
 * `flush()` is called and its result deliberately ignored: it may return a promise, and
 * awaiting it inside a synchronous `write()` is impossible. Ordering is preserved by the
 * sink itself, which is the property frames actually depend on.
 */
function fileSinkAsByteSink(stdin: SpawnedChild['stdin']): ByteSink {
  return {
    write(chunk: Uint8Array): boolean {
      stdin.write(chunk);
      void stdin.flush();
      return true;
    },
    once(_event: 'drain', _listener: () => void): unknown {
      // No drain event exists on this sink; see the note above. Returning without
      // subscribing is correct precisely because `write` never reports `false`.
      return undefined;
    },
  };
}

/**
 * Adapt a `ReadableStream` to {@link ReadableByteSource}.
 *
 * `FramedChannel`'s constructor subscribes synchronously, so the pump must not start until
 * it has. {@link PumpedSource.start} is therefore explicit rather than implicit — an
 * auto-starting pump would race the constructor and drop the first chunk, and the symptom
 * would be a READY frame that never arrives.
 */
class PumpedSource implements ReadableByteSource {
  private readonly onData: Array<(chunk: Uint8Array) => void> = [];
  private readonly onEnd: Array<() => void> = [];
  private started = false;

  constructor(private readonly stream: ReadableStream<Uint8Array>) {}

  on(event: 'data' | 'end' | 'close', listener: ((chunk: Uint8Array) => void) & (() => void)): unknown {
    if (event === 'data') this.onData.push(listener);
    else this.onEnd.push(listener);
    return this;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void (async () => {
      const reader = this.stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined) for (const l of this.onData) l(value);
        }
      } catch {
        // A read error is a closed channel for our purposes; the close handlers below
        // resolve outstanding work rather than leaving it awaiting (§4.8a).
      }
      // `FramedChannel` treats 'end' and 'close' identically and guards re-entry, so one
      // notification is enough and a second would be harmless.
      for (const l of this.onEnd) l();
    })();
  }
}

/**
 * Freeze row 18's content-free stderr fact: a saturating byte count and an overflow bit.
 *
 * `bytes` is the true total until it reaches the cap, after which it pins there and
 * `overflow` becomes true — so `overflow` reads as *"the true total is at least the cap"*,
 * never as an exact quantity.
 */
export interface StderrCounters {
  readonly bytes: number;
  readonly overflow: boolean;
}

/**
 * Freeze row 18 — **drain, discard, and count** the worker's stderr.
 *
 * ## The defect this closes, and why nothing was leaking
 *
 * `defaultSpawn` pipes all three streams, and stdin/stdout carry the protocol. stderr was
 * piped *and never read by anyone*. B4 measured the consequence honestly: nothing is retained
 * (there is no reader to retain it), the count is not exposed, and **the burst deadlock row
 * 18 warns about was untested**.
 *
 * That last part is the real hazard, and it is not about privacy. An OS pipe has a fixed
 * kernel buffer. A writer whose reader never drains blocks in `write()` once it fills — and
 * the worker's stderr writer is the *same thread* that services stdin and writes response
 * frames to stdout. So a worker that emits enough native chatter stops answering dispatches
 * while remaining alive, healthy by every liveness probe, and holding the model. The
 * supervisor's custody deadline would eventually classify it, but the cause would look like
 * an inference stall rather than a full pipe, and the replacement worker would inherit the
 * same condition on the same input.
 *
 * ## "Retain zero payload bytes" is a property of this loop, not a promise elsewhere
 *
 * Each chunk is measured and dropped. It is never copied, decoded, concatenated, buffered,
 * logged, or handed to a sink — so there is no configuration, verbosity level, or later
 * caller that can turn this into a retained transcript. That is what makes §13.5.1's
 * guarantee structural here rather than a matter of who calls what.
 */
class StderrDrain {
  readonly classifier = new GpuStderrClassifier();
  private counted = 0;
  private saturated = false;
  private started = false;

  /** Resolves when the pipe has ended — see {@link settled} for why that matters. */
  private readonly ended: Promise<void>;
  private markEnded!: () => void;

  constructor(
    private readonly stream: ReadableStream<Uint8Array>,
    private readonly capBytes: number = WORKER_STDERR_COUNT_CAP_BYTES,
  ) {
    this.ended = new Promise<void>((resolve) => { this.markEnded = resolve; });
  }

  /**
   * Begin draining. Idempotent, and **detached on purpose**: nothing awaits this loop, because
   * the whole point is that it keeps the pipe moving independently of whatever the host is
   * doing on the protocol channel.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    void (async () => {
      try {
        const reader = this.stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          this.classifier.feed(value);
          const next = this.counted + value.byteLength;
          if (next >= this.capBytes) {
            this.counted = this.capBytes;
            this.saturated = true;
          } else {
            this.counted = next;
          }
          // Only a closed class and <=256 transient carry bytes survive this read.
        }
      } catch {
        // A read error is a closed pipe as far as counting goes. Swallowed rather than
        // rethrown: this loop is detached, so an escaping rejection would become an
        // unhandled one — taking down a supervisor over a diagnostic.
      }
      this.markEnded();
    })();
  }

  snapshot(): StderrCounters {
    return { bytes: this.counted, overflow: this.saturated };
  }

  /**
   * The count once the pipe has ended, or once {@link STDERR_SETTLE_BOUND_MS} elapses.
   *
   * **`child.exited` resolving does not mean stderr has been fully read.** The drain loop is
   * detached and the last chunks can still be in flight, so snapshotting at exit would emit a
   * number that is *sometimes* short — a diagnostic whose value cannot be trusted is worse
   * than none, because it reads exactly like a true one.
   *
   * Bounded rather than unconditional: if the stream somehow never ends, this reports what it
   * has instead of withholding the fact forever. The bound is not a correctness knob — it is
   * the choice to report a possibly-short count over reporting nothing, and it is why
   * {@link snapshot} stays available for callers that want the live value.
   */
  async settled(): Promise<StderrCounters> {
    await Promise.race([
      this.ended,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STDERR_SETTLE_BOUND_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    return this.snapshot();
  }
}

/**
 * How long {@link StderrDrain.settled} waits for a dead child's pipe to finish.
 *
 * Local to this module and deliberately small: the child is already gone by every call site,
 * so this covers chunks in flight, not a live writer.
 */
const STDERR_SETTLE_BOUND_MS = 1_000;

/* ------------------------------------------------------------------------- */
/* The host                                                                   */
/* ------------------------------------------------------------------------- */

interface Generation {
  readonly incident: IncidentTracking;
  readonly id: string;
  readonly child: SpawnedChild;
  readonly custody: BrokerWorkerGenerationCustody;
  readonly channel: FramedChannel;
  /**
   * The binding this generation's worker was **launched with**, carried on its argv.
   *
   * Generation-scoped rather than host-scoped for the same reason every other callback here
   * is: `this.config.executionProvider` is what the host would request *now*, and READY
   * arrives asynchronously. Comparing a live frame against current config rather than against
   * what this child was actually told would make the check answer a question about the host
   * instead of a question about the worker.
   */
  readonly requestedBinding: ProfileBinding;
  profile: ComparedCore | null;
  canonicalProfile: string | null;
  runtimeFacts: unknown;
  state: WorkerState;
  /** Set when the worker exits, so a dispatch after death fails fast rather than hanging. */
  dead: boolean;
  /**
   * The **supervisor** is reaping this generation itself (§4.10 custody deadline, §4.9 stop),
   * so its death must not be reported back to the supervisor as an unexpected one.
   *
   * Set at the *top* of {@link BrokerWorkerHost.terminate}, before the first `await`, and
   * that placement is the whole guard. `generation.dead` is set only *after*
   * `custody.terminate()` resolves, so a child that dies during that await — the ordinary
   * case, since terminating the job is what kills it — would otherwise reach
   * {@link BrokerWorkerHost.onWorkerGone} with `dead` still false and notify the supervisor
   * of a "crash" it had itself just ordered, re-entering the remedy while the first pass was
   * still inside it.
   */
  reaped: boolean;
  /** CP-stm-121: converge stop/unwind/remedy on the same server-covering death proof. */
  termination?: Promise<{ readonly terminated: boolean; readonly deathVerified: boolean }>;
  exitCode: number | null;
  /**
   * Freeze row 18's drain for THIS generation's child.
   *
   * Generation-scoped like every other per-child fact here: a host-scoped counter would
   * accumulate across replacements and answer *"has any worker ever spewed"*, which is not a
   * question anyone asks and which would make a replaced worker's silence indistinguishable
   * from its predecessor's noise.
   */
  readonly stderr: StderrDrain;
}

interface Waiter {
  resolve(outcome: WorkerDispatchOutcome): void;
}

interface IncidentTracking {
  workerGeneration: string;
  readyAtMs: number | null;
  requestsServed: number;
  inFlight: GpuInFlight | null;
  exitCode: number | null;
  retiring: boolean;
  stderr: StderrDrain | null;
}

export class BrokerWorkerHost implements WorkerHost {
  private readonly config: WorkerHostConfig;
  private readonly deps: WorkerHostDependencies;

  private generationState: Generation | null = null;
  private starting: Promise<void> | null = null;
  private replacements = 0;
  private stopped = false;
  private gpuStartBlocked = false;
  private gpuLoadAttempts = 0;
  private lastIncident: IncidentTracking | null = null;
  private linuxLlamaDeathUnverified = false;

  /** Bounded metadata only. It outlives termination, never retains request text. */
  gpuFailureFacts(): GpuWorkerFailureFacts | null {
    const g = this.lastIncident;
    if (this.effectiveProvider === 'cpu' || g === null) return null;
    const classified = g.stderr?.classifier.snapshot();
    return { workerGeneration: g.workerGeneration,
      binding: isLlamaProvider(this.effectiveProvider)
        ? llamaBindingFor(this.deps.custody.platform === 'linux' ? 'linux' : 'win32', this.effectiveProvider) : 'webgpu/fp16',
      phase: g.retiring ? 'retiring' : g.readyAtMs === null ? g.stderr?.classifier.startupPhase() ?? 'loading'
        : g.inFlight ? 'serving' : 'idle',
      readyAtMs: g.readyAtMs, requestsServed: g.requestsServed, inFlight: g.inFlight,
      exitCode: g.exitCode, fatalClass: classified?.fatalClass ?? 'unknown', cause: classified?.cause ?? 'none' };
  }

  /**
   * CP-stm-108 2.2.5: the engine worker's pre-READY setup or capacity refusal, from its closed
   * stderr line, or null. Any other start failure (an incident, a port, a timeout) is null here
   * and keeps CP-106's path.
   */
  setupRefusal(): SpaceRefusal | null {
    const g = this.lastIncident;
    if (!isLlamaProvider(this.effectiveProvider) || g === null || g.readyAtMs !== null) return null;
    const fact = g.stderr?.classifier.llamaFailure() ?? null;
    if (fact === null || (fact.kind !== 'model_setup_refused' && fact.kind !== 'insufficient_gpu_memory')) return null;
    return { kind: fact.kind, cause: fact.cause, totalMiB: fact.totalMiB, needMiB: fact.needMiB };
  }

  private readonly waiters = new Map<string, Waiter>();
  private requestCounter = 0;

  /** §4.10's crash notification. See {@link onUnexpectedDeath}. */
  private unexpectedDeath: (() => void) | null = null;

  constructor(config: WorkerHostConfig, deps: WorkerHostDependencies) {
    if (!interpreterProofMatches(config.interpreterProof,
      config.interpreterPath ?? process.execPath)) {
      throw new Error('worker interpreter proof required before counted startup');
    }
    this.config = config;
    this.deps = deps;
    this.effectiveProvider = config.executionProvider;
  }

  /* ----------------------------------------------------------------------- */
  /* The supervisor's view                                                    */
  /* ----------------------------------------------------------------------- */

  /**
   * §4.10: tell the supervisor about a worker death **it did not cause**.
   *
   * Three conditions gate the call, and each excludes a different non-crash:
   *
   * - `!this.stopped` — §4.9's idle exit ends the worker deliberately. That is an accepted
   *   shutdown, not a failure, and replacing the worker there would defeat the one thing idle
   *   exit exists to do: release the model allocation.
   * - `!generation.reaped` — the supervisor is already inside the remedy (see
   *   {@link Generation.reaped}).
   * - the generation had reached `ready` — a generation that dies *before* READY is a **start
   *   failure**, and it already has an owner: `awaitReady` rejects, `ensureStarted` throws,
   *   and the caller (the eager start, or `startReplacement`) decides. Notifying as well
   *   would run the crash remedy concurrently with a start that is still unwinding.
   */
  onUnexpectedDeath(handler: () => void): void {
    this.unexpectedDeath = handler;
  }

  state(): WorkerState {
    const g = this.generationState;
    if (g === null || g.dead) return 'starting';
    return g.state;
  }

  generation(): string | null {
    const g = this.generationState;
    return g === null || g.dead ? null : g.id;
  }

  executionProfile(): ComparedCore | null {
    const g = this.generationState;
    return g === null || g.state !== 'ready' ? null : g.profile;
  }

  runtimeFacts(): unknown | null {
    const g = this.generationState;
    return g === null || g.state !== 'ready' ? null : g.runtimeFacts;
  }

  /**
   * Freeze row 18's live counters for the current generation's worker.
   *
   * **Not gated on `state === 'ready'`, unlike its neighbours above, and the difference is the
   * point.** Those answer *"what is this worker serving?"*, which is meaningless before READY.
   * This answers *"how much has this child written to a pipe nobody reads?"* — and the
   * interesting window is precisely the one before READY, when a worker is loading a model and
   * a native layer is most likely to be noisy. Gating it would blind the accessor to the
   * condition it exists to observe.
   *
   * `null` only when no generation exists at all. A dead generation still reports: its count
   * is a fact about what happened, and the matching `worker_stderr` diagnostic carries it past
   * replacement.
   */
  stderrCounters(): StderrCounters | null {
    const g = this.generationState;
    return g === null ? null : g.stderr.snapshot();
  }

  /* ----------------------------------------------------------------------- */
  /* Last-known facts — what OUTLIVES the generation that produced them        */
  /* ----------------------------------------------------------------------- */

  /**
   * The four accessors below answer *"what did the last worker do?"*, where every accessor
   * above answers *"what is the current worker doing?"*, and the difference is the whole
   * reason they exist.
   *
   * `diagnostics.ts` writes a record whose warrant (§13.1a(J)) is the case where the
   * supervisor is **already gone** — the worker died, the generation was replaced, or §4.9
   * idle-exited the tree. Every accessor above returns `null` in exactly that case:
   * `executionProfile()` and `runtimeFacts()` gate on `state === 'ready'`, and
   * {@link stderrCounters} and {@link generation} gate on a generation existing at all. A
   * record built from those would be blank at precisely the moment it is read, which is a
   * diagnostics file that reports nothing about the only situation it was written for.
   *
   * They are **never cleared**. A replacement overwrites them with its own facts; a death
   * leaves the dead generation's, which is the fact worth keeping. Host-scoped rather than
   * generation-scoped is therefore deliberate here and NOT a departure from
   * {@link Generation.requestedBinding}'s reasoning — that value is compared against a live
   * frame, where using a host-scoped value would answer a question about the host instead of
   * about the worker. These are not compared against anything; they are reported.
   */
  private lastBinding: string | null = null;
  private lastLogicalProcessors: number | null = null;
  private lastExit: number | null = null;
  private lastStderr: StderrCounters | null = null;

  /**
   * The provider the **next** start will request — one source of truth for what gets launched.
   *
   * Initialized from {@link WorkerHostConfig.executionProvider} and changed only by
   * {@link blockGpuProfile}. It is mutable state on the host rather than a parameter threaded
   * through `ensureStarted`, and that is the point: `startGeneration` is reached by **two**
   * callers — the supervisor's replacement gate and `dispatch`'s own `ensureStarted` — and a
   * parameter would leave the second one launching `config.executionProvider` after the gate
   * had decided otherwise. That is not hypothetical: a dispatch racing `reapAndReplace` would
   * start a GPU worker behind a posture the supervisor had just latched shut.
   *
   * The same discipline `runSupervisor` states at its posture gate, one level down: *"two
   * readings can disagree only in the direction that matters — a gate that evaluated `webgpu`
   * and a host that launched something else."*
   */
  private effectiveProvider: ExecutionProvider;

  /** `<provider>/<dtype>` as the last accepted READY resolved it. */
  lastReadyBinding(): string | null {
    return this.lastBinding;
  }

  /**
   * The provider the next start will request (§4.10, §4.11.6).
   *
   * Read by the supervisor's replacement gate to decide whether the worker that just died was
   * a GPU worker. It reports the host's **live** intent, not its construction-time config, so
   * a gate that already latched CPU sees CPU and cannot re-enter the GPU branch.
   */
  executionProvider(): ExecutionProvider {
    return this.effectiveProvider;
  }

  /**
   * §4.10 / §4.11.6: this host may not launch a GPU binding again — subsequent starts use CPU.
   *
   * Idempotent, and one-way by construction: nothing restores `webgpu`. §4.10 requires that
   * *"subsequent automatic starts remain CPU until the existing explicit user/operator posture
   * reset"*, and the reset is a **new** supervisor reading a fresh `R/generations` — not a
   * method on a live host. Offering an unblock here would be a second, in-process route to a
   * GPU start that no durable record gates.
   *
   * A host constructed for CPU is unaffected; calling this on one is a no-op rather than an
   * error, because the caller's question is "may GPU be used" and the answer is already no.
   */
  blockGpuProfile(): void {
    // Historical method name retained for source compatibility. It blocks a
    // future GPU start; it NEVER changes device class (CP-stm-106).
    if (this.effectiveProvider !== 'cpu') this.gpuStartBlocked = true;
  }

  /**
   * Read process liveness until it **settles**, or until the verification bound expires.
   *
   * Returns `'alive'` or `'dead'` as soon as either is read; `'unanswerable'` only when the
   * bound expires with the question still unanswered; `null` when the backend reports a hard
   * failure, which {@link CustodyBackend.isProcessAlive} defines as *"an identity this backend
   * cannot interpret at all"* — not a transient, so it is not retried.
   *
   * **Why a loop rather than a reading.** `unanswerable` has two populations with opposite
   * remedies, and one reading cannot tell them apart:
   *
   * - **Transient** — the subject was just terminated and this process still holds a handle,
   *   so `OpenProcess` succeeds on a dying process and the two liveness APIs disagree. B2
   *   measured ~29 ms / four readings for this (evidence §B2, `2026-09-04a`). It clears itself.
   * - **Standing** — `ERROR_ACCESS_DENIED` or an identity this account cannot open. It does
   *   not clear, and DD-10 correctly refuses the replacement.
   *
   * Waiting is what discriminates them, and §4.11.3 says to wait: *"never collapse uncertainty
   * into death."* The bound is {@link TREE_DEATH_VERIFICATION_MS}, the same figure the tree's
   * own death verification uses, because it answers the same question about the same
   * population — and it is consumed **only** while the answer is genuinely unavailable, since
   * both settled values return on the first reading that produces them.
   *
   * **At least one reading always happens**, even at a zero bound. A deadline check placed
   * before the first call would let a short bound return `unanswerable` having never asked —
   * §13.5.2's *a check that never ran is not a negative result*, in its most literal form.
   */
  private async settledLiveness(
    identity: ProcessIdentity,
  ): Promise<ProcessLiveness | null> {
    const boundMs = this.config.livenessVerificationMs ?? TREE_DEATH_VERIFICATION_MS;
    const deadline = this.deps.nowMs() + boundMs;
    for (;;) {
      const reading = await this.deps.custody.isProcessAlive(identity);
      if (!reading.ok) return null;
      if (reading.value !== 'unanswerable') return reading.value;
      if (this.deps.nowMs() >= deadline) return 'unanswerable';
      // **This timer is NOT unref'd, and the neighbouring ones are — the difference is load
      // bearing.** `killChild`'s grace timer races `child.exited`, so that promise settles
      // whichever side wins and unref'ing it only declines to hold the process open for a
      // deadline it does not need. This timer is the **sole** resolution path for its promise:
      // unref'd, nothing keeps the loop alive to fire it, the await never returns, and the
      // caller hangs rather than reaching its own deadline. Found exactly that way — the
      // liveness arms hung while every other arm passed, and a per-test timeout could not
      // interrupt a promise that simply never settled.
      await new Promise<void>((resolve) => { setTimeout(resolve, TREE_DEATH_VERIFICATION_POLL_MS); });
    }
  }

  /** Freeze row 4's post-load parity fact from the last accepted READY. */
  lastReadyLogicalProcessors(): number | null {
    return this.lastLogicalProcessors;
  }

  /** The last observed child exit code, or `null` if no generation has exited. */
  lastExitCode(): number | null {
    return this.lastExit;
  }

  /**
   * The last **settled** stderr counters — the value the `worker_stderr` diagnostic carried.
   *
   * Settled rather than live, because a count snapshotted at exit *"is sometimes short — a
   * diagnostic whose value cannot be trusted is worse than none, because it reads exactly
   * like a true one"* ({@link StderrDrain.settled}). Falls back to the current generation's
   * live snapshot when nothing has exited yet, so a supervisor that has never lost a worker
   * still reports the number rather than a null.
   */
  lastStderrCounters(): StderrCounters | null {
    return this.lastStderr ?? this.stderrCounters();
  }

  /* ----------------------------------------------------------------------- */
  /* §4.8 step 5 — started EAGERLY by the supervisor; converges on one start   */
  /* ----------------------------------------------------------------------- */

  /**
   * Ensure a ready worker exists, starting one if necessary.
   *
   * **Concurrent callers converge on one start.** §4.8's whole premise is that competing
   * demand produces one model owner, and the in-process form of that is this promise latch:
   * two requests arriving during a five-second model load must await the same start, not
   * race two `Bun.spawn` calls into two inner jobs.
   */
  async ensureStarted(): Promise<void> {
    if (this.linuxLlamaDeathUnverified) throw new Error('Linux server death unverified');
    if (this.gpuStartBlocked) throw new Error('GPU service failed');
    if (this.stopped) throw new Error('worker host stopped');
    const g = this.generationState;
    if (this.isLinuxLlama() && g !== null && (g.dead || g.reaped)) throw new Error('Linux generation requires termination');
    if (g !== null && !g.dead && g.state === 'ready') return;
    if (this.starting !== null) return this.starting;

    // This counter is **terminations**, not attempts: it increments in {@link terminate}. So
    // it bounds §4.10's crash loop — a worker that keeps dying after READY — and says nothing
    // about a replacement that cannot start. That second loop is bounded by the supervisor's
    // own attempt count against the same {@link WORKER_REPLACEMENT_BOUND} (finding H-1).
    const bound = this.config.replacementBound ?? WORKER_REPLACEMENT_BOUND;
    if (this.replacements > bound) {
      this.emit('replacement_bound_reached', `bound=${bound}`);
      throw new Error('worker replacement bound reached');
    }

    if (this.effectiveProvider !== 'cpu' && this.gpuLoadAttempts >= bound + 1) {
      throw new Error('GPU load bound reached');
    }
    if (this.effectiveProvider !== 'cpu') this.gpuLoadAttempts++;
    this.lastIncident = { workerGeneration: generateNonce(), readyAtMs: null, requestsServed: 0,
      inFlight: null, exitCode: null, retiring: false, stderr: null };
    this.starting = this.startGeneration().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async startGeneration(): Promise<void> {
    // ---- B1: resolve the requested binding ONCE, from the one table --------------------
    //
    // Before the spawn, and before anything is created that would need unwinding: a provider
    // with no unique tabled binding is a configuration this build cannot serve, and refusing
    // here costs no process. `bindingForProvider` returns `null` rather than a first match,
    // so a future table with two dtypes for one provider stops here instead of silently
    // picking one (see its note in `execution-profile.ts`).
    // **`effectiveProvider`, not `config.executionProvider`** — see {@link effectiveProvider}.
    // The config value is what this host was *constructed* for; after §4.10's replacement gate
    // latches the GPU posture shut, the two differ, and launching the config value would be the
    // silence §4.11.6 exists to prevent.
    const provider = this.effectiveProvider;
    if (this.deps.custody.platform === 'linux' && (process.arch !== 'x64'
      || provider !== (this.deps.custody.kind === 'llama' ? 'llamacpp-cuda' : 'cpu'))) throw new Error('linux_provider_unqualified');
    const requested = bindingForProvider(provider);
    if (requested === null) {
      throw new Error(`no unique profile binding for provider ${provider}`);
    }

    const spec = buildBrokerLaunchSpec({
      scriptPath: this.config.workerEntry,
      workingDirectory: this.config.workingDirectory,
      cacheRoot: this.config.cacheRoot,
      interpreterPath: this.config.interpreterPath,
      interpreterProof: this.config.interpreterProof,
      // **The channel `launch.ts` already had, used rather than a sixth supervisor flag.**
      // §7.2b requires the five supervisor flags preserved; `scriptArgs` is appended after
      // the script path (`launch.ts` `buildBrokerLaunchSpec`), so it lands on the *worker's*
      // argv and never touches the interpreter's flags or the supervisor's contract. The
      // environment remains the original six keys plus fixed Bun mode, with no profile.
      scriptArgs: [WORKER_PROFILE_FLAG, formatProfileBinding(requested),
        WORKER_MODELS_ROOT_FLAG, this.config.cacheRoot,
        ...(isLlamaProvider(provider) ? ['--unit-items', String(this.config.llamaUnitItems ?? 1),
          ...llamaSelectionArguments(this.config.llamaSelection),
          ...(this.config.gpuTimingRoot === undefined ? [] : ['--gpu-timing-root', this.config.gpuTimingRoot]),
          ...(this.config.artifactReceiptPath === undefined ? [] : ['--artifacts-receipt', this.config.artifactReceiptPath])] : [])],
    });
    if (!spec.ok) throw new Error(`worker launch spec: ${spec.reason}`);

    const env = this.config.environment ? { ...this.config.environment, BUN_BE_BUN: '1' } : spec.spec.environment;
    // The spec's OWN argv, not a hand-rebuilt copy. Until pass 9 this line was
    // `[interpreter, '--conditions=browser', workerEntry]`, which hard-coded a flag whose
    // real source is `BuildLaunchOptions.conditions`: a change to that default would have
    // silently not reached the worker, leaving an argv that still *works* while no longer
    // matching the stack the spec describes — the divergence F1's bitwise parity is least
    // able to survive, and one no test would have caught because both forms run.
    const argv = [spec.spec.interpreter, ...spec.spec.arguments];

    // ---- 8. spawn, piped. The child is in the OUTER job from birth (§4.11.1a). ---------
    //
    // `spawnedAfterMs` is read BEFORE creation, because it is the lower bound the backend
    // compares the adopted process's creation time against.
    const spawnedAfterMs = Date.now();
    const spawn = this.deps.spawn ?? defaultSpawn;
    const child = spawn({ commandLine: argv, cwd: this.config.workingDirectory, env });
    this.emit('worker_spawned', `pid=${child.pid}`);

    // ---- freeze row 18: start draining stderr IMMEDIATELY -------------------------------
    //
    // **Before adoption, before the identity read, before `go`** — because the child can
    // write to stderr from its first instruction, and every step between here and the release
    // gate is an `await`. A drain attached after them would leave the pipe unread across the
    // whole custody handshake, which is exactly the window in which a native layer that fails
    // to load prints hardest. Attaching here also means the counter covers the model load,
    // where `stderrCounters()` is most worth reading.
    const stderr = new StderrDrain(child.stderr);
    const incident = this.lastIncident!;
    incident.stderr = stderr;
    stderr.start();

    // The identity is captured **eagerly, on the happy path**, because the paths that need it
    // are the ones where the process is already dying: a `readProcessIdentity` issued after a
    // kill can fail for two indistinguishable reasons (the process is gone, or the open was
    // refused), and a fail-closed path cannot afford an ambiguous instrument. One extra
    // `OpenProcess` per generation start is the cost. Same discipline as `spawnedAfterMs`.
    const identity = await this.deps.custody.readProcessIdentity(child.pid);
    const workerIdentity = identity.ok ? identity.value : null;
    if (!identity.ok) this.emit('nesting_failure', `identity unreadable at spawn: ${identity.failure.reason}`);

    /**
     * Kill by the handle we hold and **verify the death** (§4.11.1a step 10).
     *
     * Until pass 16 this called `child.kill()` inside a try/catch and returned. The CP
     * requires the failure path to kill by process handle, *verify death*, record the nesting
     * failure and leave no live process — and a kill that is neither awaited nor checked
     * establishes none of that. It matters more here than almost anywhere else in the file:
     * `generationState` is not installed yet on these paths, so `host.stop()` has no
     * generation to reap, and the outer job's kill-on-close is *eventual* custody at
     * supervisor exit rather than the local death this step promises.
     *
     * Three-valued on purpose, like every other verification in this layer: verified dead,
     * still alive, or unverifiable. Collapsing the third into the first would let an
     * unobserved death read as an observed one (§13.5.2).
     */
    const killChild = async (
      event: 'nesting_failure' | 'worker_start_unwound',
      why: string,
    ): Promise<void> => {
      // Recorded FIRST, so the cause survives even if the verification below hangs or throws.
      //
      // **The event is a parameter because two different causes reach this kill**, and a
      // single hard-coded `nesting_failure` would misreport one of them. A start that fails
      // at READY is not a custody-topology failure; recording it as one is the same class of
      // defect as finding H-1 — a durable name that does not match the condition it names.
      this.emit(event, why);
      try { child.kill(); } catch { /* already gone; the outer job still contains it */ }

      const graceMs = this.config.nestingFailureKillGraceMs ?? NESTING_FAILURE_KILL_GRACE_MS;
      await Promise.race([
        child.exited,
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => { resolve(null); }, graceMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);

      // Re-ask the OS rather than trusting `child.exited` — the same reason `verifyMembership`
      // re-asks instead of trusting the backend's own assertion.
      if (workerIdentity === null) {
        this.emit('worker_death_unverified', 'no process identity to verify against');
        return;
      }
      // **Three-valued, and the third value is the one this call exists to respect.**
      // `isProcessAlive` used to answer a boolean, and `ERROR_ACCESS_DENIED` — a *live*
      // process this account may not open — arrived here as `false` and was emitted as
      // `worker_terminated … verified dead`. That is a claim of verified death about a
      // process whose liveness was never read, on the path whose next act is a replacement
      // start; §4.11.3 forbids exactly that ("never collapse uncertainty into death").
      // `unanswerable` is therefore routed with the failure case, not with `dead`.
      //
      // **And it is RETRIED to a deadline rather than read once — B2's finding.** A single
      // reading taken immediately after a kill is systematically wrong in the *safe-looking*
      // direction: this process still holds a handle to the subject, so `OpenProcess`
      // succeeds while the kernel is mid-teardown and `livenessByHandle`'s two APIs disagree
      // (`adapter-win32.ts:740-748`). B2 measured that transient at **~29 ms, four readings**
      // after `TerminateJobObject` (evidence §B2, run `2026-09-04a`, `c0-control`), and its
      // harness had taken the first reading as terminal. Here that would emit
      // `worker_death_unverified` about a worker that *did* die — and DD-10 makes an
      // unverified death refuse the replacement, so a correct kill would cost the account its
      // embedding until an outside repair. Three-valued liveness exists so uncertainty can be
      // waited out; reading it once discards the third value's whole purpose.
      const alive = await this.settledLiveness(workerIdentity);
      if (alive === null) this.emit('worker_death_unverified', 'liveness unreadable');
      else if (alive === 'alive') this.emit('worker_death_unverified', 'process still alive after kill');
      else if (alive === 'unanswerable') this.emit('worker_death_unverified', 'liveness unanswerable after kill');
      else this.emit('worker_terminated', `nesting failure: ${child.pid} verified dead`);
    };

    // ONE FramedChannel/reader for Linux's private startup and all later frames.
    // ACK is read before adoption; durable admission precedes identity-bound GO.
    const id = incident.workerGeneration;
    const sink = fileSinkAsByteSink(child.stdin), source = new PumpedSource(child.stdout);
    let installedGeneration: Generation | null = null;
    let guardResolve: ((frame: DecodedFrame) => void) | null = null;
    let guardReject: ((error: Error) => void) | null = null;
    let guardSeen = false, prematureFrame = false;
    const guard = this.deps.custody.platform === 'linux'
      ? new Promise<DecodedFrame>((resolve, reject) => { guardResolve = resolve; guardReject = reject; }) : null;
    const channel = new FramedChannel('response', source, sink, {
        // **Generation-scoped, like every other callback here.** `onClose`, `onFatal` and the
        // exit handler all pass their source generation; `onFrame` alone did not, so
        // `onWorkerFrame` read whatever `generationState` happened to be current and a late
        // frame from a superseded worker was accepted as the live one's — the exact inverse
        // of what §4.6's generation echo exists to do.
        onFrame: (frame) => {
          if (installedGeneration) this.onWorkerFrame(frame, installedGeneration);
          else if (guardResolve && !guardSeen) { guardSeen = true; guardResolve(frame); }
          else { prematureFrame = true; guardReject?.(new Error('worker frame before admission')); }
        },
        // `generation` is referenced from inside its own initializer, which is safe because
        // these callbacks cannot fire during construction: `FramedChannel` subscribes
        // synchronously but emits nothing, and `source.start()` is called afterwards.
        onFatal: (error: FramingError) => {
          if (installedGeneration) this.onWorkerGone(`framing fatal: ${error.reason}`, installedGeneration);
          else guardReject?.(new Error('worker startup framing failed'));
        },
        // **Not `onWorkerGone` directly, and the indirection is the fix.** See
        // {@link onChannelClosed}: resolving here would settle every waiter with
        // `'worker closed the channel'` before the exit code exists, which is what made
        // §4.10's terminal class unreachable on the dispatch outcome.
        onClose: () => {
          if (installedGeneration) void this.onChannelClosed(installedGeneration);
          else guardReject?.(new Error('worker closed before admission'));
        },
    });
    let custody: BrokerWorkerGenerationCustody;
    if (this.deps.custody.platform === 'linux') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        this.deps.custody.beginWorkerAttempt(child.pid, id);
        source.start();
        const ackFrame = await Promise.race([guard!, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('worker guard timeout')), this.config.readyDeadlineMs ?? 180_000);
        })]);
        if (this.isLinuxLlama() && this.stopped) throw new Error('worker host stopped during admission');
        if (prematureFrame || ackFrame.jsonBytes.length > 2048 || ackFrame.payload?.length) throw new Error('worker guard frame invalid');
        const ack: unknown = JSON.parse(ackFrame.json);
        this.deps.custody.recordWorkerRefusal(child.pid, id, ack);
        const adopted = this.deps.custody.admitWorkerGeneration(child.pid, id, ack);
        if (!adopted) throw new Error('worker Linux admission failed');
        custody = adopted;
        this.emit('worker_adopted', `pid=${child.pid}`);
      } catch (error) {
        await killChild('nesting_failure', 'Linux worker guard/admission failed');
        throw error;
      } finally { if (timer !== undefined) clearTimeout(timer); }
    } else {
      const adopted = await this.deps.custody.adoptWorkerGeneration({ processId: child.pid, spawnedAfterMs });
      if (!adopted.ok) {
        await killChild('nesting_failure', `adopt failed: ${adopted.failure.reason}`);
        throw new Error(`worker adoption failed: ${adopted.failure.reason}`);
      }
      custody = adopted.value;
      this.emit('worker_adopted', `pid=${child.pid}`);
      const verified = await this.verifyMembership(custody);
      if (verified !== null) {
        await killChild('nesting_failure', verified);
        await custody.dispose();
        throw new Error(`worker nesting assertion failed: ${verified}`);
      }
    }
    const generation: Generation = {
      incident,
      id, child, custody, requestedBinding: requested, channel,
      profile: null, canonicalProfile: null, runtimeFacts: null,
      state: 'starting', dead: false, reaped: false, exitCode: null,
      stderr,
    };
    installedGeneration = generation;
    this.generationState = generation;
    source.start();

    void child.exited.then(async (code) => {
      generation.exitCode = code;
      incident.exitCode = code;
      // Host-scoped, so the fact outlives the generation — see {@link lastExitCode}. Set
      // beside the generation-scoped field rather than in `onWorkerGone`, because that method
      // is also reached by a framing fatal and a channel close, where no exit code exists yet.
      this.lastExit = code;
      // The diagnostic is unconditional — it is a fact about THIS child whichever generation
      // is current, and row 16's class assertion reads it. Only the waiter-resolving call
      // below is generation-scoped.
      this.emit('worker_exited', `code=${code}`);
      this.onWorkerGone(exitClassDetail(code), generation);

      // Freeze row 18's fact, emitted AFTER the remedy has been notified. §4.10's replacement
      // path must not wait behind a diagnostic; `settled()` then waits for chunks still in
      // flight, which is what makes this number true rather than a racy undercount.
      const counters = await generation.stderr.settled();
      this.lastStderr = counters;
      this.emit('worker_stderr', `bytes=${counters.bytes} overflow=${counters.overflow}`);
    });

    // ---- READY (§4.8 step 7) ------------------------------------------------------------
    try {
      if (this.isLinuxLlama() && !this.currentLinuxLlama(generation)) throw new Error('Linux generation stopped before release');
      await generation.channel.send(encodeRequestFrameFor('platform' in custody && custody.platform === 'linux'
        ? JSON.stringify(custody.release) : encodeWorkerRelease(id)));
      if (this.isLinuxLlama() && (this.stopped || generation.reaped || generation.dead || this.generationState !== generation)) {
        throw new Error('Linux generation stopped during release');
      }
      this.emit('worker_released', `generation=${id}`);
      await this.awaitReady(generation);
    } catch (error) {
      // **A failed start must leave no live worker — and pass 17 is what made that
      // reachable.** Until this pass a replacement made exactly ONE attempt, so a generation
      // that never reached READY was the supervisor's last act before it published the
      // unavailable condition and exited, and the outer job's kill-on-close collected the
      // child. `startReplacement` now retries within §4.10's bound (finding H-1), so an
      // un-unwound attempt would leave a live child holding an inner job — and, in
      // production, a 137 MB model allocation — once per attempt until supervisor exit.
      //
      // This is the dependency the H-1 repair carries: **retrying is only safe if each failed
      // attempt is unwound.** It is not a defect the audit named, because under a
      // one-attempt rule it could not occur.
      //
      // Order is load-bearing. `reaped` FIRST, before any await, for the same reason
      // {@link terminate} sets it there: a child that dies during this unwind must not reach
      // `onWorkerGone` as an *unexpected* death and re-enter §4.10's remedy for a death this
      // host caused. Kill and verify BEFORE `dispose`, because dispose closes the last
      // inner-job handle and arms kill-on-close — verifying after it would credit the
      // handle-close for a death the explicit kill performed. `generationState` cleared LAST,
      // so nothing can dispatch into a corpse mid-unwind.
      generation.reaped = true;
      if (this.isLinuxLlama()) {
        this.emit('worker_start_unwound', 'Linux start failed before READY');
        await this.terminateLinuxLlama(generation);
      } else {
        await killChild('worker_start_unwound', `start failed before READY: ${(error as Error).message}`);
        await custody.dispose();
        this.generationState = null;
      }
      // CP-stm-108: the exit can win the race with the worker's last stderr chunk, which carries
      // its closed failure line. Bounded (STDERR_SETTLE_BOUND_MS), and the child is already dead.
      // Engine workers only: ONNX start failures keep their existing timing.
      if (isLlamaProvider(this.effectiveProvider)) await generation.stderr.settled();
      throw error;
    }
  }

  /**
   * The three membership predicates of §4.11.1a step 9 plus the identity readback.
   *
   * Returns `null` when all hold, or a short mechanism string naming the first that did not.
   */
  private async verifyMembership(custody: WorkerGenerationCustody): Promise<string | null> {
    if (this.deps.custody.platform === 'linux') return 'Windows membership requested from Linux backend';
    const workerIn = await this.deps.custody.containsProcess(custody, custody.worker);
    if (!workerIn.ok || workerIn.value !== true) return 'worker is not a member of the inner job';

    const supervisorIn = await this.deps.custody.containsProcess(custody, this.deps.supervisorIdentity);
    if (!supervisorIn.ok || supervisorIn.value !== false) return 'supervisor is a member of the inner job';

    const outer = this.deps.outerTree;
    if (outer === null) {
      // Never silently. A skipped identity check must be visible as skipped.
      this.emit('outer_membership_unverified', 'no outer tree supplied');
      return null;
    }
    const workerInOuter = await this.deps.custody.containsProcess(outer, custody.worker);
    if (!workerInOuter.ok || workerInOuter.value !== true) {
      return 'adopted process is not a member of this supervisor\'s outer job';
    }
    return null;
  }

  private async awaitReady(generation: Generation): Promise<void> {
    if (generation.state === 'ready' && !generation.dead) return;
    if (generation.dead) throw new Error('worker unavailable before READY wait');
    const deadlineMs = this.config.readyDeadlineMs ?? 180_000;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.emit('worker_ready_timeout', `after=${deadlineMs}ms`);
        reject(new Error(`worker READY timeout after ${deadlineMs} ms`));
      }, deadlineMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.readyResolve = () => { clearTimeout(timer); resolve(); };
      this.readyReject = (e) => { clearTimeout(timer); reject(e); };
      void generation.child.exited.then(() => {
        if (generation.state !== 'ready') {
          clearTimeout(timer);
          reject(new Error(`worker exited with code ${generation.exitCode} before READY`));
        }
      });
    });
  }

  private readyResolve: (() => void) | null = null;
  private readyReject: ((e: Error) => void) | null = null;

  /* ----------------------------------------------------------------------- */
  /* Frames from the worker                                                   */
  /* ----------------------------------------------------------------------- */

  private onWorkerFrame(frame: DecodedFrame, source: Generation): void {
    const generation = this.generationState;
    if (generation === null) return;

    // **A frame from a superseded generation must not touch the live one** — the same rule
    // `onWorkerGone` applies to deaths, applied to frames. Without it a late READY from a
    // terminated worker could mark the current generation ready with the *dead* worker's
    // profile, and a late response could be handed to a waiter that belongs to a different
    // model owner. §4.6's generation echo exists to prevent exactly this, and the echo is
    // only as good as the scoping around it.
    if (source !== generation) {
      this.emit('stale_frame_rejected', `from=${source.id} current=${generation.id}`);
      return;
    }

    // Private pre-READY report, never an embedding response or a public READY.
    // The adapter independently verifies the admitted parent, scope and guards
    // and publishes the server synchronously before returning permission.
    const guarded = this.isLinuxLlama() ? parseServerGuarded(frame.json) : null;
    if (guarded !== null) {
      if (!this.currentLinuxLlama(source) || frame.payload?.length || guarded.workerGeneration !== source.id
        || guarded.worker.pid !== source.child.pid) {
        this.emit('stale_frame_rejected', 'Linux server report outside current admission'); return;
      }
      const custody = this.deps.custody;
      if (custody.platform !== 'linux') return;
      const permission = custody.admitServer(source.child.pid, source.id, {
        schema: 'sams.broker.linux-guard/1', type: 'guarded',
        pid: guarded.server.pid, startTicks: guarded.server.startTicks, parent: guarded.worker,
        bootId: guarded.bootId, uid: guarded.uid, pidNamespace: guarded.pidNamespace,
        guardPolicy: guarded.guardPolicy, guards: guarded.guards,
      }, () => this.currentLinuxLlama(source));
      const go = permission === null ? null : parseServerGo(JSON.stringify(permission));
      if (!go || !serverGoMatches(go, guarded)) {
        if (this.currentLinuxLlama(source)) {
          this.onWorkerGone('Linux server admission refused', source);
          void this.terminateLinuxLlama(source); // fence now; the start unwind shares this death proof
        }
        return;
      }
      if (!this.currentLinuxLlama(source)) return;
      // No await between this final check and write initiation. The channel
      // writes now (no outbound queue); settlement cannot grant later permission.
      void source.channel.send(encodeRequestFrameFor(encodeServerGo(go))).then(() => {
        if (!this.currentLinuxLlama(source)) return;
      }, () => { if (this.currentLinuxLlama(source)) this.onWorkerGone('Linux server permission write failed', source); });
      return;
    }

    if (this.isLinuxLlama() && (source.dead || source.reaped || this.stopped)) return;

    // READY is parsed with `JSON.parse`, not `parseResponseHeader`. It is a provisional
    // worker→supervisor report whose `status` is `ready`, outside the pinned `ok | error`
    // union, so the pinned parser correctly rejects it. Routing READY through that parser
    // would force a fake status onto the wire or loosen a schema A1 depends on.
    let header: Record<string, unknown>;
    try {
      header = JSON.parse(frame.json) as Record<string, unknown>;
    } catch {
      this.onWorkerGone('worker emitted an unparseable header');
      return;
    }

    if (header.status === WORKER_READY) {
      // **Parsed, not cast.** Until pass 16 this was `header as unknown as WorkerReadyFacts`,
      // which accepts any JSON object whose `status` is `ready` and then writes the profile,
      // canonical string and runtime facts the supervisor advertises for the rest of the
      // generation's life. A worker that reported READY with a missing or wrong-typed
      // `executionProfile` would leave `generation.profile` undefined while `state` became
      // `'ready'`, and the supervisor would dispatch against it.
      const facts = parseWorkerReadyFacts(header);
      if (facts === null) {
        this.onWorkerGone('worker emitted an invalid READY frame');
        return;
      }

      // **B1's cross-check: the worker must be the worker we asked for.**
      //
      // A launch argument is a *request*, and §4.11.2's rule that "a setter's return value is
      // not evidence" is the same discipline one layer up: passing `--profile webgpu/fp16` on
      // an argv establishes what was asked, never what loaded. Between the two sit a worker
      // build that ignores the flag, a provider `auto`-fallback, and a stale entry path — and
      // every one of them ends with a live worker publishing a profile the supervisor then
      // advertises and the client then matches against its own. The failure is silent by
      // construction: the client compares the *worker's* core to its own, so a GPU request
      // served by a CPU worker matches perfectly and mislabels every vector it produces.
      //
      // The worker asserts its own `activeDevice` against the same requested device, and that
      // is a different check from this one rather than a duplicate: that one catches a
      // provider that fell back, this one catches a worker that never received, parsed, or
      // honoured the request at all — including one that never reached the assertion.
      //
      // Fails closed through the READY path already built for it: rejecting here makes
      // `awaitReady` reject, which makes `startGeneration` kill the child by handle, verify
      // the death, dispose the inner job and install no generation (§4.11.1a step 10). No
      // model work starts, and no partially-trusted worker survives.
      const reported = readyBinding(facts);
      if (!profileBindingsEqual(reported, generation.requestedBinding)
        || (facts.executionProfile.profileVersion === '3' && this.config.llamaSelection
          && facts.executionProfile.modelArtifactManifest !== this.config.llamaSelection.modelManifest)) {
        this.emit('worker_binding_mismatch',
          `requested=${formatProfileBinding(generation.requestedBinding)} `
          + `reported=${formatProfileBinding(reported)}`);
        this.onWorkerGone('worker reported a profile binding it was not launched with');
        return;
      }

      generation.profile = facts.executionProfile;
      generation.canonicalProfile = facts.canonicalProfile;
      generation.runtimeFacts = facts.runtimeFacts;
      if (this.deps.custody.platform === 'linux' && !this.deps.custody.markWorkerServing(generation.id)) {
        this.onWorkerGone('Linux serving publication failed', generation); return;
      }
      generation.state = 'ready';
      generation.incident.readyAtMs = this.deps.nowMs();
      // Host-scoped copies, so the two facts `diagnostics.ts` records outlive this generation
      // — see {@link lastReadyBinding}. Set AFTER the binding cross-check above, never before:
      // a READY that reported a binding it was not launched with is refused, and recording it
      // here would put a refused worker's binding into the record as though it had served.
      this.lastBinding = formatProfileBinding(reported);
      this.lastLogicalProcessors = facts.runtimeFacts.hostLogicalProcessors;
      this.emit('worker_ready', `generation=${generation.id}`);
      this.readyResolve?.();
      this.readyResolve = null; this.readyReject = null;
      this.scheduleServerTrim(generation);
      return;
    }

    const parsed = parseResponseHeader(frame.json, generation.profile?.dimensions ?? 768,
      generation.profile?.profileVersion ?? '2');
    if (!parsed.ok) { this.onWorkerGone('worker emitted an invalid response header'); return; }

    // §4.6's echo, actually checked. The worker stamps every response — successes and
    // failures alike — with the generation it was released under; comparing it here is what
    // makes the echo a *revalidation* rather than a field nobody reads. A frame arriving on
    // this generation's channel bearing another generation's id is a protocol violation, not
    // a late response: the source scoping above has already excluded the ordinary late-frame
    // case, so this can only be a worker that echoed something it was not given.
    if (parsed.value.workerGeneration !== generation.id) {
      this.emit('stale_frame_rejected', `echo=${parsed.value.workerGeneration} current=${generation.id}`);
      this.onWorkerGone('worker echoed a generation it was not released under');
      return;
    }

    const waiter = this.waiters.get(parsed.value.requestId);
    // A late response for a retired id is discarded (§9.1 item 4), not an error.
    if (waiter === undefined) return;
    this.waiters.delete(parsed.value.requestId);

    if (parsed.value.status === 'error') {
      // §4.6 draws the distinction the queue does not: `model_unavailable` is a *live, ready*
      // worker whose provider produced no vector — not a death, and not `unavailable`.
      waiter.resolve(parsed.value.reason === 'input_refused'
        ? { status: 'input_refused', generation: generation.id }
        : parsed.value.reason === 'model_unavailable'
        ? { status: 'model_unavailable', generation: generation.id }
        : { status: 'worker_failed', detail: parsed.value.reason, generation: generation.id });
      return;
    }

    const vectors = decodeVectorPayload(
      frame.payload ?? new Uint8Array(0), parsed.value.itemCount, parsed.value.dimensions);
    if (!vectors.ok) {
      waiter.resolve({ status: 'worker_failed', detail: 'payload decode failed', generation: generation.id });
      return;
    }
    waiter.resolve({ status: 'ok', vectors: vectors.value, generation: generation.id });
  }

  /**
   * The channel closed — **classify by exit code before resolving waiters** (§4.10).
   *
   * ## The defect this exists to fix, measured rather than reasoned
   *
   * `onWorkerGone` is idempotent and first-caller-wins, and a dying worker closes its stdout
   * *before* `child.exited` settles. Pass 11 measured that ordering **2/2** across exits 70
   * and 73: both resolved every waiter with `'worker closed the channel'`, so the
   * `EXIT_TERMINAL_GUARD` mapping in the exit handler was effectively unreachable on the
   * dispatch outcome. §4.8a's obligation still held — outstanding work became `worker_failed`
   * either way — but §4.10's GPU-posture branch leans on *which* death occurred, and that
   * distinction survived only on the `worker_exited` diagnostic.
   *
   * ## Three-valued, because a bounded wait has three outcomes and not two
   *
   * Waiting for the exit code is only sound if not-arriving is itself an answer. A worker
   * whose stdout closes and whose process never exits — wedged after closing, or a handle
   * held open — must not hang every waiter until the client's budget expires. So the wait is
   * bounded and its expiry produces a **distinct** class: `terminal_guard`, `exit N`, or
   * unverified. Collapsing the third into `exit ?` would let an unobserved death read as an
   * observed one, which is the shape §13.5.2 names — *a check that never ran is not a
   * negative result.*
   */
  private async onChannelClosed(generation: Generation): Promise<void> {
    // Already classified by the exit handler or by `terminate()`; nothing to add. Scoped to
    // the generation whose channel closed, never to whatever is current by the time the
    // grace expires — see {@link onWorkerGone}.
    if (generation.dead) return;

    const graceMs = this.config.exitClassificationGraceMs ?? EXIT_CLASSIFICATION_GRACE_MS;
    const code = await Promise.race([
      generation.child.exited,
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => { resolve(null); }, graceMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);

    // The exit handler may have won the race and already resolved everything; re-check
    // rather than resolving a second time with a staler answer.
    if (generation.dead) return;
    this.onWorkerGone(
      code === null ? 'worker exit unverified' : exitClassDetail(code),
      generation,
    );
  }

  /**
   * The worker is gone, by any route: exit, framing fatal, or channel close.
   *
   * §4.8a: *"If the worker exits while requests are outstanding, the supervisor resolves
   * every one of them as `worker_failed` rather than waiting on a channel that will never
   * answer."* Idempotent, because all three routes can fire for one death.
   */
  private onWorkerGone(detail: string, source?: Generation): void {
    const generation = this.generationState;

    // **A notification from a SUPERSEDED generation must not touch the live one.**
    //
    // Every route here fires asynchronously, and a terminated worker's `child.exited` can
    // arrive *after* its replacement has been spawned. Without this guard that stale
    // notification read `this.generationState` — by then the **new** generation — marked it
    // dead, and rejected its in-flight `awaitReady`. The replacement therefore reported
    // READY and then immediately failed to start, and `startReplacement` labelled the throw
    // a bound exhaustion.
    //
    // It was unreachable until §4.10's replacement path existed at all, which is why a
    // landed, mutation-checked file carried it: with no replacement, there was never a
    // second generation for a stale notification to hit. Measured, not reasoned — the arm
    // reported `deadlines=1 spawns=2 readies=2 boundReached=false unavailable=true`, which
    // is only consistent with the replacement being killed by something other than the bound.
    if (source !== undefined && source !== generation) return;

    // Captured BEFORE the mutation below, which rewrites `state` to `'starting'` — read
    // afterwards, every death would look like a pre-READY start failure and §4.10's crash
    // remedy would never fire.
    let notify = false;
    if (generation !== null) {
      if (generation.dead) return;
      notify = !this.stopped && !generation.reaped && generation.state === 'ready';
      generation.dead = true;
      generation.state = 'starting';
    }
    const producing = generation?.id ?? null;
    for (const [, waiter] of this.waiters) waiter.resolve({ status: 'worker_failed', detail, generation: producing });
    this.waiters.clear();
    this.readyReject?.(new Error(`worker unavailable: ${detail}`));
    this.readyResolve = null; this.readyReject = null;

    // Last, so the supervisor's remedy observes a host whose bookkeeping is already settled:
    // `terminate()` will read `generationState` and every waiter is resolved.
    if (notify) this.unexpectedDeath?.();
  }

  /* ----------------------------------------------------------------------- */
  /* Dispatch (§4.8a — one in flight at a time, bounded by the supervisor)    */
  /* ----------------------------------------------------------------------- */

  async dispatch(params: {
    readonly texts: readonly string[];
    readonly kind: RequestKind;
  }): Promise<WorkerDispatchOutcome> {
    try {
      await this.ensureStarted();
    } catch (error) {
      // No generation reached a usable state, so there is none to attribute this to.
      return { status: 'worker_failed', detail: (error as Error).message, generation: null };
    }

    const generation = this.generationState;
    if (generation === null || generation.dead || generation.profile === null) {
      return { status: 'worker_failed', detail: 'no ready worker', generation: null };
    }

    this.requestCounter += 1;
    const requestId = `h${this.requestCounter}`;
    const request: EmbeddingRequest = {
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      executionProfile: generation.profile,
      kind: params.kind,
      // The worker does not act on `serviceClass`; class-aware scheduling is the
      // supervisor's queue (§5), which has already selected this dispatch.
      serviceClass: 'foreground',
      // **The inner hop's own budget, deliberately a fixed value and NOT §4.5's ceiling.**
      // Until Stage B this literal happened to equal `MAX_BUDGET_MS`, so it read as "the most
      // the wire allows"; raising that ceiling to 120,000 separated the two and the reading
      // has to be stated rather than inferred. This is the supervisor→worker deadline for
      // **one chunk**, and §5's queue dispatches at most `QUEUE_CHUNK_ITEMS` (32) items per
      // chunk — B5 measured 32 × 2,048 characters at ~9,062 ms median on CPU/q8, so 60,000
      // carries ~6.6× headroom over the worst input a chunk can hold. The caller's real
      // deadline is the queue's `expiresAt`, derived from the *client's* budget; this bound
      // exists so a wedged worker cannot hold a dispatch open forever. Reviewed at Stage B
      // and left unchanged: no measurement warrants moving it, and moving it would change a
      // behaviour the ceiling decision did not reach. Rev 44 owns whether it becomes derived.
      remainingBudgetMs: 60_000,
      // §4.5 relocates truncation to the CLIENT. The supervisor is the worker's client on
      // this boundary, so an over-length item is truncated here rather than rejected by the
      // worker — which would surface as `invalid_request` for text a caller already sent.
      texts: params.texts.map((t) => (t.length > MAX_TEXT_CHARS ? t.substring(0, MAX_TEXT_CHARS) : t)),
    };

    generation.incident.inFlight = inFlightSummary(params.kind, params.texts);
    const outcome = new Promise<WorkerDispatchOutcome>((resolve) => {
      this.waiters.set(requestId, { resolve });
    });

    try {
      await generation.channel.send(encodeRequestFrameFor(encodeEmbeddingRequest(request)));
    } catch (error) {
      this.waiters.delete(requestId);
      // Attributable to this generation: its channel is the one that refused the write.
      return { status: 'worker_failed', detail: `write failed: ${(error as Error).message}`, generation: generation.id };
    }
    const result = await outcome;
    if (result.status === 'ok') {
      generation.incident.requestsServed++;
      generation.incident.inFlight = null;
    }
    return result;
  }

  /* ----------------------------------------------------------------------- */
  /* Termination (§4.10, DD-10)                                               */
  /* ----------------------------------------------------------------------- */

  /**
   * Terminate the worker tree **by its inner job** and verify every descendant dead.
   *
   * `deathVerified` is kept distinct from `terminated` because §4.11.2 forbids treating a
   * setter's success as evidence and DD-10 forbids replacing on unverified death. Collapsing
   * them would let an unverified death license a replacement — the two-live-model-owners
   * case §4.11.3 exists to prevent.
   */
  async terminate(): Promise<{ readonly terminated: boolean; readonly deathVerified: boolean }> {
    const generation = this.generationState;
    if (generation === null) return { terminated: false, deathVerified: false };
    if (this.isLinuxLlama()) return this.terminateLinuxLlama(generation);

    // Before the first `await` — see {@link Generation.reaped}. A child that dies *during*
    // the terminate below must not be reported to the supervisor as an unexpected death.
    generation.reaped = true;

    const result = await generation.custody.terminate(TREE_TERMINATION_EXIT_CODE);

    const deathVerified = result.ok;
    if (deathVerified) this.emit('worker_terminated', `generation=${generation.id}`);
    else this.emit('worker_death_unverified', result.failure.reason);

    // **Before the dead flag, not after — and that ordering is the whole fix.**
    //
    // This call used to sit below `generation.dead = true`, and the comment beside it said the
    // early return made it "behaviour unchanged … the scoping guards a future reordering
    // rather than fixing a live path." That was wrong about which path it was on:
    // `onWorkerGone` is the ONLY code that resolves and clears `this.waiters`, and it returns
    // immediately on `generation.dead`. So an explicit terminate settled nothing — every
    // in-flight waiter's promise stayed pending and its map entry stayed live, for the life of
    // the host. The supervisor fails its own queue parents independently, which is why no
    // client-facing test could see it and why it survived a mutation-checked pass.
    //
    // Route-neutral since pass 13: this method serves §4.10's crash row as well as its
    // custody-deadline row. Safe to run before the flag because `reaped` is already set above,
    // so `onWorkerGone`'s `notify` is false and no spurious `worker_crashed` reaches the
    // supervisor — the guard {@link Generation.reaped} exists for exactly this window.
    this.onWorkerGone('worker tree terminated by the supervisor', generation);
    await generation.custody.dispose();
    this.generationState = null;
    this.replacements += 1;

    // **`terminated` reports the termination, not the attempt.** It used to be an unconditional
    // `true`, so a failed `custody.terminate` returned "terminated" with only `deathVerified`
    // carrying the bad news. No supervisor path reads this field today — `reapAndReplace`
    // gates on `deathVerified` — so this is a truthfulness fix rather than a behaviour change,
    // made before a future consumer reads the false value and believes it.
    return { terminated: deathVerified, deathVerified };
  }

  /** §4.9 — release the model allocation and stop. Not a custody event. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.lastIncident) this.lastIncident.retiring = true;
    const generation = this.generationState;
    if (generation === null) return;
    if (this.isLinuxLlama()) generation.reaped = true; // fence server admission before graceful wait
    try { generation.child.stdin.end(); } catch { /* already gone */ }
    // Give the worker a moment to exit cleanly, then take the tree regardless: graceful
    // shutdown is an optimization, not the safety boundary (§4.9).
    const exited = await Promise.race([
      generation.child.exited,
      new Promise<null>((r) => { const t = setTimeout(() => { r(null); }, 2_000); (t as unknown as { unref?: () => void }).unref?.(); }),
    ]);
    if (this.isLinuxLlama()) await this.terminateLinuxLlama(generation); // clean worker exit is not server death
    else if (exited === null || exited !== EXIT_WORKER_CLEAN) await this.terminate();
    else { await generation.custody.dispose(); this.generationState = null; }
  }

  private isLinuxLlama(): boolean {
    return this.deps.custody.platform === 'linux' && this.deps.custody.kind === 'llama'
      && this.effectiveProvider === 'llamacpp-cuda';
  }
  private currentLinuxLlama(generation: Generation): boolean {
    return process.platform === 'linux' && process.arch === 'x64' && this.isLinuxLlama()
      && this.generationState === generation && !this.stopped && !generation.reaped && !generation.dead
      && generation.state === 'starting' && generation.incident.readyAtMs === null;
  }
  private terminateLinuxLlama(generation: Generation): Promise<{ readonly terminated: boolean; readonly deathVerified: boolean }> {
    generation.reaped = true; // synchronous fence, even for a repeated call
    return generation.termination ??= (async () => {
      // The adapter spends this one deadline on worker death THEN the final
      // server slot. Never substitute child.exited or a fresh server deadline.
      let deathVerified = false;
      try { deathVerified = (await generation.custody.terminate(TREE_TERMINATION_EXIT_CODE)).ok; }
      catch { /* unknown custody result must block every subsequent local start */ }
      if (!deathVerified) this.linuxLlamaDeathUnverified = true;
      this.emit(deathVerified ? 'worker_terminated' : 'worker_death_unverified', `generation=${generation.id}`);
      this.onWorkerGone('Linux generation terminated by the supervisor', generation);
      await generation.custody.dispose();
      if (this.generationState === generation) this.generationState = null;
      this.replacements++;
      return { terminated: deathVerified, deathVerified };
    })();
  }

  private emit(event: WorkerHostDiagnostic, detail?: string): void {
    this.deps.diagnostic?.(event, detail);
  }

  /** Generations whose one trim is already scheduled; a repeated READY never trims again. */
  private readonly trimScheduled = new WeakSet<Generation>();
  /**
   * CP-stm-108 follow-up. Windows cannot release the uploaded part of a mapped model (llama.cpp unmap_fragment is a no-op
   * there), so the whole GGUF stays in the server's working set after the GPU upload. Trim it once per READY generation,
   * a few seconds after READY and only while that generation is still the ready current one. Best effort: a failure is
   * recorded and never refuses, kills or changes the worker. Linux custody has no trim (POSIX already unmaps).
   */
  private scheduleServerTrim(generation: Generation): void {
    const custody = generation.custody;
    if (this.deps.custody.platform === 'linux' || !('trimServerWorkingSets' in custody) || !custody.trimServerWorkingSets
      || this.trimScheduled.has(generation)) return;
    this.trimScheduled.add(generation);
    const failed = (detail: string) => { try { this.emit('worker_trim_failed', detail); } catch { /* diagnostics never escape */ } };
    const timer = setTimeout(() => {
      if (this.stopped || generation.dead || generation.state !== 'ready' || this.generationState !== generation) return;
      custody.trimServerWorkingSets!().then(r => { if (r.failed) failed(`generation=${generation.id} trimmed=${r.trimmed} failed=${r.failed}`); },
        () => failed(`generation=${generation.id}`));
    }, this.config.serverTrimDelayMs ?? 5_000);
    timer.unref?.();
  }
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Map a worker exit code to the class §4.10 branches on.
 *
 * **One function, both routes.** The exit handler and {@link BrokerWorkerHost.onChannelClosed}
 * must agree about what code 70 means; two copies of a ternary is exactly how they would
 * stop agreeing after a later edit touches one of them. `EXIT_TERMINAL_GUARD`'s **class**,
 * not the incidental number, is what §4.8a makes the contract.
 */
function exitClassDetail(code: number): string {
  return code === EXIT_TERMINAL_GUARD ? 'terminal_guard' : `exit ${code}`;
}

/**
 * `Bun.spawn` with piped stdio — the transport A1 proved bitwise (§4.8a, evidence §12).
 *
 * `stdin`, `stdout` and `stderr` are all piped: stdin and stdout carry the protocol, and
 * stderr is captured rather than inherited so worker diagnostics can never reach the
 * supervisor's own stdout.
 */
const defaultSpawn: SpawnWorkerFn = ({ commandLine, cwd, env }) =>
  Bun.spawn(commandLine as string[], {
    cwd,
    env: env as Record<string, string>,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  }) as unknown as SpawnedChild;

/**
 * Encode one supervisor→worker frame.
 *
 * Named rather than inlined so the **direction** is explicit at every call site: everything
 * the supervisor writes to the worker is a `request` frame, and everything it reads is a
 * `response` frame — matching `worker.ts`, which reads with `new FrameReader('request')` and
 * writes `encodeResponseFrame(...)`. Getting the pair backwards produces a reader that
 * simply never completes a frame, with no error raised on either side.
 */
function encodeRequestFrameFor(json: string): Uint8Array {
  return encodeRequestFrame(json);
}
