/**
 * CP-063 Stage A — singleton election, generation issuance, and the GPU-posture gate.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A ordering step 8).
 * Frozen by: §4.11.3 (the lock), §4.11.5 (issuance order, single writers, write-ahead),
 * §4.11.6 (GPU posture across generations), §4.3 / §4.7 (bounded wait, one retry),
 * §4.8 steps 2-3.
 *
 * ## The lock is INJECTED, and it deliberately cannot report abandonment
 *
 * §4.11.3 requires an OS primitive *"whose lifetime is bound to its holder"* — a byte-range
 * lock or a named mutex — and forbids a lock **file**, which A0 measured bricks permanently
 * on holder crash (`O_EXCL`: contender gets `EEXIST` forever, repair needs the lock, nothing
 * repairs the lock). It then leaves a genuine choice open:
 *
 * > *"Either keep a handle open for the lifetime of the runtime directory, or do not rely on
 * > abandonment detection and derive the same conclusion from the tree-liveness check...
 * > whichever is chosen, the implementation does not assume a signal it will not receive."*
 *
 * **This module takes the second branch, and makes it structural: {@link ElectionLock}
 * exposes no abandonment signal at all.** A0 measured why the first is a trap — killing the
 * holder yielded `WAIT_OBJECT_0`, not `WAIT_ABANDONED`, because the last handle had closed
 * and destroyed the named object, so the next `CreateMutexW` created a *new* mutex. A design
 * expecting `WAIT_ABANDONED` therefore **cannot distinguish "I am first" from "the previous
 * holder died mid-transaction"** unless some process keeps a handle open for the lifetime of
 * the runtime directory — a keeper process this design does not have.
 *
 * The conclusion is derived instead from §4.11.5's **write-ahead record**:
 * `generationsOpened > generationsClosed` with no valid `supervisor-exit` marker *is* the
 * unclean-death detector, it needs no keeper, and it survives the lock object's destruction.
 * Leaving the signal out of the interface is what stops a later implementer reaching for it.
 *
 * ## Issuance order is normative, not incidental
 *
 * §4.11.5: *"acquire the election lock → atomically replace `R/token` with fresh `T` →
 * atomically replace `R/endpoint` with a fresh randomized name → increment
 * `generationsOpened` → spawn → release."*
 *
 * The increment sits **after** both records and **before** the spawn. That placement is the
 * whole write-ahead: a crash before it leaves an unused pair the next election overwrites,
 * and a crash after it leaves `opened > closed`, which the next election reads as unclean.
 * Reordering it after the spawn would make a supervisor that died during startup invisible
 * to the cross-generation bound.
 */

import { generateNonce, generateToken } from './protocol.js';
import { runtimeDirectoryIdentity } from './discovery.js';
import type { ExecutionProvider } from './execution-profile.js';
import {
  type ElectionBlock,
  type FailureBoundConfig,
  type GenerationsRecord,
  type PriorGenerationClass,
  clearSupervisorExit,
  electionBlock,
  initialGenerations,
  readGenerations,
  readSupervisorExit,
  reconcilePriorGeneration,
  removeGenerationPair,
  writeEndpoint,
  writeGenerations,
  writeToken,
} from './failure-record.js';
import type { AclVerifier } from './failure-record.js';

/* ------------------------------------------------------------------------- */
/* The lock (§4.11.3)                                                         */
/* ------------------------------------------------------------------------- */

export interface LockHandle {
  release(): Promise<void>;
}

/**
 * The singleton election lock.
 *
 * **No abandonment signal is exposed, deliberately** — see the header. `tryAcquire` resolves
 * to `null` when the bound elapses without acquisition, which is an ordinary lost race and
 * not an error: §4.3 has losing clients *"wait bounded before spending their retry."*
 */
export interface ElectionLock {
  tryAcquire(name: string, timeoutMs: number): Promise<LockHandle | null>;
}

/** Stable per-`R` lock name. Derived from the directory identity for the same reason the job
 *  name is (§4.11.2): a raw path is not a legal Win32 object name. */
export function electionLockName(runtimeDirectory: string): string {
  return `sams-broker-election-${runtimeDirectoryIdentity(runtimeDirectory)}`;
}

/* ------------------------------------------------------------------------- */
/* The endpoint name (§4.3)                                                   */
/* ------------------------------------------------------------------------- */

/**
 * A fresh randomized per-generation endpoint name.
 *
 * §4.3: *"Idle exit creates repeated generations, so a fixed name would make the window
 * pollable rather than merely raceable. Rev 33 makes the endpoint name random per generation
 * and records it inside protected `R`."*
 *
 * **Unpredictability is not secrecy, and this must not be read as a security control** —
 * §4.3 is explicit that *"the `\\.\pipe\` namespace is enumerable... name squatting remains
 * a platform fact."* Randomization removes the *pollable fixed target*; admission is decided
 * by the §4.4 possession proof, never by the name.
 *
 * The directory identity is included so two accounts on one machine cannot collide on a
 * name, which would otherwise present as an inexplicable bind failure.
 */
