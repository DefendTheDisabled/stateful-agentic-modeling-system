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
 * There are **three** gates, and they are not redundant:
 *
 *   1. **Triage (pre-lock).** Only one discovery outcome is repair-eligible at all.
 *   2. **The lock.** *"under which token/endpoint rotation cannot proceed"* — this is what
 *      makes the snapshot stable, and what stops two clients repairing concurrently.
 *   3. **The stable-snapshot re-probe.** *"If that probe succeeds, the records were merely
 *      stale: release the lock without termination."*
 *
 * Only a proof failure that survives all three enters destructive repair.
 *
 * ## Why `unproven_peer` is the ONLY repair-eligible trigger
 *
 * §4.11.3 makes a peer that cannot produce a valid `proof_s` after §4.7's paired reread
 * *"unresponsive for this purpose"* — *"otherwise an endpoint squatter could answer forever
 * and make election repair unreachable."* That is the trigger. The other discovery failures
 * are deliberately **not** triggers, and each for its own reason:
 *
 *   - `not_ready` — proven and responsive. §4.11.4 forbids repairing it outright. A
 *     supervisor whose worker is wedged reports `draining` rather than `ready` (§4.10), so
 *     the wedged case is visible *without* giving monitors licence to kill live supervisors.
 *   - `endpoint_unreachable` — nothing is listening. §4.11.4 measured that **Windows leaves
 *     no stale endpoint**: the kernel destroys the pipe on last handle close. There is
 *     nothing to repair and nothing to remove; §4.3's answer is to elect and start one.
 *   - `no_supervisor` — the ordinary cold start.
 *   - `records_unusable` — §4.11.5 fails closed. A corrupt record is not evidence that a
 *     live supervisor needs killing.
 *
 * Widening this set is how a monitor acquires licence to kill a healthy supervisor, so the
 * narrowing is expressed as an exhaustive switch rather than an `if` a later edit can slip
 * past.
 *
 * ## `unreachable` UNDER the lock does not become destructive
 *
 * §4.11.3 is exact: *"**Only** a proof failure under that stable snapshot enters destructive
 * repair."* If the endpoint has vanished between discovery and the lock, that is not a proof
 * failure, and this module returns {@link MonitorOutcome} `endpoint_vanished` rather than
 * terminating a tree. The conservative reading is the one the text carries, and the cost of
 * the other reading is asymmetric: electing one unnecessary supervisor is recoverable, while
 * terminating a live tree is not.
 *
 * ## Windows omits step 3, and it is omitted rather than left inert
 *
 * §4.11.3's step 3 removes a stale socket file; §4.11.4 makes it **POSIX-only** and says why
 * the deletion is explicit: *"An implementer who kept the Windows removal step would not
 * obviously fail — the step would simply never find anything."* A step that silently never
 * fires is indistinguishable from a step that is broken, so Stage A (Windows-only, §7.2a)
 * does not carry it.
 */

import { TREE_TERMINATION_EXIT_CODE } from './constants.js';
// The custody **interface** module, never a binding module (§7.2a). This keeps `monitor.ts`
// platform-neutral: `adapter.ts`'s `selectCustodyBackend()` is what refuses an unsupported
// platform, and nothing here acquires an FFI import.
import type { CustodyBackend } from './custody-backend.js';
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
  backend: CustodyBackend,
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
  | 'draining_within_window';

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
  /** Endpoint gone under the lock. Not a proof failure, so NOT destructive (§4.11.3). */
  | { readonly status: 'endpoint_vanished'; readonly detail: string }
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
  /** The full sequence ran. `terminated` is false when the tree was already dead. */
  | {
      readonly status: 'repaired';
      readonly terminated: boolean;
      readonly successor: ElectionOutcome;
    };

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
  return outcome.status === 'repaired' || outcome.status === 'repair_incomplete';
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
   * Defaults to a real sleep of {@link M3_REPROBE_GAP_MS}. A zero-gap default was rejected:
   * two probes issued in the same tick against a peer that is merely slow would both fail for
   * the same transient reason, which is the correlated failure the second probe exists to
   * break.
   */
  readonly sleep?: (ms: number) => Promise<void>;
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
  | 'repair_liveness_unanswerable'
  | 'repair_tree_terminated'
  | 'repair_death_unverified'
  | 'repair_successor_elected';

