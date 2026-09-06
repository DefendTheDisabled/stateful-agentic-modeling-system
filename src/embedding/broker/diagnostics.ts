/**
 * CP-063 Stage B — the one bounded, content-free diagnostics record under `R` (§7.2b, §4.8
 * item 10, freeze row 5, §13.1a(J)).
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B).
 * Edited by: Partner-Opus 2026-09-06 (Phase-D mid-window patch, §7.2c — the connection
 * counters and their debounced write).
 * Frozen by: §6 freeze row 5 (elector-initializes-under-lease → matching-supervisor-only
 * writer; schema, rotation/size bound, write-failure behaviour, cleanup), §13.1a(J)
 * (directory paths permitted; text, tokens, tensors, vectors and raw errors are not),
 * §13.5.1's privacy row, §4.11.5's record mechanics.
 *
 * ## The question this file exists to answer
 *
 * §13.1a(J) names the cost it is paid against: a broker that may not name its own roots is
 * *"materially harder to diagnose in exactly the situation a user reports — 'embedding
 * silently stopped working'."* By the time anyone asks that question the supervisor is
 * usually **gone**: the worker died, the generation was replaced, or §4.9 idle-exited the
 * whole tree. Every other observable — health, the typed availability event, the live
 * `stderrCounters()` — dies with the process that held it. This record is what survives.
 *
 * ## What Phase D added, and the reading that made it due
 *
 * Stage B answered that question for the **worker**: which binding, how it exited, what the
 * last wire refusal was. It said nothing about the **clients**, and field reading 1 measured
 * the consequence: the record was byte-identical across a fourteen-minute window *including
 * across a served probe connection*, because it was written only on generation and
 * availability events. Live concurrency — Phase D's observable 7, and the input the
 * `BACKGROUND_CLIENT_WAIT_MS` re-adjudication needs — was unobservable from the only artefact
 * that survives the supervisor.
 *
 * §7.2c's seven counters answer it, and `supervisor.ts` writes them on **admit and close**
 * under a debounce (`DIAGNOSTICS_COUNT_DEBOUNCE_MS`). The debounce lives there, not here:
 * see {@link DiagnosticsWriter} for why this module still owns no timer.
 *
 * ## Content-free by construction, not by filtering
 *
 * Every field below is one of: a number, a boolean, a member of a frozen string list, or a
 * **directory path** — the one content-free class §13.1a(J) newly permits. There is no field
 * whose value is composed from peer bytes, a caught exception, a filename, or model input.
 *
 * That is deliberate and it is the same argument `constants.ts`'s `FATAL_CLASSES` makes: a
 * sanitiser *"can only strip the shapes someone thought of … and a green run looks identical
 * whether it caught everything or nothing."* A closed list inverts it — the writer can only
 * emit a value drawn from the list, so the bytes are bounded by construction and a static arm
 * can assert it. Concretely, **the per-event `detail` string that `WorkerHostDiagnosticSink`
 * carries is deliberately NOT recorded here.** Those details are content-free today
 * (`bound=3`, `requested=cpu/q8 reported=webgpu/fp16`), but the field's *type* is an open
 * string, and an open string in a persisted file is exactly the route §13.1a(J) forbids: *"No
 * path-bearing field may become a route for raw-error serialization."* The facts those details
 * carried are first-class fields instead.
 *
 * ## Why the size bound is a real bound and not a vacuous check
 *
 * A fixed-shape record has a computable maximum size, so a cap on it would be a check that
 * cannot fail — the failure class this program has now recorded nine times. Two fields make
 * the bound real: {@link DiagnosticsRecord.runtimeDirectory} is a path, and paths are
 * unbounded in practice; and {@link DiagnosticsRecord.events} is a ring. So
 * {@link writeDiagnostics} first **rotates** (drops the oldest events, counting them), and if
 * the record still will not fit with an empty ring it **refuses the write** and leaves the
 * previous record intact. Both branches are reachable and both are driven by an arm.
 *
 * ## One writer at a time, established by comparison rather than asserted
 *
 * Freeze row 5: *"One successful elector may initialize it under the election lease; after
 * issuance the matching supervisor is sole writer until verified tree death, after which
 * ownership may transfer under the same lease. No client appends concurrently."*
 *
 * The **endpoint is the writer-identity key**, because it is the one per-generation value the
 * elector writes and the supervisor is handed in argv (`supervisor.ts`'s `--endpoint`; the
 * generation number is not passed). {@link claimDiagnostics} therefore reads the record and
 * declines unless the recorded endpoint is its own — the same compare-and-decline shape as
 * §4.11.5's `removeGenerationPairIfMatches`, and for the same reason: *"a slow retiring
 * supervisor whose generation has already been replaced would otherwise delete its
 * successor's live records."* Here it would overwrite its successor's diagnostics with a dead
 * generation's facts, which is worse than having none.
 *
 * Ownership transfer needs no mechanism of its own: the next elector calls
 * {@link initialDiagnostics} under the same lease, and the previous supervisor's claim stops
 * matching. A mechanism that added nothing to that would be unearned (§15.0).
 *
 * ## Deliberately NOT deleted at teardown
 *
 * §4.11.5's teardown removes `token` and `endpoint` because a stale pair is *misleading* — a
 * client would try to reach a supervisor that is gone. A stale diagnostics record is the
 * opposite: it is the only account of why the supervisor is gone, and it is the artefact the
 * support interaction §13.1a(J) prices actually needs. {@link removeDiagnostics} exists for
 * the §14.1 cleanup path and for an operator, and nothing in the normal lifecycle calls it.
 */

import type { SingletonScope } from './custody-backend.js';
import type { AclVerifier, RecordRead } from './failure-record.js';
import { atomicReplace } from './failure-record.js';
import type { FailureReason } from './protocol.js';

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------------- */
/* Schema and bounds                                                          */
/* ------------------------------------------------------------------------- */

export const DIAGNOSTICS_SCHEMA = 'sams.broker.diagnostics/1';
export const DIAGNOSTICS_FILE = 'diagnostics';

/**
 * The serialized ceiling. §4.8 item 10 keeps this file *"deliberately small"*; 4 KiB is one
 * filesystem block and comfortably above the ~1.5 KiB a full ring with an ordinary `R` path
 * produces, so rotation is a response to something abnormal rather than a routine event.
 *
 * PROVISIONAL, like every constant in this program: the fact it bounds is the contract.
 */
