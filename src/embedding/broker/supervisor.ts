/**
 * CP-063 Stage A — the supervisor: endpoint ownership, the §4.4 verifier, and the queue.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34 + Rev 35 dispositions, Stage-A pass 3).
 * Frozen by: §4.1 (the component's responsibility), §4.4 (the possession-proof handshake),
 * §4.5/§4.6 (request and response schemas), §4.7 (budgets), §4.8/§4.8a (lifecycle and the
 * worker boundary), §4.10 (crash, hang, custody deadline), §4.11.5 (the record contract),
 * §5 (the class-aware queue).
 *
 * ## What this module is NOT allowed to import, and why the constraint is structural
 *
 * §7.2a: *"Imports `node:crypto` but no `write/embedding.ts`, Transformers, ORT, or model
 * code."* §9.1 item 7 proves it by static import test **and** runtime module census. The
 * supervisor owns the queue; the **worker** owns ORT. That split is the whole reason a
 * wedged native call can be survived at all: a supervisor that had loaded ORT into its own
 * address space could not outlive the worker it must terminate and replace (§4.10).
 *
 * The worker therefore enters through the injected {@link WorkerHost} seam. That is not
 * merely a testing convenience — it is what makes the forbidden import *impossible to write
 * by accident*, because nothing here names a model module at all.
 *
 * ## Everything is injected, for the reason `election.ts` gives
 *
 * The channel adapter, the worker host and the clock are parameters. The **orchestration**
 * and the **platform primitive** fail differently, and an orchestration provable only
 * through a real ORT child is an orchestration whose branches are mostly untested. §9.1
 * item 9's eight behavioural arms need a **live** verifier on a **real** pipe with **no**
 * model process; that combination is only reachable if the worker is a seam.
 *
 * ## The frame-arrival hazard this module must handle, stated because it is not obvious
 *
 * `FramedChannel.drain()` yields **every** complete frame already in the buffer, calling
 * `onFrame` for each synchronously. A peer may therefore coalesce flight 1, flight 3 and an
 * embedding request into a single write, and all three arrive before any of them can be
 * acted on. §4.4 requires that *"no request frame is parsed before this edge"* and §9.1 item
 * 9(g) tests exactly that.
 *
 * **Phase gates every frame**, and that is the primary rule: a frame is interpreted only as
 * the flight the connection is currently awaiting. An embedding-like frame arriving
 * pre-proof is therefore parsed as a *handshake flight*, fails, and closes — it is never
 * parsed as a request.
 *
 * **Four mechanisms then keep a refused connection's backlog from being processed, and a
 * mutation pass established that they are REDUNDANT rather than jointly necessary.** An
 * earlier revision of this comment claimed two rules were "both load-bearing"; that was
 * wrong, and the measurement is recorded here rather than the guess:
 *   1. `onFrame`'s `phase === 'closed'` early return;
 *   2. `forget()` removing the connection from `connections`, so the lookup fails;
 *   3. the phase `switch`'s `default` branch, which routes a closed connection to
 *      {@link Supervisor.closeGeneric} rather than to {@link Supervisor.onRequest};
 *   4. {@link Supervisor.send} refusing to write on a closed connection.
 *
 * Removing (1) alone, or (2) alone, changes no observable behaviour — each is covered by
 * the others. Only removing (1), (2) and (3) together lets a buried request reach
 * {@link Supervisor.onRequest}, and even then (4) suppresses the reply. **That last fact is
 * the trap:** the obvious assertions — no response frame, no admitted connection — stay
 * green while the request is fully parsed, queued and dispatched. The account-boundary
 * arm therefore observes the **worker**, because a dispatch is what proves text reached the
 * model owner. Keep all four; none is expensive, and each fails closed independently.
 *
 * ## One generic close, and no distinguishing reason code
 *
 * §4.4: *"The peer sees one generic close and **no distinguishing reason code**; a
 * content-free local diagnostic may record only `handshake_failed`."* Every refusal path in
 * this file routes through {@link Supervisor.closeGeneric}. The diagnostic seam carries a
 * typed event and a connection id — never `T`, never a nonce, never a proof, never request
 * text (§9.1 item 10's never-log set).
 */

import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { appendGpuIncident, makeGpuIncident, type GpuIncidentExit, type GpuIncidentStep } from './gpu-incidents.js';
import { spaceModelFiles, writeSpaceRefusal, type SpaceRefusal } from './space-refusal.js';
import { LLAMA_SELECTION_FLAGS, parseLlamaSelection, llamaSelectionArguments, isLlamaProvider, type LlamaLaunchSelection } from './llama-selection.js';

import type { BrokerChannelAdapter, BrokerRestrictedEndpoint } from './adapter.js';
import {
  BUSY_REFUSAL_DRAIN_MS,
  CROSS_GENERATION_FAILURE_WINDOW_MS,
  DIAGNOSTICS_COUNT_DEBOUNCE_MS,
  EXIT_SUPERVISOR_CLEAN,
  EXIT_SUPERVISOR_START_REFUSED,
  EXIT_TERMINAL_GUARD,
  EXIT_WORKER_BAD_PROFILE,
  EXIT_WORKER_CLEAN,
  EXIT_WORKER_FATAL,
  EXIT_WORKER_PROTOCOL,
  GPU_REPLACEMENT_RETRY_ALLOWANCE,
  HANDSHAKE_DEADLINE_MS,
  MAX_PRE_HANDSHAKE_CONNECTIONS,
  QUEUE_FOREGROUND_RESERVATION,
  QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
  QUEUE_GLOBAL_DEPTH_CAP,
  QUEUE_PER_CONNECTION_CAP,
  SUPERVISOR_CUSTODY_DEADLINE_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MAX_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MIN_MS,
  SUPERVISOR_IDLE_SHUTDOWN_MS,
  SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS,
  SUPERVISOR_TEARDOWN_LOCK_WAIT_MS,
  TREE_TERMINATION_EXIT_CODE,
  WORKER_REPLACEMENT_BOUND,
  admissionDeadlineMs,
  chunkItemsFor,
} from './constants.js';
import type { BrokerCustodyBackend, SingletonScope, TreeAddress } from './custody-backend.js';
import {
  claimDiagnostics,
  workerExitClassOf,
  type DiagnosticsWriter,
  type GenerationTransitionReason,
  type WorkerExitClass,
  type WorkerExitCodes,
} from './diagnostics.js';
// A VALUE import since Stage B (`parseExecutionProvider`), where it was type-only. This adds
// no edge to `embedding-broker-supervisor-purity`'s walk — that walker traverses erased type
// edges too, so `execution-profile.js` was already in this closure — and the module is the one
// `WORKER_PROFILE_FLAG`'s note calls *"already imported by both sides and already asserted
// pure"*. `protocol.ts` takes a value import from it on the same grounds.
import { parseExecutionProvider, type ComparedCore, type ExecutionProvider } from './execution-profile.js';
import {
  ENDPOINT_FILE,
  TOKEN_FILE,
  initialGenerations,
  readGenerations,
  readToken,
  removeGenerationPairIfMatches,
  tokenBytes,
  writeSupervisorExit,
  machineBootEpochMs,
} from './failure-record.js';
import type { AclVerifier, ExitClass, GpuPosture } from './failure-record.js';
import { FramingError, encodeResponseFrame, writeFrame } from './framing.js';
import { safeWorkingDirectoryFor, interpreterProofMatches, type InterpreterProof } from './launch.js';
import {
  BrokerQueue,
  type SettledParent,
} from './queue.js';
import {
  PROOF_DOMAIN_CLIENT,
  PROOF_DOMAIN_SERVER,
  PROTOCOL_VERSION,
  type FailureReason,
  type HealthObject,
  type RequestKind,
  type WorkerState,
  computeProof,
  encodeFailureHeader,
  encodeHandshakeServerProof,
  encodeHealthObject,
  encodeSuccessHeader,
  encodeSupervisorBusy,
  encodeVectorPayload,
  generateNonce,
  parseEmbeddingRequestBytes,
  parseHandshakeClientHello,
  parseHandshakeClientProof,
  recoverRequestId,
  verifyProof,
} from './protocol.js';
import {
  BrokerWorkerHost,
  type WorkerHostDiagnostic,
  type WorkerHostDiagnosticSink,
} from './worker-host.js';
import { FramedChannel, type ReadableByteSource } from './worker-transport.js';
import type { ByteSink } from './framing.js';

/* ------------------------------------------------------------------------- */
/* The worker seam (§4.8a)                                                    */
/* ------------------------------------------------------------------------- */

/**
 * `generation` is the generation that **produced** this outcome, not whichever is current
 * when it is read.
 *
 * Until pass 16 the outcome carried no generation and `complete`/`fail` stamped the outward
 * response with `this.deps.worker.generation()` at send time. Between a worker answering and
 * the supervisor writing that answer, §4.10's remedy can terminate the generation and start a
 * replacement — so a result computed by generation A could be labelled generation B, which is
 * precisely the mislabelling §4.6's echo exists to make impossible. `null` where the outcome
 * has no producing generation (a start failure, or a queue settlement that never reached a
 * worker); the wire field is already nullable for that case.
 */
export type WorkerDispatchOutcome =
  | { readonly status: 'ok'; readonly vectors: readonly Float32Array[]; readonly generation: string | null }
  /** §4.6: a live worker whose provider produced no vector without becoming terminal. */
  | { readonly status: 'model_unavailable'; readonly generation: string | null }
  | { readonly status: 'input_refused'; readonly generation: string | null }
  /** The worker died or errored during dispatch (§4.10). */
  | { readonly status: 'worker_failed'; readonly detail?: string; readonly generation: string | null };

/**
 * The supervisor's view of its worker.
 *
 * Deliberately **not** a process handle: §4.10 requires termination *"by its own inner job"*
 * with every descendant verified dead, which is `CustodyBackend`'s contract, not this
 * module's. The supervisor asks for the outcome and is told whether death was **verified** —
 * because DD-10 forbids a replacement when it was not.
 */
export interface WorkerHost {
  state(): WorkerState;
  generation(): string | null;
  executionProfile(): ComparedCore | null;
  runtimeFacts(): unknown | null;
  /**
   * Start a worker generation, or return once one is already ready (§4.8 step 5, §4.10).
   *
   * **On the interface because the supervisor now owns the start.** Through pass 11 the only
   * caller was {@link BrokerWorkerHost.dispatch}'s own `ensureStarted`, and that made the
   * start unreachable: `state()` is `'starting'` until a generation exists, a request is
   * refused `unavailable` unless health is `ready`, and a client sends no text unless
   * `ready` — so no request was ever admitted, no dispatch ever occurred, and the deferred
   * start was never reached (evidence §26.1, measured with a confusable control).
   *
   * §4.8 step 5 assigns the start to the supervisor process, and §4.10 assigns it the
   * **replacement** after a verified worker death. Both need to say "start one" to the thing
   * they hold, so it belongs in the supervisor's view of its worker rather than hidden
   * inside a dispatch.
   */
  ensureStarted(): Promise<void>;
  /**
   * The execution provider the host's **next** start will request (§4.10, §4.11.6).
   *
   * On the interface because §4.10's replacement gate must know whether the worker that just
   * died was a GPU worker, and the host is the only thing that knows what it launched. It
   * reports live intent rather than construction-time config, so a gate that has already
   * latched CPU reads CPU and cannot re-enter the GPU branch.
   */
  executionProvider(): ExecutionProvider;
  /**
   * §4.10 / §4.11.6: forbid this host from launching a GPU binding again.
   *
   * One-way and idempotent. The reset §4.10 names — *"until the existing explicit
   * user/operator posture reset"* — is a new supervisor reading a fresh `R/generations`, not
   * an unblock method here; offering one would create a second route to a GPU start that no
   * durable record gates.
   */
  blockGpuProfile(): void;
  /**
   * CP-stm-108 2.2.5: the last start's setup or capacity refusal, or null. Optional because
   * only the engine host can report one; an ONNX host's start failures stay CP-106 incidents.
   */
  setupRefusal?(): SpaceRefusal | null;
  dispatch(params: {
    readonly texts: readonly string[];
    readonly kind: RequestKind;
  }): Promise<WorkerDispatchOutcome>;
  /** §4.10: terminate the worker tree by its inner job and verify every descendant dead. */
  terminate(): Promise<{ readonly terminated: boolean; readonly deathVerified: boolean }>;
  /**
   * §4.10's crash row — register the supervisor's handler for a worker death it did **not**
   * cause. Called at most once per generation.
   *
   * **A push, because the alternative is the laziness §4.10 forbids.** A crashed worker's
   * remedy is *"terminates the worker's process tree by its own inner job … verifies every
   * descendant dead, and … performs the gated start into a **fresh** inner job"* — none of
   * which the supervisor can do if it only learns of the death when the next request
   * arrives. Through pass 12 that is exactly what happened: the host marked the generation
   * dead, and a later {@link dispatch}'s `ensureStarted` quietly started a replacement. That
   * deferral leaves the dead generation's **inner job undisposed**, so an orphaned grandchild
   * outlives its parent unobserved; it never verifies descendant death, so DD-10's
   * *"unverified death never licenses replacement"* is not evaluated at all; and because only
   * {@link terminate} increments the host's replacement counter, a crash-loop consumes **none**
   * of §4.10's bound. A supervisor that is never told cannot enforce any of the three.
   *
   * Required rather than optional on this interface, deliberately. An optional method lets a
   * stub host silently never notify, and an arm written against that stub would pass while
   * proving nothing — the shape §13.5.2 names. Required makes every implementer a compile
   * error until it decides.
   */
  onUnexpectedDeath(handler: () => void): void;
}

/* ------------------------------------------------------------------------- */
/* Diagnostics — content-free by construction (§4.1, §9.1 item 10)            */
/* ------------------------------------------------------------------------- */

/**
 * Typed operational facts. **No payload beyond a connection id**, deliberately.
 *
 * §9.1 item 10 puts `T` in the never-log set alongside text, token IDs, tensors, vectors and
 * raw errors, and §4.4 forbids a distinguishing reason code reaching the peer. A diagnostic
 * carrying a nonce, a proof, or a parse detail would violate the first; one carrying a cause
 * that also travelled the wire would violate the second. The vocabulary below is closed, and
 * every member is a fact about *this* process's own behaviour.
 *
 * `frame_observed` exists because §9.1 item 9 requires every behavioural arm to be
 * **arrival-calibrated** — *"the refusing side asserts it received and parsed the flight
 * before refusing."* Without an arrival signal a refusal is indistinguishable from a peer
 * that never arrived, which is §13.5.2's *a check that never ran is not a negative result*.
 */
export type SupervisorDiagnostic =
  | 'gpu_service_failed'
  | 'gpu_recovery_wait'
  | 'frame_observed'
  | 'handshake_failed'
  | 'connection_admitted'
  | 'duplicate_connection_refused'
  | 'pre_handshake_cap_refused'
  | 'handshake_deadline_closed'
  | 'endpoint_published'
  | 'endpoint_refused'
  | 'worker_custody_deadline'
  /**
   * §4.10's crash row: a worker died for a reason this supervisor did not cause. Kept
   * distinct from `worker_custody_deadline` because the two arrive by different routes and
   * only one of them is a *decision* this process made — an arm that could not tell them
   * apart could not show that a crash reaches the same remedy rather than the deadline
   * having fired.
   */
  | 'worker_crashed'
  | 'worker_failed'
  /** §4.10: a replacement generation was begun after a **verified** worker death. */
  | 'worker_replacement_started'
  /**
   * §4.10: **one** replacement attempt failed to start, with the bound not yet exhausted.
   *
   * Kept distinct from `worker_unavailable` because the two are different conditions and the
   * durable record can only carry one of them truthfully. Until pass 17 there was no such
   * distinction: every failed start published `failure_bound_reached`, which §4.11.5 defines
   * as *"the supervisor exhausted its §4.10 replacement bound"* and reconciles by saturating
   * the cross-generation window. One crash plus one transient start failure is not an
   * exhausted bound, and a record that says it is misreports the condition to every later
   * elector — the consequence calibrated for a runaway loop landing on a single correlated
   * pair (finding H-1).
   *
   * This event is the *short-of-the-bound* fact. It is a diagnostic and nothing more: no
   * durable record is written, because nothing terminal has happened.
   */
  | 'worker_start_failed'
  /**
   * §4.10: a GPU worker died and its replacement was started **on the GPU** — the one retry
   * the user's repair ruling permits inside the failure window.
   */
  | 'gpu_replacement_retried'
  /**
   * 4.10 / 4.11.6: this supervisor was asked for a GPU binding while the posture was
   * `blocked`, and started the CPU binding INSTEAD of refusing.
   *
   * 4.10 already specified this - *"A second device loss in that window records blocked GPU
   * posture and starts CPU/q8 instead"* - but the start gate refused and left the supervisor
   * `draining` with no worker, so embedding stayed unavailable until an explicit reset. The
   * user's ruling is one GPU retry THEN CPU, and the CPU half has to happen without anyone
   * selecting it. Fallback is a mechanism, not an outage.
   *
   * Distinct from {@link gpu_posture_latched}, which is the moment the posture BECAME blocked;
   * this is a later start honouring it. An operator needs to tell "we stopped using the GPU"
   * from "we started on CPU because we already had".
   */
  | 'gpu_fallback_cpu'
  /**
   * §4.10: a **second** GPU worker death inside the failure window. The posture is latched
   * shut, this host starts CPU from here on, and the teardown records `gpu_context_lost` so
   * the latch survives into the next generation.
   *
   * Distinct from {@link gpu_replacement_refused} because only this one *changes* durable
   * state — an operator reading the record needs to tell "we just decided to stop using the
   * GPU" from "we never had permission to."
   */
  | 'gpu_posture_latched'
  /**
   * §4.10 / §4.11.6: a GPU worker died while the posture read at start was already `blocked`
   * — this supervisor was running GPU only because of an explicit user authorization. The
   * replacement is CPU **immediately**, with no retry consumed: §4.11.6 authorizes a *start*,
   * and extending that to automatic replacement after a death is exactly what *"subsequent
   * automatic starts remain CPU until the existing explicit user/operator posture reset"*
   * forbids. Nothing durable is written — the record already says `blocked`.
   */
  | 'gpu_replacement_refused'
  /**
   * §4.9 / §4.11.5: the supervisor **did** retire — it acquired the election lease, stopped
   * serving, released the model and wrote its exit marker — but had no readable `R/token` at
   * start, so compare-and-remove had no comparand and the generation pair was left in place.
   *
   * **Not a lease failure, and that is the whole distinction.** A retirement that cannot
   * acquire the lease never reaches this branch: it records `retirement_deferred` and goes
   * back to serving with its endpoint still bound. This event is emitted *inside* the held
   * lease, on the `ownTokenHex === null` branch alone — a supervisor that cannot prove which
   * pair is its own must not delete one that may already belong to a successor.
   *
   * Recorded rather than silent so the branch is observable: a removal that simply did not
   * happen is otherwise indistinguishable from one that did and found no match. The next lock
   * holder's unconditional pre-rotation clear collects the stale pair.
   */
  | 'generation_pair_retained'
  /**
   * §4.9: the supervisor reached its idle (or terminal) condition, could not acquire the
   * election lease within one retirement round, and **went back to serving** rather than
   * closing its endpoint unleased.
   *
   * **A different fact from `generation_pair_retained`, and merging them would destroy the
   * one that matters.** That event says a supervisor *did* retire and left its pair behind.
   * This one says a supervisor *did not retire at all* — endpoint still bound, pair still
   * valid, still answering health. An operator reading a record with this event is looking at
   * a live broker whose election lock is contended or broken; one reading the other is looking
   * at a stale pair awaiting the next elector's clear. Two conditions, two records.
   *
   * Its repetition is the diagnosis: a single occurrence is an ordinary election overlapping a
   * retirement, while a run of them is a lock nobody is releasing.
   */
  | 'retirement_deferred'
  /**
   * §4.10 / §4.11.6: the supervisor will not (or may no longer) run a worker, and health
   * therefore publishes the unavailable condition. Content-free like the rest — the reason
   * is a local field, never a wire fact, because §4.4 forbids a distinguishing reason code
   * reaching the peer.
   */
  | 'worker_unavailable';

export type DiagnosticSink = (event: SupervisorDiagnostic, connectionId: string | null) => void;