export function freshEndpointName(runtimeDirectory: string): string {
  return `\\\\.\\pipe\\sams-broker-${runtimeDirectoryIdentity(runtimeDirectory)}-${generateNonce()}`;
}

/* ------------------------------------------------------------------------- */
/* Outcomes                                                                   */
/* ------------------------------------------------------------------------- */

export interface ElectedGeneration {
  /**
   * The generation's endpoint. Safe to return: §4.3 records that the `\\.\pipe\` namespace
   * is enumerable, so the name is not a secret and unpredictability is not secrecy.
   */
  readonly endpoint: string;
  readonly generationsOpened: number;
  readonly priorClass: PriorGenerationClass;
}

/**
 * **`T` is deliberately absent from this result.**
 *
 * The electing client has no use for it: §4.3 requires every participant, including this
 * one, to read `R/token` and `R/endpoint` as a fresh pair *immediately before each
 * connection attempt*, and the spawned supervisor reads its own pair from `R`. Returning the
 * secret here would hand the elector a long-lived reference and reintroduce precisely the
 * cached-`T` lifetime that `discovery.withGenerationPair` exists to bound — through the one
 * path that looks legitimate because this process is the one that generated it.
 */


export type ElectionOutcome =
  | ({ readonly status: 'elected' } & ElectedGeneration)
  /** Another client holds the lock. §4.7: the caller waits bounded, then spends its ONE retry. */
  | { readonly status: 'lost_race' }
  /** §4.11.5's windowed bound, or its cooldown. Clients stop electing. */
  | { readonly status: 'blocked'; readonly reason: ElectionBlock }
  /** §4.11.6 — a GPU-profile worker may not be started without explicit user action. */
  | { readonly status: 'gpu_blocked' }
  /** The `generations` record itself failed closed (§4.11.5). Never treated as a fresh start. */
  | { readonly status: 'records_unusable'; readonly detail: string }
  /** The spawn was attempted and failed. `generationsOpened` is deliberately NOT rolled back. */
  | { readonly status: 'spawn_failed'; readonly detail: string };

/* ------------------------------------------------------------------------- */
/* Election                                                                   */
/* ------------------------------------------------------------------------- */

export type SpawnSupervisorFn = (params: { endpoint: string; runtimeDirectory: string }) => Promise<void>;

export interface ElectionDependencies {
  readonly lock: ElectionLock;
  readonly spawn: SpawnSupervisorFn;
  readonly failureBound: FailureBoundConfig;
  readonly nowMs: () => number;
  readonly verifyAcl?: AclVerifier;
}

export interface ElectionRequest {
  readonly runtimeDirectory: string;
  /** The profile the elected supervisor would run. Stage A is `cpu` (§9.1 item 1). */
  readonly executionProvider: ExecutionProvider;
  /**
   * §4.11.6's escape: *"does not spawn a GPU-profile worker **without explicit user or
   * operator action**."* Defaults to `false`, so the gate is closed unless a caller
   * deliberately opens it — absent means blocked, exactly as an unreadable posture does.
   */
  readonly userAuthorizedGpu?: boolean;
  /** §4.3 / §4.7: how long a losing client waits before spending its retry. */
  readonly lockWaitMs: number;
  /**
   * A lock the caller ALREADY holds, for §4.11.3 step 4.
   *
   * **This exists because the CP's two sequences compose over the same primitive and it
   * never says how.** §4.11.3 has the monitor *"take the same singleton election lock used
   * for spawn"*, and its step 4 then requires it to *"elect and start exactly one
   * successor"* — but §4.11.5's issuance order begins *"acquire the election lock"*, the
   * one already held. Re-acquiring is not a benign no-op: with a byte-range lock it
   * deadlocks, and **with a named mutex it silently succeeds**, because A0 measured that a
   * named mutex is re-entrant for its owning thread. The re-entrant case is the dangerous
   * one — it would look like working code while the release count no longer matches, so the
   * lock would be dropped one acquisition early, mid-repair.
   *
   * When supplied, `elect` performs no acquisition and **no release**: the lock belongs to
   * its holder for the whole repair, exactly as §4.11.3 requires. Passing the lease rather
   * than re-taking it is what makes that structural instead of a rule someone must remember.
   */
  readonly heldLock?: LockHandle;
}