export const DIAGNOSTICS_MAX_BYTES = 4_096;

/**
 * How many events the ring holds.
 *
 * Sixteen because the useful window is *one lifecycle episode* — spawn, adopt, release,
 * ready, then whatever went wrong — and a longer history would be a log. This file is not a
 * log: §4.8 item 10 keeps it small, and a record that grows toward a transcript acquires the
 * retention question §13.5.1 exists to keep closed.
 */
export const DIAGNOSTICS_EVENT_CAPACITY = 16;

/**
 * Where {@link DiagnosticsRecord.eventsDropped} saturates.
 *
 * The same reasoning as `WORKER_STDERR_COUNT_CAP_BYTES`: past some volume the exact count
 * stops being a fact worth carrying and becomes a high-cardinality number in a small file.
 * `eventsOverflow` — *"the true total is at least the cap"* — is the fact that matters, and
 * it is one bit.
 */
export const DIAGNOSTICS_DROP_COUNT_CAP = 1_000_000;

/* ------------------------------------------------------------------------- */
/* Closed vocabularies                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Which input produced `R`, as the **elector** derived it — `discovery.ts`'s Rev-40 detector,
 * plus one member this record needs that the formula does not.
 *
 * ## Why the union is restated rather than imported
 *
 * `discovery.ts`'s `RuntimeDirectoryBranch` is the source of truth and this list mirrors it.
 * It is restated for the reason `worker-host.ts` restates `WorkerReadyFacts` — *"the
 * duplication is bounded and deliberate"* — with one addition: an `import type` is erased at
 * runtime but is **still an edge the purity walker traverses** (evidence §23.4), so importing
 * it would add `discovery.js` and its `node:os` closure to the supervisor's recorded runtime
 * population for a four-member string union. Drift is caught at compile time by the coverage
 * assertion in `embedding-broker-diagnostics.test.ts`, which is a `tsc` failure rather than a
 * silent divergence.
 *
 * ## `supplied`, and why the record needs it
 *
 * §4.3's standing hazard is that *"two instances deriving different `R` values still fork the
 * singleton"*, and `discovery.ts` calls it *"the one invariant failure in the design with no
 * detector at any layer."* Recording the branch converts *"two models are resident and I
 * cannot tell why"* into a fact an operator reads off two record sets. But a caller may hand
 * an `R` in that its own environment would not derive — every test does, and so would a
 * future operator override — and labelling that with whatever branch the formula happens to
 * return would be a false attribution. `supplied` says exactly what is known: this `R` did
 * not come from this process's environment.
 */
export const DIAGNOSTICS_BRANCHES = [
  'xdg_state_home',
  'localappdata',
  'home_appdata_local',
  'home_local_state',
  'supplied',
] as const;

export type DiagnosticsBranch = (typeof DIAGNOSTICS_BRANCHES)[number];

/**
 * How the last worker generation ended, as a class rather than a number.
 *
 * The exit **code** is an implementation detail `constants.ts` calls *"incidental"* — *"the
 * class is the contract"* — and a bare integer in a diagnostics file makes every reader
 * re-derive the mapping from source. The classes here are exactly the ones `constants.ts`
 * declares, kept apart for the reason it records: folding `terminal_guard` together with an
 * ordinary protocol violation would make *"an assertion that the worker exited 70 … satisfied
 * by a worker that never consulted the guard at all."*
 */
export const WORKER_EXIT_CLASSES = [
  /** 0 — §4.9's ordinary stop, or a clean shutdown. */
  'clean',
  /** 70 — §4.8a's realm guard reported terminal. Routes to §4.10's device-loss row. */
  'terminal_guard',
  /** 71 — a monitor's `TerminateJobObject`; the causal link §4.11.2 relies on. */
  'monitor_terminated',
  /** 72 — a protocol or framing violation, including a first frame that is not `go`. */
  'protocol',
  /** 73 — an unexpected fatal during worker startup or teardown. */
  'fatal',
  /** 76 — the command line carried no usable profile binding (§3.5.1, B1). */
  'bad_profile',
  /** Any other nonzero code — a native crash, an OS-supplied status. */
  'other',
  /** No exit has been observed, or the code was not available. */
  'unknown',
] as const;

export type WorkerExitClass = (typeof WORKER_EXIT_CLASSES)[number];

/**
 * The exit-code → class mapping, in one place.
 *
 * **The codes arrive as a parameter rather than as an import, and the reason is testability
 * rather than closure hygiene.** `constants.ts` pins six distinct numbers whose *distinctness*
 * is the property that matters — it records at length why `terminal_guard` may not share a
 * code with a framing violation — and a mapping that imported them could only ever be
 * exercised against the six values that happen to be live. Injecting them lets an arm drive a
 * synthetic set, including a deliberately collided one, and show that this function reports
 * what it was given rather than what it remembers. `supervisor.ts` binds `WORKER_EXIT_CODES`
 * to the real constants at the composition site, so production has exactly one source.
 *
 * It is bound there rather than in `constants.ts` for a closure reason: `constants.ts` is
 * imported by `worker.ts`, whose runtime closure `embedding-broker-worker-quiescence`
 * pins — so a `WorkerExitCodes` value there would pull this module, `failure-record.ts`,
 * `protocol.ts` and `node:fs` into the *worker's* population to describe an exit the worker
 * never reads.
 */
export function workerExitClassOf(
  code: number | null | undefined,
  codes: WorkerExitCodes,
): WorkerExitClass {
  if (code === null || code === undefined) return 'unknown';
  if (code === codes.clean) return 'clean';
  if (code === codes.terminalGuard) return 'terminal_guard';
  if (code === codes.monitorTerminated) return 'monitor_terminated';
  if (code === codes.protocol) return 'protocol';
  if (code === codes.fatal) return 'fatal';
  if (code === codes.badProfile) return 'bad_profile';
  return 'other';
}

/**
 * The exit codes {@link workerExitClassOf} classifies against.
 *
 * Injected rather than imported so this module keeps `constants.ts` out of its own closure
 * and so the mapping is drivable with synthetic codes. The composition root supplies
 * {@link WORKER_EXIT_CODES}, which is bound to the real constants.
 */