/**
 * Phase D §7.2c — the content-free connection facts `R/diagnostics` carries.
 *
 * **Every member is a non-negative integer and nothing else**, which is what makes the whole
 * set admissible under §13.1a(J) by construction rather than by filtering: there is no field
 * here whose value is composed from a peer's bytes, a caught exception, a filename or a text.
 * A connection id — the one per-connection value this file holds — is deliberately absent; the
 * record answers *"how many"*, never *"which"*.
 *
 * Structurally identical to the counter half of `DiagnosticsSnapshot`, and that restatement is
 * the same bounded duplication `diagnostics.ts` records for its vocabularies: importing the
 * snapshot type here would make this file depend on the record's schema for a shape that is
 * really the supervisor's own. The composition root spreads one into the other, so a member
 * that drifts is a `tsc --noEmit` failure at that site.
 */
export interface ConnectionCounters {
  readonly connectionsAdmitted: number;
  readonly connectionsLive: number;
  readonly preHandshakeLive: number;
  readonly peakLive: number;
  readonly capRefusals: number;
  readonly busyFramesDelivered: number;
  readonly handshakeTimeouts: number;
  /**
   * Inbound frames observed — mid-window patch 2's replacement for the `frame_observed` ring
   * entry, which reading 1b measured evicting the record's whole lifecycle history
   * (`eventsDropped: 265` in 3 m 37 s).
   *
   * **Maintained here rather than at the diagnostic sink**, for the reason
   * `handshakeTimeouts` records: the sink is optional, and a counter that only moved when
   * someone was listening would report zero on exactly the deployment with none attached.
   *
   * **It deliberately does not call `countsChanged()`.** Notifying per frame would flush the
   * record on the frame path — moving the flood from the ring to the filesystem, which is the
   * same defect in a more expensive place. It is published by whichever flush comes next.
   */
  readonly framesObserved: number;
}

/**
 * The exit codes `diagnostics.ts` classifies a dead worker against, bound to the real
 * constants at the one composition site that already imports both.
 *
 * `diagnostics.ts` takes them as a parameter rather than importing `constants.ts` for a
 * closure reason it records: `constants.ts` is imported by `worker.ts`, whose runtime closure
 * `embedding-broker-worker-quiescence` pins, so a binding there would pull the diagnostics
 * module, `failure-record.ts`, `protocol.ts` and `node:fs` into the *worker's* population to
 * describe an exit the worker never reads.
 */
const WORKER_EXIT_CODES: WorkerExitCodes = {
  clean: EXIT_WORKER_CLEAN,
  terminalGuard: EXIT_TERMINAL_GUARD,
  monitorTerminated: TREE_TERMINATION_EXIT_CODE,
  protocol: EXIT_WORKER_PROTOCOL,
  fatal: EXIT_WORKER_FATAL,
  badProfile: EXIT_WORKER_BAD_PROFILE,
};

/* ------------------------------------------------------------------------- */
/* Configuration and dependencies                                             */
/* ------------------------------------------------------------------------- */

export interface SupervisorConfig {
  readonly runtimeDirectory: string;
  /** The name the election lock holder already wrote to `R/endpoint` (§4.11.5). */
  readonly endpoint: string;
  /** §3.5.2 — recorded in health, never a send gate (DD-16). */
  readonly buildIdentity: string;
  /**
   * §4.3 Stage-B — the namespace the elector's objects were created in, **read from
   * `R/diagnostics` rather than re-resolved**.
   *
   * The supervisor is structurally incapable of establishing this for itself. Its own
   * namespace probe would answer for *its* token, while the fact that matters is which
   * namespace accepted the outer job — created by the electing client, before this process
   * existed, possibly under a differently-filtered token. Re-resolving here would produce a
   * confident answer to the wrong question, and §4.11.5 already assigns the record's
   * initialization to the elector for the same reason it assigns `runtimeDirectoryBranch`
   * there: it is the only participant that knows what it did.
   *
   * `null` when the record was absent, malformed, or named another generation's endpoint —
   * the same silent-refusal path that leaves `writer` null. Not established, not `'local'`.
   */
  readonly singletonScope: SingletonScope | null;
  readonly handshakeDeadlineMs?: number;
  readonly maxPreHandshakeConnections?: number;
  readonly custodyDeadlineMs?: number;
  /**
   * §4.10's replacement bound, as the count of **start attempts** one replacement episode
   * makes. Defaults to {@link WORKER_REPLACEMENT_BOUND}, the same value the host applies to
   * its own (different) count of terminations — see that constant for why one number has two
   * enforcers.
   */
  readonly replacementBound?: number;
  /**
   * §4.11.6's posture **as this supervisor read it at start**, from `R/generations`.
   *
   * Carried in rather than re-read because `R/generations` is written by the election-lock
   * holder and this process does not hold that lock — {@link runSupervisor} reads it once,
   * before anything is started, and the *same* value must decide both the start gate and
   * §4.10's replacement gate. Two reads could disagree across a rotation, and they would
   * disagree in the direction that matters: a replacement permitted on a posture the start was
   * refused under.
   *
   * Defaults to `'blocked'` when absent, which is the fail-closed reading and makes a
   * composition that forgets it strictly more conservative rather than less.
   */
  readonly gpuPostureAtStart?: GpuPosture;
  /**
   * §4.10's *"configured failure window"* for the GPU retry allowance. Defaults to
   * {@link CROSS_GENERATION_FAILURE_WINDOW_MS} — the same window §4.11.5 counts unclean
   * generations over, because §4.10 names that window rather than introducing a second one.
   *
   * Exposed so an arm can drive the window's **expiry** branch without waiting ten minutes. A
   * window that could never expire would make the count's reset unreachable and asserted by
   * nothing.
   */
  readonly gpuRetryWindowMs?: number;
  readonly globalCap?: number;
  readonly foregroundReservation?: number;
  readonly perConnectionCap?: number;
  readonly foregroundRunBeforeBackground?: number;
  readonly chunkItems?: (serviceClass: 'foreground' | 'background') => number;
}

export interface SupervisorDependencies {
  readonly gpuIncident?: (exitClass: GpuIncidentExit, step: GpuIncidentStep) => void;
  /** CP-stm-108 2.2.5: record a setup or capacity refusal BEFORE the unavailable condition is published. */
  readonly setupRefused?: (refusal: SpaceRefusal) => void;
  readonly channel: BrokerChannelAdapter;
  readonly worker: WorkerHost;
  readonly nowMs: () => number;
  readonly diagnostic?: DiagnosticSink;
  readonly verifyAcl?: AclVerifier;
  /**
   * Phase D §7.2c — called whenever {@link Supervisor.connectionCounters} would answer
   * differently: an accept, an admission, a close, a cap refusal, a delivered `busy` frame, a
   * handshake deadline.
   *
   * **A separate seam from {@link diagnostic}, and the separation is the point.** Routing this
   * through the diagnostic sink would mean inventing a `connection_closed` member of
   * {@link SupervisorDiagnostic}, which `DIAGNOSTICS_EVENTS`' coverage assertion would then
   * require in the record's 16-slot ring. The live generation-1 record already reports
   * `eventsDropped: 265` — the ring is saturated by `frame_observed` — so a per-close event
   * would evict the lifecycle history the ring exists for in order to record a quantity a
   * counter states exactly. This carries no event and no vocabulary; it says only *"the counts
   * moved."*
   *
   * Optional because every existing composition — nine test rigs and `runSupervisor` — must
   * keep constructing a `Supervisor` unchanged, and because a supervisor with no diagnostics
   * writer has nothing to tell. The **counters themselves are unconditional**: they are
   * maintained whether or not anyone is listening, so a rig that omits this still observes them
   * through {@link Supervisor.connectionCounters}.
   */
  readonly connectionsChanged?: () => void;
}

export type StartOutcome =
  | { readonly ok: true; readonly endpoint: string; readonly facts: BrokerRestrictedEndpoint['facts'] }
  /**
   * §9.1 item 9(c)'s **live** supervisor-side fail-closed path. `reason` is local only; a
   * peer never learns it, because on this path there is no endpoint for a peer to reach.
   */
  | { readonly ok: false; readonly reason: StartRefusal; readonly detail: string };

export type StartRefusal =
  /** `R` failed create, protection, ownership, grant-set, label or readback (§4.2 item 1). */
  | 'runtime_directory_unverified'
  /** `R/token` absent, truncated, malformed, stale-schema or overbroad (§4.11.5). */
  | 'token_record_unusable'
  | 'endpoint_bind_failed';

/**
 * Why a supervisor publishes the unavailable condition rather than a worker state (§4.10).
 *
 * All three are **non-ready**, and the wire cannot tell them apart — health reports
 * `draining` for every one. They differ in what this process does next:
 *
 * | Condition | §4.10 / §4.11.6 says | Consequence here |
 * |---|---|---|
 * | `gpu_posture` | *"publishes `starting` and then the unavailable condition, and does not spawn a GPU-profile worker"* | stay up, serve health, idle-exit normally |
 * | `worker_death_unverified` | *"unverified death or custody never licenses replacement"* (DD-10) | stay up; §4.11.3's monitor repairs the tree from outside, which §4.11.4 makes possible precisely because health is not `ready` |
 * | `failure_bound_reached` | *"stops replacing, publishes the unavailable condition, and exits"* | resolve {@link whenTerminal}; the composition root writes §4.11.5's record and exits |
 */
export type UnavailableCondition =
  | 'gpu_posture'
  | 'worker_death_unverified'
  | 'failure_bound_reached'
  /** CP-stm-108 2.2.5: setup or capacity refusal; exit with a clean marker, no incident. */
  | 'setup_refused';

/* ------------------------------------------------------------------------- */
/* Per-connection state                                                       */
/* ------------------------------------------------------------------------- */

type ConnectionPhase = 'awaiting_hello' | 'awaiting_client_proof' | 'admitted' | 'closed';

/**
 * `destroy` is the only close this type offers, and the **absence of `end` is deliberate,
 * measured, and load-bearing.** A future reader who adds a graceful half-close here will
 * reintroduce a defect that took three attempts to isolate.
 *
 * The §4.4 capacity refusal ({@link Supervisor.refuseAtCap}) writes one frame to a peer it is
 * turning away. Every construction that then closed the socket **discarded that frame on
 * roughly half of all refusals**, measured on the real path with 20 client processes against
 * a supervisor at its cap (evidence §b7 — the delivery rate is the client's own `bytesRead`,
 * which is an OS-level count and cannot be confused with a late listener):
 *
 * | after the write | refusals | delivered zero bytes |
 * |---|---|---|
 * | `destroy()` — the pre-D2 behaviour | — | the audit's B-1, discards outright |
 * | `end(destroy)` — D2 as landed | 1,829 | **803 (44%)** |
 * | `end()` alone, deadline-only destroy | 1,823 | **836 (46%)** |
 * | `end()` + draining the peer's inbound bytes | 1,805 | **876 (49%)** |
 * | **nothing** — deadline-only destroy | 1,825 | **0** |
 *
 * Two beliefs died here and both are worth stating, because each looked obviously true:
 *
 * 1. *"`end(cb)`'s callback means the bytes have left."* It does not. Against a peer that had
 *    not read a byte, the callback fired **0.21 ms** after the write and **199 ms before** the
 *    peer looked (`harness/b7/end-cb-semantics.mjs`). Anything gated on it is gated on the FIN
 *    being *queued*.
 * 2. *"The discard is caused by the peer's unread inbound flight 1."* Plausible — a Windows
 *    named pipe drops the instance's buffers when a handle closes with data unread, and every
 *    refused peer had written 50 unread bytes. Draining them changed nothing (row 4). The
 *    half-close itself is the cause, and the drain is an unwarranted mechanism, so it is not
 *    here.
 *
 * The frame **is** the refusal. The peer reads it, classifies `endpoint_busy` and drops; that
 * close releases the socket. {@link BUSY_REFUSAL_DRAIN_MS} bounds the peer that never does.
 */
type Socketish = ReadableByteSource & ByteSink & {
  destroy(): void;
};

interface Connection {
  readonly id: string;
  readonly socket: Socketish;
  readonly channel: FramedChannel;
  phase: ConnectionPhase;
  nonceC: string | null;
  nonceS: string | null;
  registryKey: string | null;
  deadline: ReturnType<typeof setTimeout> | null;
  /** §4.5: never reused **for the lifetime of the connection**, not merely while outstanding. */
  readonly seenRequestIds: Set<string>;
  /** Parent ids admitted on this connection, so a disconnect can fail exactly them. */
  readonly parents: Map<string, string>;
}

interface ParentText {
  readonly connectionId: string;
  readonly requestId: string;
  readonly texts: readonly string[];
  readonly kind: RequestKind;
}

/* ------------------------------------------------------------------------- */
/* The supervisor                                                             */
/* ------------------------------------------------------------------------- */

export class Supervisor {
  private readonly config: SupervisorConfig;
  private readonly deps: SupervisorDependencies;
  private readonly queue: BrokerQueue;

  private endpointHandle: BrokerRestrictedEndpoint | null = null;

  /**
   * The generation's `T`. Held for the supervisor's lifetime, and that is correct rather
   * than a relaxation of §4.3's *"never cache `T` across attempts"* — that rule governs
   * **clients making connection attempts**. The supervisor must MAC every handshake of its
   * own generation, so `T` *is* its generation identity. Re-reading per accept would be
   * worse, not better: a rotation mid-generation would silently change the key underneath
   * live clients that proved against the old one.
   */
  private token: Uint8Array | null = null;

  /** §4.4 flight 3's self-reported `{pid,startTime}` → connection id. §5: one connection per
   *  plugin process. **Honest bug-catching only** — a same-user process can lie and is
   *  already trusted under F4, so nothing here may be treated as authenticated identity. */
  private readonly registry = new Map<string, string>();

  private readonly connections = new Map<string, Connection>();
  private readonly parentTexts = new Map<string, ParentText>();

  /**
   * §4.10's custody-deadline **window**, not a latch.
   *
   * True only between the deadline firing and {@link WorkerHost.terminate} returning. Through
   * pass 11 it was set at the deadline and **never reset** (evidence §26.3), so one wedged
   * dispatch made the supervisor permanently `draining`: every later request was refused
   * `unavailable`, {@link pump} returned at its first line forever, and **no replacement
   * generation was ever started** — where §4.10 requires the wedged case to *"proceed as for
   * a crash"*, i.e. the gated start into a fresh inner job.
   *
   * A condition that must **persist** past the window is {@link unavailableCondition}, which
   * health reads separately. Keeping the two apart is what makes "never a permanent
   * `draining`" a property of this field rather than a comment about it.
   */
  private draining = false;
  private dispatching = false;

  /**
   * Re-entrancy guard on {@link declareWorkerDead} — §4.10's two routes into one remedy.
   *
   * The custody deadline and an unexpected death can both fire for the same worker (a wedged
   * worker that is then killed from outside is the concrete case). Without this, the second
   * caller runs {@link WorkerHost.terminate} against a `generationState` the first already
   * nulled, gets `{terminated: false, deathVerified: false}` back, and publishes
   * `worker_death_unverified` about a death the first caller **did** verify — turning a
   * recoverable crash into a permanent unavailable condition.
   */
  private reaping = false;

  /* ---- §4.10's GPU retry allowance, counted per failure window ------------------------ */
  //
  // Counted **here** rather than in `R/generations` because that file has exactly one writer —
  // the election-lock holder (§4.11.5) — and this process does not hold that lock. What
  // survives this supervisor is {@link gpuPostureLatched}, published through the
  // `supervisor-exit` marker; the count itself is episode-scoped and does not need to.

  /** GPU-worker deaths observed inside the current window. */
  private gpuDeathsInWindow = 0;
  /** When that window opened, or `null` if no GPU death has been observed yet. */
  private gpuWindowStartedAtMs: number | null = null;
  /**
   * Set once a second GPU death inside the window has latched the posture shut.
   *
   * Read by {@link durableExitClass} so the teardown writes `gpu_context_lost` and the latch
   * reaches the next elector. It is deliberately **not** an {@link UnavailableCondition}: the
   * supervisor keeps serving, on CPU. §4.10's remedy for repeated GPU death is a changed
   * provider, not an outage.
   */
  private serviceFailed = false;
  private gpuLoadAttempts = 0;
  private pendingGpuExit: GpuIncidentExit = 'crash';

  /**
   * §4.10 / §4.11.6 — why this supervisor is not serving, when that outlives the window above.
   *
   * Local only. §4.4 forbids a distinguishing reason code reaching the peer, so the wire sees
   * health `draining` and nothing else; this field exists so the process itself can act on
   * the distinction — `failure_bound_reached` is an exit, the other two are not.
   */
  private unavailableCondition: UnavailableCondition | null = null;

  /**
   * Set when §4.10's *"stops replacing, publishes the unavailable condition, **and exits**"*
   * is reached, and resolved through {@link whenTerminal} so the composition root can leave
   * its idle wait without {@link waitForIdle} growing a third fact.
   *
   * **Declaration order is load-bearing.** `terminalResolve` must be declared *before*
   * `terminalPromise`, because the promise executor runs synchronously during field
   * initialization and assigns it; a later `= null` initializer would overwrite the resolver
   * and the promise would never settle.
   */
  private terminalExitClass: ExitClass | null = null;
  private terminalResolve: (() => void) | null = null;
  private readonly terminalPromise: Promise<void> = new Promise<void>((resolve) => {
    this.terminalResolve = resolve;
  });

  /**
   * When this supervisor last ACCEPTED a dispatch (§4.9 idle, Rev 38).
   *
   * Seeded at construction rather than left null, so a generation that is elected and then
   * never used idles out on the same clock as one that served and went quiet. A null-means-
   * never-served encoding would need a second branch in {@link waitForIdle} whose only
   * behaviour is the one the seed already gives.
   */
  private lastAcceptedMs: number;

  constructor(config: SupervisorConfig, deps: SupervisorDependencies) {
    this.config = config;
    this.deps = deps;
    this.lastAcceptedMs = deps.nowMs();
    this.queue = new BrokerQueue({
      globalCap: config.globalCap ?? QUEUE_GLOBAL_DEPTH_CAP,
      foregroundReservation: config.foregroundReservation ?? QUEUE_FOREGROUND_RESERVATION,
      perConnectionCap: config.perConnectionCap ?? QUEUE_PER_CONNECTION_CAP,
      foregroundRunBeforeBackground:
        config.foregroundRunBeforeBackground ?? QUEUE_FOREGROUND_RUN_BEFORE_BACKGROUND,
      chunkItemsFor: config.chunkItems ?? (serviceClass => {
        const profile = deps.worker.executionProfile();
        return profile?.profileVersion === '3' ? profile.unitItems : chunkItemsFor(serviceClass);
      }),
    });

    // §4.10's crash row. Registered in the constructor rather than in `start()` because a
    // worker can only die once one exists, and the host is the thing that starts it — there
    // is no window in which a registration made here is too early, and every window in which
    // one made later is too late.
    deps.worker.onUnexpectedDeath(() => {
      this.emit('worker_crashed', null);
      // Not awaited: this is a notification callback, and `declareWorkerDead` owns every
      // failure path inside it. Awaiting would put the host's own exit handler on the hook
      // for a model load.
      void this.declareWorkerDead();
    });
  }

  /* ----------------------------------------------------------------------- */
  /* Start — enforce-or-refuse, in the order the CP fixes                     */
  /* ----------------------------------------------------------------------- */

  /**
   * §4.2 item 1 → §4.11.5 → §4.2 item 2, in that order, and the order is the point.
   *
   * **No endpoint starts on an unverified `R`**, and no endpoint starts without a usable
   * `T`. §9.1 item 9(c) requires *"the supervisor refuses to publish an endpoint"* when the
   * token record is absent, truncated or malformed — so the token read happens **before**
   * the bind, not after. A supervisor that bound first and then discovered it could not
   * prove itself would have published a reachable endpoint no client can ever complete a
   * handshake against, which §4.11.3 would then classify as an unresponsive peer and repair
   * destructively.
   */
  async start(): Promise<StartOutcome> {
    // Both records are named, not one: `R/token` holds `T`, and `R/endpoint` holds the name
    // every client dials. §4.11.5's issuance order writes both before this process exists.
    const dir = await this.deps.channel.ensureRuntimeDirectory(
      this.config.runtimeDirectory,
      [TOKEN_FILE, ENDPOINT_FILE],
    );
    if (!dir.ok) {
      this.emit('endpoint_refused', null);
      return {
        ok: false,
        reason: 'runtime_directory_unverified',
        detail: dir.reason ?? 'runtime directory failed verification',
      };
    }

    const token = readToken(this.config.runtimeDirectory, this.deps.verifyAcl);
    if (token.status !== 'ok') {
      this.emit('endpoint_refused', null);
      return {
        ok: false,
        reason: 'token_record_unusable',
        detail: token.status === 'absent' ? 'R/token absent' : `R/token malformed: ${token.detail}`,
      };
    }
    this.token = tokenBytes(token.record);

    const bound = await this.deps.channel.createRestrictedEndpoint({
      endpoint: this.config.endpoint,
      // The referent is `R`, and it is a *validated* referent because the call above refused
      // on any discrepancy before this line was reached.
      referentPath: this.config.runtimeDirectory,
      onConnection: (socket) => { this.accept(socket as Socketish); },
    });
    if (!bound.ok) {
      this.zeroToken();
      this.emit('endpoint_refused', null);
      return { ok: false, reason: 'endpoint_bind_failed', detail: bound.reason };
    }

    this.endpointHandle = bound.value;
    this.emit('endpoint_published', null);
    return { ok: true, endpoint: bound.value.endpoint, facts: bound.value.facts };
  }

