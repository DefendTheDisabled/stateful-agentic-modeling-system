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
import { elect, electionLockName } from './election.js';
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
export function createCustodyTreeOps(backend: CustodyBackend): MonitorTreeOps {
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
        const killed = await opened.value.terminate(TREE_TERMINATION_EXIT_CODE);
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
  /** §4.11.4 — proven and responsive. Never repaired. */
  | 'peer_proven_responsive'
  /** §4.3 — nothing listening; elect and start one instead (no stale endpoint on Windows). */
  | 'endpoint_unreachable'
  /** Ordinary cold start. */
  | 'no_supervisor'
  /** §4.11.5 fails closed; not a licence to terminate. */
  | 'records_unusable';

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
}

/* ------------------------------------------------------------------------- */
/* Triage (§4.11.3 / §4.11.4) — before any lock is taken                      */
/* ------------------------------------------------------------------------- */

/**
 * Exhaustive, and deliberately so: adding a discovery failure mode should be a type error
 * here rather than silently defaulting into — or out of — repair eligibility.
 *
 * Returns `null` when the trigger IS repair-eligible.
 */
export function triage(trigger: DiscoveryFailure): NotApplicableReason | null {
  switch (trigger.status) {
    case 'unproven_peer':
      return null;
    case 'not_ready':
      return 'peer_proven_responsive';
    case 'endpoint_unreachable':
      return 'endpoint_unreachable';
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

  const refusal = triage(request.trigger);
  if (refusal !== null) return { status: 'not_applicable', reason: refusal };

  const handle: LockHandle | null = await deps.lock.tryAcquire(
    electionLockName(dir),
    request.lockWaitMs,
  );
  if (handle === null) return { status: 'lock_unavailable' };

  try {
    // ---- the stable-snapshot re-probe (§4.11.3) ---------------------------------------
    // A FRESH paired read, not the pair discovery used: the whole point is that an
    // idle-exit or election may have rotated both records, and under the lock they cannot
    // rotate again while we look. §4.7's retry budget is already spent, so this is exactly
    // ONE probe — the CP says "one health-only proof probe", not another retry loop.
    const snapshot = await withGenerationPair(
      dir,
      async ({ token, endpoint }) => deps.probe(endpoint, token),
      deps.verifyAcl,
    );

    if (!snapshot.ok) {
      const read = snapshot.read;
      // Both absent under the lock means the generation retired cleanly between discovery
      // and now. Nothing to terminate; this is not a proof failure.
      return read.status === 'absent'
        ? { status: 'endpoint_vanished', detail: 'generation records absent under lock' }
        : { status: 'records_unusable', detail: read.detail };
    }

    const outcome = snapshot.value;
    if (outcome.status === 'healthy' || outcome.status === 'not_ready') {
      // PROVEN under the stable snapshot. §4.11.3: release without termination.
      // This is the branch that keeps a healthy post-rotation supervisor alive.
      return { status: 'stale_records', health: outcome.health };
    }
    if (outcome.status === 'unreachable') {
      return { status: 'endpoint_vanished', detail: outcome.detail };
    }

    // ---- destructive repair: ONLY reached on a proof failure under the snapshot -------

    // Step 1 — verify whether the supervisor process and its tree are alive.
    const liveness = await deps.tree.treeLiveness(dir);
    if (liveness === 'unavailable') {
      // Cannot answer the question. Electing beside a possibly-live tree is what §4.11.3
      // forbids ("rather than risking two live model owners"), so stop here.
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
        // §4.11.3: "If death cannot be verified, no successor is started."
        return {
          status: 'repair_incomplete',
          reason: 'death_unverified',
          ...(kill.detail === undefined ? {} : { detail: kill.detail }),
        };
      }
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

    return { status: 'repaired', terminated, successor };
  } finally {
    // The monitor owns the lease for the whole sequence and releases it exactly once —
    // `elect` was handed it and deliberately does not release what it did not acquire.
    await handle.release();
  }
}