/** §4.11.3's bounded gap between the two consecutive under-lock proof probes. */
export const M3_REPROBE_GAP_MS = 250;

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
 * not a `DiscoveryFailure`), `starting` is refused outright, and `draining` is refused until
 * the deadline the supervisor itself is required to honour has already passed.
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
      // Whether anything is terminated is decided by the under-lock re-probe and three-valued
      // liveness below, which is what distinguishes a dead tree from a slow one.
      return null;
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

  const refusal = triage(request.trigger, request.triageContext);
  if (refusal !== null) return { status: 'not_applicable', reason: refusal };
  note('repair_triage_passed');

  const handle: LockHandle | null = await deps.lock.tryAcquire(
    dir,
    request.lockWaitMs,
  );
  if (handle === null) return { status: 'lock_unavailable' };
  note('repair_lock_held');

  try {
    /**
     * One under-lock probe: a FRESH paired read plus one health proof, with the pair's
     * identity captured so two probes can be compared.
     *
     * Fresh on every call because the whole point is that an idle exit or election may have
     * rotated both records — under the lock they cannot rotate again *while we look*, but
     * they can and do rotate between the two probes, which is what `pair_rotated` detects.
     */
    type UnderLock =
      | { readonly kind: 'proven'; readonly health: HealthObject }
      | { readonly kind: 'failed'; readonly endpoint: string; readonly tokenHex: string; readonly reason: 'proof_failed' | 'unreachable'; readonly detail: string }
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
      if (outcome.status === 'healthy' || outcome.status === 'not_ready') {
        return { kind: 'proven', health: outcome.health };
      }
      // `seen` is assigned by the callback above, which necessarily ran to produce a probe
      // outcome. The non-null assertion is load-bearing rather than cosmetic: reaching here
      // with a null pair would mean `withGenerationPair` returned `ok` without invoking its
      // own callback, which its contract forbids.
      const pair = seen as unknown as { endpoint: string; tokenHex: string };
      return { kind: 'failed', ...pair, reason: outcome.status, detail: outcome.detail };
    };

    const settleNonDestructive = (probe: UnderLock & { kind: 'records' | 'proven' }): MonitorOutcome =>
      probe.kind === 'proven'
        // PROVEN under the stable snapshot. §4.11.3: release without termination. This is the
        // branch that keeps a healthy post-rotation supervisor alive.
        ? { status: 'stale_records', health: probe.health }
        : probe.absent
          // Both records absent means the generation retired cleanly between discovery and
          // now. Nothing to terminate; not a proof failure.
          ? { status: 'endpoint_vanished', detail: probe.detail }
          : { status: 'records_unusable', detail: probe.detail };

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

    await (deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); })))(
      M3_REPROBE_GAP_MS,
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

    // **§4.11.3's `endpoint_vanished` clause, preserved exactly where it was written.**
    //
    // *"An `unreachable` result from the stable-snapshot health probe has its own named,
    // non-destructive outcome… monitor repair does not manufacture licence to kill or elect
    // from endpoint absence."* That paragraph was written for the Stage-A trigger set, where
    // the only way in was `unproven_peer` — a peer that HAD answered. For that entrance an
    // absent endpoint means the suspicion evaporated, and releasing is right.
    //
    // **The DD-10 entrances are the opposite case and must not inherit that refusal**, or the
    // actor §13.5.1 requires could never act: a client arrives *because* nothing answered, so
    // returning "nothing answered" as a refusal would make the hung-supervisor path
    // unreachable — *"a green `monitor.ts` mechanism test without the §7.2b production client
    // actor does not discharge this row."* For those entrances the three-valued tree instrument
    // below is the evidence, and it gates every destructive step: `dead` skips termination,
    // `alive` terminates and verifies, `unanswerable` refuses.
    //
    // **Recorded as an interpretive divergence rather than resolved silently:** §4.11.3's
    // paragraph and §13.5.1's DD-10 row point opposite ways for an unreachable endpoint, and
    // this reading is the narrowest that satisfies both. It is queued for the CP.
    if (first.reason === 'unreachable' && request.trigger.status === 'unproven_peer') {
      return { status: 'endpoint_vanished', detail: first.detail };
    }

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
      },
      deps.election,
    );

    note('repair_successor_elected');
    return { status: 'repaired', terminated, successor };
  } finally {
    // The monitor owns the lease for the whole sequence and releases it exactly once —
    // `elect` was handed it and deliberately does not release what it did not acquire.
    await handle.release();
  }
}