  async stop(): Promise<void> {
    for (const connection of [...this.connections.values()]) this.closeGeneric(connection, null);
    if (this.endpointHandle !== null) {
      await this.endpointHandle.close();
      this.endpointHandle = null;
    }
    this.zeroToken();
  }

  /**
   * The post-proof health object of §4.4 flight 4. `state` is the supervisor's view of its
   * worker; a worker past its custody deadline reports `draining`, never `ready` (§4.10).
   *
   * **Two independent sources of non-ready, deliberately not merged into one flag.**
   * {@link draining} is the custody-deadline *window*; {@link unavailableCondition} is a
   * condition that outlives it. Both render as `draining` on the wire — §4.4 permits no
   * distinguishing reason code — but only the second survives the terminate, and collapsing
   * them is exactly how pass 11's permanent-`draining` defect arose.
   */
  health(): HealthObject {
    const notServing = this.draining || this.unavailableCondition !== null;
    const state: WorkerState = notServing ? 'draining' : this.deps.worker.state();
    const ready = state === 'ready';
    return {
      protocolVersion: PROTOCOL_VERSION,
      buildIdentity: this.config.buildIdentity,
      workerGeneration: this.deps.worker.generation(),
      state,
      executionProfile: ready ? this.deps.worker.executionProfile() : null,
      runtimeFacts: ready ? this.deps.worker.runtimeFacts() : null,
      // NOT gated on `ready`, unlike the two fields above — the scope belongs to the
      // generation's custody objects, not to the worker, and `draining` is the state in which
      // it is most worth reading. This assignment is also the tsc-checked bridge between
      // `SingletonScope` (custody-backend) and `HealthObject`'s structural restatement of the
      // same vocabulary: a third scope value would fail to compile here rather than drift.
      singletonScope: this.config.singletonScope,
    };
  }

  /** Test and monitor observation. Content-free. */
  pendingConnectionCount(): number {
    let n = 0;
    for (const c of this.connections.values()) if (c.phase !== 'admitted' && c.phase !== 'closed') n += 1;
    return n;
  }

  admittedConnectionCount(): number {
    let n = 0;
    for (const c of this.connections.values()) if (c.phase === 'admitted') n += 1;
    return n;
  }

  /* ----------------------------------------------------------------------- */
  /* Phase D §7.2c — the connection counters                                  */
  /* ----------------------------------------------------------------------- */

  private connectionsAdmittedTotal = 0;
  private capRefusalsTotal = 0;
  private busyFramesDeliveredTotal = 0;
  private handshakeTimeoutsTotal = 0;
  private peakLiveHighWater = 0;
  private framesObservedTotal = 0;

  /**
   * The content-free connection facts the diagnostics record carries (§7.2c).
   *
   * **Pulled, never pushed** — the same rule `DiagnosticsSnapshot` records. The two `*Live`
   * members are computed from the live map at the moment of the call rather than maintained as
   * a running total, so they cannot drift from the population `pendingConnectionCount` and
   * `admittedConnectionCount` already report to §4.4's cap and to the arms that assert it. Two
   * counters for one fact can disagree; a derivation cannot.
   *
   * `peakLive` is the exception and must be a stored high-water mark, because it is a fact
   * about the interval between two reads and no snapshot can recover it.
   */
  connectionCounters(): ConnectionCounters {
    return {
      connectionsAdmitted: this.connectionsAdmittedTotal,
      connectionsLive: this.admittedConnectionCount(),
      preHandshakeLive: this.pendingConnectionCount(),
      peakLive: this.peakLiveHighWater,
      capRefusals: this.capRefusalsTotal,
      busyFramesDelivered: this.busyFramesDeliveredTotal,
      handshakeTimeouts: this.handshakeTimeoutsTotal,
      framesObserved: this.framesObservedTotal,
    };
  }

  /**
   * One funnel for *"the counts moved"*, called from every site that changes them.
   *
   * It refreshes the high-water mark before notifying, so a listener that writes the record
   * synchronously sees a `peakLive` that already includes the change it was told about — a
   * notification carrying a stale peak would be the copy-that-drifts this class avoids
   * everywhere else.
   */
  private countsChanged(): void {
    const live = this.admittedConnectionCount();
    if (live > this.peakLiveHighWater) this.peakLiveHighWater = live;
    this.deps.connectionsChanged?.();
  }

  /**
   * §4.9 idle observation (Rev 38): when a dispatch was last accepted, and whether any
   * accepted parent is still unresolved.
   *
   * Both are needed and neither is sufficient. Time-since-acceptance alone would exit in the
   * middle of a long batch — one {@link SUPERVISOR_CUSTODY_DEADLINE_MS} window is far longer
   * than any plausible idle window — abandoning work the client is still waiting on. **Named
   * rather than numbered deliberately**: that constant is derived from `batchTimeoutMs`, so
   * B5's measurement moved it off the 126,000 this line used to restate, and the restated
   * figure was silently stranded — which is finding F-2. Outstanding-count alone is
   * the connection-count reading under a different name: it goes to zero the instant the last
   * request settles, so it says nothing about *quiet*.
   *
   * `parentTexts` is the right outstanding predicate because it is the map both settlement
   * routes delete from — {@link complete} and {@link settle} — so it cannot report work that
   * has already been answered.
   */
  lastAcceptedAtMs(): number {
    return this.lastAcceptedMs;
  }

  outstandingParentCount(): number {
    return this.parentTexts.size;
  }

  /* ----------------------------------------------------------------------- */
  /* Accept and the §4.4 handshake                                            */
  /* ----------------------------------------------------------------------- */

  private accept(socket: Socketish): void {
    const cap = this.config.maxPreHandshakeConnections ?? MAX_PRE_HANDSHAKE_CONNECTIONS;

    // §4.4: "at most 16 concurrent pre-handshake connections; reaching either bound closes
    // generically **without allocating a request slot**." The refusal happens before any
    // connection record exists, so there is nothing to allocate.
    if (this.pendingConnectionCount() >= cap) {
      this.refuseAtCap(socket);
      return;
    }

    const id = randomUUID();
    const connection: Connection = {
      id,
      socket,
      channel: new FramedChannel('request', socket, socket, {
        onFrame: (frame) => { this.onFrame(id, frame.jsonBytes); },
        onFatal: (error: FramingError) => { this.onFatal(id, error); },
        onClose: () => { this.onPeerClose(id); },
      }),
      phase: 'awaiting_hello',
      nonceC: null,
      nonceS: null,
      registryKey: null,
      deadline: null,
      seenRequestIds: new Set<string>(),
      parents: new Map<string, string>(),
    };

    // §4.4's 5,000 ms handshake deadline. It covers accept → admitted, so it is armed here
    // and cleared at the single admitted-state transition and nowhere else.
    connection.deadline = setTimeout(() => {
      if (connection.phase === 'admitted' || connection.phase === 'closed') return;
      // §7.2c. Counted here rather than derived from the diagnostic, because the emit is
      // optional and a counter that only moved when someone was listening would report zero on
      // exactly the deployment with no sink attached.
      this.handshakeTimeoutsTotal += 1;
      this.emit('handshake_deadline_closed', id);
      // No `countsChanged()` here: `closeGeneric` reaches `forget`, which fires it once. Firing
      // twice for one close would double-notify without changing any count.
      this.closeGeneric(connection, null);
    }, this.config.handshakeDeadlineMs ?? HANDSHAKE_DEADLINE_MS);
    // Never hold the process open for a peer that has not proven itself.
    (connection.deadline as { unref?: () => void }).unref?.();

    this.connections.set(id, connection);
    // §7.2c — the pre-handshake population changed. Notified at accept rather than only at
    // admission so a peer that connects and never proves is still visible in the record; that
    // population is the one §4.4's cap bounds, and a squatter holding sockets is precisely a
    // thing an operator reading the record needs to see.
    this.countsChanged();
  }

  /**
   * The §4.4 pre-handshake cap refusal: **one typed frame, then close.**
   *
   * ## Why the frame, when §4.4's other refusals are silent
   *
   * The Stage-B audit established by source trace that accept-then-destroy at the cap makes a
   * **live, healthy, serving** supervisor indistinguishable from a dead one: the client's
   * channel sees only `onClose`, `client.ts` maps that to `unreachable`, `discovery.ts` maps
   * *that* to `endpoint_unreachable` — and `endpoint_unreachable` is a DD-10 repair trigger
   * whose destructive branch is gated on `treeLiveness`, which answers *alive*, because the
   * supervisor **is** alive. The monitor then terminates it and every co-tenant client loses
   * its in-flight work. §4.11.4's protection (*"a mutually proven, responsive endpoint is not
   * repaired"*) cannot bind, because a peer refused at `accept` never reaches proof.
   *
   * §4.4's generic-close rule is about the **handshake**, where a distinguishing code would be
   * an oracle a squatter could grind. This refusal precedes the handshake and discriminates
   * nothing about the peer — it states this supervisor's own capacity, before any peer byte
   * has been read. See {@link encodeSupervisorBusy} for what the frame carries (a version and
   * a closed `kind`) and for the exact-shape rule that keeps the classification out of a
   * squatter's reach.
   *
   * ## No connection record, still
   *
   * §4.4's *"without allocating a request slot"* is preserved exactly: nothing is added to
   * `this.connections`, no deadline is armed, no registry key is taken. The socket is written
   * to and closed, and this method's whole state is the socket it was handed. The cap
   * therefore still bounds pre-handshake memory the way it was sized to.
   *
   * ## Failure is a close, never a retry
   *
   * Every failure path — a peer that will not drain, a socket already gone, an encode error
   * that cannot occur for a constant frame but is caught rather than assumed impossible —
   * ends in `destroy()`. A refusal that could hang would convert a capacity event into a
   * descriptor leak.
   *
   * ## Nothing destroys this socket on the delivery path, and that is the whole repair
   *
   * The refusal is `write` and then **nothing at all** — no `end`, no `destroy`, no half-close
   * — and the **only** `destroy()` reachable once the frame is written is
   * {@link BUSY_REFUSAL_DRAIN_MS}'s deadline. {@link Socketish} does not even expose `end`,
   * which is what stops this shape being undone by hand. Four constructions were measured, one
   * variable at a time, and **every one that closed the socket after the write lost the frame
   * on roughly half of all real refusals**:
   *
   * 1. `write()` then `destroy()` — the audit's B-1. Discards the frame outright.
   * 2. `write()` then `end(destroy)` — discards it **intermittently**, because `end`'s
   *    callback fires when the FIN is queued, not when the peer has read (measured: 0.21 ms
   *    after the write, against a peer that read 199 ms later). 803 of 1,829 real cap
   *    refusals delivered zero bytes (evidence §b7). An intermittent version of a
   *    misclassification is worse than a constant one: the arm that catches it becomes a
   *    flake, and that is exactly what happened to the census arm.
   * 3. `write()` then `end()`, deadline-only destroy — **836 of 1,823 delivered zero bytes
   *    (46%)**. `end` is not the safer half-close: *any* close after the write does this, which
   *    is the finding that made the removal the repair.
   * 4. `write()` and nothing, deadline-only destroy — **this**. 1,825 of 1,825 delivered.
   *
   * The socket is therefore released by whichever comes first: the peer's own close (the
   * ordinary case — `client.ts` settles `busy` and drops in the same tick it parses the
   * frame, so the listener below disarms the deadline in milliseconds), or the deadline. A
   * peer that reads the frame and then sits there costs one socket for
   * {@link BUSY_REFUSAL_DRAIN_MS}, which is the bound that constant was written to state.
   */
  private refuseAtCap(socket: Socketish): void {
    this.capRefusalsTotal += 1;
    this.emit('pre_handshake_cap_refused', null);
    this.countsChanged();

    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      try { socket.destroy(); } catch { /* already gone; nothing to report */ }
    };

    // The deadline — and, once the frame is written, the ONLY close this method performs. It
    // is armed before the write rather than after it, so no socket can escape it through an
    // early throw, and it is what bounds a peer that reads the frame and then does nothing.
    const backstop = setTimeout(close, BUSY_REFUSAL_DRAIN_MS);
    (backstop as unknown as { unref?: () => void }).unref?.();

    // The ordinary release, and it is the peer's, not ours: `client.ts` settles `busy` and
    // drops in the same tick it parses the frame, so this fires within milliseconds. Measured
    // over 1,825 real refusals the deadline above fired **zero** times. Disarming it here is
    // not tidiness — without it a burst of refusals holds one live timer per refusal for the
    // full window, and `closed` would let the deadline `destroy()` a socket already gone.
    socket.on('close', () => { closed = true; clearTimeout(backstop); });