export interface WorkerExitCodes {
  readonly clean: number;
  readonly terminalGuard: number;
  readonly monitorTerminated: number;
  readonly protocol: number;
  readonly fatal: number;
  readonly badProfile: number;
}

/**
 * The event names this record may carry.
 *
 * **The union of `SupervisorDiagnostic` and `WorkerHostDiagnostic`, restated here and
 * covered by a compile-time assertion in the test.** Importing either would close a module
 * cycle — `supervisor.ts` imports this file — through the two modules that own supervisor
 * identity, in a custody-critical path, to obtain two string unions. `failure-record.ts`
 * records the same judgement about `election.ts`, and `supervisor.ts` records it about
 * `IdleObservable`: *"name the facts the decision needs and the rule stays drivable without
 * pulling the world in."*
 *
 * The coverage assertion is a `Record<SupervisorDiagnostic | WorkerHostDiagnostic, true>`
 * built from this list, so adding an event to either vocabulary without adding it here is a
 * `tsc --noEmit` failure, not a silent gap in the record.
 */
export const DIAGNOSTICS_EVENTS = [
  // SupervisorDiagnostic
  'frame_observed',
  'handshake_failed',
  'connection_admitted',
  'duplicate_connection_refused',
  'pre_handshake_cap_refused',
  'handshake_deadline_closed',
  'endpoint_published',
  'endpoint_refused',
  'worker_custody_deadline',
  'worker_crashed',
  'worker_failed',
  'worker_replacement_started',
  'worker_start_failed',
  'gpu_replacement_retried',
  'gpu_fallback_cpu',
  'gpu_posture_latched',
  'gpu_replacement_refused',
  'generation_pair_retained',
  'retirement_deferred',
  'worker_unavailable',
  // WorkerHostDiagnostic
  'worker_spawned',
  'worker_adopted',
  'nesting_failure',
  'outer_membership_unverified',
  'worker_released',
  'worker_ready',
  'worker_ready_timeout',
  'worker_exited',
  'worker_terminated',
  'worker_death_unverified',
  'stale_frame_rejected',
  'worker_binding_mismatch',
  'replacement_bound_reached',
  'worker_start_unwound',
  'worker_stderr',
] as const;

export type DiagnosticsEventName = (typeof DIAGNOSTICS_EVENTS)[number];

const EVENT_NAMES: ReadonlySet<string> = new Set(DIAGNOSTICS_EVENTS);

/** Which vocabulary the event came from. The two overlap in none of their members today, but
 *  recording the source keeps a future collision from silently reattributing an event. */
export const DIAGNOSTICS_SOURCES = ['supervisor', 'worker'] as const;
export type DiagnosticsSource = (typeof DIAGNOSTICS_SOURCES)[number];

/**
 * §4.6's seven wire failure reasons, as a runtime list.
 *
 * `satisfies` catches a member that is not a `FailureReason`; the test's exhaustive
 * `Record<FailureReason, true>` catches one that is missing. Neither alone is sufficient.
 */
export const DIAGNOSTICS_AVAILABILITY_REASONS = [
  'unavailable',
  'profile_mismatch',
  'invalid_request',
  'queue_full',
  'timeout',
  'worker_failed',
  'model_unavailable',
] as const satisfies readonly FailureReason[];

const AVAILABILITY_REASONS: ReadonlySet<string> = new Set(DIAGNOSTICS_AVAILABILITY_REASONS);

/* ------------------------------------------------------------------------- */
/* The record                                                                 */
/* ------------------------------------------------------------------------- */

export interface DiagnosticsEvent {
  readonly atMs: number;
  readonly source: DiagnosticsSource;
  readonly event: DiagnosticsEventName;
}

export interface DiagnosticsRecord {
  readonly schema: typeof DIAGNOSTICS_SCHEMA;

  /* ---- written once by the elector, under the election lease ---- */

  /** `R`, as a directory path. §13.1a(J) permits exactly this class and no other. */
  readonly runtimeDirectory: string;
  /** Which input produced it — §4.3's forked-singleton detector. */
  readonly runtimeDirectoryBranch: DiagnosticsBranch;
  /** The per-generation endpoint. Not a secret (§4.3: the pipe namespace is enumerable), and
   *  the key that establishes which supervisor may write (see {@link claimDiagnostics}). */
  readonly endpoint: string;
  /** `generationsOpened` after this generation's write-ahead (§4.11.5). */
  readonly supervisorGeneration: number;
  readonly issuedAtMs: number;
  /**
   * Which namespace the singleton objects were actually created in (§4.3 Stage-B).
   *
   * **`null` means not established, and it is not the same as `'local'`.** A `local` value is
   * a measured narrowing — `Global\` was refused, or the SID could not be obtained — which
   * §13.5.1 requires be *"reported to the user as non-delivery of that cross-session clause."*
   * `null` is the absence of a resolution at all, which is what an injected lock produces.
   * Collapsing the two would let a harness that never asked report the fallback as achieved.
   *
   * Written by the elector, which is the only participant that both created the outer job and
   * knows which namespace accepted it; the supervisor reads it rather than re-resolving, for
   * the reason recorded on {@link DiagnosticsRecord.runtimeDirectoryBranch}'s neighbour in
   * `election.ts`.
   */
  readonly singletonScope: SingletonScope | null;

  /* ---- maintained by the matching supervisor ---- */

  readonly writer: 'elector' | 'supervisor';
  readonly updatedAtMs: number;
  /** `<provider>/<dtype>` from the ONE `PROFILE_BINDINGS` table, as READY resolved it. */
  readonly workerBinding: string | null;
  /** Freeze row 4's post-load parity fact. */
  readonly hostLogicalProcessors: number | null;
  /** Freeze row 18's saturating count, given the home §7.2b's row owes it. */
  readonly stderrBytes: number | null;
  readonly stderrOverflow: boolean | null;
  readonly lastWorkerExitClass: WorkerExitClass | null;
  /** The last §4.6 reason this supervisor answered a request with. */
  readonly lastAvailabilityReason: FailureReason | null;