/**
 * Acquire the singleton lock, classify the prior generation, issue a fresh generation in
 * §4.11.5's normative order, and spawn.
 *
 * The lock, the spawn and the clock are injected for the same reason `failure-record.ts`
 * injects its ACL verifier: the **orchestration** and the **platform primitive** fail
 * differently, and an orchestration provable only through real FFI is an orchestration whose
 * branches are mostly untested. §9.1 item 13's crash arm still requires the real primitive —
 * this makes the ordering provable, not the primitive.
 */
export async function elect(request: ElectionRequest, deps: ElectionDependencies): Promise<ElectionOutcome> {
  const { runtimeDirectory: dir } = request;

  // A lock supplied by the caller is USED, never re-acquired — see `heldLock`.
  const handle = request.heldLock ?? await deps.lock.tryAcquire(electionLockName(dir), request.lockWaitMs);
  if (handle === null) return { status: 'lost_race' };

  try {
    // ---- classify the prior generation, under the lock -------------------------------
    const generationsRead = readGenerations(dir, deps.verifyAcl);
    if (generationsRead.status === 'malformed') {
      // §4.11.5 fails closed. A corrupt counter must NOT be replaced with a fresh zeroed
      // record here: that would erase an accumulated failure count and turn the bound this
      // file exists to enforce into a self-clearing one. Clearing it is a user/operator act.
      return { status: 'records_unusable', detail: generationsRead.detail };
    }
    const current: GenerationsRecord = generationsRead.status === 'ok'
      ? generationsRead.record
      : initialGenerations();

    const reconciliation = reconcilePriorGeneration(
      current,
      readSupervisorExit(dir, deps.verifyAcl),
      deps.nowMs(),
      deps.failureBound,
    );

    // ---- the two gates, both BEFORE any issuance -------------------------------------
    const blocked = electionBlock(reconciliation.record, deps.nowMs(), deps.failureBound);
    if (blocked !== null) {
      // Persist the classification even though we are refusing: the failure we just counted
      // must survive, or a client that refuses and exits leaves the count where it was and
      // the loop resets one refusal at a time.
      writeGenerations(dir, reconciliation.record);
      clearSupervisorExit(dir);
      return { status: 'blocked', reason: blocked };
    }

    // §4.11.6. `gpuPosture` is carried across supervisor death by the record, so the
    // knowledge of a lost GPU context reaches this client even though the supervisor that
    // observed it is gone. Absent or unreadable already resolved to `blocked` upstream.
    const gpuRequested = request.executionProvider === 'webgpu';
    if (gpuRequested && reconciliation.record.gpuPosture === 'blocked' && request.userAuthorizedGpu !== true) {
      writeGenerations(dir, reconciliation.record);
      clearSupervisorExit(dir);
      return { status: 'gpu_blocked' };
    }

    // ---- issuance, in §4.11.5's NORMATIVE order --------------------------------------
    // Consume the prior marker first, so a stale one cannot later be credited to this
    // generation, and clear any stale pair unconditionally (§4.11.5: "The next lock holder
    // removes any stale matched pair before rotating both unconditionally").
    clearSupervisorExit(dir);
    removeGenerationPair(dir);

    const token = generateToken();
    try {
      writeToken(dir, token);                                    // 1. token
    } finally {
      // The generated copy dies with this scope. `R/token` is the only place `T` lives, and
      // the DACL on `R` is what protects it (§4.3) — this is lifetime hygiene, not a control.
      token.fill(0);
    }

    const endpoint = freshEndpointName(dir);
    writeEndpoint(dir, endpoint);                                // 2. endpoint

    const opened = reconciliation.record.generationsOpened + 1;
    writeGenerations(dir, { ...reconciliation.record, generationsOpened: opened });   // 3. write-ahead

    // 4. spawn — after the write-ahead, so a supervisor that dies during startup is visible
    //    to the next election as `opened > closed` rather than vanishing.
    try {
      await deps.spawn({ endpoint, runtimeDirectory: dir });
    } catch (error) {
      // `generationsOpened` is deliberately NOT rolled back. A supervisor that could not
      // start IS a failure, and the next election must count it. Rolling back would hide a
      // reproducible startup failure from the very bound designed to stop it looping.
      return { status: 'spawn_failed', detail: (error as Error).message };
    }

    return {
      status: 'elected',
      endpoint,
      generationsOpened: opened,
      priorClass: reconciliation.priorClass,
    };
  } finally {
    // 5. release — in `finally`, because a lock held past a throw is the bricking failure
    //    §4.11.3 spends a whole subsection forbidding, arriving by a different route.
    //    Release ONLY what this call acquired: a caller-supplied lease belongs to its
    //    holder for the whole of §4.11.3's repair, and dropping it here would end the
    //    monitor's exclusivity while it is still terminating a tree.
    if (request.heldLock === undefined) await handle.release();
  }
}