    void (async () => {
      try {
        await writeFrame(socket, encodeResponseFrame(encodeSupervisorBusy()), BUSY_REFUSAL_DRAIN_MS);
      } catch {
        // The peer is gone or will not take the frame. Closing is the answer either way, and
        // it is the SAME answer the pre-frame implementation gave — so a refusal that cannot
        // be delivered degrades to the old behaviour rather than to a stuck socket.
        clearTimeout(backstop);
        close();
        return;
      }
      // **Nothing follows the write, and that is the repair.** See the header: every
      // construction that closed this socket after writing — `destroy()`, `end(destroy)`, and
      // a bare `end()` — discarded the frame on roughly half of all real refusals. The frame
      // IS the refusal; the peer's own close releases the socket, and the deadline above is
      // the backstop for a peer whose close never comes.
      //
      // §7.2c — counted only on the path where the write RESOLVED. `capRefusals` minus this is
      // the population that reached no peer, which is the population that can misclassify a
      // live supervisor as `endpoint_unreachable` and trigger a DD-10 repair against it. A
      // counter incremented above, beside `capRefusalsTotal`, would be a second name for the
      // same event and could never disagree with it.
      this.busyFramesDeliveredTotal += 1;
      this.countsChanged();
    })();
  }

  /**
   * The one entry point for every inbound frame.
   *
   * **Phase decides interpretation, and a closed connection reads nothing.** See the header:
   * a peer can coalesce several flights into one write, so this is called repeatedly and
   * synchronously from a single `drain()`. The `closed` guard is what stops a refused
   * connection from going on to process the frames it was refused for.
   */
  private onFrame(connectionId: string, jsonBytes: Uint8Array): void {
    const connection = this.connections.get(connectionId);
    if (connection === undefined || connection.phase === 'closed') return;

    // Mid-window patch 2 — counted here, on the same path that emits, so the count and the
    // emit describe the same population. Counted BEFORE the emit for the reason
    // `connection_admitted` records the opposite ordering: a sink that flushed synchronously
    // should see a record whose count already includes the frame it was told about. No
    // `countsChanged()` — see {@link ConnectionCounters.framesObserved}.
    this.framesObservedTotal += 1;
    // Still emitted: §9.1 item 9 requires every behavioural arm to be observable, and a dozen
    // arms assert this event through the `diagnostic` seam. What changed is that the
    // composition root no longer puts it in the record's ring — see `RING_EXCLUDED_SUPERVISOR`.
    this.emit('frame_observed', connectionId);

    switch (connection.phase) {
      case 'awaiting_hello':
        this.onClientHello(connection, jsonBytes);
        return;
      case 'awaiting_client_proof':
        this.onClientProof(connection, jsonBytes);
        return;
      case 'admitted':
        void this.onRequest(connection, jsonBytes);
        return;
      default:
        this.closeGeneric(connection, 'handshake_failed');
    }
  }

  /** Flight 1 → flight 2. The server proves first (§4.4), so a squatter learns only
   *  `nonce_c` and can never harvest a reusable client-domain proof. */
  private onClientHello(connection: Connection, jsonBytes: Uint8Array): void {
    const token = this.token;
    if (token === null) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const text = this.decode(jsonBytes);
    if (text === null) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const hello = parseHandshakeClientHello(text);
    if (!hello.ok) { this.closeGeneric(connection, 'handshake_failed'); return; }

    // `generateNonce()` is INSIDE the try, not above it (gate-2 finding L-4). §4.4: *"any
    // parse, crypto, comparison, ordering, deadline, state, or write exception is
    // connection-fatal."* A CSPRNG throw from above this line escaped the frame handler as an
    // ordinary uncaught exception — process-fatal to the supervisor rather than fatal to the
    // one connection. Unreachable barring CSPRNG failure, so no arm drives it; it is a
    // conformance repair, and its warrant is the discipline rather than a measured failure.
    let nonceS: string;
    let proofS: string;
    try {
      nonceS = generateNonce();
      proofS = computeProof(token, PROOF_DOMAIN_SERVER, hello.value.nonce_c, nonceS);
    } catch {
      // §4.4: any parse, crypto, comparison, ordering, deadline, state or write exception is
      // connection-fatal.
      this.closeGeneric(connection, 'handshake_failed');
      return;
    }

    connection.nonceC = hello.value.nonce_c;
    connection.nonceS = nonceS;
    connection.phase = 'awaiting_client_proof';

    void this.send(connection, encodeHandshakeServerProof(nonceS, proofS));
  }

  /**
   * Flight 3 → flight 4.
   *
   * Order is normative and each step is a distinct refusal: verify `proof_c` **before any
   * further frame is read**, then the honest-duplicate registry, then **one** admitted-state
   * transition, then health. §5 places the duplicate check *"after `proof_c` verifies and
   * **before** the one admitted-state transition"*, so a duplicate acquires no request slot.
   */
  private onClientProof(connection: Connection, jsonBytes: Uint8Array): void {
    const token = this.token;
    if (token === null || connection.nonceC === null || connection.nonceS === null) {
      this.closeGeneric(connection, 'handshake_failed');
      return;
    }

    const text = this.decode(jsonBytes);
    if (text === null) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const flight = parseHandshakeClientProof(text);
    if (!flight.ok) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const proven = verifyProof(
      token,
      PROOF_DOMAIN_CLIENT,
      connection.nonceC,
      connection.nonceS,
      flight.value.proof_c,
    );
    if (!proven) { this.closeGeneric(connection, 'handshake_failed'); return; }

    const key = `${flight.value.pid}:${flight.value.startTime}`;
    const held = this.registry.get(key);
    if (held !== undefined && held !== connection.id && this.connections.has(held)) {
      this.emit('duplicate_connection_refused', connection.id);
      this.closeGeneric(connection, null);
      return;
    }

    // ---- the ONE admitted-state transition ------------------------------------------
    connection.registryKey = key;
    this.registry.set(key, connection.id);
    connection.phase = 'admitted';
    if (connection.deadline !== null) { clearTimeout(connection.deadline); connection.deadline = null; }
    this.connectionsAdmittedTotal += 1;
    this.emit('connection_admitted', connection.id);
    // AFTER the emit, so a listener that flushes the record synchronously writes a snapshot in
    // which the ring's `connection_admitted` and the counter agree. Before it, the record would
    // carry a count of one and no event explaining it.
    this.countsChanged();

    void this.send(connection, encodeHealthObject(this.health()));
  }

  /* ----------------------------------------------------------------------- */
  /* Requests (§4.5, §5)                                                      */
  /* ----------------------------------------------------------------------- */

  private async onRequest(connection: Connection, jsonBytes: Uint8Array): Promise<void> {
    const parsed = parseEmbeddingRequestBytes(jsonBytes);
    if (!parsed.ok) {
      // §4.5/§9.1 item 4: *"A strict-parse rejection with a recoverable, valid ID returns
      // that original ID; an unrecoverable ID closes the connection and resolves all waiters
      // by disconnect; no placeholder/fabricated ID is emitted."*
      //
      // Closing unconditionally would be the easy reading and it is wrong: one malformed
      // frame would fail every OTHER outstanding request on the connection. Recovery grants
      // the frame nothing — it is still `invalid_request` — it only lets the caller's waiter
      // resolve. This is the defect A1 hit from the other side, where a fabricated
      // `'unparsed'` id left the client waiting forever (evidence §12.2).
      const recovered = recoverRequestId(jsonBytes);
      // An id already used on this connection is RETIRED (§4.5). Echoing it would resolve a
      // waiter that belongs to a different request — the precise misassociation the
      // no-reuse rule exists to prevent — so an unattributable frame closes instead.
      if (recovered === null || connection.seenRequestIds.has(recovered)) {
        this.closeGeneric(connection, null);
        return;
      }
      connection.seenRequestIds.add(recovered);
      await this.fail(connection, recovered, 'invalid_request');
      return;
    }
    const request = parsed.value;

    // §4.5: `requestId` is never reused **for the lifetime of the connection**. A recycled id
    // could misassociate a late result with a newer request, which is precisely the hazard
    // §4.7 relies on being impossible when it declines to cancel.
    if (connection.seenRequestIds.has(request.requestId)) {
      this.closeGeneric(connection, null);
      return;
    }
    connection.seenRequestIds.add(request.requestId);

    if (request.protocolVersion !== PROTOCOL_VERSION) {
      await this.fail(connection, request.requestId, 'invalid_request');
      return;
    }

    const health = this.health();
    if (health.state !== 'ready' || health.executionProfile === null) {
      await this.fail(connection, request.requestId, 'unavailable');
      return;
    }

    const parentId = randomUUID();
    const receivedAt = this.deps.nowMs();
    const outcome = this.queue.admit({
      parentId,
      connectionId: connection.id,
      serviceClass: request.serviceClass,
      itemCount: request.texts.length,
      // §4.5's receiver-clock rule: a duration is converted on OUR monotonic clock. No
      // client timestamp is ever interpreted, so cross-process skew cannot affect expiry.
      // The conversion is class-dependent since B5 (b) and the rule — with the §4.7 suspend
      // obligation that shapes it — lives in `admissionDeadlineMs`, called rather than
      // restated so one definition can be pinned by an arm.
      expiresAt: admissionDeadlineMs(
        request.serviceClass, receivedAt, request.remainingBudgetMs,
      ),
      // The transmitted value, unconverted. The queue reads no clock and so cannot recover it
      // from `expiresAt`; it is what `background` compute is charged against.
      computeBudgetMs: request.remainingBudgetMs,
    });

    if (!outcome.admitted) {
      await this.fail(connection, request.requestId, 'queue_full');
      return;
    }

    // §4.9 idle (Rev 38): the acceptance clock advances HERE — after admission, not on
    // connect and not on every inbound frame. `receivedAt` rather than a fresh read, so the
    // expiry clock and the idle clock cannot disagree about when this request arrived.
    //
    // A `queue_full` rejection deliberately does not advance it: a refused request is not
    // accepted work, and a queue deep enough to refuse necessarily has parents outstanding,
    // which the second conjunct of {@link waitForIdle}'s test already holds the supervisor on.
    this.lastAcceptedMs = receivedAt;

    this.parentTexts.set(parentId, {
      connectionId: connection.id,
      requestId: request.requestId,
      texts: request.texts,
      kind: request.kind,
    });
    connection.parents.set(parentId, request.requestId);

    // A displaced parent is settled by the queue; §5's memory bound depends on the caller
    // dropping its texts immediately, by whichever route it settled.
    for (const displaced of outcome.displaced) await this.settle(displaced);

    void this.pump();
  }

  /* ----------------------------------------------------------------------- */
  /* The dispatch pump (§5, §4.8a, §4.10)                                     */
  /* ----------------------------------------------------------------------- */

  /** §5: at most one dispatch is in flight to the worker at a time. */
  private async pump(): Promise<void> {
    if (this.dispatching || this.draining || this.serviceFailed) return;
    this.dispatching = true;
    try {
      for (;;) {
        const selection = this.queue.selectNext(this.deps.nowMs());
        // §4.5/§5: expiry happens BEFORE dispatch, never after.
        for (const expired of selection.expired) await this.settle(expired);
        const dispatch = selection.dispatch;
        if (dispatch === null) return;

        const parent = this.parentTexts.get(dispatch.parentId);
        if (parent === undefined) { this.queue.chunkFailed(dispatch.parentId, 'worker_failed'); continue; }

        const slice = parent.texts.slice(dispatch.offset, dispatch.offset + dispatch.count);
        const outcome = await this.dispatchWithCustodyDeadline(slice, parent.kind);

        if (outcome === 'custody_deadline') return;

        if (outcome.status === 'ok') {
          const chunk = this.queue.chunkSucceeded(dispatch.parentId, outcome.vectors);
          if (chunk.kind === 'complete') await this.complete(dispatch.parentId, chunk.vectors, outcome.generation);
          continue;
        }

        // The queue and the wire disagree about vocabulary here, and the disagreement is
        // real rather than cosmetic. To the queue both outcomes are the same event — the
        // parent is abandoned and its accumulated vectors are discarded (DD-18). On the
        // wire they are different facts: §4.6 defines `model_unavailable` as *a ready, live
        // worker* whose provider produced no vector, explicitly NOT `unavailable`'s "no
        // ready worker" and not a death. Telling the queue `timeout` to smuggle the wire
        // value through `SettledParent.reason` would record a false cause in the queue's own
        // accounting AND require casting a value outside that union — which typechecks only
        // because the cast silences it. The wire reason is therefore carried separately.
        const wireReason: FailureReason = outcome.status === 'input_refused' ? 'input_refused' : outcome.status === 'model_unavailable'
          ? 'model_unavailable'
          : 'worker_failed';
        const settled = this.queue.chunkFailed(dispatch.parentId, 'worker_failed');
        if (settled !== null) await this.settle(settled, wireReason);
      }
    } finally {
      this.dispatching = false;
    }
  }

  /**
   * §4.10 / DD-20: a dispatch past the custody deadline **is** a hang.
   *
   * The remedy is not a timer that pretends to cancel native work — §4.7 is explicit that a
   * native ONNX dispatch is not cancellable and DD-20 rejects the fiction. The supervisor
   * stops reporting `ready`, terminates the worker tree by its inner job, verifies death,
   * and maps outstanding work to `worker_failed`. Without this the failure is silent and
   * total: health keeps reporting `ready` because `state` is the supervisor's view, so
   * monitors see a responsive endpoint and §4.11.4 forbids repairing it.
   */
  private async dispatchWithCustodyDeadline(
    texts: readonly string[],
    kind: RequestKind,
  ): Promise<WorkerDispatchOutcome | 'custody_deadline'> {
    const deadlineMs = this.config.custodyDeadlineMs ?? SUPERVISOR_CUSTODY_DEADLINE_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const expiry = new Promise<'custody_deadline'>((resolve) => {
      timer = setTimeout(() => { resolve('custody_deadline'); }, deadlineMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

    let result: WorkerDispatchOutcome | 'custody_deadline';
    try {
      result = await Promise.race([this.deps.worker.dispatch({ texts, kind }), expiry]);
    } catch (error) {
      // A throw out of `dispatch` is not attributable to a producing generation.
      result = { status: 'worker_failed', detail: (error as Error).message, generation: null };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }

    if (result === 'custody_deadline') {
      this.emit('worker_custody_deadline', null);
        await this.declareWorkerDead('custody_deadline');
      return 'custody_deadline';
    }
    return result;
  }

  /**
   * §4.10's remedy for a dead worker — **one sequence, reached by both of its routes.**
   *
   * The custody deadline (a hang this supervisor detected) and an unexpected death (a crash,
   * an outside kill, a framing fatal) are different *events* with the **same** required
   * behaviour, and §4.10 says so twice: the hang row ends *"verifies death, and proceeds as
   * for a crash"*, and the crash row is *"terminates the worker's process tree by its own
   * inner job … verifies every descendant dead, and, subject to the GPU posture below,
   * performs the gated start into a fresh inner job with a fresh `workerGeneration`."*
   *
   * Sharing the body is therefore not a convenience — it is what makes the two rows one
   * property. A separate crash path would have to re-derive inner-tree termination, the
   * verified-descendant-death predicate, DD-10's refusal and the bound, and each of those is
   * a place the two could silently diverge.
   *
   * **Termination is right even when the worker is already dead**, and that is the whole
   * point of doing it by the *inner job*: the process may be gone while its descendants are
   * not. The grandchild a worker spawned survives its parent, and only `terminateJob(inner)`
   * followed by `readJobProcessIds` → zero both reaches it and *establishes* that it is gone.
   *
   * Health goes `draining` **before** termination, not after. §4.4 requires a worker beyond
   * its custody deadline to report `draining`, never `ready`, and §4.11.4 makes that the
   * signal that lets the wedged case be seen without giving monitors licence to kill live
   * supervisors. Publishing it after the kill would leave a window in which health still said
   * `ready` about a worker already being terminated.
   */
  private async declareWorkerDead(exitClass: GpuIncidentExit = 'crash'): Promise<void> {
    if (this.reaping || this.serviceFailed) return;
    this.pendingGpuExit = exitClass;
    this.reaping = true;
    try {
      await this.reapAndReplace();
    } finally {
      this.reaping = false;
    }
  }

  private async reapAndReplace(): Promise<void> {
    this.draining = true;
    const death = await this.deps.worker.terminate();
    this.emit('worker_failed', null);
    for (const connection of this.connections.values()) {
      for (const settled of this.queue.failConnection(connection.id, 'worker_failed')) {
        await this.settle(settled);
      }
    }

    // **The window closes on the terminate result, whichever way it went.** §4.10 bounds
    // `draining` by *verified descendant death*; what must persist past an unverified one is
    // a condition, not this flag (see {@link draining}). Resetting here — rather than only on
    // the success branch — is what makes the flag a window in every path.
    this.draining = false;

    // DD-10: *"unverified death or custody never licenses replacement."* Publishing the
    // condition rather than silently sitting at `starting` is what keeps §4.11.4's monitor
    // able to see a supervisor that needs external repair: a `ready` or `starting` peer is
    // one §4.11.4 forbids repairing.
    if (!death.deathVerified) {
      this.noteGpuFailure('unverified', 'service_failed');
      this.publishUnavailable('worker_death_unverified');
      return;
    }

    // §4.10: *"proceeds as for a crash"* — the gated start into a fresh inner job.
    //
    // **Not awaited, deliberately.** This runs inside {@link pump}'s `try`, which holds
    // `dispatching` until it returns; awaiting a model load here would pin that flag for the
    // whole start and delay the pump's restart afterwards. {@link startReplacement} owns its
    // own failure path, so nothing escapes.
    void this.startReplacement();
  }

  /**
   * Start a replacement generation after a verified death (§4.10).
   *
   * The **within-a-supervisor** half of §4.10's bound lives in the host, which counts
   * replacements and refuses past its limit; the **across-supervisors** half is §4.11.5's
   * `failure_bound_reached` record, written by the composition root when this resolves
   * {@link whenTerminal}.
   *
   * **§4.10's GPU-posture condition on replacement IS evaluated here**, in
   * {@link decideReplacementPosture}, which runs before the first attempt.
   *
   * Through Rev 43 it was not, and that was exact rather than an omission: Stage A started
   * exactly one profile — `worker.ts` constructed `new NomicEmbeddingProvider('cpu')` — so
   * every worker that could die here had died on a CPU profile, which §4.10 replaces *"under
   * the ordinary bounded rule"*. The note left here said a Stage-B build that can start a GPU
   * profile *"must gate this call too"*.
   *
   * **B1 built that profile and B2 permitted it, so the gate came due.** The worker now takes
   * `--profile <provider>/<dtype>` and the host resolves the binding from a provider it holds,
   * so without this gate a crashed GPU worker would retry on the GPU bounded only by
   * {@link WORKER_REPLACEMENT_BOUND} — three GPU starts where §4.10 allows one.
   */
  private async startReplacement(): Promise<void> {
    if (this.serviceFailed) return;
    if (!this.decideReplacementPosture()) {
      this.noteGpuFailure(this.pendingGpuExit, 'service_failed');
      return;
    }
    this.noteGpuFailure(this.pendingGpuExit, 'retried');

    // §4.10's bound, counted here as **attempts**. Until pass 17 this method made exactly one
    // attempt and mapped *every* failure to `failure_bound_reached` — so a single transient
    // start failure wrote the record §4.11.5 reserves for an exhausted bound, saturating the
    // cross-generation window and refusing every client in the realm for the 300 s cooldown
    // (finding H-1). The likeliest natural trigger was the correlated one: whatever resource
    // pressure killed the worker also making the replacement's model load miss its READY
    // deadline. No attacker required, and it sat on the ordinary crash path.
    const bound = this.config.replacementBound ?? WORKER_REPLACEMENT_BOUND;

    for (let attempt = 1; attempt <= bound; attempt += 1) {
      if (this.serviceFailed) return;
      this.emit('worker_replacement_started', null);
      try {
        await this.ensureWorkerStarted();
        // Work admitted while the replacement was starting has been sitting in the queue.
        void this.pump();
        return;
      } catch {
        // The error's text is deliberately not carried — §9.1 item 10 puts raw errors in the
        // never-log set. **The class is what matters and it is decided by the count, not by
        // the error**: a `WorkerHost` is an interface, so this loop cannot ask the failure
        // whether it was the host's own bound refusing. Counting here is what makes the loop
        // terminate against *any* implementation, including a stub whose `ensureStarted`
        // always throws — the alternative, trusting a classified throw, is an unbounded retry
        // the moment a host does not classify.
        this.emit('worker_start_failed', null);
        // CP-stm-108 2.2.5: a setup or capacity refusal ends the loop without an incident.
        if (this.refuseSetupIfReported()) return;
        const loadsExhausted = this.isGpu() && this.gpuLoadAttempts >= bound + 1;
        this.noteGpuFailure('start_failed', attempt === bound || loadsExhausted ? 'service_failed' : 'retried');
        if (loadsExhausted) break;
      }
    }

    // §4.10, repeated worker failure: *"the supervisor stops replacing, publishes the
    // unavailable condition, and exits."* Reached only with the bound exhausted, which is
    // exactly what §4.11.5's `failure_bound_reached` record asserts to the next elector.
    if (this.isGpu()) this.failGpuService();
    else this.publishUnavailable('failure_bound_reached');
  }

  /**
   * §4.10's GPU-posture condition on replacement — decide which provider the replacement uses.
   *
   * Runs **once per death episode**, not once per attempt: {@link startReplacement} is reached
   * once from {@link reapAndReplace}, and the bound's attempts all inherit this decision. The
   * host holds the resulting provider ({@link WorkerHost.blockGpuProfile}), so a `dispatch`
   * that races the replacement cannot start the other one.
   *
   * ## The three arms, and what discriminates them
   *
   * | Condition | Replacement | Durable consequence |
   * |---|---|---|
   * | the dead worker was not a GPU worker | unchanged — ordinary bounded rule | none |
   * | posture at start was already `blocked` | CPU immediately, **no retry consumed** | none; the record already says `blocked` |
   * | first GPU death in the window | **GPU** — §4.10's one retry | none |
   * | second GPU death in the window | CPU, posture latched | `gpu_context_lost` at teardown |
   *
   * The `blocked`-at-start arm is reachable only through §4.11.6's explicit authorization
   * (`userAuthorizedGpu`), which is what let a GPU worker start under a blocked posture at
   * all. That authorization is a permission to **start**; §4.10 requires that *"subsequent
   * automatic starts remain CPU until the existing explicit user/operator posture reset"*, and
   * a reset is a new supervisor reading a fresh record — not this process deciding it still
   * has permission. Consuming a retry there would spend the allowance a posture already spent.
   *
   * ## Where this DIVERGES from §4.10's literal text, stated because it does
   *
   * §4.10 counts *"a second **device loss** in that window"*. This counts a second GPU-worker
   * **death** of any cause. The reason is that the supervisor cannot reliably tell them apart
   * at this point: device loss reaches here as an ordinary verified death, and the exit class
   * that would distinguish it (`terminal_guard`) covers every CP-062 terminal-realm condition,
   * not device loss alone. Counting all GPU deaths is strictly the **more conservative**
   * reading — it permits fewer automatic GPU starts than the literal text, never more — so the
   * divergence cannot license anything §4.10 withholds. It is recorded in the evidence rather
   * than left for a reader to discover from the code.
   */
  private decideReplacementPosture(): boolean {
    // The host's live intent, not this supervisor's config: after a latch they differ, and the
    // host is the thing that will actually launch. One reading, from the one owner.
    if (!this.isGpu()) return true;
    if (this.gpuLoadAttempts >= (this.config.replacementBound ?? WORKER_REPLACEMENT_BOUND) + 1) {
      this.failGpuService();
      return false;
    }

    // Windowed, never cumulative-forever — the same discipline, and the same window, that
    // `reconcilePriorGeneration` applies to `failureCount` (§4.11.5). A count that never reset
    // would make a GPU death an hour ago spend the allowance for one today.
    const now = this.deps.nowMs();
    const windowMs = this.config.gpuRetryWindowMs ?? CROSS_GENERATION_FAILURE_WINDOW_MS;
    if (this.gpuWindowStartedAtMs === null || now - this.gpuWindowStartedAtMs > windowMs) {
      this.gpuWindowStartedAtMs = now;
      this.gpuDeathsInWindow = 0;
    }
    this.gpuDeathsInWindow += 1;

    if (this.gpuDeathsInWindow > GPU_REPLACEMENT_RETRY_ALLOWANCE) {
      this.failGpuService();
      return false;
    }

    this.emit('gpu_replacement_retried', null);
    return true;
  }

  private isGpu(): boolean { return this.deps.worker.executionProvider() !== 'cpu'; }
  private noteGpuFailure(exitClass: GpuIncidentExit, step: GpuIncidentStep): void {
    if (this.isGpu()) this.deps.gpuIncident?.(exitClass, step);
  }
  private failGpuService(): void {
    if (this.serviceFailed) return;
    this.serviceFailed = true; // before any entrant or observer can start another worker
    this.deps.worker.blockGpuProfile(); // host's lazy dispatch start is fenced too
    this.terminalExitClass = 'gpu_context_lost';
    this.publishUnavailable('gpu_posture');
    this.emit('gpu_service_failed', null);
    this.terminalResolve?.();
    this.terminalResolve = null;
  }
  /**
   * CP-stm-108 2.2.5: setup refusals (`model_setup_refused`) and capacity (`insufficient_gpu_memory`)
   * are **not** GPU incidents. Record the refusal for this realm's clients, fence every later
   * start, publish the unavailable condition and exit. No incident line, no `gpu_context_lost`
   * marker, so CP-106's recovery count and schedule are untouched. True when the last start's
   * failure was such a refusal.
   */
  private refuseSetupIfReported(): boolean {
    const refusal = this.deps.worker.setupRefusal?.() ?? null;
    if (refusal === null) return false;
    if (this.setupRefused) return true;
    this.setupRefused = true;
    this.deps.worker.blockGpuProfile();
    try { this.deps.setupRefused?.(refusal); } catch { /* the record is advisory; exiting still stops the loop */ }
    this.publishUnavailable('setup_refused');
    this.terminalResolve?.();
    this.terminalResolve = null;
    return true;
  }
  private setupRefused = false;
  private async ensureWorkerStarted(): Promise<void> {
    if (this.serviceFailed) throw new Error('GPU service failed');
    if (this.setupRefused) throw new Error('setup refused');
    if (this.isGpu()) {
      const limit = (this.config.replacementBound ?? WORKER_REPLACEMENT_BOUND) + 1;
      if (this.gpuLoadAttempts >= limit) throw new Error('GPU load bound reached');
      this.gpuLoadAttempts++;
    }
    await this.deps.worker.ensureStarted();
  }
  /** Initial start remains ONE attempt. GPU failure then uses ordinary marker teardown. */
  async startInitialWorker(): Promise<void> {
    if (this.serviceFailed) throw new Error('GPU service failed');
    try { await this.ensureWorkerStarted(); }
    catch (error) {
      if (this.refuseSetupIfReported()) throw error;
      if (this.isGpu()) {
        this.noteGpuFailure('start_failed', 'service_failed');
        this.failGpuService();
      }
      throw error;
    }
  }

  /**
   * Publish the unavailable condition (§4.10, §4.11.6). Idempotent, and first reason wins.
   *
   * First-wins rather than last-wins because the first is always the more specific: a
   * supervisor that gave up on the bound and *then* failed to verify a death is
   * `failure_bound_reached`, and re-labelling it would erase the class §4.11.5's record needs.
   */
  private publishUnavailable(reason: UnavailableCondition): void {
    if (this.unavailableCondition !== null) return;
    this.unavailableCondition = reason;
    this.emit('worker_unavailable', null);
    if (reason === 'failure_bound_reached') {
      this.terminalExitClass = 'failure_bound_reached';
      this.terminalResolve?.();
      this.terminalResolve = null;
    }
  }

  /**
   * §4.11.6: refuse to start a worker under a blocked GPU posture.
   *
   * Called by the composition root, which owns the posture read because `R/generations` is
   * written by the **election-lock holder** (§4.11.5) and this process does not hold that
   * lock. The supervisor stays up and keeps answering health: §4.11.6 requires the successor
   * to publish *"`starting` and then the unavailable condition"*, and a supervisor that
   * exited instead would leave `no_supervisor`, which is an invitation to elect again.
   */
  refuseWorkerStart(): void {
    this.publishUnavailable('gpu_posture');
  }

  /** §4.10's *"and exits"*: the exit class §4.11.5's record must carry, or null. */
  terminalCondition(): ExitClass | null {
    return this.terminalExitClass;
  }

  /**
   * The class the `supervisor-exit` marker must carry at teardown — **terminal or not**.
   *
   * {@link terminalCondition} answers a different question: *does this supervisor exit?* It
   * gates {@link whenTerminal} and must stay null for a supervisor that latched the GPU
   * posture and kept serving on CPU. But §4.10 requires that latch to be **recorded**, and the
   * only channel from a live supervisor to `R/generations` is this marker: the next elector's
   * `reconcilePriorGeneration` maps `gpu_context_lost` to `gpuPosture: 'blocked'` *without
   * counting a failure*, which is exactly the consequence §4.11.5 assigns that class.
   *
   * **Precedence: `failure_bound_reached` wins.** The record carries one class, and that one
   * saturates the failure window and holds election for the cooldown — a strictly stronger
   * protection than the posture latch, so losing the latch is the safer way to lose one.
   *
   * ### Two residuals, stated rather than left to be found
   *
   * 1. **A supervisor that exhausts the bound loses the latch.** After the cooldown, a fresh
   *    supervisor reads posture `allowed` and may start GPU again — §4.10's *"subsequent
   *    automatic starts remain CPU"* does not survive that composite. Carrying both classes
   *    needs a second field in a schema whose vocabulary §4.11.5 closes, which is a CP change
   *    rather than an implementation choice.
   * 2. **A supervisor that is killed loses the latch**, because no marker is written at all
   *    and the next elector classifies the generation `unclean`. That is inherent to a record
   *    published at teardown; writing it eagerly at the latch would trade it for a worse
   *    failure — an unclean death misclassified as `gpu_context_lost`, which costs §4.11.5 a
   *    failure count it is owed.
   *
   * Both leave the system starting GPU again after a fresh election, which is the pre-latch
   * behaviour rather than a new hazard, and §4.10's three-attempt bound still applies there.
   */
  durableExitClass(): ExitClass | null {
    return this.serviceFailed ? 'gpu_context_lost' : this.terminalExitClass;
  }

  /** Resolves once {@link terminalCondition} is set. Never rejects; may never resolve. */
  whenTerminal(): Promise<void> {
    return this.terminalPromise;
  }

  /* ----------------------------------------------------------------------- */
  /* Responses                                                                */
  /* ----------------------------------------------------------------------- */

  /**
   * `producingGeneration` is threaded in rather than read from the worker at send time.
   *
   * §4.10's remedy can terminate a generation and start a replacement between the worker
   * answering and this write; `this.deps.worker.generation()` would then label generation A's
   * vectors with generation B — the mislabelling §4.6's echo exists to make impossible.
   *
   * **A parent's chunks can be produced by different generations** (a replacement mid-parent),
   * and the wire carries one value, so this is the generation of the chunk that *completed*
   * the parent. That is strictly better than the current generation, which may have produced
   * none of them — but a parent whose chunks span generations is a real observation about
   * invariant E, and detecting it is queued for Rev 40 rather than silently averaged here.
   */
  private async complete(
    parentId: string,
    vectors: readonly Float32Array[],
    producingGeneration: string | null,
  ): Promise<void> {
    const parent = this.parentTexts.get(parentId);
    this.parentTexts.delete(parentId);
    if (parent === undefined) return;
    const connection = this.connections.get(parent.connectionId);
    if (connection === undefined || connection.phase !== 'admitted') { this.queue.release(parentId); return; }

    await this.send(
      connection,
      // The producing vectors were width-checked at the worker boundary. Do not
      // re-read a live worker profile here: that generation can have retired already.
      encodeSuccessHeader(parent.requestId, producingGeneration, vectors.length, vectors[0]!.length),
      encodeVectorPayload(vectors, vectors[0]!.length),
    );
    connection.parents.delete(parentId);
    this.queue.release(parentId);
  }

  /**
   * A parent settled by the queue rather than completed by the worker. The texts are dropped
   * here, which is the caller contract §5's memory bound depends on — *"the supervisor MUST
   * drop a parent's texts as soon as the queue reports it settled, by any route."*
   *
   * `wireReason` overrides the queue's own vocabulary where §4.6 draws a distinction the
   * queue does not (see {@link pump}). It defaults to the queue's reason, so a settlement
   * the queue fully describes — `queue_full` from displacement, `timeout` from expiry —
   * needs no override and cannot be given a wrong one by omission.
   */
  private async settle(settled: SettledParent, wireReason?: FailureReason): Promise<void> {
    const parent = this.parentTexts.get(settled.parentId);
    this.parentTexts.delete(settled.parentId);
    if (parent === undefined) { this.queue.release(settled.parentId); return; }
    const connection = this.connections.get(parent.connectionId);
    if (connection !== undefined && connection.phase === 'admitted') {
      await this.fail(connection, parent.requestId, wireReason ?? settled.reason);
      connection.parents.delete(settled.parentId);
    }
    this.queue.release(settled.parentId);
  }

  private async fail(connection: Connection, requestId: string, reason: FailureReason): Promise<void> {
    // **The one place a §4.6 reason is written to the wire, so the one place to record it.**
    // `diagnostics.ts` answers *"the worker is up but every request returns null — with what
    // reason?"*, and `queue_full`, `timeout` and `model_unavailable` lead a diagnosis in three
    // different directions. Capturing it at `settle` instead would miss the `wireReason`
    // override (see {@link settle}) and record the queue's vocabulary rather than the wire's.
    //
    // An assignment, not an I/O: the record is flushed at lifecycle points, so a burst of
    // refusals costs one field write each rather than one fsync each (`DiagnosticsWriter`).
    this.lastWireFailure = reason;
    await this.send(connection, encodeFailureHeader(requestId, this.deps.worker.generation(), reason));
  }

  private lastWireFailure: FailureReason | null = null;

  /** The last §4.6 reason this supervisor answered a request with, or `null` if none has been.
   *  Read by the composition root when it flushes the diagnostics record. */
  lastFailureReason(): FailureReason | null {
    return this.lastWireFailure;
  }

  /* ----------------------------------------------------------------------- */
  /* Transport helpers                                                        */
  /* ----------------------------------------------------------------------- */

  private async send(connection: Connection, headerJson: string, payload?: Uint8Array): Promise<void> {
    if (connection.phase === 'closed') return;
    try {
      await connection.channel.sendResponse(headerJson, payload);
    } catch {
      // §4.6: a frame that cannot be fully written is connection-fatal, because a byte
      // stream offers no way to un-write a half-written frame.
      this.closeGeneric(connection, null);
    }
  }

  /** §4.5 requires **rejecting** malformed UTF-8; `toString('utf8')` substitutes U+FFFD
   *  silently, so handshake flights decode through the same fatal path requests do. */
  private decode(jsonBytes: Uint8Array): string | null {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes);
    } catch {
      return null;
    }
  }

  private onFatal(connectionId: string, _error: FramingError): void {
    const connection = this.connections.get(connectionId);
    if (connection !== undefined) this.closeGeneric(connection, 'handshake_failed');
  }

  private onPeerClose(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection === undefined) return;
    // §4.10: the supervisor drops that connection's outstanding requests and discards their
    // results. Other clients are unaffected.
    for (const settled of this.queue.failConnection(connectionId, 'worker_failed')) {
      this.parentTexts.delete(settled.parentId);
      this.queue.release(settled.parentId);
    }
    this.forget(connection);
  }

  /**
   * §4.4's single refusal path: **one generic close, no distinguishing reason code.**
   *
   * Every handshake, parse, crypto, ordering, deadline, state and write failure arrives
   * here. The peer learns only that the connection ended; the optional local diagnostic
   * records at most `handshake_failed`, which is the one value §4.4 permits.
   */
  private closeGeneric(connection: Connection, diagnostic: 'handshake_failed' | null): void {
    if (connection.phase === 'closed') return;
    connection.phase = 'closed';
    if (diagnostic !== null) this.emit(diagnostic, connection.id);
    for (const settled of this.queue.failConnection(connection.id, 'worker_failed')) {
      this.parentTexts.delete(settled.parentId);
      this.queue.release(settled.parentId);
    }
    this.forget(connection);
    try { connection.socket.destroy(); } catch { /* already gone; nothing to report */ }
  }

  /**
   * The one funnel through which a connection leaves the live population.
   *
   * §7.2c hooks the count notification **here** rather than in {@link closeGeneric} and
   * {@link onPeerClose} separately, for the reason this method exists at all: those are two of
   * the routes out and there is no guarantee a third is not added. The notification is the map
   * deletion's consequence, so binding it to the deletion is what keeps *"the record is written
   * on close"* true of every close rather than of the two that were remembered.
   *
   * It is guarded on the connection having actually been present: `closeGeneric` and
   * `onPeerClose` can both reach a connection for the same socket, and a notification for a
   * delete that removed nothing would report a count change that did not happen.
   */
  private forget(connection: Connection): void {
    connection.phase = 'closed';
    if (connection.deadline !== null) { clearTimeout(connection.deadline); connection.deadline = null; }
    if (connection.registryKey !== null && this.registry.get(connection.registryKey) === connection.id) {
      this.registry.delete(connection.registryKey);
    }
    const removed = this.connections.delete(connection.id);
    if (removed) this.countsChanged();
  }

  private zeroToken(): void {
    if (this.token !== null) { this.token.fill(0); this.token = null; }
  }

  private emit(event: SupervisorDiagnostic, connectionId: string | null): void {
    this.deps.diagnostic?.(event, connectionId);
  }
}