  /* ---- Phase D §7.2c: the connection counters ---- */
  //
  // **Counters rather than ring events, and the live record is why.** Every one of these could
  // have been an entry in `events` instead. The generation-1 field record measured on
  // 2026-09-06 shows what that would cost: a 16-slot ring holding five `frame_observed` /
  // `connection_admitted` pairs and one `worker_ready`, with **`eventsDropped: 265`**. The ring
  // is already saturated by per-frame events, so adding a per-close event would evict the
  // lifecycle history the ring exists to hold — *"what happened just before it stopped"* — to
  // record a quantity a counter states exactly, in one field, for any volume.
  //
  // **Every one is `number | null` and `null` means not established**, on the same reasoning as
  // {@link DiagnosticsRecord.singletonScope}: the elector writes the record before any
  // supervisor has claimed it, and *"no supervisor has flushed yet"* is a different fact from
  // *"zero connections so far."* A reader that saw `0` for the first would report an idle
  // broker where it should report an unclaimed record — and a **previous-generation** record,
  // written before these keys existed, reads `null` for the same honest reason (see
  // {@link validateDiagnosticsObject}'s optional-key rule).

  /** Cumulative §4.4 admitted-state transitions this generation has made. */
  readonly connectionsAdmitted: number | null;
  /** Admitted connections open at the moment of the write. */
  readonly connectionsLive: number | null;
  /** Accepted-but-not-yet-admitted connections at the moment of the write — the population
   *  §4.4's cap bounds. */
  readonly preHandshakeLive: number | null;
  /**
   * High-water mark of {@link connectionsLive} over the generation.
   *
   * **The load-bearing one for observable 7.** The two instantaneous counts are sampled at
   * write time, so a burst that opens and closes inside one debounce window is invisible to
   * them; a high-water mark survives the gap. Concurrency is what the
   * `BACKGROUND_CLIENT_WAIT_MS` re-adjudication needs, and a sampled instantaneous count is
   * exactly the instrument that would report *"one client"* for a machine that ran four.
   */
  readonly peakLive: number | null;
  /** Cumulative §4.4 pre-handshake cap refusals. */
  readonly capRefusals: number | null;
  /**
   * Of {@link capRefusals}, how many had the typed `busy` frame **successfully written**.
   *
   * **Not a second name for the refusal, and the difference is the one §b7 measured.** A cap
   * refusal whose frame never leaves the socket is indistinguishable, to the peer, from a dead
   * endpoint: `client.ts` maps a bare close to `unreachable`, `discovery.ts` maps that to
   * `endpoint_unreachable`, and that is a DD-10 repair trigger against a **live, healthy**
   * supervisor. `capRefusals - busyFramesDelivered` is therefore the count of refusals that
   * carry that exposure, and it is the field's whole warrant: a counter that could only ever
   * equal `capRefusals` would be an assertion that cannot fail.
   *
   * The current construction delivered 1,825 of 1,825 on the real path, so the expected value
   * in the field is equality — which is a **result**, not a tautology, and this pair is what
   * makes it one.
   */
  readonly busyFramesDelivered: number | null;
  /**
   * Cumulative connections closed by §4.4's 5,000 ms handshake deadline.
   *
   * **This is the supervisor's analogue of a connect timeout, and it is deliberately not
   * named one.** A client that times out *connecting* never reaches this process, so the
   * supervisor cannot count it; `client.ts` holds that fact in memory and is explicitly not a
   * writer of this record. A `connectTimeouts` field here could only ever be zero. What the
   * supervisor genuinely observes is a peer that connected and did not finish the handshake,
   * which is a different population and is this.
   */
  readonly handshakeTimeouts: number | null;

  /* ---- the bounded ring ---- */

  readonly events: readonly DiagnosticsEvent[];
  /** Saturating at {@link DIAGNOSTICS_DROP_COUNT_CAP}. */
  readonly eventsDropped: number;
  readonly eventsOverflow: boolean;
}

/**
 * The keys every record must carry, in every direction. **Eighteen since Stage B**, where
 * `singletonScope` was added.
 *
 * The count is normative in the CP (§7.2b, §13.5.1, §6 freeze row 5 all say *"17 keys"*), so
 * this is a CP-text divergence owed at the next revision, not a silent widening — it is
 * disclosed in the Stage-B evidence report rather than absorbed here.
 */
export const DIAGNOSTICS_REQUIRED_KEYS = [
  'endpoint', 'events', 'eventsDropped', 'eventsOverflow', 'hostLogicalProcessors',
  'issuedAtMs', 'lastAvailabilityReason', 'lastWorkerExitClass', 'runtimeDirectory',
  'runtimeDirectoryBranch', 'schema', 'singletonScope', 'stderrBytes', 'stderrOverflow',
  'supervisorGeneration', 'updatedAtMs', 'workerBinding', 'writer',
] as const;

/**
 * Phase D §7.2c's seven connection counters — **required of every write, optional on read.**
 *
 * ## Why the asymmetry, and why it is not a weakening of the fail-closed rule
 *
 * The schema is unchanged (`sams.broker.diagnostics/1`), so a record written by the *previous*
 * generation is a valid record that predates these keys. It is also, in the field, the record
 * an operator or an evidence pass is holding right now: a running supervisor keeps the code it
 * loaded, so generation N goes on writing eighteen keys while generation N+1's reader expects
 * twenty-five. Under a single exact key-set rule that record reads `malformed` — and
 * `malformed` is the strongest thing this module can say, reserved for *"do not believe any
 * field here."* Reporting a perfectly good generation-1 record that way would destroy the one
 * artefact §13.1a(J) is paid for, in the exact situation it was bought for.
 *
 * So the read is tolerant in **one direction only**: a listed counter may be absent, and it
 * reads `null` — the same value the elector writes and every consumer already handles. Nothing
 * else is relaxed. An unknown key is still `malformed`; a counter that is *present* is still
 * type-checked to a non-negative integer; every pre-existing key is still required. There is no
 * `??` and no coercion, so a missing counter can never surface as `0` or `NaN`.
 *
 * The **write** requires all twenty-five, because this build knows every one of them and a
 * record it emits without one is a bug in this file rather than an older generation's honest
 * output. That is the pass-3 lesson applied in the direction it was learned: validate the bytes
 * that are about to be written.
 */
export const DIAGNOSTICS_COUNTER_KEYS = [
  'busyFramesDelivered', 'capRefusals', 'connectionsAdmitted', 'connectionsLive',
  'handshakeTimeouts', 'peakLive', 'preHandshakeLive',
] as const;

