/**
 * CP-063 Stage B — the one bounded, content-free diagnostics record under `R` (§7.2b, §4.8
 * item 10, freeze row 5, §13.1a(J)).
 *
 * Authored: Partner-Opus 2026-09-04 (CP-063 Rev 43, Stage-B).
 * Edited by: Partner-Opus 2026-09-06 (Phase-D mid-window patch, §7.2c — the connection
 * counters and their debounced write).
 * Edited by: Partner-Opus 2026-09-06 (Phase-D mid-window patch 2, §7.2c — the generation
 * transition log, and `frame_observed` counted instead of ringed).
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
 * §7.2c's counters answer it, and `supervisor.ts` writes them on **admit and close**
 * under a debounce (`DIAGNOSTICS_COUNT_DEBOUNCE_MS`). The debounce lives there, not here:
 * see {@link DiagnosticsWriter} for why this module still owns no timer.
 *
 * ## What reading 1b added, and why a counter was not enough a second time
 *
 * Reading 1b found the broker on **generation 3** with two transitions that had happened
 * between 12:58 and 14:07 and whose reasons were *unrecoverable*: `R/generations` is a
 * counter, so it establishes that a generation ended and nothing whatever about why. Idle
 * retirement, a monitor's custody kill, a client-observed vanish and the launching parent's
 * exit are four different diagnoses with four different remedies, and the artefact that
 * survives the supervisor could not distinguish them.
 *
 * {@link DiagnosticsRecord.generationTransitions} is the answer, and it has one property the
 * rest of this record does not: **it is carried ACROSS generations.** Every other field
 * describes the generation that wrote it, and {@link initialDiagnostics} resets them all. A
 * transition log that reset would answer *"why did THIS generation start"* — never *"why did
 * the LAST one end"*, which is the question. So the elector reads the outgoing record and
 * carries its list forward under the same 8-entry bound.
 *
 * ## The ring stops being a frame log
 *
 * The same reading measured `eventsDropped: 265` across five connections in **3 m 37 s**. The
 * 16-slot ring exists for *"what happened just before it stopped"* and was holding nothing but
 * `frame_observed` — one entry per inbound frame — so the lifecycle history it is for was
 * evicted within seconds of any traffic. `frame_observed` now leaves the ring and is counted
 * ({@link DiagnosticsRecord.framesObserved}) instead, which is the same trade §7.2c already
 * made for the connection counts: a quantity a counter states exactly does not belong in a
 * bounded history. `eventsDropped` consequently becomes a measure of real **lifecycle**
 * overflow rather than of ordinary traffic.
 *
 * The event stays in {@link DIAGNOSTICS_EVENTS} and the reader goes on accepting it. That is
 * not an oversight: the record on disk in the field **right now** is full of them, and a
 * vocabulary narrowed to what this build writes would report that record `malformed` — the
 * same artefact-destroying mistake the counters' read-tolerance was written to avoid.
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

/* ------------------------------------------------------------------------- */
/* Generation transitions — the log `R/generations` could not be              */
/* ------------------------------------------------------------------------- */