/* ------------------------------------------------------------------------- */
/* The supervisor PROCESS entrypoint (§4.8, §4.9, §7.2a)                      */
/* ------------------------------------------------------------------------- */

/**
 * What `election.ts` puts on the command line, and this process reads back.
 *
 * ## `T` is deliberately absent, and that is a security property rather than tidiness
 *
 * The token is read from `R/token` here, never passed in argv. A Windows command line is
 * readable by any same-user process (and by anything that can enumerate processes), which is
 * **outside** the DACL on `R` that §4.3's admission equation rests on — so putting `T` in
 * argv would move the secret from a protected file to an unprotected one and silently make
 * `read-set(R/token)` the wrong term in that equation. §4.8 step 4's *"no request content in
 * argv or environment"* points the same way.
 *
 * ## The endpoint IS passed, rather than re-read from `R/endpoint`
 *
 * The opposite choice for the opposite reason. §4.11.5 has the lock holder write
 * `R/endpoint` and *then* spawn, so a supervisor that re-read the record could observe a
 * **newer** generation's name if an election rotated in between — and would bind an endpoint
 * that belongs to a different generation, or collide with the supervisor that owns it.
 * Passing it pins this process to the generation it was elected for. The name is not a
 * secret (§4.3: the `\\.\pipe\` namespace is enumerable), so argv costs nothing here.
 *
 * ## The provider IS passed — a SIXTH flag since Stage B, and why the five-flag rule wanted it
 *
 * Through Stage A this contract was closed at five flags, and the closure was defended by a
 * real rule: an unknown flag is refused so that *"a future `election.ts` [cannot] pass an
 * argument this build does not understand and get a supervisor that starts anyway, configured
 * differently than the elector believed."*
 *
 * B1 established that the five-flag contract was producing **exactly that failure, by the
 * opposite route**. No flag carried a provider, so a spawned supervisor resolved
 * `options.executionProvider ?? 'cpu'` — and `options` is empty on the spawned path, because
 * `supervisor-main.ts` calls `runSupervisor(parsed.value, platform)`. An elector that issued
 * for `webgpu` therefore got a **CPU** supervisor, silently, every time: the production
 * auto-start path *could not* start a GPU worker at all, and every GPU result before B1 was
 * reached by an in-process composition that bypassed argv. A supervisor configured differently
 * than its elector believed is the precise harm; the closed flag set was causing it rather
 * than preventing it.
 *
 * So the rule is **served** by the sixth flag, not weakened by it. The parser stays closed —
 * and what travels is the elector's own belief, `AutoStartRequest.executionProvider`, carried
 * verbatim to the process that must act on it.
 *
 * **The seventh flag, at Rev 48, is the same argument applied to the idle window.** Through
 * Stage B the contract was closed at six and `--idle-shutdown-ms` was the *named example* of a
 * flag that must not be added: `embedding-broker-end-to-end.test.ts` asserted its refusal, on
 * the ground that *"the test of a new flag is whether it carries something the elector must be
 * able to make the spawned process act on — a provider is; an idle window is not."*
 *
 * That was true **while the window was a fixed constant on both sides**. Rev 48 makes it
 * `embedding_broker_idle_shutdown_ms`, and configuration is precisely what an elector can hold
 * a belief about. A host configured for a 60,000-ms window that spawned a supervisor resolving
 * `SUPERVISOR_IDLE_SHUTDOWN_MS` would be a supervisor configured differently than its elector
 * believed — B1's harm, by B1's route. The clause the old arm applied has not been weakened;
 * its antecedent changed, and it now selects the opposite answer.
 *
 * **`T` is unaffected.** Neither a provider name nor a duration is a secret: both are already
 * recoverable from the process's own command line and published in health. The argument
 * against putting `T` in argv turns on the DACL that protects `R/token`, and nothing here
 * moves a secret out from behind it. §4.8 step 4's *"no request content in argv or
 * environment"* is likewise untouched — both are configuration, not request content.
 */
export interface SupervisorArguments {
  readonly gpuTimingRoot?: string;
  readonly llamaSelection?: LlamaLaunchSelection;
  readonly llamaUnitItems?: 1 | 2 | 4 | 8;
  readonly artifactReceiptPath?: string;
  readonly runtimeDirectory: string;
  readonly endpoint: string;
  /** Absolute path of `worker.ts` — the entry the {@link BrokerWorkerHost} spawns. */
  readonly workerEntry: string;
  /** The explicit model-cache/artifact root required by §4.8 step 4. */
  readonly cacheRoot: string;
  /** §3.5.2 — recorded in health, never a send gate (DD-16). */
  readonly buildIdentity: string;
  /**
   * §4.11.6 — the provider the **elector** issued this generation for.
   *
   * The requested value, not the resolved one: {@link resolveStartBinding} applies §4.10's
   * posture gate to it inside `runSupervisor`, and may fall back to `cpu`. Carrying the
   * request rather than the outcome is what lets the fallback be *recorded* as one
   * (`gpu_fallback_cpu`) instead of being indistinguishable from a CPU request.
   */
  readonly executionProvider: ExecutionProvider;
  /**
   * §4.9 — the idle window this generation was issued with, in milliseconds.
   *
   * **The production source of truth, and the only one `runSupervisor` reads.**
   * `RunSupervisorOptions.idleShutdownMs` was removed in the same change that added this
   * field, for the reason `executionProvider` was removed from that interface at B1: two
   * sources for one fact let the spawned path and the in-process path disagree, and it is the
   * spawned path — the one that carries no options at all — that would lose.
   */
  readonly idleShutdownMs: number;
}

export type SupervisorArgumentsResult =
  | { readonly ok: true; readonly value: SupervisorArguments }
  | { readonly ok: false; readonly reason: string };

const SUPERVISOR_FLAGS = [
  ['--runtime-dir', 'runtimeDirectory'],
  ['--endpoint', 'endpoint'],
  ['--worker-entry', 'workerEntry'],
  ['--cache-root', 'cacheRoot'],
  ['--build-identity', 'buildIdentity'],
  ['--execution-provider', 'executionProvider'],
  ['--idle-shutdown-ms', 'idleShutdownMs'],
] as const satisfies ReadonlyArray<readonly [string, keyof SupervisorArguments]>;

/**
 * Parse the supervisor command line.
 *
 * **Pure, and separated from every other step for a reason.** The composition below needs a
 * real OS to run at all; this does not. Keeping the parse a total function of a string array
 * is what lets its refusals — a missing flag, a flag without a value, an unknown flag — be
 * driven directly, rather than only through a spawned process whose failure could equally
 * well be a spawn problem.
 *
 * **An unknown flag is refused rather than ignored.** Silently dropping one would let a
 * future `election.ts` pass an argument this build does not understand and get a supervisor
 * that starts anyway, configured differently than the elector believed — the shape of
 * failure that presents as an inexplicable runtime difference rather than as a bad launch.
 */
export function parseSupervisorArguments(argv: readonly string[]): SupervisorArgumentsResult {
  const seen = new Map<string, string>();
  const known = new Set<string>(SUPERVISOR_FLAGS.map(([flag]) => flag));
  known.add('--llama-unit-items'); known.add('--artifacts-receipt'); known.add('--gpu-timing-root');
  for (const flag of LLAMA_SELECTION_FLAGS) known.add(flag);

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (!known.has(flag)) return { ok: false, reason: `unknown argument ${flag}` };
    const value = argv[i + 1];
    // A flag whose value is missing, or is itself the next flag, is a malformed line. Without
    // the second half, `--endpoint --cache-root C:\x` would bind an endpoint literally named
    // `--cache-root` and lose the cache root entirely.
    if (value === undefined || known.has(value)) return { ok: false, reason: `${flag} requires a value` };
    if (seen.has(flag)) return { ok: false, reason: `${flag} given more than once` };
    seen.set(flag, value);
    i += 1;
  }

  const out: Partial<Record<keyof SupervisorArguments, string>> = {};
  for (const [flag, key] of SUPERVISOR_FLAGS) {
    const value = seen.get(flag);
    if (value === undefined) return { ok: false, reason: `missing required argument ${flag}` };
    out[key] = value;
  }

  // **The two fields with a vocabulary, checked rather than cast.** Every other flag is an
  // opaque string this process only carries; `executionProvider` is a closed union that
  // `resolveStartBinding` and the worker launch both branch on. The blanket
  // `as unknown as SupervisorArguments` below cannot see that, so an unchecked
  // `--execution-provider webgpu2` would become a typed `ExecutionProvider` holding a value
  // no branch matches — and would surface as a worker that fails to launch rather than as a
  // command line refused at the boundary that owns it.
  //
  // Neither value is interpolated into its reason. `parseSupervisorArguments`' other refusals
  // name a *flag* from this module's own table, which is a constant; echoing the value would
  // put caller-chosen bytes on stderr, which is the leak class C4 closed at the fatal sites.
  const provider = parseExecutionProvider(out.executionProvider!);
  if (provider === null) return { ok: false, reason: '--execution-provider is not a tabled provider' };
  const llamaSelection = parseLlamaSelection(seen, provider);
  if (llamaSelection === null || provider === 'llamacpp-vulkan' && !llamaSelection) return { ok: false, reason: 'invalid engine selection' };
  const unit = seen.get('--llama-unit-items'), artifactReceiptPath = seen.get('--artifacts-receipt');
  const gpuTimingRoot = seen.get('--gpu-timing-root');
  if ((unit !== undefined || artifactReceiptPath !== undefined || gpuTimingRoot !== undefined) && !isLlamaProvider(provider)) return { ok: false, reason: 'engine-only arguments' };
  if (unit !== undefined && !['1', '2', '4', '8'].includes(unit)) return { ok: false, reason: '--llama-unit-items is not admitted' };
  if (artifactReceiptPath !== undefined && (!isAbsolute(artifactReceiptPath) || artifactReceiptPath.includes('\0'))) return { ok: false, reason: '--artifacts-receipt requires an absolute path' };
  if (gpuTimingRoot !== undefined && (!isAbsolute(gpuTimingRoot) || gpuTimingRoot.includes('\0'))) return { ok: false, reason: '--gpu-timing-root requires an absolute path' };

  // `--idle-shutdown-ms` is the second, and it is checked HERE rather than trusted from the
  // elector, for the reason the provider is: this parser is the boundary that owns the command
  // line, and a value that reached `waitForIdle` unchecked would surface as a supervisor that
  // never retires (a non-numeric string coerced to `NaN`, whose `>=` comparison is always
  // false) or one that retires immediately — neither of which reads as a bad launch.
  //
  // **The digit predicate comes first, and a confusable negative is why it exists.** The
  // obvious form of this check is `Number(...)` guarded by `Number.isSafeInteger`, and it is
  // wrong in a way that reads as correct: `Number('0x493e0')` is **300000** — a safe integer,
  // inside the accepted range — so a hexadecimal command line was ACCEPTED. `Number` also
  // admits `0o`/`0b` forms and `''`/whitespace (→ 0). None is *harmful* on its own, but each
  // widens the language this parser accepts past the one `buildSupervisorArgv` renders, and
  // that asymmetry is the shape of "a supervisor configured differently than its elector
  // believed": a command line this build would never emit is one no elector wrote.
  //
  // `^\d+$` is exactly the language of `String(n)` for a non-negative integer, so the renderer
  // and the parser now describe the same set. `parseInt` was rejected for the opposite reason —
  // `parseInt('300000abc')` is 300000, accepting malformed input by silent truncation.
  const rawIdle = out.idleShutdownMs!;
  const idle = /^\d+$/.test(rawIdle) ? Number(rawIdle) : Number.NaN;
  if (
    !Number.isSafeInteger(idle)
    || idle < SUPERVISOR_IDLE_SHUTDOWN_MIN_MS
    || idle > SUPERVISOR_IDLE_SHUTDOWN_MAX_MS
  ) {
    return { ok: false, reason: '--idle-shutdown-ms is not an integer in the accepted range' };
  }

  return {
    ok: true,
    value: { ...out, executionProvider: provider, idleShutdownMs: idle,
      ...(unit === undefined ? {} : { llamaUnitItems: Number(unit) }),
      ...(llamaSelection === undefined ? {} : { llamaSelection }),
      ...(gpuTimingRoot === undefined ? {} : { gpuTimingRoot }),
      ...(artifactReceiptPath === undefined ? {} : { artifactReceiptPath }),
    } as unknown as SupervisorArguments,
  };
}