/**
 * The full key set this build writes. **Twenty-five since Phase D §7.2c.**
 *
 * The CP-text divergence noted on {@link DIAGNOSTICS_REQUIRED_KEYS} widens with it: the CP says
 * *"17 keys"*, Stage B made it 18, and this makes it 25. Owed at Rev 51, disclosed rather than
 * absorbed.
 */
export const DIAGNOSTICS_KEYS = [
  ...DIAGNOSTICS_REQUIRED_KEYS, ...DIAGNOSTICS_COUNTER_KEYS,
] as const;

const KNOWN_KEY_SET: ReadonlySet<string> = new Set(DIAGNOSTICS_KEYS);

/* ------------------------------------------------------------------------- */
/* Initialization — the elector's one write, under the lease                  */
/* ------------------------------------------------------------------------- */

export interface DiagnosticsIssuance {
  readonly runtimeDirectory: string;
  readonly runtimeDirectoryBranch: DiagnosticsBranch;
  readonly endpoint: string;
  readonly supervisorGeneration: number;
  /** §4.3 Stage-B. `null` when the lease resolved no namespace — see the record's field. */
  readonly singletonScope: SingletonScope | null;
  readonly nowMs: number;
}

/** The record an elector writes immediately before spawning (§4.11.5 step 3½). */
export function initialDiagnostics(issuance: DiagnosticsIssuance): DiagnosticsRecord {
  return {
    schema: DIAGNOSTICS_SCHEMA,
    runtimeDirectory: issuance.runtimeDirectory,
    runtimeDirectoryBranch: issuance.runtimeDirectoryBranch,
    endpoint: issuance.endpoint,
    supervisorGeneration: issuance.supervisorGeneration,
    issuedAtMs: issuance.nowMs,
    singletonScope: issuance.singletonScope,
    writer: 'elector',
    updatedAtMs: issuance.nowMs,
    workerBinding: null,
    hostLogicalProcessors: null,
    stderrBytes: null,
    stderrOverflow: null,
    lastWorkerExitClass: null,
    lastAvailabilityReason: null,
    // `null`, not `0`. The elector has admitted nothing and counted nothing; a zero here would
    // be this record asserting an idle broker on behalf of a supervisor that has not yet
    // claimed it. See the counters' own note on the record.
    connectionsAdmitted: null,
    connectionsLive: null,
    preHandshakeLive: null,
    peakLive: null,
    capRefusals: null,
    busyFramesDelivered: null,
    handshakeTimeouts: null,
    events: [],
    eventsDropped: 0,
    eventsOverflow: false,
  };
}

/**
 * Which branch to record for an `R` this process did not derive.
 *
 * Takes the derivation as a pair of values rather than calling `discovery.ts`, for the
 * closure reason on {@link DIAGNOSTICS_BRANCHES}. The comparison is case-insensitive with
 * trailing separators normalized, matching `adapter-win32.ts`'s `jobNameFor` and
 * `runtimeDirectoryIdentity`'s case folding — two spellings of one Windows path are one
 * directory, and reporting them as a fork would be a false positive in the detector that
 * exists to find real ones.
 */
export function branchFor(
  runtimeDirectoryInUse: string,
  derived: { readonly path: string; readonly branch: DiagnosticsBranch },
): DiagnosticsBranch {
  const normalize = (p: string): string => p.replace(/[\\/]+$/u, '').toLowerCase();
  return normalize(runtimeDirectoryInUse) === normalize(derived.path) ? derived.branch : 'supplied';
}

/* ------------------------------------------------------------------------- */
/* Reading — fail closed, exactly as `failure-record.ts` does                  */
/* ------------------------------------------------------------------------- */

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isNullableCount = (v: unknown): boolean => v === null || isCount(v);
const isNullableBoolean = (v: unknown): boolean => v === null || typeof v === 'boolean';

function parseEvents(value: unknown): readonly DiagnosticsEvent[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length > DIAGNOSTICS_EVENT_CAPACITY) return null;
  const out: DiagnosticsEvent[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const o = entry as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    if (keys.length !== 3 || keys[0] !== 'atMs' || keys[1] !== 'event' || keys[2] !== 'source') return null;
    if (!isCount(o.atMs)) return null;
    if (typeof o.event !== 'string' || !EVENT_NAMES.has(o.event)) return null;
    if (o.source !== 'supervisor' && o.source !== 'worker') return null;
    out.push({ atMs: o.atMs, source: o.source, event: o.event as DiagnosticsEventName });
  }
  return out;
}

/**
 * Read the record. Three-way, never nullable — `failure-record.ts` states the reason and it
 * applies unchanged here: *"a nullable record invites `?? …` at the call site, which is
 * precisely the optimistic parse"* the fail-closed rule exists to prevent. A malformed
 * diagnostics record must not read as *"nothing has happened"*.
 */