/**
 * Why a generation ended, began, or was replaced.
 *
 * ## What `generation` means on an entry, once, so no reader has to infer it
 *
 * **Always the SUPERVISOR generation the entry belongs to** — the number `R/generations`
 * counts and {@link DiagnosticsRecord.supervisorGeneration} carries. Some reasons describe
 * that generation's own start or end (`elected`, `idle_retirement`, `failure_bound`,
 * `repair_by_client`); the rest describe a **worker** replacement decided *inside* it
 * (`custody_deadline`, `crash`, `terminal_guard`, `replaced_gpu_retry`, `replaced_cpu_latch`).
 * One field with two meanings would be the defect this comment exists to prevent, so it has
 * one: the supervisor generation. Which kind of transition it was is carried by the reason,
 * which is a closed list a reader can switch on.
 *
 * ## Which of these this build actually writes
 *
 * Stated because absence must not be read as evidence — the dead-knob failure this project has
 * already recorded once, where seven config constants were tested at resolution and never at
 * consumption.
 *
 * | Reason | Written by | Site |
 * |---|---|---|
 * | `elected` | the elector, at issuance | `election.ts` |
 * | `repair_by_client` | the elector, when it was handed a lease | `election.ts` (§4.11.3 step 4) |
 * | `unknown` | the elector, for a predecessor that recorded no end | `election.ts` |
 * | `idle_retirement` | the supervisor, at teardown | `runSupervisor` |
 * | `failure_bound` | the supervisor, at teardown | `runSupervisor` |
 * | `custody_deadline` | the supervisor, on §4.10's hang remedy | `worker_custody_deadline` |
 * | `crash` | the supervisor, on an unexpected death | `worker_crashed` |
 * | `terminal_guard` | the supervisor, on an unexpected death that exited 70 | `worker_crashed` |
 * | `replaced_gpu_retry` | the supervisor, at §4.10's one GPU retry | `gpu_replacement_retried` |
 * | `replaced_cpu_latch` | the supervisor, when the posture latches | `gpu_posture_latched` |
 * | **`parent_exit`** | **NOTHING IN THIS BUILD** | see below |
 *
 * **`parent_exit` is a reader-facing member with no writer, deliberately.** It was one of the
 * four candidate explanations for reading 1b's unrecorded transitions, and the same field test
 * then *ruled it out* for the current build: the fresh generation demonstrably survived its
 * launching parent's exit. Nothing watches the parent, so nothing can record it. It is kept in
 * the vocabulary because this list gates a **persisted** record in both directions — a future
 * build that learns to detect the condition must be able to write it without a schema change,
 * and this build's reader must not reject a record that does. A transition that would have been
 * `parent_exit` is recorded by the elector as `unknown` today, which is truthful.
 */
export const GENERATION_TRANSITION_REASONS = [
  'gpu_service_failed',
  'gpu_recovery_wait',
  /** A successor was issued. The one entry every generation's record begins with. */
  'elected',
  /** §4.9: no accepted dispatch for the idle window; the supervisor retired cleanly. */
  'idle_retirement',
  /** §4.10: the replacement bound was exhausted, so the supervisor gave up and exited. */
  'failure_bound',
  /** §4.11.3: a client held the lease and terminated the prior tree before this issuance. */
  'repair_by_client',
  /** §4.10 / DD-20: a dispatch passed the custody deadline and the worker tree was killed. */
  'custody_deadline',
  /** §4.10's crash row: the worker died unexpectedly. */
  'crash',
  /** The worker died unexpectedly having exited 70 — §4.8a's realm guard, not a mere crash. */
  'terminal_guard',
  /** §4.10's one GPU retry: the replacement was started on the GPU again. */
  'replaced_gpu_retry',
  /** A second GPU death in the window: posture latched, the replacement is CPU. */
  'replaced_cpu_latch',
  /** The supervisor's launching parent exited. **No writer in this build** — see above. */
  'parent_exit',
  /** A transition happened and no participant could classify it. Written by the elector for a
   *  predecessor that left no account of its own end. */
  'unknown',
] as const;

export type GenerationTransitionReason = (typeof GENERATION_TRANSITION_REASONS)[number];

const TRANSITION_REASONS: ReadonlySet<string> = new Set(GENERATION_TRANSITION_REASONS);

/**
 * How many transitions the log holds.
 *
 * Eight because the useful window is *the recent generation history* — reading 1b was looking
 * two transitions back — and because this list, unlike the event ring, is **carried across
 * generations** and so has no natural reset to bound it. A longer one would turn the file into
 * the log §4.8 item 10 keeps it from being.
 */
export const GENERATION_TRANSITION_CAPACITY = 8;