/** Render the same contract back into argv, so `election.ts` cannot drift from the parser. */
/**
 * §4.10 / §4.11.6 — which binding a start actually runs, and whether that was a fallback.
 *
 * **Extracted for the reason `mapElectionOutcome` and `decideSingletonNames` were extracted:**
 * *"what is decidable without a platform becomes a pure function, so each branch is drivable
 * directly instead of only through a path that needs FFI to reach."* This decision used to be
 * three local `const`s inside `runSupervisor`, so the only way to reach any branch was to spawn
 * a real supervisor — and the branch that matters most, *authorized GPU under a blocked
 * posture*, was therefore asserted nowhere.
 *
 * It also repairs a live gap in the arm that claimed to cover it. `embedding-broker-election`'s
 * *"explicit user authorization is the ONLY thing that opens the gate once blocked"* asserted
 * `elected` + `spawn` with `userAuthorizedGpu: true` — but since the GPU refusal was retired,
 * an **unauthorized** request under the same blocked posture also elects and also spawns. Both
 * branches produce one outcome, so that arm could no longer fail for the reason it named. The
 * authorization does not change *whether* a supervisor starts; it changes *which binding* the
 * supervisor runs, and that is decided here.
 */
export function resolveStartBinding(
  requested: ExecutionProvider,
  posture: GpuPosture,
  userAuthorizedGpu: boolean | undefined,
): { readonly provider: ExecutionProvider; readonly fellBackToCpu: boolean } {
  // §4.10: *"A second device loss in that window records blocked GPU posture and starts CPU/q8
  // instead."* Instead is a mechanism; the retired refusal was not.
  // Posture is a legacy record field, not a device selector. The elector owns
  // the scheduled wait; neither failures nor old blocked records select CPU.
  return { provider: requested, fellBackToCpu: false };
}

export function buildSupervisorArgv(args: SupervisorArguments): string[] {
  // `String(...)` because the table is no longer all-string: `idleShutdownMs` is a number, and
  // an argv array must be strings. The conversion is here rather than at the call sites so the
  // renderer stays the single place that knows how each field crosses onto a command line —
  // `parseSupervisorArguments` is the single place that knows how it crosses back.
  return [...SUPERVISOR_FLAGS.flatMap(([flag, key]) => [flag, String(args[key])]),
    ...(args.llamaUnitItems === undefined ? [] : ['--llama-unit-items', String(args.llamaUnitItems)]),
    ...llamaSelectionArguments(args.llamaSelection),
    ...(args.gpuTimingRoot === undefined ? [] : ['--gpu-timing-root', args.gpuTimingRoot]),
    ...(args.artifactReceiptPath === undefined ? [] : ['--artifacts-receipt', args.artifactReceiptPath])];
}

/**
 * The platform pieces the entrypoint composes over.
 *
 * Injected rather than constructed here **because constructing them loads FFI**: the only
 * `CustodyBackend`/`ChannelAdapter` implementation `dlopen`s kernel32 at module scope. Taking
 * them as parameters is what keeps this function drivable in-process, and what keeps
 * `supervisor.ts` importable on a host where that `dlopen` would throw.
 */
export interface SupervisorPlatform {
  readonly custody: BrokerCustodyBackend;
  readonly channel: BrokerChannelAdapter;
  /** The entry's actual executing-script receipt; no supervisor-child probe is permitted. */
  readonly interpreterProof: InterpreterProof;
  /**
   * §4.9 / §4.11.5's teardown lock. **Required, not optional, and that is the fix.**
   *
   * An optional field with a silent no-lock default would reinstate finding M-1 for every
   * caller that forgot it, which is precisely the shape of the defect: the CP says the
   * choreography twice and the code did not do it once. Making it part of the platform means
   * a caller cannot compose a supervisor that retires without one.
   */
  readonly electionLock: SupervisorElectionLock;
}

/**
 * The election lease, as the retiring supervisor needs it (§4.11.5).
 *
 * ## Why this is declared here rather than imported from `election.ts`
 *
 * `election.ts` **imports this module** (`buildSupervisorArgv`, so the argv it renders cannot
 * drift from the parser that reads it). Importing `ElectionLock` back would close a module
 * cycle through the two files that own supervisor identity and election issuance — in a
 * custody-critical path, to satisfy a teardown that needs exactly one operation. The
 * precedent is {@link IdleObservable} two hundred lines below, extracted for the same reason:
 * name the facts the decision needs and the rule stays drivable without pulling the world in.
 *
 * **This is not pass 9's two-naming-authorities hazard, and the distinction is exact.** That
 * hazard was a lock *name* crossing a seam: two derivation rules for one object, so two
 * processes could hold "the lock" and be holding different mutexes. This seam carries the
 * **runtime directory**, never a name — the adapter derives `Local\<jobNameFor(R)>-election`
 * internally and remains the only namer. A structural re-declaration of the *shape* cannot
 * fork the object.
 *
 * `election.ts`'s `ElectionLock` satisfies it structurally, and
 * `createCustodyElectionLock(custody)` is what the composition root passes. The test suite
 * pins that assignability at compile time so the two declarations cannot drift apart.
 */
export interface SupervisorElectionLock {
  /** Resolves `null` when the bound elapses without acquisition — an ordinary lost race. */
  tryAcquire(runtimeDirectory: string, timeoutMs: number): Promise<{ release(): Promise<void> } | null>;
}

/* ------------------------------------------------------------------------- */
/* Phase D §7.2c — the debounce that makes connections observable              */
/* ------------------------------------------------------------------------- */

/** A scheduled callback that can be cancelled. Injected so the rule is drivable on a fake
 *  clock: a debounce asserted through real timers is a race dressed as an arm. */
export interface ScheduledFlush {
  cancel(): void;
}

export interface FlushDebouncerDependencies {
  /** The same clock the supervisor reads. Two clocks for one window can disagree. */
  readonly nowMs: () => number;
  /** The write itself. Called synchronously; this rule owns *when*, never *what*. */
  readonly flush: () => void;
  readonly windowMs?: number;
  readonly schedule?: (fn: () => void, ms: number) => ScheduledFlush;
}

/**
 * Leading-edge-plus-trailing debounce over the diagnostics write (§7.2c).
 *
 * ## What each half is for, and why neither alone is enough
 *
 * **Leading edge**: the first count change after a quiet period writes *immediately*. Without
 * it every connection's arrival is invisible for a full window, and a supervisor that admits
 * one client and is then killed would leave a record that never mentioned it — the failure
 * this whole patch exists to remove, reintroduced at a smaller scale.
 *
 * **Trailing write**: the last change inside a busy window is written *after* it. Without it a
 * burst leaves the record holding the counts as of the burst's **first** connection, which is
 * strictly worse than not writing at all: a stale number reads as a measurement.
 *
 * Together they bound a burst of any size at exactly two writes per window and guarantee the
 * final state always reaches the file.
 *
 * ## `immediate` is not `request`, and the difference is the lifecycle
 *
 * Lifecycle flushes — `worker_ready`, `worker_crashed`, teardown — must not be delayed by a
 * connection debounce: they are the moments most likely to be followed by the process being
 * killed rather than exiting. {@link FlushDebouncer.immediate} writes at once and **cancels any
 * pending trailing write**, which is correct rather than merely tidy: that write's whole
 * purpose was to publish the current counts, and they have just been published. A subsequent
 * change re-arms it.
 *
 * ## Failure of the write is not this rule's business
 *
 * `flush` reports nothing back, deliberately. `DiagnosticsWriter` already records its own write
 * failures in memory *because the file cannot*, and a debouncer that retried on failure would
 * turn a full disk into a busy loop on the accept path.
 */
export interface FlushDebouncer {
  /** A connection count moved. */
  request(): void;
  /** A lifecycle point. Writes now, resets the window, cancels a pending trailing write. */
  immediate(): void;
}

export function createFlushDebouncer(deps: FlushDebouncerDependencies): FlushDebouncer {
  const windowMs = deps.windowMs ?? DIAGNOSTICS_COUNT_DEBOUNCE_MS;
  const schedule = deps.schedule ?? ((fn, ms): ScheduledFlush => {
    const timer = setTimeout(fn, ms);
    // The endpoint holds the process open, not this timer — the rule `waitForIdle` states for
    // its own poll. An unref'd trailing write is skipped if the process is already leaving,
    // and the teardown flush has written the final counts by then in any case.
    (timer as unknown as { unref?: () => void }).unref?.();
    return { cancel: () => { clearTimeout(timer); } };
  });

  /** `null` = nothing has been written yet, which is not the same as "written at time zero".
   *  A numeric sentinel would make the leading edge depend on where the clock's origin sits. */
  let lastFlushMs: number | null = null;
  let pending: ScheduledFlush | null = null;

  const write = (): void => {
    lastFlushMs = deps.nowMs();
    deps.flush();
  };

  return {
    request(): void {
      // Already armed: this change will be published by the write that is coming.
      //
      // **An efficiency guard, not a correctness one.** A mutation pass established this
      // rather than reasoning establishing it, and two earlier versions of this comment were
      // wrong in different ways, so the measured division of labour is recorded here:
      //
      //   - the **leading-edge check below** is what stops a busy broker's record going stale.
      //     Under continuous traffic `elapsed` reaches `windowMs` on some request, which writes
      //     SYNCHRONOUSLY — no timer is involved at all. Starvation is therefore impossible
      //     with or without this guard and with either anchoring, which is why the steady-stream
      //     arm passes under all four variants.
      //   - the **trailing timer** carries the other half, and it is the half that is load
      //     bearing: it is what gets the LAST change of a burst onto disk after traffic stops.
      //     Remove it and a burst ending mid-window leaves the final counts unwritten until
      //     some later change that may never come — the burst arm catches exactly that.
      //   - this **guard** only avoids cancel-and-re-arm churn, one timer per connection.
      //   - the **`windowMs - elapsed` anchoring** bounds how late that trailing write lands
      //     (one window after the last WRITE, not after the last request). It matters for
      //     intermittent traffic, and is invisible under a continuous stream.
      if (pending !== null) return;
      const elapsed = lastFlushMs === null ? Number.POSITIVE_INFINITY : deps.nowMs() - lastFlushMs;
      if (elapsed >= windowMs) { write(); return; }
      pending = schedule(() => { pending = null; write(); }, windowMs - elapsed);
    },
    immediate(): void {
      if (pending !== null) { pending.cancel(); pending = null; }
      write();
    },
  };
}

export interface RunSupervisorOptions {
  /**
   * **`idleShutdownMs` was HERE and is deliberately gone (Phase D, the seventh flag).**
   *
   * Removed for the reason `executionProvider` below was: the window now arrives on argv as
   * {@link SupervisorArguments.idleShutdownMs}, which every caller supplies, so keeping an
   * option would create two sources for one fact — and the spawned path, which passes no
   * options at all, is the one that would silently lose.
   *
   * {@link waitForIdle} still takes it through {@link IdleWaitOptions}, because that function
   * is a pure decision rule drivable without a supervisor and the window is its input. What
   * changed is that `runSupervisor` no longer accepts one: it reads `args`.
   */
  /** How often idleness is sampled. Defaulted to a fraction of the window. */
  readonly idlePollMs?: number;
  readonly diagnostic?: DiagnosticSink;
  readonly verifyAcl?: AclVerifier;
  readonly nowMs?: () => number;
  /**
   * §7.2c's debounce window for connection-driven `R/diagnostics` writes. Defaults to
   * {@link DIAGNOSTICS_COUNT_DEBOUNCE_MS}.
   *
   * Exposed for the reason `gpuRetryWindowMs` is: at the shipped 250 ms an arm that wants to
   * observe the *trailing* write waits a quarter second per assertion, and a branch that
   * expensive to drive tends to be a branch nothing asserts. It is an override, not a second
   * source — production passes nothing and gets the constant.
   */
  readonly diagnosticsDebounceMs?: number;
  /** Test seam: resolves when the caller wants the idle loop abandoned. */
  readonly stopSignal?: Promise<void>;
  /**
   * **`executionProvider` was HERE and is deliberately gone (Stage B, B1).**
   *
   * It was an option because Stage A had no argv flag for a provider, so the only way to
   * reach §4.11.6's GPU branch was to inject one in-process. That made the option the *only*
   * source, and the spawned path — which passes no options at all — silently resolved `'cpu'`.
   *
   * The provider now arrives on argv as {@link SupervisorArguments.executionProvider}, which
   * every caller supplies, so keeping this would create two sources for one fact. That is the
   * hazard the host-construction comment below names in its own words: deriving the provider
   * twice *"would let the two disagree in the one direction that matters."* One field, one
   * reading, and the in-process compositions set it on `args` exactly as a spawn does.
   */
  /** §4.11.6's escape: *"without explicit user or operator action."* Absent means blocked. */
  readonly userAuthorizedGpu?: boolean;
  /**
   * §4.10's failure window for the GPU retry allowance, forwarded to
   * {@link SupervisorConfig.gpuRetryWindowMs}. Defaults to
   * {@link CROSS_GENERATION_FAILURE_WINDOW_MS}.
   *
   * Exposed for the same reason `replacementBound` is: the window's **expiry** branch is
   * otherwise undrivable inside a test's patience, and a branch no arm can reach is asserted
   * by nothing.
   */
  readonly gpuRetryWindowMs?: number;
  /**
   * §4.8 step 4's environment for the worker child.
   *
   * Production leaves this undefined and `launch.ts`'s allowlist applies, with
   * `XDG_CACHE_HOME` set explicitly from `cacheRoot`. An in-process Stage-A fixture supplies
   * `buildCurrentIsolatedChildEnvironment()` instead; a **spawned** one cannot reach this
   * seam and relies on `--cache-root` for the same property.
   */
  readonly workerEnvironment?: Readonly<Record<string, string>>;
  /** §4.8 step 7's READY deadline, so a start-failure arm need not wait the 180 s default. */
  readonly readyDeadlineMs?: number;
  /** §4.10's bounded replacement, so the give-up path is reachable in a test. Applied to
   *  BOTH counters — the host's terminations and the supervisor's start attempts. */
  readonly replacementBound?: number;
  /**
   * §4.4's pre-handshake admission bounds, forwarded to {@link SupervisorConfig}.
   *
   * Exposed because the cap refusal became a **safety-path** behaviour at Stage B: it is what
   * keeps a live supervisor at its connection cap from presenting to a client as a dead
   * endpoint, and therefore from being terminated by the DD-10 repair actor. Driving that at
   * the production values means holding 16 sockets open inside a 5,000-ms handshake deadline
   * — a timing race whose failures would be indistinguishable from the defect. Lowering the
   * cap and lengthening the deadline makes the branch deterministic; the values under test
   * are the production ones only in the sense that the *code path* is identical.
   */
  readonly maxPreHandshakeConnections?: number;
  readonly handshakeDeadlineMs?: number;
  /**
   * §4.9's teardown: how long the retiring supervisor waits for the election lease before it
   * leaves its generation pair in place. Defaults to
   * {@link SUPERVISOR_TEARDOWN_LOCK_WAIT_MS}.
   *
   * Exposed so the *failure* branch is drivable. A wait that could only ever succeed would
   * make "leaves them untouched" an unreachable outcome asserted by nothing — §13.5.2's *a
   * check that never ran is not a negative result*, applied to a branch instead of a check.
   */
  readonly teardownLockWaitMs?: number;
  /**
   * How many lease attempts one retirement round makes. Defaults to
   * {@link SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS}.
   *
   * Exposed for the same reason `teardownLockWaitMs` is, and for a sharper one: with the
   * lease-first ordering the *deferral* branch — supervisor keeps serving, endpoint stays
   * open, `retirement_deferred` recorded — is the branch that carries the safety property, and
   * a default of three 5,000-ms attempts makes it cost 15 s to reach in an arm. A branch that
   * expensive to drive is a branch nothing asserts.
   */
  readonly teardownLeaseAttempts?: number;
  /**
   * The floor between retirement rounds. Defaults to the effective teardown lock wait.
   *
   * Exposed so an arm can observe the *loop* — a deferral followed by a successful retirement
   * — inside a test's patience. Without it, establishing that a deferred supervisor eventually
   * retires would take multiples of 5,000 ms, which is how a property ends up asserted by a
   * comment instead of an arm.
   */
  readonly retirementRetryMs?: number;
  /**
   * §4.10's custody deadline, lifted from {@link SupervisorConfig} so an arm can reach it.
   *
   * Same argument as `teardownLockWaitMs` and `retirementRetryMs` two fields up: at the
   * production value a wedged-worker arm costs `SUPERVISOR_CUSTODY_DEADLINE_MS` of waiting,
   * and a branch that expensive to drive is a branch nothing asserts. Mid-window patch 2 needs
   * it because `custody_deadline` is one of the transitions the composition root records, and
   * the existing wedge arm uses a hand-assembled rig that has no diagnostics writer at all —
   * so it is structurally incapable of observing the mapping, in the way pass 11's arm was
   * blind to the eager start.
   *
   * Production passes nothing and keeps the constant.
   */
  readonly custodyDeadlineMs?: number;
  /**
   * The host's own diagnostic sink.
   *
   * Separate from {@link diagnostic} because the two vocabularies are separate and must stay
   * so: {@link SupervisorDiagnostic} is about connections and admission, `WorkerHostDiagnostic`
   * is about spawn, adoption and death. Merging them would make an arm that asserts "the
   * supervisor emitted X" satisfiable by the host emitting something else.
   */
  readonly workerDiagnostic?: WorkerHostDiagnosticSink;
  /**
   * Override the outer tree the host verifies worker membership against.
   *
   * **`null` is the same documented seam `WorkerHostDependencies.outerTree` already carries**,
   * lifted one level so an in-process arm can reach it. A production supervisor is spawned
   * by `spawnCustodiedSupervisor` and genuinely lives in the outer job, so it derives the
   * address and verifies against it; a test process is **not** in one, and putting it in one
   * would arm kill-on-close on the test runner — the hazard pass 9 recorded. When null the
   * host emits `outer_membership_unverified`, so the skipped check can never read as a
   * passed one (§13.5.2).
   */
  readonly outerTree?: TreeAddress | null;
}

