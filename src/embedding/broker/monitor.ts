/**
 * CP-063 Stage A — the client-side monitor role (§4.11.3's ordered sequence).
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A pass 3).
 * Frozen by: §4.11.3 (the ordered repair sequence and the stable-snapshot re-probe),
 * §4.11.4 (what is NOT repaired, and the Windows deletion of stale-endpoint removal),
 * §4.11.2 (tree addressing), §4.11.5/§4.11.6 (successor election under the same lock).
 *
 * ## There is no custodian process — clients ARE the monitor
 *
 * §4.11.3: *"Clients act collectively as the monitor; there is no separate custodian
 * process."* So this module is not a service; it is one ordered decision an ordinary client
 * makes after its own discovery has already failed in a specific way.
 *
 * ## The single most important property: repair is HARD to reach, deliberately
 *
 * §4.11.4 states the invariant this module exists to protect: *"A **mutually proven,
 * responsive** endpoint is not repaired by a monitor."* Killing a live supervisor out from
 * under other clients is the failure mode, and every gate below narrows the path to it.
 * There are **four** gates, and they are not redundant:
 *
 *   1. **Triage (pre-lock).** An exhaustive switch over the discovery outcomes; three are
 *      eligible and each is admitted for a reason the CP states (see {@link triage}).
 *   2. **The lock.** *"under which token/endpoint rotation cannot proceed"* — this is what
 *      makes the snapshot stable, and what stops two clients repairing concurrently.
 *   3. **The generation pair, re-read under the lock.** Absent means the generation retired
 *      between discovery and now: `endpoint_vanished`, release, terminate nothing.
 *   4. **Two consecutive NON-SERVING observations against an unchanged pair**, separated by a
 *      gap chosen to exceed the benign window the entrance can produce.
 *
 * Only an observation that survives all four enters destructive repair.
 *
 * ## The Stage-B triage set, and why each member is here
 *
 * Stage A admitted `unproven_peer` alone. Stage B admits three, under §4.10's user ruling
 * that *"a worker restart/repair seems logical to attempt for those occurrences in which it
 * can/should be effective recovery."* {@link triage} carries the per-member argument; the
 * set is:
 *
 *   - `unproven_peer` — §4.11.3's original: a peer that answers but cannot produce a valid
 *     `proof_s`, *"otherwise an endpoint squatter could answer forever and make election
 *     repair unreachable."*
 *   - `endpoint_unreachable` — records name an endpoint that accepted nothing. §4.3 excludes
 *     it from auto-start *precisely* so it lands here.
 *   - `not_ready` while STUCK `draining` — §4.11.4's intended wedged-worker signal, admitted
 *     by the clock rather than by the state.
 *
 * And the refusals: `no_supervisor` (cold start), `records_unusable` (§4.11.5 fails closed),
 * `supervisor_starting` (a 137 MB model load is not a failure), `draining_within_window` (a
 * termination in progress), `endpoint_busy` — a peer that answered §4.4's typed capacity
 * refusal, which is a statement that it is **alive and working** — and
 * `endpoint_connect_timeout`, a connect the client abandoned at its own bound, which is a
 * statement about **nothing at all**. The last two are refused for opposite reasons and the
 * pair is worth holding together: one because the peer spoke, the other because it never had
 * the chance to.
 *
 * ## Answering this file's own asymmetric-cost argument, because Stage B took the other side
 *
 * Through Rev 46 this header argued the conservative reading, in these words: *"the cost of
 * the other reading is asymmetric: electing one unnecessary supervisor is recoverable, while
 * terminating a live tree is not."* And beside it: *"Widening this set is how a monitor
 * acquires licence to kill a healthy supervisor."* Both sentences were right, the set was
 * widened anyway, and the Stage-B audit found the warning had been **stated and never
 * answered** — two independent lenses reaching a live, healthy supervisor that this module
 * would terminate. The argument is answered here rather than deleted, because deleting it
 * would remove the reasoning a future widening has to defeat.
 *
 * **The asymmetry is real and is not disputed.** What was wrong was the premise that the
 * three-valued tree instrument was sufficient to bound it. It is not: `treeLiveness` answers
 * *custody membership*, and `alive` is what a healthy supervisor and a hung one both report.
 * Liveness is not health, so an instrument that discriminates dead from alive cannot
 * discriminate hung from serving, and it was the only gate between two failed probes and
 * `terminateTree`.
 *
 * **What bounds it now** is that three routes by which a *healthy* supervisor could present as
 * non-serving have been addressed at their source — **two closed, one narrowed**, and which is
 * which is stated below — so the two-observation rule sees load and retirement as the benign
 * events they are:
 *
 *   - **At its connection cap**, a supervisor now answers §4.4's typed `busy` refusal instead
 *     of destroying the socket, so a live-but-loaded peer classifies `endpoint_busy` and is
 *     refused at triage. Previously it reached the client as `endpoint_unreachable` —
 *     indistinguishable from a dead endpoint — which was the audit's B-1. **Narrowed, not
 *     closed:** `refuseAtCap`'s own failure path still degrades to a bare close when the frame
 *     cannot be written within {@link BUSY_REFUSAL_DRAIN_MS} — deliberately, since a refusal
 *     that cannot be delivered must not become a stuck socket — and that reaches the client as
 *     `'peer closed'` → `unreachable` from a live supervisor. Measured at **0 of 1,825** real
 *     refusals once the post-write close was removed (evidence §b7), but a rate is not a
 *     closure: on this route **M-3 below is the remaining gate**, not the typed refusal.
 *   - **While retiring**, a supervisor now holds the election lease *before* it closes its
 *     endpoint, so the endpoint-down/pair-present state is no longer observable under the
 *     lock at all. Previously every §4.9 idle exit passed through it, and a client arriving
 *     inside that window would terminate an orderly-retiring supervisor and elect a successor
 *     beside it — two live model owners, the adversarial lens's FINDING 1.
 *   - **Duplicate identity refusal after proof** is closed by CP-stm-079: C-A1 shares one
 *     compatible client per realm; C-A2 classifies post-proof closes and outbound faults as
 *     `proven_peer_closed`, refused at triage and at either under-lock probe. This protection
 *     works even when an older broker owns the endpoint; it needs no new wire frame.
 *   - **Authenticated health-version skew** is `protocol_incompatible` (CP-107 M3),
 *     refused at triage and either re-probe. Other framing/schema faults remain suspicious.
 *   - **Under the lock**, an absent pair is `endpoint_vanished` for every entrance — as it
 *     always has been, because the paired read precedes the probe. Stated here as a standing
 *     protection rather than as a Stage-B gain, because it is one.
 *   - **The re-probe gap for the `endpoint_unreachable` entrance exceeds
 *     {@link HANDSHAKE_DEADLINE_MS}**, so no single handshake-deadline saturation can span
 *     both probes. Defence in depth for the cap route's narrowed residual above.
 *
 * The residual is stated rather than dissolved: a supervisor genuinely wedged for longer than
 * these windows is terminated, which is what DD-10 is *for*. The claim is not that termination
 * became impossible — it is that being **retiring** is no longer spellable as being dead at all,
 * and being **busy** is spellable as being dead only through the narrowed residual named above,
 * which M-3 then has to see twice.
 *
 * ## `unreachable` UNDER the lock, and what actually gates it
 *
 * §4.11.3: *"**Only** a proof failure under that stable snapshot enters destructive repair"*,
 * and its `endpoint_vanished` clause: *"monitor repair does not manufacture licence to kill or
 * elect from endpoint absence."*
 *
 * **The absent-pair protection is not new and is not claimed as new.** `probeUnderLock` reads
 * the generation pair *before* it probes, so an absent pair short-circuits to
 * `settleNonDestructive` and releases without either probe outcome being consulted — for every
 * entrance, in every revision. No trigger has ever been able to terminate on an absent pair.
 *
 * **What Stage B removed is an additional, trigger-keyed release**, reached only when the pair
 * was still PRESENT, both under-lock probes returned `unreachable`, and the entrance was
 * `unproven_peer`. That combination now proceeds to the tree instrument. **This is a widening
 * of destructive repair**, and naming it as one is the point: its warrant is not that the
 * clause always meant this, but that the two ways a *healthy* supervisor could produce a
 * present-pair/silent-endpoint observation have been addressed at source — and **not
 * symmetrically**: the lease-first retirement **closes** its route by mechanism, while §4.4's
 * typed `busy` refusal **narrows** rather than closes its own, leaving M-3 as that route's
 * remaining gate (see *"What bounds it now"* above). The widening is safe **in composition**,
 * not locally — delete either and this becomes the defect the audit found.
 *
 * Recorded as an interpretive divergence resolved, not silently: §4.11.3's paragraph and
 * §13.5.1's DD-10 row pointed opposite ways for an unreachable endpoint. Keying the release on
 * the pair's absence, and letting a present pair proceed, is the reading that discharges the
 * DD-10 row without giving any entrance licence to kill on absence.
 *
 * ## Windows omits step 3, and it is omitted rather than left inert
 *
 * §4.11.3's step 3 removes a stale socket file; §4.11.4 makes it **POSIX-only** and says why
 * the deletion is explicit: *"An implementer who kept the Windows removal step would not
 * obviously fail — the step would simply never find anything."* A step that silently never
 * fires is indistinguishable from a step that is broken, so Stage A (Windows-only, §7.2a)
 * does not carry it.
 */