export interface GenerationTransition {
  /** The supervisor generation this entry is about. See {@link GENERATION_TRANSITION_REASONS}. */
  readonly generation: number;
  /**
   * **`atMs`, not `at` — a deliberate naming deviation from the requested shape.**
   *
   * Every other instant in this record carries the unit in its name (`issuedAtMs`,
   * `updatedAtMs`, `DiagnosticsEvent.atMs`), and a bare `at` beside them in the same JSON
   * object is an invitation to read one of them as seconds. The suffix is the whole defence
   * against that, and it costs two characters.
   */
  readonly atMs: number;
  readonly reason: GenerationTransitionReason;
  /**
   * The worker exit class attending the transition, where one is known.
   *
   * Absent rather than `'unknown'` when nothing is known, because the two are different: the
   * class `unknown` is a *measured* outcome (an exit was observed and its code was not
   * available), and absence is that nothing was measured at all. Collapsing them would let a
   * transition nobody classified report a classification.
   */
  readonly exitClass?: WorkerExitClass;
  /**
   * The pid of the **broker-tree** process that recorded this transition.
   *
   * ## Why a pid is admissible here at all
   *
   * It is an OS-assigned integer with no relation to text, tokens or vectors, and this system
   * already treats one as non-secret: `protocol.ts` puts `{pid, startTime}` on the wire as *"a
   * self-report for §5's one-connection-per-plugin-process registry"*. It is not the class
   * §13.1a(J) restricts.
   *
   * ## The boundary, and why it is structural rather than a rule to remember
   *
   * **Only the broker's own tree.** A supervisor recording its own transition writes
   * `process.pid`, which *is* the broker's root in-tree process by construction. The elector
   * writes **no** `byPid` at all, because the elector is a client — an OpenCode instance, a
   * user process — and its pid is exactly what must never land here. The two writers are
   * different call sites in different files, so the boundary is where the code is, not a
   * condition someone has to evaluate correctly.
   *
   * ## What it is for
   *
   * The orphan question, which reading 1b had to answer by hand against a process listing. A
   * retired generation's supervisor pid is the handle for *"is it actually gone?"* — and unlike
   * most facts about a dead process, a pid stays checkable while the hazard (an orphan that did
   * not die) is exactly the case where the process is still there to find.
   */
  readonly byPid?: number;
}

const TRANSITION_REQUIRED_KEYS = ['atMs', 'generation', 'reason'] as const;
const TRANSITION_KEY_SET: ReadonlySet<string> = new Set([...TRANSITION_REQUIRED_KEYS, 'byPid', 'exitClass']);

/**
 * Append a transition, bounded and de-duplicated. **Pure**, so the two rules below are drivable
 * without a supervisor, an elector or a filesystem.
 *
 * ## Consecutive-duplicate suppression, and why it is earned rather than tidy
 *
 * A worker that crash-loops emits one `crash` per episode, and §4.10 permits episodes to repeat
 * for as long as replacements keep starting. Eight of them would evict every generation entry
 * from this list — **reintroducing, at a smaller scale, the exact flooding that made
 * `eventsDropped: 265` and cost this record its lifecycle history.** Writing the same
 * transition twice in a row adds nothing a reader can use, so it is not written; the multiplicity
 * is what the event ring carries, and the ring now has room for it.
 *
 * The comparison is over **every** field, not just the reason, so a second `crash` carrying a
 * different exit class is a different fact and is kept. That is what stops the guard from
 * silently discarding a real change of state.
 */
export function appendTransition(
  list: readonly GenerationTransition[],
  entry: GenerationTransition,
): readonly GenerationTransition[] {
  const newest = list.at(-1);
  if (newest !== undefined
    && newest.generation === entry.generation
    && newest.reason === entry.reason
    && newest.exitClass === entry.exitClass
    && newest.byPid === entry.byPid) {
    return list;
  }
  const next = [...list, entry];
  // Oldest-first, the same direction {@link fitDiagnostics} drops events: the question is what
  // happened most recently, so dropping the newest would answer the opposite one.
  return next.length > GENERATION_TRANSITION_CAPACITY
    ? next.slice(next.length - GENERATION_TRANSITION_CAPACITY)
    : next;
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
  'gpu_service_failed',
  'gpu_recovery_wait',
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
  'worker_trim_failed',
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
  /**
   * Cumulative inbound frames this generation has observed — **the ring's replacement for
   * `frame_observed`.**
   *
   * The event it replaces fired once per frame and, at 16 slots, evicted the lifecycle history
   * the ring exists to hold within seconds of any traffic (`eventsDropped: 265` over 3 m 37 s,
   * reading 1b). A counter states the same quantity exactly, in one field, for any volume.
   *
   * **Deliberately NOT a flush trigger.** The other counters notify on change and are written
   * under the §7.2c debounce; this one is not, because a per-frame notification would move the
   * flooding from the ring to the filesystem — two fsyncs per 250 ms for as long as the broker
   * is busy — which is the same defect wearing different clothes. It rides along on the next
   * connection-driven or lifecycle flush, so it lags by at most one such event, and it is a
   * cumulative total rather than a rate, so lag costs a reader nothing.
   */
  readonly framesObserved: number | null;

  /* ---- Phase D §7.2c: the transition log, the one field carried ACROSS generations ---- */

  /**
   * The last {@link GENERATION_TRANSITION_CAPACITY} generation transitions, oldest first.
   *
   * **Carried forward by {@link initialDiagnostics}, which resets every other field.** That
   * asymmetry is the feature: a log that reset at issuance would say why this generation
   * started and never why the last one ended, and the second is the question reading 1b could
   * not answer.
   *
   * Absent on read yields `[]` rather than `null`, unlike the counters. The distinction the
   * counters preserve — *"not established"* against *"measured as zero"* — has no analogue
   * here: an empty list and an absent one both say *no transition is recorded in this record*,
   * which is equally true of an older generation's file and of a build that had nothing to
   * write. There is no third state for a `null` to name.
   */
  readonly generationTransitions: readonly GenerationTransition[];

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
  'framesObserved', 'handshakeTimeouts', 'peakLive', 'preHandshakeLive',
] as const;