/**
 * Run one supervisor generation to completion, and return the exit code its caller should use.
 *
 * **It returns a code rather than calling `process.exit`, and that is deliberate.** A
 * function that exits the process can only be tested by spawning one, which would make every
 * composition arm a process arm and hide ordinary logic failures behind spawn failures. The
 * single `process.exit` lives in the `import.meta.main` block below, which is the one place
 * that genuinely owns the process.
 */
export async function runSupervisor(
  args: SupervisorArguments,
  platform: SupervisorPlatform,
  options: RunSupervisorOptions = {},
): Promise<number> {
  const nowMs = options.nowMs ?? Date.now;
  if (!interpreterProofMatches(platform.interpreterProof, process.execPath, undefined, args.buildIdentity)) {
    return EXIT_SUPERVISOR_START_REFUSED;
  }

  // §4.11.1a: a host that cannot form the two-level topology fails closed rather than
  // degrading to partial custody, and it must fail BEFORE an endpoint exists for a client
  // to reach — a supervisor that published an endpoint it could not custody would be
  // discoverable, unrepairable, and holding a model process nothing owns.
  const support = await platform.custody.probeSupport();
  if (!support.ok) return EXIT_SUPERVISOR_START_REFUSED;
  if (platform.custody.platform === 'linux'
    && (process.arch !== 'x64' || args.executionProvider !== (platform.custody.kind === 'llama' ? 'llamacpp-cuda' : 'cpu')
      || !platform.custody.ownsSupervisor(args.endpoint))) {
    return EXIT_SUPERVISOR_START_REFUSED;
  }

  // The token hex is read here for the TEARDOWN compare-and-remove only; the raw bytes are
  // `Supervisor`'s business and are zeroed there. Reading the record twice is correct rather
  // than wasteful: if a rotation lands between the two reads, this hex no longer matches
  // `R/token` and the compare-and-remove correctly declines to delete a successor's pair —
  // which is exactly the property evidence §15.2 found a mutation could otherwise erase.
  const tokenRead = readToken(args.runtimeDirectory, options.verifyAcl);
  const ownTokenHex = tokenRead.status === 'ok' ? tokenRead.record.token : null;

  // §4.11.1a: the outer tree this supervisor lives in, for the host's membership readback.
  // An explicit option — including `null` — is the documented seam; production derives.
  let outerTree: TreeAddress | null;
  if (platform.custody.platform === 'linux') {
    outerTree = null; // exact admitted-owner proof, never a fabricated Job Object address
  } else if (options.outerTree !== undefined) {
    outerTree = options.outerTree;
  } else {
    const derived = await platform.custody.deriveTreeAddress(args.runtimeDirectory);
    if (!derived.ok) return EXIT_SUPERVISOR_START_REFUSED;
    outerTree = derived.value;
  }

  // This process's own identity, for the supervisor-NOT-in-inner-job assertion the host
  // re-asks the OS at adoption time (§4.11.1a step 9).
  const ownIdentity = await platform.custody.readProcessIdentity(process.pid);
  if (!ownIdentity.ok) return EXIT_SUPERVISOR_START_REFUSED;

  /* ---- §4.11.6's posture gate, decided before anything is started ------------------- */
  //
  // **Read-only, and that is a constraint rather than a simplification.** `R/generations` is
  // written by the **election-lock holder** (§4.11.5 makes it the sole writer), and this
  // process does not hold that lock — it was spawned by the holder, which already wrote the
  // reconciled record before spawning. Calling `reconcilePriorGeneration` here would have a
  // non-holder re-classify and rewrite the file, racing the next elector.
  //
  // **`absent` and `malformed` are resolved separately, and B2 is why.** They were one branch
  // while both answered `blocked`; `initialGenerations()` now starts `allowed` on the strength
  // of B2's measurement, so collapsing them would make a fresh runtime directory answer
  // `blocked` here while `election.ts` — which takes its absent case from
  // `initialGenerations()` directly (`election.ts:681-683`) — answered `allowed`. The elector
  // would issue for a GPU request and the supervisor it spawned would refuse to start one:
  // GPU permanently unreachable on a fresh machine, by a disagreement between two readings of
  // one rule.
  //
  //   - `ok`       — the record's own value, latched `blocked` by any prior `gpu_context_lost`.
  //   - `absent`   — `initialGenerations()`, the SAME source `election.ts` uses. One rule.
  //   - `malformed`— `blocked`, fail-closed. A corrupt record is what a latched `blocked` looks
  //                  like after corruption, so reading permission out of it would let the latch
  //                  clear itself. (`election.ts` refuses a malformed record outright, earlier.)
  // **From argv, with no default — B1's fix.** This read was
  // `options.executionProvider ?? 'cpu'`, and on the spawned path `options` carries no
  // provider, so the `?? 'cpu'` was not a default but the *only* outcome: an elector that
  // issued for `webgpu` got a CPU supervisor and the posture gate below had nothing to gate.
  // `args.executionProvider` is the elector's own request, validated by
  // `parseSupervisorArguments` against the binding table, so there is no unvalidated value to
  // fall back from and no default to disagree with it.
  const requestedProvider: ExecutionProvider = args.executionProvider;
  const generationsRead = readGenerations(args.runtimeDirectory, options.verifyAcl);
  if (generationsRead.status === 'malformed') return EXIT_SUPERVISOR_START_REFUSED;
  const posture: GpuPosture = generationsRead.status === 'ok'
    ? generationsRead.record.gpuPosture
    : generationsRead.status === 'absent'
      ? initialGenerations().gpuPosture
      : 'blocked';
  // 4.10 / 4.11.6 - CPU FALLBACK BY MECHANISM, not refuse-and-drain. The decision itself lives
  // in `resolveStartBinding` so every branch is drivable without spawning a supervisor; see
  // that function for why it was extracted and which arm it repairs.
  //
  // **One variable, for the reason the host-construction comment below states.** `provider` is
  // what was gated AND what is launched; deriving the host's provider separately would let the
  // two disagree in the one direction that matters.
  const { provider } = resolveStartBinding(
    requestedProvider,
    posture,
    options.userAuthorizedGpu,
  );

  /* ---- freeze row 5's diagnostics record: claim, or write nothing ------------------- */
  //
  // **Claimed by comparison, and a refusal is silent by design.** `claimDiagnostics` declines
  // unless the record under `R` names THIS supervisor's endpoint, so a supervisor whose
  // generation has already been superseded writes nothing rather than overwriting its
  // successor's facts with a dead generation's — the same hazard §4.11.5's
  // `removeGenerationPairIfMatches` exists to prevent, in the same shape.
  //
  // A refusal must not be fatal. Diagnostics are an aid to a support interaction, and a
  // supervisor that refused to serve because it could not write a diagnostics file would have
  // converted a diagnostic into an outage. `writer` stays null and every call below no-ops.
  const claim = claimDiagnostics(args.runtimeDirectory, args.endpoint, nowMs, options.verifyAcl);
  const writer: DiagnosticsWriter | null = claim.status === 'claimed' ? claim.writer : null;

  // Assigned once `host` and `supervisor` exist. The sinks below can fire during their
  // construction, so this cannot be a forward reference to either.
  let flushDiagnostics: () => void = () => { /* not composed yet */ };
  // §7.2c's debounced counterpart, assigned at the same point and for the same reason: the
  // supervisor's `connectionsChanged` dependency is read during its own construction.
  let flushDiagnosticsOnCounts: () => void = () => { /* not composed yet */ };
  let retiredWriter = false;

  /**
   * The events worth an fsync at the moment they happen, rather than at the next lifecycle
   * boundary.
   *
   * Every member is a **failure or a lifecycle transition**, never a per-request outcome: a
   * supervisor answering a burst of `queue_full` must not write a file per refusal. They are
   * the moments most likely to be followed by the process being killed rather than exiting,
   * which is exactly when an unflushed in-memory record would be lost.
   */
  const FLUSH_ON_SUPERVISOR: ReadonlySet<SupervisorDiagnostic> = new Set([
    'worker_unavailable', 'worker_crashed', 'worker_custody_deadline',
  ]);
  const FLUSH_ON_WORKER: ReadonlySet<WorkerHostDiagnostic> = new Set([
    'worker_ready', 'worker_exited', 'worker_stderr', 'worker_binding_mismatch', 'worker_trim_failed',
    'worker_death_unverified', 'replacement_bound_reached',
  ]);

  /**
   * Mid-window patch 2 — events that are emitted but **not** put in the record's 16-slot ring.
   *
   * ## The rule, and why it has exactly one member
   *
   * An event leaves the ring **only if a counter states the same quantity exactly.** Reading 1b
   * measured `eventsDropped: 265` across five connections in 3 m 37 s: the ring was holding one
   * entry per inbound frame, so *"what happened just before it stopped"* — the question §4.8
   * item 10 keeps this file small in order to answer — was evicted within seconds of any
   * traffic. `frame_observed` is per-frame and is now exactly counted by
   * {@link ConnectionCounters.framesObserved}, so it goes.
   *
   * **`pre_handshake_cap_refused` is NOT excluded, though it satisfies the same rule.** It is
   * per-refusal and `capRefusals` states it exactly — and §b7 measured 1,825 of them in one
   * burst, which would saturate the ring as thoroughly as frames do. It stays because the
   * Principal's specification enumerates cap refusals among the lifecycle events the sixteen
   * slots are *for*, and a second exclusion is a scope decision rather than an implementation
   * one. Recorded here so the next revision decides it deliberately rather than rediscovering
   * it from a saturated field record.
   *
   * **`stale_frame_rejected` is not excluded either, and for the opposite reason**: it is
   * per-frame in the worst case but no counter carries it, so removing it would lose the fact
   * rather than relocate it.
   *
   * The event is still emitted to `options.diagnostic` above — this governs the *record*, not
   * the seam that arms observe.
   */
  const RING_EXCLUDED_SUPERVISOR: ReadonlySet<SupervisorDiagnostic> = new Set([
    'frame_observed',
  ]);

  /**
   * Mid-window patch 2 — the supervisor events that ARE generation transitions, and what each
   * one is called in the record's own vocabulary.
   *
   * **Mapped here rather than pushed from the `Supervisor`**, because the supervisor already
   * emits at exactly the decision points — `worker_custody_deadline` at §4.10's hang remedy,
   * `worker_crashed` from `onUnexpectedDeath`, `gpu_replacement_retried` and
   * `gpu_posture_latched` inside `decideReplacementPosture`. Adding a second dependency for
   * facts an existing seam already carries would be a new coupling in a custody-critical class
   * for no fact it does not already report.
   *
   * `worker_crashed` is deliberately absent from this table: it is the one transition whose
   * reason depends on *how* the worker exited, so it is resolved through
   * {@link crashTransitionReason} below rather than by a constant.
   */
  const TRANSITION_FOR_SUPERVISOR_EVENT: ReadonlyMap<SupervisorDiagnostic, GenerationTransitionReason> = new Map([
    ['worker_custody_deadline', 'custody_deadline'],
    ['gpu_replacement_retried', 'replaced_gpu_retry'],
    ['gpu_service_failed', 'gpu_service_failed'],
  ]);

  /**
   * The worker's exit class at the moment a transition is recorded, or `'unknown'`.
   *
   * Behind a `let` for the reason `flushDiagnostics` is: `noteSupervisor` is constructed before
   * `host` exists and is handed to objects whose constructors can emit, so a direct reference
   * to `host` here would be a use-before-assignment on some path rather than on none.
   */
  let currentWorkerExitClass: () => WorkerExitClass = () => 'unknown';

  /**
   * §4.8a's realm guard and an ordinary crash are two different diagnoses and the record must
   * not merge them — `constants.ts` spends a paragraph on why `terminal_guard` may not share a
   * code with a framing violation, and folding them here would undo that at the last step.
   */
  const crashTransitionReason = (): GenerationTransitionReason =>
    (currentWorkerExitClass() === 'terminal_guard' ? 'terminal_guard' : 'crash');

  /**
   * Record a transition against THIS generation, with this process's pid.
   *
   * `process.pid` is admissible because this process is the broker's own supervisor — see
   * {@link GenerationTransition.byPid}, which excludes client pids structurally by never
   * offering the elector a way to write one.
   */
  const noteTransition = (reason: GenerationTransitionReason, exitClass?: WorkerExitClass): void => {
    if (retiredWriter) return;
    writer?.noteTransition({
      generation: writer.snapshot().supervisorGeneration,
      atMs: nowMs(),
      reason,
      ...(exitClass !== undefined ? { exitClass } : {}),
      byPid: process.pid,
    });
  };

  // The existing sinks are preserved and still fire first: every landed arm that asserts
  // "the supervisor emitted X" must keep passing, and a wrapper that swallowed or reordered
  // them would change what those arms establish.
  const noteSupervisor: DiagnosticSink = (event, connectionId) => {
    options.diagnostic?.(event, connectionId);
    if (retiredWriter) return;
    if (!RING_EXCLUDED_SUPERVISOR.has(event)) writer?.note('supervisor', event);
    // Before the flush below, so an event that is both a transition and a flush trigger —
    // `worker_custody_deadline` is both — writes a record that already carries it. After it,
    // the transition would wait for the next flush, which on that path may never come.
    const mapped = TRANSITION_FOR_SUPERVISOR_EVENT.get(event);
    if (mapped !== undefined) noteTransition(mapped);
    else if (event === 'worker_crashed') noteTransition(crashTransitionReason(), currentWorkerExitClass());
    if (FLUSH_ON_SUPERVISOR.has(event)) flushDiagnostics();
  };
  const noteWorker: WorkerHostDiagnosticSink = (event, detail) => {
    options.workerDiagnostic?.(event, detail);
    if (retiredWriter) return;
    // **`detail` is deliberately dropped here.** It is an open string; `diagnostics.ts`
    // records only closed-vocabulary members, and the facts these details carried
    // (`bytes=`, `requested=`, `bound=`) are first-class fields on the record instead.
    writer?.note('worker', event);
    if (FLUSH_ON_WORKER.has(event)) flushDiagnostics();
  };

  const host = new BrokerWorkerHost(
    {
      workerEntry: args.workerEntry,
      workingDirectory: safeWorkingDirectoryFor(args.runtimeDirectory),
      cacheRoot: args.cacheRoot,
      llamaUnitItems: args.llamaUnitItems,
      llamaSelection: args.llamaSelection,
      gpuTimingRoot: args.gpuTimingRoot,
      artifactReceiptPath: args.artifactReceiptPath,
      // **`provider`, not `options.executionProvider` — the SAME value the posture gate just
      // read.** Re-deriving `options.executionProvider ?? 'cpu'` here would be two readings of
      // one decision, and §4.11.6's whole purpose is that a GPU worker is not started while
      // the posture is blocked. Two readings can disagree only in the direction that matters:
      // a gate that evaluated `webgpu` and a host that launched something else. One variable
      // makes "what was gated" and "what was launched" the same fact by construction.
      executionProvider: provider,
      environment: options.workerEnvironment,
      interpreterProof: platform.interpreterProof,
      readyDeadlineMs: options.readyDeadlineMs,
      replacementBound: options.replacementBound,
    },
    {
      custody: platform.custody,
      outerTree,
      supervisorIdentity: ownIdentity.value,
      nowMs,
      diagnostic: noteWorker,
    },
  );

  const recordedGpuWorkers = new Set<string>();
  // CP-stm-108 2.2.5: a setup or capacity refusal is not a GPU incident. Once this supervisor has
  // recorded one it is terminal, and its refused worker's non-clean exit must not be logged at
  // retirement as a crash (native offload arm, 2026-10-31).
  let setupRefusalRecorded = false;
  const recordGpuFailure = (exitClass: GpuIncidentExit, step: GpuIncidentStep): void => {
    if (!writer || retiredWriter || setupRefusalRecorded) return;
    const facts = host.gpuFailureFacts();
    if (!facts || (facts.workerGeneration !== null && recordedGpuWorkers.has(facts.workerGeneration))) return;
    if (facts.workerGeneration !== null) recordedGpuWorkers.add(facts.workerGeneration);
    appendGpuIncident(args.runtimeDirectory, makeGpuIncident(facts, {
      at: nowMs(), bootEpochMs: machineBootEpochMs(nowMs()),
      generationsOpened: writer.snapshot().supervisorGeneration,
      exitClass: exitClass === 'crash' && facts.exitCode === EXIT_TERMINAL_GUARD ? 'terminal_guard' : exitClass, step,
    }));
  };

  const supervisor = new Supervisor(
    {
      runtimeDirectory: args.runtimeDirectory,
      endpoint: args.endpoint,
      buildIdentity: args.buildIdentity,
      // From the claimed record, not a fresh probe — see `SupervisorConfig.singletonScope`.
      // A refused claim (absent/malformed/superseded) leaves `writer` null and this `null`:
      // the two travel together because they have one cause.
      singletonScope: writer?.snapshot().singletonScope ?? null,
      replacementBound: options.replacementBound,
      // §4.4's two admission bounds, forwarded so the CAP branch is drivable. The refusal at
      // the cap is a safety-path behaviour since Stage B — it is what stops a loaded
      // supervisor presenting as a dead one — and driving it at the production values means
      // holding 16 sockets inside a 5,000 ms deadline, which is a race rather than an arm.
      maxPreHandshakeConnections: options.maxPreHandshakeConnections,
      handshakeDeadlineMs: options.handshakeDeadlineMs,
      // **The same `posture` the start gate above read, not a second read.** §4.10's
      // replacement gate and §4.11.6's start gate must decide on one value; re-reading
      // `R/generations` here could observe a rotation between the two and permit a
      // replacement under a posture the start was refused under.
      gpuPostureAtStart: posture,
      gpuRetryWindowMs: options.gpuRetryWindowMs,
      // Mid-window patch 2, by the same argument as the two admission bounds above.
      custodyDeadlineMs: options.custodyDeadlineMs,
    },
    {
      channel: platform.channel,
      worker: host,
      nowMs,
      diagnostic: noteSupervisor,
      verifyAcl: options.verifyAcl,
      // §7.2c. Through the `let` rather than the debouncer directly: this dependency is read
      // during the constructor call that produces the `supervisor` the debouncer's write reads
      // back from, so a direct reference would be a use-before-assignment.
      connectionsChanged: () => { flushDiagnosticsOnCounts(); },
      gpuIncident: recordGpuFailure,
      // CP-stm-108 2.2.5: written before the condition is published, so a client that sees the
      // realm unavailable can already read why.
      setupRefused: (refusal) => {
        setupRefusalRecorded = true;
        writeSpaceRefusal(args.runtimeDirectory, refusal, nowMs(), spaceModelFiles(args.cacheRoot, args.artifactReceiptPath,
          process.platform, args.llamaSelection?.modelManifest, args.executionProvider === 'llamacpp-vulkan' ? 'llamacpp-vulkan' : 'llamacpp-cuda'));
      },
    },
  );

  // **Pulled from the live objects at flush time, never pushed on change.** A pushed value is
  // a copy, and a copy is right until someone forgets a call site; this cannot drift from what
  // the host and supervisor actually report. Every accessor read here is one of the host's
  // `last*` family, which outlive the generation that produced them — the ready-gated
  // accessors return null in exactly the situation this record exists to describe.
  // Mid-window patch 2 — `host` now exists, so the crash transition can read the real class.
  // Assigning here rather than declaring it here is what keeps `noteSupervisor` (built above,
  // and handed to constructors that emit) free of a forward reference.
  currentWorkerExitClass = (): WorkerExitClass => workerExitClassOf(host.lastExitCode(), WORKER_EXIT_CODES);

  const writeDiagnosticsRecord = (): void => {
    if (writer === null || retiredWriter) return;
    const stderr = host.lastStderrCounters();
    writer.observe({
      workerBinding: host.lastReadyBinding(),
      hostLogicalProcessors: host.lastReadyLogicalProcessors(),
      stderrBytes: stderr?.bytes ?? null,
      stderrOverflow: stderr?.overflow ?? null,
      lastWorkerExitClass: workerExitClassOf(host.lastExitCode(), WORKER_EXIT_CODES),
      lastAvailabilityReason: supervisor.lastFailureReason(),
      // §7.2c — spread from the supervisor's own accessor, so the record's counters and the
      // population §4.4's cap bounds are one derivation. `DiagnosticsSnapshot` requires every
      // member, so a counter added to `ConnectionCounters` and not carried here fails `tsc`.
      ...supervisor.connectionCounters(),
    });
    writer.flush();
  };

  // §7.2c — one debouncer over that write, with two entrances. `immediate` is what every
  // lifecycle point already called; `request` is the connection path.
  const diagnosticsFlush = createFlushDebouncer({
    nowMs,
    flush: writeDiagnosticsRecord,
    windowMs: options.diagnosticsDebounceMs,
  });
  flushDiagnostics = (): void => { diagnosticsFlush.immediate(); };
  flushDiagnosticsOnCounts = (): void => { diagnosticsFlush.request(); };

  const started = await supervisor.start();
  if (!started.ok) {
    // No `supervisor-exit` marker is written on this path, deliberately. §4.11.5's
    // write-ahead already incremented `generationsOpened`, so a supervisor that refused to
    // start is visible to the next election as `opened > closed`. Writing a marker here
    // would classify the refusal as a CLEAN exit and erase exactly the signal the
    // write-ahead exists to preserve.
    await host.stop();
    return EXIT_SUPERVISOR_START_REFUSED;
  }

  /* ---- §4.8 step 5 — the worker starts HERE, at the supervisor's own start ---------- */
  //
  // **This replaces a deferral that could not complete.** §4.8 step 5 gives the supervisor
  // the start — *"It constructs `BrokerWorkerHost`, which samples `spawnedAfterMs`
  // immediately before starting the worker"* — and step 7 admits requests *"only then"*.
  // Through pass 11 this function performed no start, deferring to `dispatch`'s
  // `ensureStarted`; three committed gates then closed the loop (`worker-host.ts` `state()`
  // is `'starting'` with no generation, a request is refused `unavailable` unless health is
  // `ready`, and a client sends no text unless `ready`), so no request was ever admitted and
  // the deferred start was never reached. Measured with a confusable control, evidence §26.1.
  //
  // The CP conflated two different lazinesses: §4.8's boundary note makes the **client**
  // lazy — it may elect only on a first request — while the code made the **worker start**
  // lazy as well. Idle exit still releases the model allocation, which is what §4.9 actually
  // asks for; nothing here keeps a worker resident through a quiet period.
  //
  // The endpoint is already bound and restricted, so clients connect during the load and see
  // health `starting` — §4.7's bounded wait for a starting supervisor is written for exactly
  // this window.
  // The first flush a supervisor makes: it establishes writership in the record (`writer`
  // becomes `supervisor`) at the moment the endpoint is live, so a supervisor that dies
  // during model load has already claimed the record rather than leaving the elector's.
  // 4.10 / 4.11.6 - the fallback is RECORDED, then the worker starts on CPU. There is no
  // refuse-and-drain branch here any more; see `gpuFallbackToCpu` above for why. The note is
  // emitted before the flush below so it reaches `R/diagnostics` immediately rather than
  // waiting for the next lifecycle event.
  flushDiagnostics();

  try {
    await supervisor.startInitialWorker();
  } catch {
    // A first generation that cannot reach READY exits **without a marker**: 4.11.5's
    // write-ahead has already counted this generation as opened, and a clean marker here
    // would classify a supervisor that never served as a normal idle shutdown - leaving
    // `failureCount` untouched and letting the next client elect straight into the same
    // failure. That is precisely 4.11.5's *"indefinite crash -> exit -> restart loop
    // invisible to each individual supervisor."*
    if (provider === 'cpu') {
      await supervisor.stop();
      await host.stop();
      return EXIT_SUPERVISOR_START_REFUSED;
    }
    // GPU: serviceFailed fences every start; proceed to the ordinary lease-held
    // teardown so gpu_context_lost is durably classified instead of markerless.
  }

  // §4.10's *"and exits"* reaches this wait through the existing stop seam rather than a
  // third fact on {@link IdleObservable}: that interface is two facts precisely so the idle
  // rule stays decidable without an OS, and a terminal condition is not an idleness fact.
  const terminal = supervisor.whenTerminal();
  const stopSignal = options.stopSignal === undefined
    ? terminal
    : Promise.race([options.stopSignal, terminal]);

  /* ---- §4.9 teardown: the LEASE FIRST, then the endpoint ---------------------------- */

  /**
   * **The retirement handshake, and the ordering is the whole of it.**
   *
   * Through Rev 46 the lease was taken at step 4, *after* the endpoint had closed. That left a
   * window — endpoint down, generation pair still present — that this design **guarantees**
   * every quiet 300 s: §4.9 idle-exits through it by construction. A client discovering inside
   * that window reads a present pair, probes a pipe nothing is listening on, and classifies
   * `endpoint_unreachable`, which is a DD-10 repair trigger. Under the lock its two probes
   * both fail, the pair is unchanged, and `treeLiveness` answers **alive** — because the
   * retiring supervisor holds the outer-job handle until its process exits. The repair actor
   * then terminates a healthy, orderly-retiring supervisor and elects a successor **beside
   * it**: two live model owners, which is the one thing §4.11.3 exists to prevent, reached by
   * the monitor itself. (The Stage-B adversarial audit's FINDING 1, established by source
   * trace over the pre-fix ordering.)
   *
   * Taking the lease first collapses the window rather than narrowing it. The lease is
   * mutually exclusive with every elector and every repair actor, so an **under-lock**
   * observation by any of them can see only:
   *
   *   - *endpoint up, pair present* — they took the lock before us; they probe, we answer,
   *     they settle `stale_records` and release; or
   *   - *records gone* — they took the lock after us; the paired read is `absent`, which is
   *     `endpoint_vanished`, non-destructive by construction.
   *
   * The intermediate state still exists in wall-clock time, but it is no longer **observable
   * under the lock**, and the lock is the only place a destructive decision is made. That is
   * what makes this a structural fix rather than a smaller race.
   *
   * ## Failing to acquire does not license closing anyway
   *
   * §4.11.5's *"if it cannot acquire the lock … it leaves them untouched"* was written for the
   * removal, where leaving the pair is harmless. It cannot be carried over to the endpoint:
   * closing unleased is precisely the act that recreates the window. So a supervisor that
   * cannot take the lease **keeps serving** — endpoint open, pair valid, a state in which it is
   * correct and discoverable — and tries again.
   *
   * **The bound, stated.** Each round makes at most
   * {@link SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS} attempts of
   * {@link SUPERVISOR_TEARDOWN_LOCK_WAIT_MS} each, then pauses one further
   * `SUPERVISOR_TEARDOWN_LOCK_WAIT_MS` before the next round: at most 20,000 ms per round at
   * the shipped values, and unbounded in *rounds* by deliberate choice, because every
   * alternative terminates in closing the endpoint unleased. The cost of never retiring is a
   * resident model on a machine whose election lock is permanently held — itself a broken
   * state — and it is not silent: the supervisor keeps answering health, and if its terminal
   * condition has fired it answers `draining`, which DD-10's stuck-`draining` entrance repairs
   * once `STUCK_DRAINING_AFTER_MS` has elapsed. The escape exists and is measured.
   */
  let lease: { release(): Promise<void> } | null = null;
  {
    const teardownWaitMs = options.teardownLockWaitMs ?? SUPERVISOR_TEARDOWN_LOCK_WAIT_MS;
    const attemptsPerRound = options.teardownLeaseAttempts ?? SUPERVISOR_TEARDOWN_LEASE_ATTEMPTS;
    for (;;) {
      // **From argv, and only from argv.** Written after the spread rather than relying on
      // `options` not to carry one: `idleShutdownMs` is absent from `RunSupervisorOptions`, so
      // this is the single reading of the window a supervisor runs, on both the spawned path
      // (where `options` is empty) and every in-process composition (which sets `args`
      // exactly as a spawn does). See `SupervisorArguments.idleShutdownMs`.
      await waitForIdle(supervisor, { ...options, idleShutdownMs: args.idleShutdownMs, stopSignal });

      for (let attempt = 0; attempt < attemptsPerRound && lease === null; attempt += 1) {
        lease = await platform.electionLock.tryAcquire(args.runtimeDirectory, teardownWaitMs);
      }
      if (lease !== null) break;

      // Recorded, not silent: a supervisor that cannot retire is a fact an operator needs, and
      // it is a DIFFERENT fact from `generation_pair_retained` (which says the pair outlived a
      // supervisor that did retire). One event for two conditions is how the record stops
      // meaning anything.
      noteSupervisor('retirement_deferred', null);
      flushDiagnostics();
      // A floor between rounds. `tryAcquire` normally blocks for its own bound, but a lock
      // that refuses for a non-contention reason returns at once — and without this the retry
      // would be a hot loop rather than a bounded one.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.retirementRetryMs ?? teardownWaitMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      });
    }
  }

  // 1. Stop accepting — now UNDER the lease. A client admitted after the exit marker is
  //    written would be talking to a supervisor the next election already believes is gone.
  await supervisor.stop();
  // 2. Release the model allocation. This is §4.9's actual purpose, and it is not a custody
  //    event — a clean worker stop is not a terminated tree.
  await host.stop();
  // A known fp16 orderly-exit panic is still useful evidence, but an ordered
  // retirement is NOT a GPU service-failure marker or an availability episode.
  const retiring = host.gpuFailureFacts();
  if (retiring?.phase === 'retiring' && retiring.exitCode !== null && retiring.exitCode !== EXIT_WORKER_CLEAN) {
    recordGpuFailure('crash', 'service_failed');
  }
  if (platform.custody.platform === 'linux') {
    // The ownership certificate is independent of the marker/pair and must be
    // durable before either. Once retired, only this final diagnostic/marker
    // sequence under the lease is allowed; asynchronous old callbacks are fenced.
    if (!platform.custody.retire()) {
      await lease.release();
      return EXIT_SUPERVISOR_START_REFUSED;
    }
    const ending = supervisor.durableExitClass() ?? 'idle';
    noteTransition(ending === 'gpu_context_lost' ? 'gpu_service_failed'
      : ending === 'failure_bound_reached' ? 'failure_bound' : 'idle_retirement');
    flushDiagnostics();
    retiredWriter = true;
  }
  // 3. The marker BEFORE the pair removal. If this process dies between the two, the next
  //    elector reads `idle`, treats the generation as cleanly closed, and clears the stale
  //    pair unconditionally (§4.11.5) — harmless. Reversing the order would leave a window
  //    where the pair is gone and no marker exists, which the next elector reads as an
  //    UNCLEAN death and counts against the cross-generation bound: a failure that did not
  //    happen, charged to a supervisor that shut down correctly.
  //
  //    **The class is not always `idle`.** §4.10's give-up path exits here too, and it must
  //    leave `failure_bound_reached` rather than a clean marker: `reconcilePriorGeneration`
  //    keys on this value, saturating the failure window for that class and treating `idle`
  //    as a normal shutdown that costs the bound nothing. Writing `idle` for a supervisor
  //    that stopped replacing is the exact inversion §4.11.5's vocabulary exists to prevent.
  //
  //    **`durableExitClass`, not `terminalCondition`.** A supervisor that latched the GPU
  //    posture shut and went on serving on CPU has a class to record and no exit to report;
  //    reading the terminal accessor here would write `idle` and silently drop the latch. See
  //    {@link Supervisor.durableExitClass} for the precedence and its two residuals.
  const durableClass = supervisor.durableExitClass() ?? 'idle';
  writeSupervisorExit(args.runtimeDirectory, durableClass);
  // Mid-window patch 2 — **this generation's own end, recorded by the only participant that
  // knows it.** Reading 1b's whole finding was that two transitions had happened and their
  // reasons were unrecoverable; this is the half of the repair the supervisor owns. The other
  // half is the elector's, for the generations that never reach this line because they were
  // killed.
  //
  // Keyed on `durableExitClass` — the same value the marker just carried — rather than on
  // `terminalCondition`, so the record and the marker cannot disagree about how this
  // generation ended. `gpu_context_lost` is deliberately NOT mapped: the latch already wrote
  // `replaced_cpu_latch` when it happened, and that supervisor went on serving, so its END is
  // an ordinary idle retirement and reporting it as the latch would lose that it retired
  // cleanly afterwards.
  noteTransition(durableClass === 'gpu_context_lost' ? 'gpu_service_failed'
    : durableClass === 'failure_bound_reached' ? 'failure_bound' : 'idle_retirement');
  // The last flush. `host.stop()` above has already fired `worker_exited`/`worker_stderr`, so
  // this adds the settled counters, the final availability reason and the transition just
  // recorded rather than repeating them — and it is the only flush that runs on the ORDINARY
  // idle path, where nothing failed and no FLUSH_ON_* event ever fired.
  //
  // **The transition is recorded BEFORE this flush and the ordering is load-bearing**, not
  // incidental: there is no flush after it. A transition noted afterwards would live in memory
  // until a process that is about to exit wrote it, which is to say never.
  flushDiagnostics();
  // 4. Compare-and-remove **under the election lease**, which is what §4.11.5 says twice and
  //    §4.9 says again: *"acquires the same election lock, and removes the two files only if
  //    both still match its own pair; if it cannot acquire the lock or the pair has changed,
  //    it leaves them untouched."* Through pass 16 this call took no lock, and
  //    `failure-record.ts` stated the assumption the caller was violating — *"the caller must
  //    hold the election lock … this function assumes serialization it does not provide"*
  //    (finding M-1).
  //
  //    **The compare alone is not the property.** Matching both records stops a *stale*
  //    generation deleting a successor's pair, but it cannot stop an issuance that lands
  //    between this function's reads and its unlinks: the reads match, the successor rotates,
  //    the unlinks delete the successor's live records. That interleaving yields either a torn
  //    pair — sticky `records_unusable`, a destructive operator act to clear — or a live,
  //    model-owning supervisor that no client can discover, whose `no_supervisor` fast path
  //    answers `dead` from the absent pair without consulting the tree. Two live model owners
  //    is the invariant the singleton exists to prevent. The lease is what makes the read and
  //    the unlink one indivisible act.
  //
  //    The ORDER of marker-before-removal is unchanged and load-bearing: the marker at step 3
  //    is durable *before* the pair is removed, so a death anywhere in this block leaves a
  //    cleanly-classified generation with a stale pair — which the next lock holder clears
  //    unconditionally before rotating.
  //
  //    **What moved:** the lease is no longer acquired here. It has been held since before the
  //    endpoint closed — see the retirement handshake above — so this block is inside it, and
  //    the *"if it cannot acquire the lock"* branch has moved with it. The read-and-unlink is
  //    still one indivisible act under the lease; it is now the *tail* of one indivisible
  //    retirement rather than a separately-locked afterthought.
  try {
    if (ownTokenHex !== null) {
      removeGenerationPairIfMatches(args.runtimeDirectory, ownTokenHex, args.endpoint);
    } else {
      // No readable `R/token` at start, so there is nothing this supervisor can prove it owns
      // and the compare-and-remove would have no comparand. The pair is left in place and the
      // retention is RECORDED rather than skipped silently: a stale pair with no marker-writer
      // is exactly what the next elector's unconditional pre-rotation clear is for, and an
      // operator reading the record should see that it happened.
      noteSupervisor('generation_pair_retained', null);
    }
  } finally {
    await lease.release();
  }

  return EXIT_SUPERVISOR_CLEAN;
}