import { HANDSHAKE_DEADLINE_MS, TREE_TERMINATION_EXIT_CODE } from './constants.js';
// The custody **interface** module, never a binding module (§7.2a). This keeps `monitor.ts`
// platform-neutral: `adapter.ts`'s `selectCustodyBackend()` is what refuses an unsupported
// platform, and nothing here acquires an FFI import.
import type { BrokerCustodyBackend, LinuxModelOwnerProof } from './custody-backend.js';
import type { DiscoveryFailure, ProbeFn } from './discovery.js';
import { withGenerationPair } from './discovery.js';
import type { AclVerifier } from './failure-record.js';
import type {
  ElectionDependencies,
  ElectionLock,
  ElectionOutcome,
  LockHandle,
} from './election.js';
import { elect } from './election.js';
import type { ExecutionProvider } from './execution-profile.js';
import type { HealthObject } from './protocol.js';

/* ------------------------------------------------------------------------- */
/* The destructive half, injected                                             */
/* ------------------------------------------------------------------------- */

/**
 * §4.11.3 steps 1–2, expressed as platform semantics.
 *
 * Injected for the reason `election.ts` injects its lock and `discovery.ts` its probe: the
 * **ordering** and the **platform primitive** fail differently, and an ordering provable
 * only through real process termination is an ordering whose branches are mostly untested.
 * §9.1 items 11/12 still require the real `CustodyBackend` against real trees — this makes
 * the *sequence* provable, not the primitive.
 *
 * The real implementation consumes `custody-backend.ts` (`deriveTreeAddress` →
 * `openTreeByAddress` → `terminate`), and **never a binding module directly** (§7.2a).
 */
export interface MonitorTreeOps {
  /** Linux only: exact last-owner proof, not a boolean assertion of death. */
  modelOwnerProof?(): LinuxModelOwnerProof | null;
  /**
   * §4.11.3 step 1: *"verify whether the supervisor process and its tree are alive."*
   *
   * Three-valued rather than boolean. `unavailable` means the question could not be
   * answered — which must **not** collapse into `false`, because "no tree found" would then
   * license electing a successor beside a tree that may still be running, and §4.11.3's
   * whole point is *"rather than risking two live model owners."*
   */
  treeLiveness(runtimeDirectory: string): Promise<'alive' | 'dead' | 'unavailable'>;

  /**
   * §4.11.3 step 2: force-terminate by the §4.11.2 addressing mechanism and **verify every
   * descendant dead**.
   *
   * `deathVerified` is separate from `terminated` deliberately. §4.11.2 records that a
   * setter's return value is not evidence — an A0 probe reported custody that had never been
   * configured — so "the terminate call returned" and "every descendant is observably gone"
   * are different claims and are carried as different fields.
   */
  terminateTree(runtimeDirectory: string): Promise<{
    readonly terminated: boolean;
    readonly deathVerified: boolean;
    readonly detail?: string;
  }>;
}

/**
 * The REAL {@link MonitorTreeOps}, over the platform custody backend.
 *
 * This is the implementation the interface's own note describes — *"consumes
 * `custody-backend.ts` (`deriveTreeAddress` → `openTreeByAddress` → `terminate`), and never a
 * binding module directly."* It takes the {@link CustodyBackend} **interface**, so this module
 * acquires no binding import and stays platform-neutral; `adapter.ts`'s
 * `selectCustodyBackend()` is what refuses an unsupported platform.
 *
 * **Until this existed, `monitor.ts`'s destructive half was injected in every test**, and
 * evidence §18.7 carried the standing caveat that item 9's chain *"reaches admission and
 * descriptor parity, not termination."* This is what closes that gap: the same decision
 * sequence, driven against real process trees.
 *
 * ## `treeLiveness` — why job-object existence is the liveness question on Windows
 *
 * The outer job is created by the electing client, its handle duplicated into the supervisor,
 * and the client's own handle closed (§4.11.1a steps 1-6), so **the supervisor is the sole
 * handle owner**. When it dies, the last handle closes, `KILL_ON_JOB_CLOSE` fires, and the
 * kernel destroys the named object — after which `openTreeByAddress` reports `tree_not_found`.
 * So "the named job still exists" *is* "the tree is still alive" under this topology, and it
 * needs no PID, which is exactly §4.11.2's requirement that termination never address a
 * remembered PID.
 *
 * **The honest limit**, stated because it is the kind of thing that silently decays: this
 * infers liveness from the custody object rather than enumerating live processes. It is sound
 * *because* of the handle-ownership choreography above; an implementation that let any other
 * process hold an outer-job handle would break the inference without breaking a test.
 *
 * **The monitor's own probe must not become the thing keeping the tree alive**, so every
 * successful open is disposed before returning — including on the failure paths.
 */