/**
 * Every key **required of a write and optional on a read** — the counters plus the transition
 * log.
 *
 * `generationTransitions` joins them in mid-window patch 2 by the same argument that admitted
 * the counters: a generation still running patch-1 code writes a valid 25-key record, and this
 * build's reader must not condemn it. Its absence yields `[]` where a counter's yields `null` —
 * see {@link DiagnosticsRecord.generationTransitions} for why the two defaults differ.
 */
export const DIAGNOSTICS_TOLERATED_KEYS = [
  ...DIAGNOSTICS_COUNTER_KEYS, 'generationTransitions',
] as const;

/**
 * The full key set this build writes. **Twenty-seven since Phase D mid-window patch 2.**
 *
 * The CP-text divergence noted on {@link DIAGNOSTICS_REQUIRED_KEYS} widens with it: the CP says
 * *"17 keys"*, Stage B made it 18, patch 1 made it 25, and this makes it **27** — 18 required,
 * 8 counters, 1 transition log. Owed at Rev 51, disclosed rather than absorbed.
 */
export const DIAGNOSTICS_KEYS = [
  ...DIAGNOSTICS_REQUIRED_KEYS, ...DIAGNOSTICS_TOLERATED_KEYS,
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

  /* ---- Phase D mid-window patch 2: what the OUTGOING record is allowed to leave behind ---- */
  //
  // **All optional, and all of them only readable by the elector.** The three below are the
  // whole of what survives a generation, and every one is a fact about the record being
  // REPLACED. They are passed as data rather than read from disk here so this function stays a
  // pure function of its inputs — the property that lets the carry-forward, the bound and the
  // de-duplication all be driven without a filesystem.

  /**
   * The outgoing record's {@link DiagnosticsRecord.generationTransitions}, or `[]`/omitted if
   * there was no readable predecessor. Carried into the new record under the same bound.
   */
  readonly priorTransitions?: readonly GenerationTransition[];
  /** The outgoing record's {@link DiagnosticsRecord.supervisorGeneration}, if it was readable. */
  readonly priorGeneration?: number | null;
  /** The outgoing record's {@link DiagnosticsRecord.lastWorkerExitClass} — the predecessor's
   *  last known state, and often the only surviving hint at why it is gone. */
  readonly priorWorkerExitClass?: WorkerExitClass | null;
  /**
   * The caller held the election lease when it called, which is §4.11.3's monitor-repair path.
   *
   * **This is the one thing about a killed predecessor that is genuinely knowable, and it is
   * knowable structurally rather than by inference.** `election.ts` records that a handed-in
   * lease means the caller is *"by construction, inside §4.11.3 — whose steps 1-2 are 'obtain a
   * three-valued tree-liveness result' and 'terminate … and verify every descendant dead'."* So
   * the predecessor did not merely vanish: this client killed it, and no other election path
   * can say so. Everything else about an unrecorded end is `unknown`, honestly.
   */
  readonly priorRepairedByCaller?: boolean;
}

/**
 * Reasons that constitute a supervisor generation's **own end**, as opposed to a worker
 * replacement decided inside it.
 *
 * Used for exactly one decision: whether the outgoing generation left an account of how it
 * ended. A carried-forward `crash` says a worker died; it does not say the supervisor stopped,
 * and treating it as one would suppress the `unknown` entry that is the only record a killed
 * generation gets.
 */