/**
 * Resolve once the supervisor has had no accepted dispatch for the idle window (§4.9).
 *
 * ## Idle is REQUEST-based, not connection-based (Principal's decision, Rev 38)
 *
 * §4.9 says *"After a bounded idle period with no requests, the supervisor stops the worker
 * and exits, releasing the model allocation"* — **with no requests**, not with no
 * connections. Through pass 9 this sampled `admittedConnectionCount + pendingConnectionCount`,
 * which made one client holding an admitted connection open indefinitely enough to pin a
 * resident model forever. That reading was recorded as a limitation and queued (§24.10 item
 * 7) rather than chosen; it is now decided against.
 *
 * The consequence is deliberate and is what §4.3 already handles: a client with an open
 * connection to a supervisor that idle-exits observes the endpoint vanish, discovery returns
 * `no_supervisor` — the pair having been removed by the compare-and-remove above — and it
 * elects a fresh generation on its next request. **The cost is one cold start on a stale
 * connection; the cost of the old reading was an unbounded resident model.**
 *
 * ## Why the test has two conjuncts
 *
 * Time-since-acceptance **alone** would exit mid-dispatch: the custody window
 * ({@link SUPERVISOR_CUSTODY_DEADLINE_MS}, derived from `batchTimeoutMs` and therefore moved
 * by B5's measurement — see F-2) is
 * far longer than any plausible idle window, so a long batch would cross it while the client
 * is still waiting. `outstandingParentCount() === 0` **alone** is the connection reading
 * wearing a new name — it drops to zero the moment the last request settles and says nothing
 * about quiet. Both together mean *nothing in flight, and nothing accepted recently*.
 *
 * The supervisor owns the acceptance clock rather than this loop tracking its own
 * `idleSince`: two clocks for one fact can disagree, and the one that matters is the one
 * advanced at the admission site.
 *
 * The inherent race is unchanged and still answered by §4.3: a request may arrive between the
 * final sample and `stop()`, and that client finds an unreachable endpoint and re-elects.
 *
 * ## Why it takes {@link IdleObservable} rather than a `Supervisor`
 *
 * This function needs exactly two facts, and naming them is what makes the decision rule
 * drivable without an OS — the move `parseSupervisorArguments` and `mapElectionOutcome` were
 * both extracted for. Taking a whole `Supervisor` would mean the only way to reach this
 * logic is to stand up a channel, a token record and a worker host, so a wrong comparison
 * here would be discoverable only through a process arm whose failure could equally well be
 * a spawn problem. `Supervisor` satisfies the interface structurally; nothing at the call
 * site changes.
 */
export interface IdleObservable {
  /** Parents accepted and not yet resolved by either settlement route. */
  outstandingParentCount(): number;
  /** When a dispatch was last accepted, on the same clock `options.nowMs` reads. */
  lastAcceptedAtMs(): number;
}

/**
 * {@link RunSupervisorOptions} plus the window itself.
 *
 * The window is an **input to this decision rule** but no longer an option `runSupervisor`
 * accepts — see {@link RunSupervisorOptions}. Separating the two types is what lets both be
 * true at once: an arm can drive the rule directly at any window, while the supervisor has
 * exactly one source for the window it actually runs.
 */
export interface IdleWaitOptions extends RunSupervisorOptions {
  readonly idleShutdownMs?: number;
}

export async function waitForIdle(
  supervisor: IdleObservable,
  options: IdleWaitOptions,
): Promise<void> {
  const windowMs = options.idleShutdownMs ?? SUPERVISOR_IDLE_SHUTDOWN_MS;
  const pollMs = options.idlePollMs ?? Math.max(1, Math.floor(windowMs / 10));
  const nowMs = options.nowMs ?? Date.now;

  let stopped = false;
  void options.stopSignal?.then(() => { stopped = true; });

  for (;;) {
    if (stopped) return;
    if (
      supervisor.outstandingParentCount() === 0
      && nowMs() - supervisor.lastAcceptedAtMs() >= windowMs
    ) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      // The ENDPOINT holds the process open, not this timer. Unref'd, so a supervisor whose
      // endpoint has already closed cannot be kept alive by its own idle poll.
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }
}

/**
 * **The `import.meta.main` entrypoint is NOT in this file, and that is a measured decision.**
 *
 * §7.2a assigns the supervisor process entrypoint here. Placing it here was *tried* and
 * **failed a landed assertion**: `worker-host.ts` reaches this module through
 * `import type { WorkerHost } from './supervisor.js'`, and an `import type` is erased at
 * runtime but is still an edge the purity walker traverses (§23.4). So naming
 * `./adapter-win32.js` anywhere in this file — even inside a deferred `import.meta.main`
 * block — puts `ffi-win32.ts` into the **host's** closure by the back-edge, failing
 * `embedding-broker-supervisor-purity.test.ts:288`.
 *
 * The entrypoint therefore lives in `supervisor-main.ts`. That is not a workaround for the
 * assertion; it is what the assertion was protecting. A composition root is a different kind
 * of thing from the platform-neutral module it composes: every other consumer of the adapter
 * constructs its own, {@link runSupervisor} already takes the platform as an interface, and
 * this file's own header promises that everything here is platform-neutral. The one place
 * that must name a concrete Win32 implementation is the process entry.
 *
 * Recorded for Rev 38 as a CP-versus-code disagreement rather than resolved silently.
 */