export function readDiagnostics(dir: string, verifyAcl?: AclVerifier): RecordRead<DiagnosticsRecord> {
  const path = join(dir, DIAGNOSTICS_FILE);
  if (!existsSync(path)) return { status: 'absent' };
  if (verifyAcl && !verifyAcl(path)) return { status: 'malformed', detail: 'overbroad acl' };

  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    return { status: 'malformed', detail: `unreadable: ${(error as Error).name}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'malformed', detail: 'not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'malformed', detail: 'not a JSON object' };
  }
  return validateDiagnosticsObject(parsed as Record<string, unknown>, 'read');
}

/**
 * The whole schema check, over a parsed object rather than a file.
 *
 * **Shared by the read AND the write path, and that sharing is a repair rather than a
 * tidiness.** It was originally reachable only from {@link readDiagnostics}, and the
 * adversarial arm in `stage-b/harness/b5/diagnostics-scan.ts` measured the consequence: a
 * caller that cast past the closed-union parameter types could put a sentinel into
 * `workerBinding` and into the event ring, and `writeDiagnostics` **persisted those bytes**.
 * The record then failed closed on read — so no consumer was misled — but §13.5.1 forbids
 * application-level *output* of content, not merely its consumption, and the bytes were on
 * disk. A read-side guard cannot discharge a clause about what is written.
 *
 * Validating here means the same closed vocabularies gate both directions, from one
 * expression, so the two cannot drift.
 *
 * `mode` is the **only** difference between the two directions, and it governs one rule: on
 * `'write'` the Phase-D counters are required, on `'read'` they may be absent and read `null`.
 * See {@link DIAGNOSTICS_COUNTER_KEYS} for why the tolerance exists and why it is confined to
 * absence. Everything else — the unknown-key rejection, every type check, every closed
 * vocabulary — is one expression evaluated identically in both directions, which is what stops
 * a read-side and a write-side schema from drifting apart.
 */
function validateDiagnosticsObject(
  o: Record<string, unknown>,
  mode: 'read' | 'write',
): RecordRead<DiagnosticsRecord> {
  // Membership rather than a sorted-array comparison, because the rule is no longer "equal
  // sets": unknown keys are refused, required keys must be present, and the counters are
  // required only on write. Stating it as three predicates keeps each one legible and keeps
  // the failure `detail` a key of this module's own schema — content-free by construction.
  const actual = Object.keys(o);
  if (actual.some((k) => !KNOWN_KEY_SET.has(k))) return { status: 'malformed', detail: 'key set' };
  const present: ReadonlySet<string> = new Set(actual);
  for (const k of DIAGNOSTICS_REQUIRED_KEYS) {
    if (!present.has(k)) return { status: 'malformed', detail: 'key set' };
  }
  if (mode === 'write') {
    for (const k of DIAGNOSTICS_COUNTER_KEYS) {
      if (!present.has(k)) return { status: 'malformed', detail: 'key set' };
    }
  }
  if (o.schema !== DIAGNOSTICS_SCHEMA) return { status: 'malformed', detail: 'stale or unknown schema' };

  if (typeof o.runtimeDirectory !== 'string' || o.runtimeDirectory.length === 0) {
    return { status: 'malformed', detail: 'runtimeDirectory' };
  }
  if (typeof o.runtimeDirectoryBranch !== 'string'
    || !(DIAGNOSTICS_BRANCHES as readonly string[]).includes(o.runtimeDirectoryBranch)) {
    return { status: 'malformed', detail: 'runtimeDirectoryBranch' };
  }
  if (typeof o.endpoint !== 'string' || o.endpoint.length === 0 || o.endpoint.length > 256) {
    return { status: 'malformed', detail: 'endpoint' };
  }
  if (!isCount(o.supervisorGeneration)) return { status: 'malformed', detail: 'supervisorGeneration' };
  if (!isCount(o.issuedAtMs)) return { status: 'malformed', detail: 'issuedAtMs' };
  // A closed two-value vocabulary plus `null`. Written out rather than tested against a
  // runtime array because `SingletonScope` is a type-only import here: an array would be a
  // second statement of the same vocabulary, free to drift from the union it mirrors.
  if (o.singletonScope !== null && o.singletonScope !== 'global' && o.singletonScope !== 'local') {
    return { status: 'malformed', detail: 'singletonScope' };
  }
  if (o.writer !== 'elector' && o.writer !== 'supervisor') return { status: 'malformed', detail: 'writer' };
  if (!isCount(o.updatedAtMs)) return { status: 'malformed', detail: 'updatedAtMs' };
  // **Shape-validated, not merely length-bounded.** `DiagnosticsSnapshot.workerBinding` is the
  // one open `string` this record accepts, and the composition only ever passes
  // `formatProfileBinding` output — but a type that *permits* arbitrary text is the route
  // §13.1a(J) forbids ("no path-bearing field may become a route for raw-error
  // serialization"), and a length bound alone would admit 64 characters of anything. Bounding
  // it here means a record carrying text in this field fails closed on the authoritative
  // path, exactly as every other field does.
  if (o.workerBinding !== null
    && (typeof o.workerBinding !== 'string' || !/^[a-z0-9_]+\/[a-z0-9_]+$/u.test(o.workerBinding))) {
    return { status: 'malformed', detail: 'workerBinding' };
  }
  if (!isNullableCount(o.hostLogicalProcessors)) return { status: 'malformed', detail: 'hostLogicalProcessors' };
  if (!isNullableCount(o.stderrBytes)) return { status: 'malformed', detail: 'stderrBytes' };
  if (!isNullableBoolean(o.stderrOverflow)) return { status: 'malformed', detail: 'stderrOverflow' };
  if (o.lastWorkerExitClass !== null
    && (typeof o.lastWorkerExitClass !== 'string'
      || !(WORKER_EXIT_CLASSES as readonly string[]).includes(o.lastWorkerExitClass))) {
    return { status: 'malformed', detail: 'lastWorkerExitClass' };
  }
  if (o.lastAvailabilityReason !== null
    && (typeof o.lastAvailabilityReason !== 'string' || !AVAILABILITY_REASONS.has(o.lastAvailabilityReason))) {
    return { status: 'malformed', detail: 'lastAvailabilityReason' };
  }
  // The Phase-D counters. **An absent key and a present-but-wrong one are different failures**:
  // absence is an older generation's honest record and yields `null`; a present value that is
  // not a non-negative integer is corruption and fails closed like every other field. Read
  // through `counterAt`, which is the one place that distinction is expressed — there is no
  // `??` at a use site, so a missing counter cannot become `0` or `NaN` by arithmetic.
  for (const k of DIAGNOSTICS_COUNTER_KEYS) {
    if (present.has(k) && !isNullableCount(o[k])) return { status: 'malformed', detail: k };
  }
  const counterAt = (k: (typeof DIAGNOSTICS_COUNTER_KEYS)[number]): number | null =>
    (present.has(k) ? (o[k] as number | null) : null);

  const events = parseEvents(o.events);
  if (events === null) return { status: 'malformed', detail: 'events' };
  if (!isCount(o.eventsDropped)) return { status: 'malformed', detail: 'eventsDropped' };
  if (typeof o.eventsOverflow !== 'boolean') return { status: 'malformed', detail: 'eventsOverflow' };

  return {
    status: 'ok',
    record: {
      schema: DIAGNOSTICS_SCHEMA,
      runtimeDirectory: o.runtimeDirectory,
      runtimeDirectoryBranch: o.runtimeDirectoryBranch as DiagnosticsBranch,
      endpoint: o.endpoint,
      supervisorGeneration: o.supervisorGeneration,
      issuedAtMs: o.issuedAtMs,
      singletonScope: o.singletonScope as SingletonScope | null,
      writer: o.writer,
      updatedAtMs: o.updatedAtMs,
      workerBinding: o.workerBinding as string | null,
      hostLogicalProcessors: o.hostLogicalProcessors as number | null,
      stderrBytes: o.stderrBytes as number | null,
      stderrOverflow: o.stderrOverflow as boolean | null,
      lastWorkerExitClass: o.lastWorkerExitClass as WorkerExitClass | null,
      lastAvailabilityReason: o.lastAvailabilityReason as FailureReason | null,
      connectionsAdmitted: counterAt('connectionsAdmitted'),
      connectionsLive: counterAt('connectionsLive'),
      preHandshakeLive: counterAt('preHandshakeLive'),
      peakLive: counterAt('peakLive'),
      capRefusals: counterAt('capRefusals'),
      busyFramesDelivered: counterAt('busyFramesDelivered'),
      handshakeTimeouts: counterAt('handshakeTimeouts'),
      events,
      eventsDropped: o.eventsDropped,
      eventsOverflow: o.eventsOverflow,
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Writing — rotate, then refuse; never a partial record                      */
/* ------------------------------------------------------------------------- */

export type DiagnosticsWrite =
  | { readonly status: 'written'; readonly bytes: number; readonly eventsDropped: number }
  /** The record will not fit even with an empty ring. The PREVIOUS record is left intact. */
  | { readonly status: 'refused'; readonly reason: 'too_large'; readonly bytes: number }
  /**
   * The record does not satisfy the schema, so **nothing is written**.
   *
   * Reached only by a caller that cast past the closed-union parameter types — which is
   * exactly the case the adversarial scan found reaching disk before this existed. The
   * `detail` is the failing field name from the shared validator: content-free by
   * construction, because it is a key of this module's own schema.
   */
  | { readonly status: 'refused'; readonly reason: 'invalid_record'; readonly detail: string }
  /** The atomic replace threw — a full disk, a revoked ACL, a vanished `R`. */
  | { readonly status: 'refused'; readonly reason: 'io_error' };

const saturate = (n: number): { value: number; overflow: boolean } =>
  n >= DIAGNOSTICS_DROP_COUNT_CAP
    ? { value: DIAGNOSTICS_DROP_COUNT_CAP, overflow: true }
    : { value: n, overflow: false };

/**
 * Bring a record within {@link DIAGNOSTICS_MAX_BYTES} by dropping the **oldest** events.
 *
 * Oldest-first because the ring's diagnostic value is the tail: the question is *"what
 * happened just before it stopped"*, and dropping the newest would answer the opposite one.
 *
 * Exported so the bound is drivable without a filesystem — the size rule and the I/O are
 * different failure modes and a test that could only reach the first through the second could
 * not attribute its own result.
 */
export function fitDiagnostics(record: DiagnosticsRecord): { record: DiagnosticsRecord; bytes: number } {
  let current = record;
  let serialized = JSON.stringify(current);
  while (Buffer.byteLength(serialized, 'utf8') > DIAGNOSTICS_MAX_BYTES && current.events.length > 0) {
    const dropped = saturate(current.eventsDropped + 1);
    current = {
      ...current,
      events: current.events.slice(1),
      eventsDropped: dropped.value,
      eventsOverflow: current.eventsOverflow || dropped.overflow,
    };
    serialized = JSON.stringify(current);
  }
  return { record: current, bytes: Buffer.byteLength(serialized, 'utf8') };
}

/**
 * Write the record, rotating first and refusing rather than truncating.
 *
 * **Refusal leaves the previous record in place, and that is the deliberate direction.** A
 * truncated diagnostics file would be *malformed* on the next read — which the fail-closed
 * parser correctly reports, but at the cost of destroying the last good account of the
 * system. The previous record is stale; a destroyed one is nothing. `failure-record.ts` makes
 * the same call about the fsync before its rename: a renamed-but-empty record *"would present
 * as `malformed` (safe) but would also destroy a good prior record (not safe)."*
 */
export function writeDiagnostics(dir: string, record: DiagnosticsRecord): DiagnosticsWrite {
  const fitted = fitDiagnostics(record);
  if (fitted.bytes > DIAGNOSTICS_MAX_BYTES) {
    return { status: 'refused', reason: 'too_large', bytes: fitted.bytes };
  }

  // **Validate the BYTES that are about to be written, not the object that was handed over.**
  // Round-tripping through JSON is the point rather than an inefficiency: it checks exactly
  // what will land on disk, after `fitDiagnostics` has rotated the ring, and it catches a
  // value that only a cast could have introduced. The record is bounded at 4 KiB, so the cost
  // is a few microseconds against a clause about what this file may contain.
  //
  // `'write'` requires the Phase-D counters, unlike the tolerant read: this build knows all
  // twenty-five keys, so a record it emits without one is a defect here rather than an older
  // generation's honest output.
  const serialized = JSON.stringify(fitted.record);
  const check = validateDiagnosticsObject(JSON.parse(serialized) as Record<string, unknown>, 'write');
  if (check.status !== 'ok') {
    return {
      status: 'refused',
      reason: 'invalid_record',
      detail: check.status === 'malformed' ? check.detail : 'absent',
    };
  }

  try {
    atomicReplace(dir, DIAGNOSTICS_FILE, serialized);
  } catch {
    // The error object is deliberately not inspected: §13.5.1 forbids raw-error output, and
    // this module's whole warrant is that it cannot emit one. The caller learns the class.
    return { status: 'refused', reason: 'io_error' };
  }
  return { status: 'written', bytes: fitted.bytes, eventsDropped: fitted.record.eventsDropped };
}

/** §14.1's cleanup path and an operator's. **Nothing in the normal lifecycle calls this** —
 *  see the header on why teardown deliberately leaves the record behind. */
export function removeDiagnostics(dir: string): void {
  rmSync(join(dir, DIAGNOSTICS_FILE), { force: true });
}

/* ------------------------------------------------------------------------- */
/* The supervisor's claim and its bounded updates                             */
/* ------------------------------------------------------------------------- */

/**
 * What the composition root reads off the live host and supervisor at flush time.
 *
 * **Pulled at flush rather than pushed on change**, so this module imports neither
 * `supervisor.ts` nor `worker-host.ts` and the record cannot drift from what those objects
 * actually report — a pushed value is a copy, and a copy is right until someone forgets a
 * call site.
 */
export interface DiagnosticsSnapshot {
  readonly workerBinding: string | null;
  readonly hostLogicalProcessors: number | null;
  readonly stderrBytes: number | null;
  readonly stderrOverflow: boolean | null;
  readonly lastWorkerExitClass: WorkerExitClass | null;
  readonly lastAvailabilityReason: FailureReason | null;

  /* ---- Phase D §7.2c ---- */
  //
  // **Required, not optional, and that is the wiring assertion.** `observe` spreads this over
  // the record, so an optional member a composition root forgot would leave the counters at
  // their elector-written `null` for the life of the generation — the exact symptom field
  // reading 1 diagnosed, silently reintroduced. Required members make forgetting one a
  // `tsc --noEmit` failure at the composition site instead of an absence nobody can see.
  readonly connectionsAdmitted: number | null;
  readonly connectionsLive: number | null;
  readonly preHandshakeLive: number | null;
  readonly peakLive: number | null;
  readonly capRefusals: number | null;
  readonly busyFramesDelivered: number | null;
  readonly handshakeTimeouts: number | null;
}

/** Why a supervisor may not write. Content-free; never reaches a peer. */
export type DiagnosticsClaimRefusal =
  /** No record under `R` — this supervisor was not started by an elector that wrote one. */
  | 'absent'
  /** The record failed the fail-closed parse. Never silently re-initialized here: only an
   *  elector under the lease may create one, and a supervisor that repaired it would become a
   *  second writer of the file whose whole property is having one. */
  | 'malformed'
  /** The recorded endpoint is not this supervisor's — a later election has already issued. */
  | 'superseded';

export type DiagnosticsClaim =
  | { readonly status: 'claimed'; readonly writer: DiagnosticsWriter }
  | { readonly status: 'refused'; readonly reason: DiagnosticsClaimRefusal };

/**
 * Claim writership of the record under `R`, or decline.
 *
 * Freeze row 5's *"the matching supervisor is sole writer"*, established by comparison rather
 * than asserted: the endpoint in the record must be the one this process was launched with.
 * See the header for why that key and not the generation number.
 */
export function claimDiagnostics(
  dir: string,
  endpoint: string,
  nowMs: () => number,
  verifyAcl?: AclVerifier,
): DiagnosticsClaim {
  const read = readDiagnostics(dir, verifyAcl);
  if (read.status === 'absent') return { status: 'refused', reason: 'absent' };
  if (read.status === 'malformed') return { status: 'refused', reason: 'malformed' };
  if (read.record.endpoint !== endpoint) return { status: 'refused', reason: 'superseded' };
  return { status: 'claimed', writer: new DiagnosticsWriter(dir, read.record, nowMs) };
}

/**
 * The matching supervisor's bounded writer.
 *
 * **It owns no timer and flushes nothing on its own.** Events accumulate in memory and reach
 * the file only when the composition root calls {@link flush} at a named lifecycle point.
 * That is a deliberate bound on I/O — a supervisor answering a burst of `queue_full` must not
 * fsync a file per refusal — and it has a stated consequence: **the record can lag the live
 * process by up to one lifecycle event.** The alternative, a debounce timer, would put a
 * clock inside a module whose every other operation is a pure function of its inputs.
 *
 * **Phase D §7.2c adds a debounced connection-driven flush and that judgement is unchanged**:
 * the debounce lives in `supervisor.ts`'s composition root, which already owns `nowMs` and the
 * process's timers, and it reaches this class through the same {@link flush} call every
 * lifecycle point uses. This module gained seven fields and no clock.
 */
export class DiagnosticsWriter {
  private record: DiagnosticsRecord;
  private lastWrite: DiagnosticsWrite | null = null;
  private writeFailures = 0;

  constructor(
    private readonly dir: string,
    claimed: DiagnosticsRecord,
    private readonly nowMs: () => number,
  ) {
    this.record = { ...claimed, writer: 'supervisor' };
  }

  /** Append one event to the ring, evicting the oldest when full. In memory only. */
  note(source: DiagnosticsSource, event: DiagnosticsEventName): void {
    const events = [...this.record.events, { atMs: this.nowMs(), source, event }];
    let dropped = this.record.eventsDropped;
    let overflow = this.record.eventsOverflow;
    while (events.length > DIAGNOSTICS_EVENT_CAPACITY) {
      events.shift();
      const s = saturate(dropped + 1);
      dropped = s.value;
      overflow = overflow || s.overflow;
    }
    this.record = { ...this.record, events, eventsDropped: dropped, eventsOverflow: overflow };
  }

  /** Fold a snapshot of the live host and supervisor into the record. In memory only. */
  observe(snapshot: DiagnosticsSnapshot): void {
    this.record = { ...this.record, ...snapshot };
  }

  /** Write. The one point at which this module touches the filesystem. */
  flush(): DiagnosticsWrite {
    this.record = { ...this.record, updatedAtMs: this.nowMs() };
    const result = writeDiagnostics(this.dir, this.record);
    if (result.status === 'written') {
      // Adopt the rotated counters, or the next flush re-drops the same events and the count
      // climbs by the ring length each time — a counter that reports rotation pressure that
      // is not happening.
      this.record = {
        ...this.record,
        events: this.record.events.slice(this.record.events.length - Math.min(
          this.record.events.length,
          DIAGNOSTICS_EVENT_CAPACITY,
        )),
        eventsDropped: result.eventsDropped,
      };
    } else {
      this.writeFailures += 1;
    }
    this.lastWrite = result;
    return result;
  }

  /**
   * What this writer has observed about its own writes.
   *
   * Exposed in memory rather than recorded in the file for the obvious reason: a write
   * failure is precisely the condition under which the file cannot be updated to say so.
   */
  status(): { readonly lastWrite: DiagnosticsWrite | null; readonly writeFailures: number } {
    return { lastWrite: this.lastWrite, writeFailures: this.writeFailures };
  }

  /** The in-memory record, for an arm that needs to see an update before a flush. */
  snapshot(): DiagnosticsRecord {
    return this.record;
  }
}