export function createCustodyTreeOps(
  backend: BrokerCustodyBackend,
  /**
   * Bound on verified death, forwarded to `terminate`. Omitted keeps the backend's
   * {@link TREE_DEATH_VERIFICATION_MS} default.
   *
   * A client-initiated repair supplies a shorter one, because the default 60 s is a *custody*
   * bound and this call sits on a caller's request path. Shortening it does not weaken the
   * guarantee: an unverified death still returns `termination_unverified`, which §4.11.3 turns
   * into `repair_incomplete` with **no successor started**. The trade is a repair that
   * sometimes gives up and retries on the next request, never one that elects beside a tree it
   * failed to bury.
   */
  deathVerificationMs?: number,
): MonitorTreeOps {
  if (backend.platform === 'linux') {
    return {
      async treeLiveness(runtimeDirectory) {
        if (runtimeDirectory !== backend.runtimeDirectory) return 'unavailable';
        const live = backend.modelOwnerLiveness();
        return live === 'unknown' ? 'unavailable' : live;
      },
      async terminateTree(runtimeDirectory) {
        if (runtimeDirectory !== backend.runtimeDirectory) return { terminated: false, deathVerified: false };
        const safe = await backend.repair(deathVerificationMs);
        return { terminated: safe, deathVerified: safe };
      },
      modelOwnerProof: () => backend.modelOwnerProof(),
    };
  }
  return {
    async treeLiveness(runtimeDirectory: string): Promise<'alive' | 'dead' | 'unavailable'> {
      const address = await backend.deriveTreeAddress(runtimeDirectory);
      // The address could not even be derived: the question is unanswered, NOT answered "no".
      // Collapsing this into `dead` would elect a successor beside a possibly-live tree.
      if (!address.ok) return 'unavailable';

      const opened = await backend.openTreeByAddress(address.value);
      if (!opened.ok) {
        return opened.failure.reason === 'tree_not_found' ? 'dead' : 'unavailable';
      }
      // Opened — so a handle owner survives. Release ours immediately: holding it would keep
      // the job object alive and make every later probe report `alive` regardless of truth.
      await opened.value.dispose();
      return 'alive';
    },

    async terminateTree(runtimeDirectory: string): Promise<{
      readonly terminated: boolean;
      readonly deathVerified: boolean;
      readonly detail?: string;
    }> {
      const address = await backend.deriveTreeAddress(runtimeDirectory);
      if (!address.ok) {
        return { terminated: false, deathVerified: false, detail: `address: ${address.failure.reason}` };
      }

      const opened = await backend.openTreeByAddress(address.value);
      if (!opened.ok) {
        return { terminated: false, deathVerified: false, detail: `open: ${opened.failure.reason}` };
      }

      try {
        const killed = await opened.value.terminate(
          TREE_TERMINATION_EXIT_CODE,
          ...(deathVerificationMs === undefined ? [] : [{ deathVerificationMs }] as const),
        );
        if (killed.ok) return { terminated: true, deathVerified: true };

        // **The two fields are kept distinct, and this is the branch that needs them.**
        // §4.11.2: *"a setter's return value is not evidence"* — an A0 probe reported custody
        // that had never been configured. `termination_unverified` is the backend saying the
        // terminate call went through but the job did NOT report zero live processes; that is
        // `terminated` without `deathVerified`, and §4.11.3 turns it into
        // `repair_incomplete` with NO successor started (DD-10). Any other failure means the
        // termination itself did not happen. Collapsing the two would let an unverified death
        // license a replacement — the two-live-model-owners case §4.11.3 forbids.
        const unverified = killed.failure.reason === 'termination_unverified';
        return {
          terminated: unverified,
          deathVerified: false,
          detail: `terminate: ${killed.failure.reason}`,
        };
      } finally {
        await opened.value.dispose();
      }
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Outcomes                                                                   */
/* ------------------------------------------------------------------------- */

/** Why the monitor never took the lock. Each is a §4.11.3/§4.11.4 refusal, not an error. */
export type NotApplicableReason =
  /** §4.11.4 — proven, responsive and SERVING. Never repaired. */
  | 'peer_proven_responsive'
  /** Ordinary cold start. */
  | 'no_supervisor'
  /** §4.11.5 fails closed; not a licence to terminate. */
  | 'records_unusable'
  /**
   * §4.7 — proven, and coming up. `starting` is a supervisor loading a 137 MB model, not a
   * failure; §4.7's bounded wait is the answer and terminating it would convert every cold
   * start into a kill.
   */
  | 'supervisor_starting'
  /**
   * §4.10 — `draining`, but INSIDE its window rather than stuck in it.
   *
   * *"The custody-deadline `draining` state is a window, not a permanent condition. It begins
   * when that deadline fires and ends when worker-tree termination returns with verified
   * death."* Idle shutdown is a second, entirely normal producer. A monitor that repaired on
   * the first `draining` it saw would kill supervisors mid-terminate and mid-retirement — so
   * the discriminator is **duration**, not the state alone.
   */
  | 'draining_within_window'
  /**
   * §4.4 — the peer answered the typed capacity refusal. It is listening, healthy, and at its
   * pre-handshake connection cap.
   *
   * **The refusal exists because its absence was a licence to kill.** Before Stage B a
   * supervisor at its cap destroyed the socket, which reached the client as a peer close and
   * classified `endpoint_unreachable` — a repair trigger whose destructive branch is gated on
   * `treeLiveness`, which answers `alive`, because the supervisor *is* alive. A busy
   * supervisor was therefore a repairable one, and the busier the host the likelier the
   * repair: the audit's B-1, and the reason the connection cap and the repair triage could
   * not be reasoned about separately.
   *
   * Refused here for the same reason {@link 'supervisor_starting'} is: the peer has told us it
   * is working. Terminating a supervisor for being busy inverts what this module is for.
   */
  | 'peer_busy'
  /**
   * The client's connect was abandoned at its bound before any handshake began
   * (`discovery.ts`'s `endpoint_connect_timeout`).
   *
   * **Refused for the opposite reason to `peer_busy`, and the pairing is the point.**
   * `peer_busy` is refused because the peer said something; this is refused because nothing
   * was learned at all. Repair is a destructive act that §4.11.3 gates on evidence — two
   * consecutive proof failures against an unchanged pair — and *"my connect did not finish in
   * five seconds"* is evidence about this client's patience, not about the peer's health.
   *
   * The confusable case it must not be folded into is `endpoint_unreachable`, which IS
   * admitted: the platform's own connect refusal arrives on Windows only after **30 s** with
   * no free instance, which is a listener that is not accepting (evidence §b6 §1(2)). Admitting
   * a five-second abandonment on the same footing would make an overloaded but perfectly
   * healthy supervisor repair-eligible — §13.5.1's *"licence to kill a healthy supervisor"*,
   * reached through the very mechanism added to bound a stall.
   */
  | 'connect_timeout'
  /** CP-stm-079: proof succeeded before close/write failure. Never repair-eligible. */
  | 'proven_peer_closed'
  | 'protocol_incompatible';

export type MonitorOutcome =
  /** Triage refused before the lock was taken. No side effect whatsoever. */
  | { readonly status: 'not_applicable'; readonly reason: NotApplicableReason }
  /** §4.11.3: *"a client that cannot obtain the lock waits or returns null rather than acting."* */
  | { readonly status: 'lock_unavailable' }
  /**
   * The re-probe SUCCEEDED under the stable snapshot: the records this client held were
   * merely stale. §4.11.3: release without termination, return unavailable for this call,
   * and let the next call use the healthy generation. **This is the arm that proves a
   * healthy post-rotation supervisor is not repaired** (§9.1 item 9(e)).
   */
  | { readonly status: 'stale_records'; readonly health: HealthObject }
  /** Records failed closed under the lock. No termination. */
  | { readonly status: 'records_unusable'; readonly detail: string }
  /**
   * SAMS-01 round 2: the runtime folder does not qualify, checked under the lease before any
   * record is read, any endpoint dialled or any tree terminated. Released with nothing done.
   */
  | { readonly status: 'runtime_directory_refused'; readonly detail: string }
  /**
   * The generation pair was ABSENT when re-read under the lock: the generation retired
   * between this client's discovery and now. Not a proof failure, so NOT destructive
   * (§4.11.3) — and gated on the observation rather than on the entrance, so it protects
   * every trigger equally.
   */
  | { readonly status: 'endpoint_vanished'; readonly detail: string }
  /**
   * The peer answered §4.4's typed capacity refusal **under the lock**: alive, healthy, at its
   * pre-handshake cap.
   *
   * Distinct from `stale_records`, which carries a proven {@link HealthObject}. A busy peer
   * never completed the handshake, so there is no health to report — but it has affirmatively
   * identified itself as a working supervisor, which is more than `unreachable` says and
   * exactly enough to forbid termination. Triage refuses this entrance already; reaching it
   * here means the cap was hit between discovery and the lock.
   */
  | { readonly status: 'peer_busy'; readonly detail: string }
  /**
   * An under-lock probe's **connect was abandoned at its bound** (§4.4's handshake deadline,
   * applied to the connect that precedes it — see `BrokerClient.connectWithin`).
   *
   * Non-destructive, and it is the *second* probe that makes this member necessary. Triage
   * refuses the `endpoint_connect_timeout` entrance, so an episode can only meet this after a
   * first probe already failed — and M-3's rule is *two consecutive failures to serve*. A
   * connect this client abandoned is not an observation of the peer failing to serve, so
   * counting it as M-3's second failure would let a saturated endpoint be terminated on one
   * real failure plus one non-observation. Released instead, exactly as `peer_busy` is.
   */
  | { readonly status: 'connect_timeout'; readonly detail: string }
  /** Proof succeeded at either under-lock probe, then the connection closed. */
  | { readonly status: 'proven_peer_closed'; readonly detail: string }
  | { readonly status: 'protocol_incompatible'; readonly detail: string }
  /**
   * The generation pair CHANGED between the two under-lock probes (§4.11.3's M-3
   * discriminator requires them *"against an unchanged pair"*).
   *
   * A rotation is benign — an idle exit or a successful election — and it is exactly what
   * §13.5.2 forbids confounding with squatting: *"A stale pre-rotation record pair causes a
   * healthy post-rotation supervisor to enter destructive repair… Stop before further protocol
   * work."* Release without termination and let the next call meet the fresh generation.
   */
  | { readonly status: 'pair_rotated'; readonly detail: string }
  /**
   * Proof failed under the stable snapshot — repair was entered — but the tree could not be
   * proven dead. §4.11.3: *"If death cannot be verified, no successor is started."*
   */
  | {
      readonly status: 'repair_incomplete';
      readonly reason: 'death_unverified' | 'liveness_unavailable';
      readonly detail?: string;
    }
  /** An elected successor was handed off. `terminated` is false for an already-dead tree. */
  | {
      readonly status: 'repaired';
      readonly terminated: boolean;
      readonly successor: Extract<ElectionOutcome, { status: 'elected' }>;
    }
  /** Repair reached the tree, but election did not start a successor (CP-stm-093 A1). */
  | {
      readonly status: 'successor_not_started';
      readonly terminated: boolean;
      readonly successor: Exclude<ElectionOutcome, { status: 'elected' }>;
    };

/** Total classification, including defensive non-elected members unreachable under a held lease. */
export function repairSuccessorOutcome(terminated: boolean, successor: ElectionOutcome):
  Extract<MonitorOutcome, { status: 'repaired' | 'successor_not_started' }> {
  return successor.status === 'elected'
    ? { status: 'repaired', terminated, successor }
    : { status: 'successor_not_started', terminated, successor };
}

/**
 * Did this outcome reach §4.11.3's destructive branch?
 *
 * §9.1 item 9(e) names *"repair-eligible"* as the property under test, and its confusable
 * negative must *"remain repair-eligible after the stable-snapshot re-probe **rather than
 * passing because repair was disabled**."* This predicate names the property, but a test
 * MUST NOT rest on it alone: it is derived from the outcome this module returns, so it
 * cannot distinguish "repair ran" from "repair was never wired up." The discriminating
 * observation is on the far side — that {@link MonitorTreeOps} was actually called.
 */
export function enteredRepair(outcome: MonitorOutcome): boolean {
  return outcome.status === 'repaired' || outcome.status === 'repair_incomplete'
    || outcome.status === 'successor_not_started';
}

/* ------------------------------------------------------------------------- */
/* Dependencies and request                                                   */
/* ------------------------------------------------------------------------- */

export interface MonitorDependencies {
  readonly lock: ElectionLock;
  readonly probe: ProbeFn;
  readonly tree: MonitorTreeOps;
  /** Everything `elect` needs except the lock, which this module supplies as its own. */
  readonly election: Omit<ElectionDependencies, 'lock'> & { readonly lock: ElectionLock };
  readonly verifyAcl?: AclVerifier;
  /**
   * The bounded gap between the two under-lock probes (§4.11.3's *"a fresh bounded probe
   * between them"*). Injected so an arm can drive the sequence without spending real time.
   *
   * The **duration** is chosen by {@link m3ReprobeGapMs} from the entrance, not by the
   * caller; this seam replaces only the *waiting*. That split is deliberate: an arm that could
   * pass its own gap could satisfy the `endpoint_unreachable` path with 250 ms and never
   * exercise the rule that path depends on.
   *
   * A zero-gap default was rejected: two probes issued in the same tick against a peer that is
   * merely slow would both fail for the same transient reason, which is the correlated failure
   * the second probe exists to break.
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * The clock the stuck-`draining` backstop measures against. Defaults to `Date.now`.
   *
   * Injected because the backstop's discriminator is elapsed time and the bound is 75,000 ms:
   * an arm that could only drive it by waiting could not drive it at all. It is the *same*
   * clock discipline `triage` uses via {@link TriageContext} — the caller measures the run,
   * this module measures the continuation under the lock.
   */
  readonly nowMs?: () => number;
  /** Content-free step recording (§13.1a(J)). Never a path, never a raw error. */
  readonly note?: (event: MonitorStep) => void;
}

/**
 * The content-free vocabulary of what a repair episode did.
 *
 * §4.11.5 caps `R/diagnostics` at 17 exact keys and a 16-event ring, so these are emitted to
 * the caller's sink rather than written here: `monitor.ts` owns a decision sequence, not a
 * file. The names carry no endpoint, path, PID, or error text.
 */
export type MonitorStep =
  | 'repair_triage_passed'
  | 'repair_lock_held'
  | 'repair_probe_failed_first'
  | 'repair_probe_failed_second'
  | 'repair_pair_rotated'
  /**
   * An under-lock probe that PROVED, answered `draining`, and whose draining run has already
   * outlived its bound — counted as a non-serving observation rather than as a success.
   *
   * Emitted per observation, so a terminated wedge carries two. It exists because without it
   * the wedge path is indistinguishable in the trace from ordinary M-3, and an arm asserting
   * "the backstop fired" would be satisfied by a peer that simply failed to answer — the
   * confusable case, not the case under test.
   */
  | 'repair_stuck_draining_confirmed'
  | 'repair_liveness_unanswerable'
  | 'repair_tree_terminated'
  | 'repair_death_unverified'
  | 'repair_successor_elected'
  | 'repair_successor_not_started';

/** §4.11.3's bounded gap between the two consecutive under-lock proof probes. */
export const M3_REPROBE_GAP_MS = 250;

/**
 * The M-3 gap for the `endpoint_unreachable` entrance: **longer than any single benign
 * non-answering window that entrance can produce.**
 *
 * §4.11.3 requires *"a fresh bounded probe between them"* without fixing the interval, and
 * 250 ms is the right value when the two probes are discriminating a *squatter* — a peer that
 * answers and fails proof, where the failure is not time-limited and a second observation
 * adds independence rather than patience.
 *
 * It is the wrong value when the observation is *silence*. A supervisor can legitimately fail
 * to complete a handshake for up to {@link HANDSHAKE_DEADLINE_MS}, and two probes 250 ms apart
 * both fall inside one such window: they are not two independent observations, they are one
 * observation sampled twice. Exceeding the deadline means the second probe begins a handshake
 * the first one's window can no longer explain — so two failures now require the condition to
 * have **persisted**, not merely to have been transient.
 *
 * `HANDSHAKE_DEADLINE_MS + M3_REPROBE_GAP_MS` rather than a round number, and derived rather
 * than chosen: the deadline is the window to clear, and the ordinary gap is the independence
 * margin on top of it. Writing 5,250 would state the value while hiding both terms, and a
 * later change to the deadline would silently stop clearing it.
 *
 * **Defence in depth, and honest about it — on that route this gap is the LAST barrier, not the
 * second.** The route that made this matter — a supervisor at its connection cap presenting as
 * unreachable — is **narrowed** at source by §4.4's typed `busy` refusal, not closed:
 * `refuseAtCap`'s failure path still degrades to a bare close when the frame cannot be delivered
 * within {@link BUSY_REFUSAL_DRAIN_MS}, and the client reads that as `'peer closed'` →
 * `unreachable`. The measured residual is **0 of 1,825** real refusals once the post-write close
 * was removed (evidence §b7), but a rate is not a closure, so this gap is what stands between a
 * merely loaded supervisor and a destructive repair. It costs one extra 5,250 ms wait on a
 * genuine hung-supervisor repair, once, on a path that already accepts a 5,000 ms lock wait —
 * a fair price when it was believed to be the second barrier, and clearly the right one now.
 */
export const M3_REPROBE_GAP_UNREACHABLE_MS = HANDSHAKE_DEADLINE_MS + M3_REPROBE_GAP_MS;

/**
 * Which M-3 gap this entrance requires.
 *
 * A function rather than a ternary at the call site because the *reason* the gap differs is a
 * property of the entrance, and a bare conditional in the middle of the sequence would read as
 * a timing tweak rather than as the discrimination rule it is.
 *
 * `endpoint_connect_timeout` takes the ordinary gap and never reaches here: {@link triage}
 * refuses that entrance, so no episode can be keyed to it. Recorded rather than special-cased —
 * a branch for an unreachable entrance is an assertion whose passing means nothing.
 */
export function m3ReprobeGapMs(trigger: DiscoveryFailure['status']): number {
  return trigger === 'endpoint_unreachable' ? M3_REPROBE_GAP_UNREACHABLE_MS : M3_REPROBE_GAP_MS;
}

export interface MonitorRequest {
  readonly runtimeDirectory: string;
  /** What this client's own discovery returned. The triage input. */
  readonly trigger: DiscoveryFailure;
  /** How long to wait for the lock before declining to act. */
  readonly lockWaitMs: number;
  /** The profile a successor would run. Stage A is `cpu`. */
  readonly executionProvider: ExecutionProvider;
  readonly userAuthorizedGpu?: boolean;
  /** §4.10/DD-10's duration discriminator for a stuck `draining` peer. See {@link TriageContext}. */
  readonly triageContext: TriageContext;
}

/* ------------------------------------------------------------------------- */
/* Triage (§4.11.3 / §4.11.4) — before any lock is taken                      */
/* ------------------------------------------------------------------------- */

/**
 * What triage needs beyond the discovery status itself (§4.10, DD-10).
 *
 * `draining` alone cannot decide anything, and that is the whole reason this parameter
 * exists: the state is produced by a healthy terminate, by ordinary idle retirement, and by
 * the permanently-unavailable `worker_death_unverified` condition, and the wire renders all
 * three identically because §4.4 permits no distinguishing reason code. Only elapsed time
 * separates the window from being stuck in it.
 */
export interface TriageContext {
  /**
   * How long THIS generation has been continuously reported `draining`, or `null` when the
   * caller does not track it.
   *
   * `null` is deliberately not zero: a caller with no duration signal must be refused rather
   * than credited with a fresh window it never observed. Scoped per generation by the caller,
   * so a successor's first `draining` cannot inherit its predecessor's elapsed time.
   */
  readonly drainingForMs: number | null;
  /** §4.10's custody deadline plus grace — past this, `draining` is stuck, not a window. */
  readonly stuckDrainingAfterMs: number;
}

/**
 * Exhaustive, and deliberately so: adding a discovery failure mode should be a type error
 * here rather than silently defaulting into — or out of — repair eligibility.
 *
 * Returns `null` when the trigger IS repair-eligible.
 *
 * ## Stage B widens this set, and the widening is the DD-10 actor
 *
 * Stage A admitted only `unproven_peer`, and this file's header states the hazard plainly:
 * *"Widening this set is how a monitor acquires licence to kill a healthy supervisor."* Two
 * members are added under §4.10's user ruling — *"a worker restart/repair seems logical to
 * attempt for those occurrences in which it can/should be effective recovery"* — and each is
 * admitted for a reason the CP already states, not because it looked broken:
 *
 *   - **`endpoint_unreachable`.** §4.3 excludes it from auto-start *precisely* so it lands
 *     here: *"records exist, so §4.11.3's monitor-owned liveness/repair path must distinguish
 *     a dead endpoint from a merely slow supervisor under the lock; electing directly could
 *     fork the singleton."* Stage A refused it here as well, so records naming an endpoint
 *     nothing answers reached **no** path at all — the client failed, and kept failing, with
 *     nothing in the system able to clean up. That is §13.5.1's *"a hung supervisor is never
 *     detected or cleaned up… the custody actor is absent in practice."*
 *   - **`not_ready` while STUCK `draining`.** §4.11.4 makes this the intended signal: a
 *     supervisor whose worker is wedged *"answers health normally, so §4.4 requires it to stop
 *     reporting `ready`… That is the signal that makes the wedged case visible without giving
 *     monitors licence to kill live supervisors."* The licence is withheld by the clock, not
 *     by the status: inside the window it is `draining_within_window`.
 *
 * **What is NOT widened, and must not be.** §4.11.4's *"a mutually proven, responsive endpoint
 * is not repaired by a monitor"* survives intact — `ready` never reaches here at all (it is
 * not a `DiscoveryFailure`), `starting` is refused outright, `draining` is refused until the
 * deadline the supervisor itself is required to honour has already passed, and `endpoint_busy`
 * is refused because the peer has affirmatively reported that it is alive and working.
 */
export function triage(
  trigger: DiscoveryFailure,
  context: TriageContext,
): NotApplicableReason | null {
  switch (trigger.status) {
    case 'unproven_peer':
      return null;
    case 'endpoint_unreachable':
      // Records exist and nothing accepted. Eligible — but eligibility only buys the LOCK.
      // Whether anything is terminated is decided by the under-lock pair re-read, the two
      // consecutive non-serving observations at `M3_REPROBE_GAP_UNREACHABLE_MS`, and
      // three-valued liveness below, which together distinguish a dead tree from a slow one.
      return null;
    case 'endpoint_busy':
      // The peer answered §4.4's typed capacity refusal: it is listening and at its
      // pre-handshake cap. This is the member whose ABSENCE was the defect — before the
      // refusal frame existed a busy supervisor was indistinguishable from a dead one and
      // reached the case above. Refused here, and §4.7's budget plus a post-election bounded
      // wait are what the client does about it instead.
      return 'peer_busy';
    case 'proven_peer_closed':
      return 'proven_peer_closed';
    case 'protocol_incompatible':
      return 'protocol_incompatible';
    case 'endpoint_connect_timeout':
      // The client abandoned its own connect at the §4.4 bound. Nothing was learned about the
      // peer, so there is nothing here to repair ON — see {@link 'connect_timeout'}. §4.7's
      // budget and `stillStarting`'s bounded wait are what the client does about it instead,
      // which is the same answer this triage gives `endpoint_busy`.
      return 'connect_timeout';
    case 'not_ready': {
      if (trigger.health.state === 'starting') return 'supervisor_starting';
      if (trigger.health.state !== 'draining') return 'peer_proven_responsive';
      // Past this point the state IS `draining` — the guard above returned otherwise — so the
      // only remaining question is the clock. `null` fails closed: a caller with no duration
      // signal is refused rather than credited with a window it never observed.
      return context.drainingForMs !== null
        && context.drainingForMs >= context.stuckDrainingAfterMs
        ? null
        : 'draining_within_window';
    }
    case 'no_supervisor':
      return 'no_supervisor';
    case 'records_unusable':
      return 'records_unusable';
  }
}

/* ------------------------------------------------------------------------- */
/* The ordered sequence                                                       */
/* ------------------------------------------------------------------------- */

/**
 * §4.11.3, in its normative order.
 *
 * The lock is held across the *whole* sequence — re-probe, liveness, termination, and
 * successor election — because that is what makes the snapshot stable and what makes
 * "exactly one successor" true. `elect` is handed the held lease rather than taking its own
 * (see `ElectionRequest.heldLock`).
 */
export async function monitor(
  request: MonitorRequest,
  deps: MonitorDependencies,
): Promise<MonitorOutcome> {
  const dir = request.runtimeDirectory;
  const note = (step: MonitorStep): void => { deps.note?.(step); };
  const now = deps.nowMs ?? Date.now;
  const entryMs = now();

  const refusal = triage(request.trigger, request.triageContext);
  if (refusal !== null) return { status: 'not_applicable', reason: refusal };
  note('repair_triage_passed');

  /**
   * **The stuck-`draining` backstop, and why the under-lock probe cannot just trust `proven`.**
   *
   * §13.5.1's DD-10 row requires the actor to make a *stuck* supervisor recoverable, and
   * §4.11.4 makes `draining` the intended wedged-worker signal precisely because the
   * supervisor stays up and answers health — *"without giving monitors licence to kill live
   * supervisors."* That design has a consequence the Stage-B adversarial lens established:
   * the wedged supervisor **passes** the under-lock probe. It completes the possession proof
   * and reports `draining`, `probeUnderLock` maps `not_ready` to `proven`, and
   * `settleNonDestructive` releases with `stale_records` — every time. The entrance triage
   * admits was therefore structurally unable to terminate anything, and the one case the row
   * exists for was the one case that could never be repaired.
   *
   * The discriminator triage used was the **clock**, and the fix is to keep using it under the
   * lock rather than to weaken what `proven` means. A supervisor answering `draining` past its
   * bound has failed to *serve*, which is the fact M-3 counts; answering at all is not the
   * same as serving, and treating the two as one is what made the backstop inert.
   *
   * Four conjuncts, and each excludes a real benign case:
   *
   *   - **This must be the draining entrance.** A client that arrived on
   *     `endpoint_unreachable` and now meets a proven `draining` peer has observed no
   *     continuous run at all — the supervisor came back. `null` here means *not that
   *     entrance*, and the answer is `stale_records`.
   *   - **The observation must still be `draining`.** A peer that has gone `ready` or
   *     `starting` under the lock ended its run, whatever it reported before.
   *   - **The generation must be unchanged.** A replaced worker resets the run; inheriting a
   *     predecessor's elapsed time would repair a supervisor that just recovered on its own —
   *     which is the `reapAndReplace` path working correctly.
   *   - **The run must exceed the bound at the moment of observation**, not merely when the
   *     client measured it. `drainingForMs` was taken before the lease was acquired and the
   *     lease wait can be seconds; the continuation is what is actually true now.
   *
   * `null` `drainingForMs` fails closed here exactly as it does in {@link triage}: a caller
   * with no duration signal is refused rather than credited with a window it never observed.
   */
  const drainingEntranceGeneration = request.trigger.status === 'not_ready'
    && request.trigger.health.state === 'draining'
    ? request.trigger.health.workerGeneration
    : null;

  const isStuckDraining = (health: HealthObject): boolean => {
    if (drainingEntranceGeneration === null) return false;
    if (health.state !== 'draining') return false;
    if (health.workerGeneration !== drainingEntranceGeneration) return false;
    const { drainingForMs, stuckDrainingAfterMs } = request.triageContext;
    if (drainingForMs === null) return false;
    return drainingForMs + (now() - entryMs) > stuckDrainingAfterMs;
  };

  const handle: LockHandle | null = await deps.lock.tryAcquire(
    dir,
    request.lockWaitMs,
  );
  if (handle === null) return { status: 'lock_unavailable' };
  note('repair_lock_held');

  try {
    // SAMS-01 round 2: the runtime folder must qualify before this episode reads its records,
    // dials the endpoint they name, or terminates the tree they lead to. The same check the
    // successor election makes (it creates nothing for an existing folder), made first.
    if (deps.election.qualifyRuntimeDirectory !== undefined) {
      const qualified = await deps.election.qualifyRuntimeDirectory(dir);
      if (!qualified.ok) return { status: 'runtime_directory_refused', detail: qualified.reason ?? 'runtime folder refused' };
    }

    /**
     * One under-lock probe: a FRESH paired read plus one health proof, with the pair's
     * identity captured so two probes can be compared.
     *
     * Fresh on every call because the whole point is that an idle exit or election may have
     * rotated both records — under the lock they cannot rotate again *while we look*, but
     * they can and do rotate between the two probes, which is what `pair_rotated` detects.
     */
    type UnderLock =
      /** Proven AND serving — or proven and draining inside its window. Non-destructive. */
      | { readonly kind: 'proven'; readonly health: HealthObject }
      /**
       * A NON-SERVING observation. The three reasons are one category deliberately: M-3
       * counts failures to *serve*, and a peer that answers `draining` past its bound has
       * failed to serve exactly as one that answers nothing has. They stay distinguishable in
       * `reason` because the trace and the arms must be able to tell which case fired.
       */
      | {
          readonly kind: 'failed';
          readonly endpoint: string;
          readonly tokenHex: string;
          readonly reason: 'proof_failed' | 'unreachable' | 'stuck_draining';
          readonly detail: string;
        }
      /** §4.4's typed capacity refusal: alive, working, no health to report. Non-destructive. */
      | { readonly kind: 'busy'; readonly detail: string }
      /**
       * The probe's **connect** was abandoned at its bound — a NON-observation, not a
       * non-serving observation. Kept out of `failed` deliberately: M-3 counts failures to
       * serve, and this client never got far enough to see the peer serve or refuse.
       */
      | { readonly kind: 'connect_timeout'; readonly detail: string }
      | { readonly kind: 'proven_peer_closed'; readonly detail: string }
      | { readonly kind: 'protocol_incompatible'; readonly detail: string }
      | { readonly kind: 'records'; readonly absent: boolean; readonly detail: string };

    const probeUnderLock = async (): Promise<UnderLock> => {
      let seen: { endpoint: string; tokenHex: string } | null = null;
      const snapshot = await withGenerationPair(
        dir,
        async ({ token, endpoint, tokenHex }) => {
          seen = { endpoint, tokenHex };
          return deps.probe(endpoint, token);
        },
        deps.verifyAcl,
      );

      if (!snapshot.ok) {
        const read = snapshot.read;
        return {
          kind: 'records',
          absent: read.status === 'absent',
          detail: read.status === 'absent' ? 'generation records absent under lock' : read.detail,
        };
      }
      const outcome = snapshot.value;
      // `seen` is assigned by the callback above, which necessarily ran to produce a probe
      // outcome. The non-null assertion is load-bearing rather than cosmetic: reaching here
      // with a null pair would mean `withGenerationPair` returned `ok` without invoking its
      // own callback, which its contract forbids.
      const pair = seen as unknown as { endpoint: string; tokenHex: string };

      if (outcome.status === 'healthy' || outcome.status === 'not_ready') {
        // **The one place `proven` is not automatically non-destructive.** See
        // {@link isStuckDraining}: a peer answering `draining` past its bound, on the
        // unchanged generation this client watched, has failed to SERVE. Counting it as a
        // success is what made §13.5.1's wedge case unreachable.
        if (outcome.status === 'not_ready' && isStuckDraining(outcome.health)) {
          note('repair_stuck_draining_confirmed');
          return {
            kind: 'failed',
            ...pair,
            reason: 'stuck_draining',
            detail: 'health draining beyond its bound under the lock',
          };
        }
        return { kind: 'proven', health: outcome.health };
      }

      if (outcome.status === 'busy') {
        // §4.4's typed capacity refusal. The peer is alive and working; it simply cannot take
        // another pre-handshake connection. Triage refuses this entrance, so reaching it here
        // means the cap was hit between discovery and the lock — a **more** live signal than
        // the trigger carried, never a licence to terminate.
        return { kind: 'busy', detail: outcome.detail };
      }

      if (outcome.status === 'connect_timeout') {
        // Abandoned before the handshake began. **Not** an M-3 failure: the rule is two
        // consecutive failures to SERVE against an unchanged pair, and this observed neither
        // serving nor refusing. Reaching it as the *second* probe is the case that matters —
        // one real failure plus one non-observation must not terminate a tree.
        return { kind: 'connect_timeout', detail: outcome.detail };
      }
      if (outcome.status === 'proven_peer_closed') {
        return { kind: 'proven_peer_closed', detail: outcome.detail };
      }
      if (outcome.status === 'protocol_incompatible') {
        return { kind: 'protocol_incompatible', detail: outcome.detail };
      }

      // `reason` is narrower than `ProbeOutcome['status']`, so a probe outcome added without a
      // branch above fails to compile HERE. That is the compiler-covered half of this change;
      // the client's two `===` sites are the half it cannot cover.
      return { kind: 'failed', ...pair, reason: outcome.status, detail: outcome.detail };
    };

    const settleNonDestructive = (
      probe: UnderLock & { kind: 'records' | 'proven' | 'busy' | 'connect_timeout' | 'proven_peer_closed' | 'protocol_incompatible' },
    ): MonitorOutcome => {
      // PROVEN and serving under the stable snapshot. §4.11.3: release without termination.
      // This is the branch that keeps a healthy post-rotation supervisor alive.
      if (probe.kind === 'proven') return { status: 'stale_records', health: probe.health };
      // Alive and at its cap. Nothing to repair.
      if (probe.kind === 'busy') return { status: 'peer_busy', detail: probe.detail };
      // The connect was abandoned at its bound. Nothing was OBSERVED, so there is nothing to
      // repair on — and this is reached only as M-3's second probe, where the alternative is
      // terminating a tree on one failure plus one non-observation.
      if (probe.kind === 'connect_timeout') return { status: 'connect_timeout', detail: probe.detail };
      if (probe.kind === 'proven_peer_closed') return { status: 'proven_peer_closed', detail: probe.detail };
      if (probe.kind === 'protocol_incompatible') return { status: 'protocol_incompatible', detail: probe.detail };
      // Both records absent means the generation retired cleanly between discovery and now.
      // Nothing to terminate; not a proof failure. **Gated on this observation, for every
      // entrance** — the Stage-A reading keyed it on `unproven_peer`, which left the DD-10
      // entrances to terminate on an absence they should have released on.
      if (probe.absent) return { status: 'endpoint_vanished', detail: probe.detail };
      return { status: 'records_unusable', detail: probe.detail };
    };

    // ---- M-3: TWO consecutive failures against an UNCHANGED pair ----------------------
    //
    // Freeze row 10 keeps this discriminator required because its literal foreign-principal
    // arm is unmeasured: *"a second process created another same-name pipe instance under the
    // default/current-user DACL and received ERROR_ACCESS_DENIED after the first instance was
    // restricted… no foreign account was available, so it does not establish that actor's
    // actual result. The conservative discriminator therefore remains pinned: two consecutive
    // under-lock proof failures against the same stable token/endpoint pair, with a fresh
    // bounded probe between them, before termination."*
    //
    // The hazard it retires is specific and severe: a squatter that wins the NPFS name race
    // answers, fails proof, and looks exactly like a dead supervisor — and repairing on that
    // single observation would terminate the HEALTHY tree the squatter is shadowing.
    const first = await probeUnderLock();
    if (first.kind !== 'failed') return settleNonDestructive(first);
    note('repair_probe_failed_first');

    // The gap is chosen by the ENTRANCE, not by the caller — see {@link m3ReprobeGapMs}. For
    // `endpoint_unreachable` it exceeds `HANDSHAKE_DEADLINE_MS`, so two failures can no longer
    // be one benign non-answering window sampled twice.
    await (deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); })))(
      m3ReprobeGapMs(request.trigger.status),
    );

    const second = await probeUnderLock();
    if (second.kind !== 'failed') return settleNonDestructive(second);

    // §4.11.3 requires the two failures be *"against an unchanged pair"*. A rotation between
    // them is benign — an idle exit or a completed election — and §13.5.2 names confounding
    // it with squatting as a stop condition.
    if (second.endpoint !== first.endpoint || second.tokenHex !== first.tokenHex) {
      note('repair_pair_rotated');
      return { status: 'pair_rotated', detail: 'generation rotated between under-lock probes' };
    }
    note('repair_probe_failed_second');

    // **A trigger-gated release was REMOVED here, and this is a widening — stated as one.**
    //
    // §4.11.3: *"An `unreachable` result from the stable-snapshot health probe has its own
    // named, non-destructive outcome… monitor repair does not manufacture licence to kill or
    // elect from endpoint absence."*
    //
    // **What did NOT change.** An absent generation pair is `endpoint_vanished` for every
    // entrance, and always was: `probeUnderLock` performs the paired read *before* it probes,
    // so an absent pair returns `kind: 'records'` and `settleNonDestructive` releases without
    // either probe outcome being consulted. That is where the clause has always been
    // enforced, and no entrance has ever been able to terminate on an absent pair.
    //
    // **What was removed.** Rev 46 carried an *additional* release here, reached only when the
    // pair was still PRESENT, both under-lock probes returned `unreachable`, and the trigger
    // was `unproven_peer`. That combination now proceeds to the tree instrument instead.
    //
    // **So this is a net widening of destructive repair, and its safety is compositional
    // rather than local.** It is warranted only because the three routes by which a *healthy*
    // supervisor could present as a present-pair/silent-endpoint have been addressed at
    // source — and they are NOT symmetric:
    //
    //   - the **lease-first retirement CLOSES** its route by mechanism: the retiring supervisor
    //     holds the election lease across the whole endpoint-down/pair-present interval, so
    //     that state is not observable under the lock at all;
    //   - §4.4's typed `busy` refusal **NARROWS** its own rather than closing it:
    //     `refuseAtCap`'s failure path still degrades to a bare close when the frame cannot be
    //     delivered, so a loaded supervisor can still reach a client as `'peer closed'` →
    //     `unreachable`. On that route **M-3's two consecutive failures at 5,250 ms is the
    //     remaining gate, not the refusal** (measured residual: 0 of 1,825 real refusals,
    //     evidence §b7 — small, but a rate rather than a closure).
    //   - CP-stm-079 closes duplicate-identity refusal: one compatible client per realm,
    //     and post-proof close/write failure excluded at triage AND both under-lock probes.
    //   - CP-107 M3 excludes authenticated health-version incompatibility at triage
    //     AND both under-lock probes; it is not evidence of a hung supervisor.
    //
    // Remove any and this widening becomes the defect the audit found. It is recorded that
    // way deliberately — a reader who deletes one of these protections must know that this line stops
    // being safe.
    //
    // What reaches here is therefore the hung-supervisor case: a present pair whose endpoint
    // refused twice, at a gap the entrance's benign window cannot span. The three-valued tree
    // instrument gates every destructive step from here: `dead` skips termination, `alive`
    // terminates and verifies, `unanswerable` refuses.

    // ---- destructive repair: reached ONLY after two consecutive failures --------------

    // Step 1 — verify whether the supervisor process and its tree are alive.
    const liveness = await deps.tree.treeLiveness(dir);
    if (liveness === 'unavailable') {
      // Cannot answer the question. Electing beside a possibly-live tree is what 4.11.3
      // forbids ("rather than risking two live model owners"), so stop here.
      note('repair_liveness_unanswerable');
      return { status: 'repair_incomplete', reason: 'liveness_unavailable' };
    }

    // Step 2 — terminate by the §4.11.2 addressing mechanism and verify descendant death.
    // Skipped when the tree is already dead: there is nothing to terminate, and a
    // terminate call against an absent tree would return a failure that reads like a
    // repair failure.
    let terminated = false;
    if (liveness === 'alive') {
      const kill = await deps.tree.terminateTree(dir);
      terminated = kill.terminated;
      if (!kill.terminated || !kill.deathVerified) {
        // 4.11.3: "If death cannot be verified, no successor is started."
        note('repair_death_unverified');
        return {
          status: 'repair_incomplete',
          reason: 'death_unverified',
          ...(kill.detail === undefined ? {} : { detail: kill.detail }),
        };
      }
      note('repair_tree_terminated');
    }

    // Step 3 — POSIX-only stale-socket removal is DELETED on Windows (§4.11.4). See header.

    // Step 4 — elect and start exactly one successor, subject to §4.11.6's GPU posture,
    // under the lock this monitor already holds.
    const successor = await elect(
      {
        runtimeDirectory: dir,
        executionProvider: request.executionProvider,
        ...(request.userAuthorizedGpu === undefined
          ? {}
          : { userAuthorizedGpu: request.userAuthorizedGpu }),
        lockWaitMs: request.lockWaitMs,
        heldLock: handle,
        ...(deps.tree.modelOwnerProof ? { modelOwnerProof: deps.tree.modelOwnerProof() ?? undefined } : {}),
      },
      deps.election,
    );

    const outcome = repairSuccessorOutcome(terminated, successor);
    note(outcome.status === 'repaired' ? 'repair_successor_elected' : 'repair_successor_not_started');
    return outcome;
  } finally {
    // The monitor owns the lease for the whole sequence and releases it exactly once —
    // `elect` was handed it and deliberately does not release what it did not acquire.
    await handle.release();
  }
}