const SUPERVISOR_END_REASONS: ReadonlySet<GenerationTransitionReason> = new Set([
  'idle_retirement', 'failure_bound', 'repair_by_client', 'parent_exit', 'unknown',
]);

/**
 * The record an elector writes immediately before spawning (§4.11.5 step 3½).
 *
 * ## It appends between one and three transitions, and each one is gated
 *
 * 1. **The predecessor's end**, when the prior record named a generation that left no
 *    supervisor-end entry of its own. `repair_by_client` when this caller did the killing (it
 *    knows), `unknown` otherwise — carrying the predecessor's last worker exit class, which is
 *    frequently the only surviving evidence. Gated on the absence of a self-recorded end so a
 *    generation that retired cleanly is not also reported as unexplained.
 * 2. **`elected`**, always. It is what converts *"the counter moved"* into *"a generation began
 *    at this instant"*, and it is the entry that makes an otherwise unrecorded transition
 *    visible at all.
 *
 * **No `byPid` on either.** The elector is a client — an OpenCode instance — and its pid is
 * precisely the class {@link GenerationTransition.byPid} excludes. The supervisor writes its
 * own; this function cannot, and structurally does not.
 */
export function initialDiagnostics(issuance: DiagnosticsIssuance): DiagnosticsRecord {
  let transitions: readonly GenerationTransition[] = issuance.priorTransitions ?? [];

  const priorGeneration = issuance.priorGeneration ?? null;
  if (priorGeneration !== null
    && !transitions.some((t) => t.generation === priorGeneration && SUPERVISOR_END_REASONS.has(t.reason))) {
    transitions = appendTransition(transitions, {
      generation: priorGeneration,
      atMs: issuance.nowMs,
      reason: issuance.priorRepairedByCaller === true ? 'repair_by_client' : 'unknown',
      // Omitted, not `'unknown'`, when the predecessor never recorded one — see the field.
      ...(issuance.priorWorkerExitClass != null ? { exitClass: issuance.priorWorkerExitClass } : {}),
    });
  }

  transitions = appendTransition(transitions, {
    generation: issuance.supervisorGeneration,
    atMs: issuance.nowMs,
    reason: 'elected',
  });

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
    framesObserved: null,
    // NOT null and not reset — the one field that survives a generation. See the record's field
    // and the gated appends above.
    generationTransitions: transitions,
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
 * The transition log's parse, held to exactly the standard {@link parseEvents} is.
 *
 * The two optional members are the only structural difference, and they are handled by key-set
 * membership plus a per-key type check rather than by an exact key-count comparison. An exact
 * count would have to enumerate four permitted shapes; membership states the rule once.
 */
function parseTransitions(value: unknown): readonly GenerationTransition[] | null {
  if (!Array.isArray(value)) return null;
  if (value.length > GENERATION_TRANSITION_CAPACITY) return null;
  const out: GenerationTransition[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const o = entry as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.some((k) => !TRANSITION_KEY_SET.has(k))) return null;
    for (const k of TRANSITION_REQUIRED_KEYS) if (!(k in o)) return null;
    if (!isCount(o.generation)) return null;
    if (!isCount(o.atMs)) return null;
    if (typeof o.reason !== 'string' || !TRANSITION_REASONS.has(o.reason)) return null;
    // Present-and-wrong is a rejection; absent is the honest omission the field documents.
    // `'exitClass' in o` rather than `!== undefined`, so an explicit `undefined` — which
    // `JSON.parse` cannot produce but a cast can — is refused rather than read as absence.
    if ('exitClass' in o
      && (typeof o.exitClass !== 'string' || !(WORKER_EXIT_CLASSES as readonly string[]).includes(o.exitClass))) {
      return null;
    }
    if ('byPid' in o && (!isCount(o.byPid) || o.byPid === 0)) return null;
    out.push({
      generation: o.generation,
      atMs: o.atMs,
      reason: o.reason as GenerationTransitionReason,
      ...('exitClass' in o ? { exitClass: o.exitClass as WorkerExitClass } : {}),
      ...('byPid' in o ? { byPid: o.byPid as number } : {}),
    });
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
    for (const k of DIAGNOSTICS_TOLERATED_KEYS) {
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
  // CP-stm-108 (ISC 16072): '-' is admitted in the provider part because the llama bindings
  // (`llamacpp-cuda/q8_0`, `llamacpp-cuda-linux/q8_0`, `llamacpp-vulkan/q8_0`) render with one; refusing them
  // froze the 8B realm's record at its first worker READY and lost every idle-retirement transition.
  if (o.workerBinding !== null
    && (typeof o.workerBinding !== 'string' || !/^[a-z0-9_-]+\/[a-z0-9_]+$/u.test(o.workerBinding))) {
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

  // The transition log, under the same absence rule and the same present-but-wrong rejection.
  // A patch-1 record has no such key and reads `[]`; a key that is present and not a well-formed
  // bounded list of closed-vocabulary entries is corruption and fails closed by its own name.
  let transitions: readonly GenerationTransition[] = [];
  if (present.has('generationTransitions')) {
    const parsed = parseTransitions(o.generationTransitions);
    if (parsed === null) return { status: 'malformed', detail: 'generationTransitions' };
    transitions = parsed;
  }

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
      framesObserved: counterAt('framesObserved'),
      generationTransitions: transitions,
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
 * Bring a record within {@link DIAGNOSTICS_MAX_BYTES} by dropping the **oldest** events, and
 * then, only if that was not enough, the oldest transitions.
 *
 * Oldest-first in both passes because the diagnostic value is the tail: the question is *"what
 * happened just before it stopped"*, and dropping the newest would answer the opposite one.
 *
 * ## Why events go first, and why transitions go at all
 *
 * The order states the retention hierarchy: the ring is a recent sample and is designed to be
 * dropped; the transition log is the generation history and is carried across generations. So
 * every event is spent before the first transition is.
 *
 * But transitions are **not** exempt, and the alternative is why. Mid-window patch 2 added up
 * to eight entries — a few hundred bytes — to a record already bounded at 4 KiB, and a
 * sufficiently long `R` could put an otherwise-writable record over. Refusal leaves the
 * *previous* record intact, which is right when the choice is between stale and destroyed, and
 * wrong when the choice is between stale-forever and complete-minus-its-oldest-transition. A
 * record that silently stopped updating because a new field would not fit is a worse failure
 * than a shorter history, and it is the failure this second pass exists to prevent.
 *
 * Dropped transitions are **not** counted into `eventsDropped`: that field is the ring's, and a
 * reader diagnosing ring pressure from a number the transition log had contributed to would be
 * reading a fault that did not occur. The evidence that this happened is the list being shorter
 * than the generations the record spans, which is visible in the list itself.
 *
 * Exported so the bound is drivable without a filesystem — the size rule and the I/O are
 * different failure modes and a test that could only reach the first through the second could
 * not attribute its own result.
 */
export function fitDiagnostics(record: DiagnosticsRecord): { record: DiagnosticsRecord; bytes: number } {
  let current = record;
  let serialized = JSON.stringify(current);
  const tooBig = (): boolean => Buffer.byteLength(serialized, 'utf8') > DIAGNOSTICS_MAX_BYTES;

  while (tooBig() && current.events.length > 0) {
    const dropped = saturate(current.eventsDropped + 1);
    current = {
      ...current,
      events: current.events.slice(1),
      eventsDropped: dropped.value,
      eventsOverflow: current.eventsOverflow || dropped.overflow,
    };
    serialized = JSON.stringify(current);
  }

  // The last resort. Reached only with the ring already empty.
  while (tooBig() && current.generationTransitions.length > 0) {
    current = { ...current, generationTransitions: current.generationTransitions.slice(1) };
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
  readonly framesObserved: number | null;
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

  /**
   * Record a generation transition. In memory only, bounded and de-duplicated by
   * {@link appendTransition}.
   *
   * **Separate from {@link note}, and not merely because the payload differs.** An event is a
   * *thing that happened* and is disposable — the ring drops the oldest under pressure, and it
   * is the ring's whole design that it should. A transition is the record's durable spine: it
   * is carried across generations, {@link fitDiagnostics} does not rotate it, and a reader is
   * entitled to treat the list as the generation history rather than as a recent sample. Two
   * different retention contracts cannot share one method.
   *
   * `byPid` is the caller's to supply and the caller's to justify — see the field. Every call
   * site in this codebase that supplies one is a supervisor passing its own `process.pid`.
   */
  noteTransition(entry: GenerationTransition): void {
    this.record = {
      ...this.record,
      generationTransitions: appendTransition(this.record.generationTransitions, entry),
    };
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
