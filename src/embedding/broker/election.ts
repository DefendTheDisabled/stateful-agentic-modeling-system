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

import type { BrokerCustodyBackend, LinuxModelOwnerProof, SingletonScope } from './custody-backend.js';
import { generateNonce, generateToken } from './protocol.js';
import {
  branchFor,
  initialDiagnostics,
  readDiagnostics,
  writeDiagnostics,
  type DiagnosticsBranch,
} from './diagnostics.js';
import type { ProbeFn } from './discovery.js';
import { resolveRuntimeDirectoryWithBranch, runtimeDirectoryIdentity, withGenerationPair } from './discovery.js';
import type { ExecutionProvider } from './execution-profile.js';
import { buildBrokerLaunchSpec, ensureSafeWorkingDirectory, interpreterProofMatches, type InterpreterProof } from './launch.js';
import { buildSupervisorArgv } from './supervisor.js';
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
  advanceGpuRecovery, gpuRecoveryBlock, initialGpuRecovery, machineBootEpochMs,
  readGpuRecovery, sameGpuRecoveryBoot, supervisorExitModifiedAtMs, writeGpuRecovery,
} from './failure-record.js';
import { failedGenerationIncident } from './gpu-incidents.js';
import type { AclVerifier } from './failure-record.js';

/* ------------------------------------------------------------------------- */
/* The lock (§4.11.3)                                                         */
/* ------------------------------------------------------------------------- */

export interface LockHandle {
  release(): Promise<void>;
  /**
   * The namespace the lease's object was actually created in (§4.3 Stage-B), when the
   * implementation knows it.
   *
   * **Optional, and the absence is meaningful rather than a gap.** Only the real custody
   * lease resolves a namespace; the in-process locks that most arms inject resolve nothing,
   * and a required field would force every one of them to state a scope they never chose.
   * `undefined` therefore means *not established*, and {@link initialDiagnostics} records it
   * as `null` — which is the honest reading, not a default. A record that printed `'local'`
   * for a lock that never asked would be a measurement invented by its own schema.
   */
  readonly singletonScope?: SingletonScope;
}

/**
 * The singleton election lock.
 *
 * **No abandonment signal is exposed, deliberately** — see the header. `tryAcquire` resolves
 * to `null` when the bound elapses without acquisition, which is an ordinary lost race and
 * not an error: §4.3 has losing clients *"wait bounded before spending their retry."*
 */
export interface ElectionLock {
  /**
   * Acquire the singleton lock for a **runtime directory**, not for a name.
   *
   * ## The seam takes `R` because a name crossing it is a second naming authority
   *
   * Through pass 8 this took a pre-derived `name`, and §7.2a called that seam *"structurally
   * unused... a parameter the real adapter ignores."* Pass 9 measured how far that had
   * already gone: the real primitive is `CustodyBackend.acquireElectionLease(runtimeDirectory)`,
   * which derives the name **internally** — since Stage B through
   * `adapter-win32.ts`'s `resolveSingletonNames`, as `Global\<base>-<SID>-election` or, on a
   * diagnosed fallback, Stage A's `Local\<base>-election` (§4.3). A second derivation rule for
   * one lock used to sit in this file, and nothing failed only because the real path never
   * travelled this interface; it was retired at Stage B — see the note where it stood.
   *
   * That is the hazard, stated plainly: wiring this seam to the real primitive *by the name
   * it carried* would have created a **different mutex** than `acquireElectionLease` uses, so
   * two processes would elect concurrently while each believed it held the lock — §4.3's
   * singleton fork, arriving through the one path that looks like correct wiring. Passing `R`
   * makes that unexpressible; only the adapter can name the object.
   *
   * Resolves `null` when the bound elapses without acquisition — an ordinary lost race, not
   * an error: §4.3 has losing clients *"wait bounded before spending their retry."* No
   * abandonment signal is exposed, deliberately; see the header.
   */
  tryAcquire(runtimeDirectory: string, timeoutMs: number): Promise<LockHandle | null>;
}

/*
 * `electionLockName` was retired at Stage B, and the reason is a defect rather than tidiness.
 *
 * It was a THIRD derivation of the lock name, called by nothing in production and kept on the
 * ground that it *"states the naming rule the identity must satisfy — case-folded … and
 * directory-distinct — and those properties are asserted against it directly."* The premise
 * was false in the part that mattered. It built its name from `runtimeDirectoryIdentity`,
 * while the live lock builds its own from `adapter-win32.ts`'s `jobNameFor` — a **different**
 * normalizer. So the arm that asserted case-folding asserted it of a string no lock ever used,
 * and would have gone on passing had the live derivation stopped folding case entirely: an
 * assertion whose passing is not evidence of the property it names.
 *
 * The properties are real and still asserted — against the live derivation, in
 * `embedding-broker-custody.test.ts`, where `deriveTreeAddress` already proves determinism and
 * directory-distinctness and now proves case-folding too. §4.11.5 is explicit that *"the seam
 * carries `R`, never a second lock name, so the adapter remains the sole naming authority"*;
 * Stage B's `resolveSingletonNames` is that authority, and this function was the last
 * competing statement of it.
 */

/** How often {@link createCustodyElectionLock} re-tries a contended lease within its bound. */
export const ELECTION_LEASE_POLL_MS = 25;

/**
 * The production {@link ElectionLock} — an adapter over the real OS lease.
 *
 * ## This had NO production implementer, and the omission was invisible for a known reason
 *
 * §7.2a enumerates *modules*, and every module row read as complete: this file **declares**
 * `ElectionLock`, `adapter-win32.ts` **implements** `acquireElectionLease`, and no row named
 * the adapter between them. The only place the two were ever joined was a test helper
 * (`embedding-broker-monitor-repair.test.ts:204`). That is the same shape as `MonitorTreeOps`
 * (pass 6) and the client→election link (pass 9): **when a module row list is the completeness
 * check, the things it never names are invisible to it.**
 *
 * It lives here rather than in `adapter-win32.ts` because the seam takes a **runtime
 * directory** and the backend derives the object name internally — this function is the one
 * place that division is stated. Putting it in the platform module would make the adapter
 * import the interface it exists to satisfy.
 *
 * ## The bound lives HERE because the backend does not wait
 *
 * `acquireElectionLease` calls `WaitForSingleObject(handle, 0)` (`adapter-win32.ts:565`) — a
 * zero timeout, an immediate try. So a contended lease fails instantly, and §4.3's *"losing
 * clients wait bounded before spending their retry"* would be false for every production
 * caller if this adapter simply forwarded one attempt. The bound is honoured by re-trying
 * until `timeoutMs` elapses. Widening the backend's own wait was rejected: `WaitForSingleObject`
 * blocks the calling **thread**, which on Bun's single-threaded FFI path would stall the event
 * loop for the whole wait — including the timers and I/O of whatever else this process is doing.
 *
 * A failed lease yields `null`, which {@link ElectionLock} defines as an ordinary lost race
 * rather than an error.
 */
export function createCustodyElectionLock(
  custody: BrokerCustodyBackend,
  pollMs: number = ELECTION_LEASE_POLL_MS,
): ElectionLock {
  return {
    async tryAcquire(runtimeDirectory: string, timeoutMs: number): Promise<LockHandle | null> {
      // `<=` on the first pass would skip the attempt entirely at `timeoutMs === 0`; §4.11.3's
      // monitor and a zero-wait caller both still deserve one honest try.
      const deadline = Date.now() + Math.max(0, timeoutMs);
      for (;;) {
        const lease = await custody.acquireElectionLease(runtimeDirectory);
        if (lease.ok) {
          const held = lease.value;
          // The scope travels with the handle because the elector needs it two steps later,
          // at §4.11.5's step 3½, and `election.ts` must not import the platform module to
          // ask again — a second resolution is a second naming authority (§4.3).
          return { release: (): Promise<void> => held.release(), singletonScope: held.scope };
        }
        if (Date.now() >= deadline) return null;
        await new Promise<void>((resolve) => { setTimeout(resolve, pollMs); });
      }
    },
  };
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
/* The under-lock liveness re-probe (§4.11.3's idiom, applied to §4.11.5)      */
/* ------------------------------------------------------------------------- */

/**
 * §4.11.3's **three-valued** liveness vocabulary, applied to the *start* path.
 *
 * The CP states it for the monitor: *"obtain a **three-valued** tree-liveness result:
 * `alive`, `dead` (verified), or `unavailable` — the last is the **unanswerable** state, not
 * a synonym for death"*, and *"**never** collapse uncertainty into death or elect beside a
 * possibly-live tree."* The same three values decide issuance here, and for the same reason:
 * two live model owners is the failure, and it does not become acceptable because the second
 * one arrived through the start path rather than through repair.
 */
export type SupervisorLiveness = 'alive' | 'dead' | 'unanswerable';

export interface LivenessVerdict {
  readonly liveness: SupervisorLiveness;
  /**
   * Why. Carried into `records_unusable.detail` behind {@link LIVENESS_UNANSWERABLE} on the
   * refusal path, so *"the liveness question could not be answered"* stays distinguishable
   * from *"the `generations` record is corrupt"* — the two share an outcome member but not a
   * remedy, and a bare status would make an arm's pass evidence of neither in particular.
   */
  readonly detail: string;
}

/**
 * The instrument {@link elect} consults under the lease, immediately before issuance.
 *
 * Injected for the reason the lock and the spawn are injected: the **decision** and the
 * **platform primitive** fail differently, and a decision provable only through real process
 * trees is a decision whose branches are mostly untested.
 */
export interface ElectionLiveness {
  /** Is the supervisor recorded in `R` alive? Answered under the election lease. */
  recordedSupervisor(runtimeDirectory: string): Promise<LivenessVerdict>;
}

/*
 * `LIVENESS_UNANSWERABLE` lived here — a string prefix stuffed into `records_unusable.detail`
 * so an arm could tell the two apart. It is retired: the two now have their own outcome
 * members, so the distinction is in the type rather than in prose a consumer has to parse.
 * See {@link ElectionOutcome}'s `liveness_unanswerable`.
 */

/**
 * The production {@link ElectionLiveness} — the monitor's own instruments, composed.
 *
 * ## Why this takes a structural `treeLiveness` rather than `MonitorTreeOps`
 *
 * `monitor.ts` imports this module (it hands `elect` its held lease for §4.11.3 step 4), so
 * naming `MonitorTreeOps` here — even with `import type`, which is still an edge the purity
 * walker traverses (evidence §23.4) — would make the two modules mutually importing. The
 * parameter is the same shape `createCustodyTreeOps` returns, so the real instrument passes
 * without adaptation and there is exactly one implementation of it.
 *
 * ## The composition rule, and which instrument decides what
 *
 * Neither instrument alone is sufficient, and they are combined so that **either** may
 * establish life while **both** are required to establish death:
 *
 *   - A **proven, responsive** peer is alive whatever state it reports. §4.11.4:
 *     *"A **mutually proven, responsive** endpoint is not repaired by a monitor."* `starting`
 *     (a model load) and `draining` (§4.11.6's deliberate refusal) are both live model
 *     owners; a client attaches and takes §4.7's bounded wait, which already discriminates
 *     the two (`client.ts` `stillStarting`).
 *   - An **unreachable or unproven** endpoint proves nothing on its own. On Windows the
 *     kernel destroys a pipe on last handle close (§4.11.4), so `unreachable` is equally
 *     consistent with *"the supervisor died"* and *"the supervisor has not bound yet"* — and
 *     the second is exactly the losing side of the concurrent-start race. The tree is what
 *     discriminates them.
 *
 * ## The cold start costs no tree call, and that is deliberate
 *
 * Windows `client.ts` reaches election only on `no_supervisor` — records
 * **absent** — so that path answers `dead` from the paired read alone, with no
 * probe/FFI. CP-stm-093 Linux also admits a structurally torn pair and consults
 * model-owner liveness for both absent and torn records, before any mutation.
 *
 * **On Windows, a live tree with no records is therefore not detected here, and the residual is stated
 * rather than hidden.** Consulting the tree on an absent pair was considered and rejected:
 * §4.11.5's idle choreography removes the pair *before* the supervisor exits, so there is a
 * real window in which records are absent and the tree is still alive, and refusing there
 * would convert a legitimate cold start into a stall. The CP sanctions electing in exactly
 * that window — *"A racing client observes `endpoint_vanished`; its next request … may
 * execute Rev-38 element (e) and elect a successor."* The orphan state this leaves undetected
 * is the one **this change removes at its source**: issuance no longer rotates a live
 * generation's records away.
 */
export function createElectionLiveness(deps: {
  /** Linux must ask about ownership even when the pair is absent. Windows keeps its shortcut. */
  readonly inspectAbsentPair?: boolean;
  /** {@link createCustodyTreeOps}'s `treeLiveness`, structurally. See above. */
  readonly treeLiveness: (runtimeDirectory: string) => Promise<'alive' | 'dead' | 'unavailable'>;
  /** One connect-and-handshake attempt — the same {@link ProbeFn} discovery uses. */
  readonly probe: ProbeFn;
  readonly verifyAcl?: AclVerifier;
}): ElectionLiveness {
  const fromTree = async (dir: string, why: string): Promise<LivenessVerdict> => {
    const tree = await deps.treeLiveness(dir);
    if (tree === 'alive') return { liveness: 'alive', detail: `${why}; tree alive` };
    if (tree === 'dead') return { liveness: 'dead', detail: `${why}; tree dead` };
    // NOT collapsed into `dead`. §4.11.3: the unanswerable state *"is not a synonym for
    // death"*, and treating it as one is how a second live model owner gets elected.
    return { liveness: 'unanswerable', detail: `${why}; tree liveness unavailable` };
  };

  return {
    async recordedSupervisor(runtimeDirectory: string): Promise<LivenessVerdict> {
      // A FRESH paired read under the lease, never the pair the caller's discovery used:
      // the whole point is that an election may have published a pair since, and under the
      // lock it cannot rotate again while we look. This is §4.11.3's stable snapshot.
      const probed = await withGenerationPair(
        runtimeDirectory,
        async ({ token, endpoint }) => deps.probe(endpoint, token),
        deps.verifyAcl,
      );

      if (!probed.ok) {
        if (probed.read.status === 'absent') {
          if (deps.inspectAbsentPair) return fromTree(runtimeDirectory, 'no pair; Linux owner check');
          return { liveness: 'dead', detail: 'no generation records — cold start' };
        }
        // A torn or corrupt pair cannot be probed at all, so the tree is the only instrument
        // left. §4.11.5 has the next lock holder clear such a pair unconditionally — but only
        // once it is established that no supervisor is behind it.
        return fromTree(runtimeDirectory, `records ${probed.read.detail}`);
      }

      const outcome = probed.value;
      if (outcome.status === 'healthy' || outcome.status === 'not_ready') {
        return { liveness: 'alive', detail: `peer proven, state ${outcome.health.state}` };
      }
      if (outcome.status === 'proven_peer_closed') {
        return { liveness: 'alive', detail: 'peer closed after server proof' };
      }
      if (outcome.status === 'protocol_incompatible') {
        return { liveness: 'alive', detail: 'authenticated peer uses another protocol' };
      }
      return fromTree(runtimeDirectory, `probe ${outcome.status}: ${outcome.detail}`);
    },
  };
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


/**
 * Why this caller is not the elector. **Both values mean the same thing to a client** — a
 * supervisor is coming up, so wait bounded and attach (`client.ts` takes §4.7's bounded wait
 * for `lost_race` exactly as it does for `started`) — and they are held apart because they
 * are established by different evidence and a test that could not tell them apart would be
 * unable to attribute its own pass.
 */
export type LostRaceReason =
  /** The lease was not acquired within `lockWaitMs`. Another client is issuing right now. */
  | 'lock_unavailable'
  /**
   * The lease WAS acquired, and the under-lock re-probe found the recorded supervisor alive
   * or starting (§4.11.5). No record is touched: issuance never rotates a live generation's
   * pair away from it.
   */
  | 'supervisor_live';

export type ElectionOutcome =
  | ({ readonly status: 'elected' } & ElectedGeneration)
  /**
   * Not the elector. §4.7: the caller waits bounded, then spends its ONE retry.
   *
   * **`reason` was added at pass 15 and the widening is the substance.** Through pass 14 this
   * meant only *"another client holds the lock"*, and the gap that left is what forked the
   * singleton: a client that **waited** for the lock rather than losing the race became the
   * next elector and rotated a live generation's pair away, so the singleton held only while
   * `lockWaitMs` was shorter than the winner's lock hold — tuning-dependent, and the wrong
   * way round (a *shorter* wait made the system more correct). The second reason is the
   * repair: acquiring the lease no longer implies the right to issue.
   */
  | { readonly status: 'lost_race'; readonly reason: LostRaceReason }
  /** §4.11.5's windowed bound, or its cooldown. Clients stop electing. */
  | { readonly status: 'blocked'; readonly reason: ElectionBlock }
  /** §4.11.6 — a GPU-profile worker may not be started without explicit user action. */
  | { readonly status: 'gpu_blocked' }
  /** The `generations` record itself failed closed (§4.11.5). Never treated as a fresh start. */
  | { readonly status: 'records_unusable'; readonly detail: string }
  /**
   * §4.11.3's **unanswerable** liveness verdict — the question could not be answered, which
   * *"is not a synonym for death"*.
   *
   * **A separate member because the remedies are opposite.** A corrupt `generations` record is
   * STICKY: §4.11.5 deliberately refuses to self-heal it, and clearing it is a destructive
   * operator act. An unanswerable liveness verdict is TRANSIENT and retryable — the next
   * attempt may simply get an answer. Through Rev 39 both returned `records_unusable`, with
   * the difference carried as a string prefix inside `detail`, structurally invisible to any
   * consumer switching on `status`. The cost of that collapse is not abstract: an operator is
   * told to clear records that are not corrupt, on a false diagnosis, for a condition that
   * would have healed on retry.
   *
   * `monitor.ts` already keeps the two apart (`repair_incomplete` / `liveness_unavailable`);
   * this brings the election vocabulary into line with it.
   *
   * The client degradation is unchanged — all-null plus exactly one typed event — because
   * neither condition is serveable. Only the *reason* is now distinguishable.
   */
  | { readonly status: 'liveness_unanswerable'; readonly detail: string }
  /**
   * SAMS-01: `R` is not a folder the broker may use, and nothing in it was read or changed.
   * Sticky like `records_unusable`, but a configuration fact rather than a damaged record:
   * the remedy is to name a folder that does not exist yet (or restore this one), so no
   * failure is counted against the cross-generation bound.
   */
  | { readonly status: 'runtime_directory_refused'; readonly detail: string }
  /** The spawn was attempted and failed. `generationsOpened` is deliberately NOT rolled back. */
  | { readonly status: 'spawn_failed'; readonly detail: string };

/* ------------------------------------------------------------------------- */
/* Election                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * `executionProvider` is a **per-attempt** parameter and therefore travels here, alongside the
 * endpoint, rather than in {@link SupervisorSpawnConfig}. The config holds what is fixed at
 * wiring time for this installation; which provider a generation is issued for is a property
 * of the request that elected it, and putting it in the config would freeze one answer for the
 * life of the process — so a client that later asked for CPU after a device loss would still
 * spawn a GPU supervisor.
 */
export type SpawnSupervisorFn = (params: {
  endpoint: string;
  runtimeDirectory: string;
  executionProvider: ExecutionProvider;
  supervisorGeneration?: number;
}) => Promise<void>;

/**
 * What the production {@link SpawnSupervisorFn} needs that {@link ElectionRequest} does not
 * carry — the paths and identity of the generation about to be started.
 *
 * Closed over by {@link createSupervisorSpawn} rather than added to `ElectionRequest`,
 * because they are properties of *this installation*, fixed at wiring time, while an
 * election request describes *this attempt*. Threading them through `elect` would make every
 * caller — including `monitor.ts`, which elects a successor during repair — restate build
 * configuration it has no opinion about.
 */
export interface SupervisorSpawnConfig {
  readonly gpuTimingRoot?: string;
  readonly llamaSelection?: import('./llama-selection.js').LlamaLaunchSelection;
  readonly llamaUnitItems?: 1 | 2 | 4 | 8;
  readonly artifactReceiptPath?: string;
  /** Absolute path of `supervisor-main.ts`, the process entry (§7.2a composition (a)). */
  readonly supervisorEntry: string;
  /** Absolute path of `worker.ts`, which the supervisor's `WorkerHost` will spawn. */
  readonly workerEntry: string;
  /** The explicit model-cache/artifact root required by §4.8 step 4. */
  readonly cacheRoot: string;
  /** §3.5.2 — recorded in health, never a send gate (DD-16). */
  readonly buildIdentity: string;
  /**
   * §4.9 — the idle window the spawned supervisor runs, in milliseconds.
   *
   * **Fixed at wiring time, so it belongs here rather than on {@link SpawnSupervisorFn}'s
   * per-attempt parameters**, which is the same distinction `executionProvider` is placed by
   * above and the opposite answer: the provider a generation is issued for is a property of
   * the *request* that elected it (a client asking for CPU after a device loss must not spawn
   * a GPU supervisor), while the idle window is a property of *this installation's
   * configuration* and is identical for every attempt this host makes.
   *
   * **Required, not optional.** An optional field here would put the `??` default in two
   * places — `createSupervisorSpawn` has two call sites — and a default applied twice is a
   * default that can differ. `client.ts` resolves it once, from `AutoStartConfig`.
   */
  readonly idleShutdownMs: number;
  /** §7.2a: `process.execPath` is not assumed correct, because OpenCode launches through
   *  `bun x bun@1.3.14`. Supplied explicitly where the caller knows better. */
  readonly interpreterPath?: string;
  /** Completed client/library preflight, before entering elect/monitor and their accounting. */
  readonly interpreterProof: InterpreterProof;
}

/**
 * The production `ElectionDependencies.spawn` — §7.2a composition element **(c)**.
 *
 * `launch.ts`'s validated launch specification plus `spawnCustodiedSupervisor`, called from
 * **inside** §4.11.5's existing one-acquisition issuance order. It adds no lock handling of
 * its own: {@link elect} already holds the lease at the moment it calls this, which is
 * exactly why the issuance order places the spawn where it does.
 *
 * ## The supervisor is still created SUSPENDED, and that is unchanged by Rev 37
 *
 * Rev 37's gated start replaced suspension for the **worker** only, because `worker.ts`
 * speaks its protocol over inherited stdio and the custody spawn provides none (§21.2). The
 * supervisor has no such constraint: it talks over a named pipe it binds itself, so
 * `spawnCustodiedSupervisor`'s create-in-job suspended → readback → resume → transfer
 * transaction applies here (CP-107 M2). Using `Bun.spawn` here instead would discard a landed,
 * tested custody path to solve a problem this process does not have.
 *
 * ## Why it THROWS rather than returning a result
 *
 * {@link elect} wraps this call in `try/catch` and maps any throw to `spawn_failed` — and
 * deliberately does **not** roll back `generationsOpened`, because a supervisor that could
 * not start *is* a failure the next election must count. Returning a typed failure here
 * would invite a caller to treat it as recoverable and skip that accounting, which is the
 * bound §4.11.5 exists to enforce.
 */
export function createSupervisorSpawn(
  config: SupervisorSpawnConfig,
  custody: BrokerCustodyBackend,
): SpawnSupervisorFn {
  if (!interpreterProofMatches(config.interpreterProof, config.interpreterPath ?? process.execPath,
    undefined, config.buildIdentity)) throw new Error('supervisor interpreter proof required before election');
  return async ({ endpoint, runtimeDirectory, executionProvider, supervisorGeneration }): Promise<void> => {
    if (custody.platform === 'linux' && (process.arch !== 'x64'
      || executionProvider !== (custody.kind === 'llama' ? 'llamacpp-cuda' : 'cpu'))) throw new Error('linux_provider_unqualified');
    // §4.8 step 4's fixed safe working directory. Created here rather than assumed: the
    // election lock holder is the last actor before a process exists, and nothing earlier in
    // the chain owns `R/run` (see `ensureSafeWorkingDirectory`).
    const workingDirectory = ensureSafeWorkingDirectory(runtimeDirectory);
    if (!workingDirectory.ok) throw new Error(`working directory: ${workingDirectory.reason}`);

    const spec = buildBrokerLaunchSpec({
      scriptPath: config.supervisorEntry,
      // The argv contract is rendered by the same module that parses it, so the two cannot
      // drift into a supervisor that starts with arguments its elector did not mean.
      scriptArgs: buildSupervisorArgv({
        runtimeDirectory,
        endpoint,
        workerEntry: config.workerEntry,
        cacheRoot: config.cacheRoot,
        buildIdentity: config.buildIdentity,
        executionProvider,
        idleShutdownMs: config.idleShutdownMs,
        ...(config.llamaUnitItems === undefined ? {} : { llamaUnitItems: config.llamaUnitItems }),
        ...(config.llamaSelection === undefined ? {} : { llamaSelection: config.llamaSelection }),
        ...(config.gpuTimingRoot === undefined ? {} : { gpuTimingRoot: config.gpuTimingRoot }),
        ...(config.artifactReceiptPath === undefined ? {} : { artifactReceiptPath: config.artifactReceiptPath }),
      }),
      workingDirectory: workingDirectory.path,
      cacheRoot: config.cacheRoot,
      interpreterPath: config.interpreterPath,
      interpreterProof: config.interpreterProof,
    });
    if (!spec.ok) throw new Error(`supervisor launch spec: ${spec.reason}`);

    if (custody.platform === 'linux') {
      if (!Number.isSafeInteger(supervisorGeneration) || supervisorGeneration! <= 0) throw new Error('linux_generation_unqualified');
      const launched = await custody.spawnSupervisor({ executablePath: spec.spec.interpreter,
        arguments: spec.spec.arguments, workingDirectory: spec.spec.workingDirectory, environment: spec.spec.environment },
        { endpoint, supervisorGeneration: supervisorGeneration! });
      launched.dispose();
      return;
    }

    const tree = await custody.deriveTreeAddress(runtimeDirectory);
    if (!tree.ok) throw new Error(`tree address: ${tree.failure.reason}`);

    const custodied = await custody.spawnCustodiedSupervisor(
      {
        executablePath: spec.spec.interpreter,
        // The argv array the spec already computed. The backend renders its own
        // `CreateProcessW` command line from it, with `launch.ts`'s quoting rules.
        arguments: spec.spec.arguments,
        workingDirectory: spec.spec.workingDirectory,
        environment: spec.spec.environment,
      },
      tree.value,
    );
    if (!custodied.ok) throw new Error(`custodied spawn: ${custodied.failure.reason}`);

    // Release THIS process's observation handles. The ownership handle was already
    // transferred into the supervisor and the client's copy closed inside the transaction
    // (§4.11.1a step 6), so this closes only the process/thread handles this elector still
    // holds — without it, every electing client leaks two handles per generation.
    try {
      await custodied.value.dispose();
    } catch {
      // **A dispose failure must not become a spawn failure.** The handoff has completed and
      // the supervisor is running; throwing here would make `elect` report `spawn_failed`,
      // count a failure against §4.11.5's bound, and send the client looking for a supervisor
      // that is in fact live and about to publish its endpoint. The worst case swallowed here
      // is two leaked handles in a short-lived client process.
    }
  };
}

export interface ElectionDependencies {
  readonly bootEpochMs?: () => number;
  /** Fault-injection seam, after each durable reconciliation boundary. */
  readonly afterReconcileWrite?: (boundary: 'recovery' | 'generations' | 'marker_cleared') => void;
  /** Linux exact dead-socket cleanup, under this lease and before pair rotation. */
  readonly beforeIssue?: () => void;
  readonly freshEndpoint?: (runtimeDirectory: string) => string;
  readonly validateModelOwnerProof?: (proof: LinuxModelOwnerProof) => boolean;
  readonly lock: ElectionLock;
  /**
   * SAMS-01: establish `R` before anything in it is read, rotated or written. Production
   * Windows passes the channel adapter's `ensureRuntimeDirectory`, which creates a missing
   * `R` already private and refuses, unchanged, an existing `R` that is not; Linux qualifies
   * its effective runtime directory when the client is composed and passes nothing here.
   *
   * Before SAMS-01 the first verification of `R` was the spawned supervisor's start, after
   * this function had already removed any stale pair and written `R/token` and `R/endpoint`
   * into whatever folder the path named.
   */
  readonly qualifyRuntimeDirectory?: (runtimeDirectory: string) => Promise<{ readonly ok: boolean; readonly reason?: string }>;
  /**
   * §4.11.5's under-lock liveness re-probe. **Required, not optional**, and that is the whole
   * of its enforcement: an optional dependency is one a future wiring site forgets, and the
   * forgetting is silent — the system keeps working right up until two clients race, which is
   * the one case the field exists for. Making it required turns that omission into a compile
   * error at every construction site.
   *
   * Consulted **only when `elect` acquires the lease itself** — see {@link ElectionRequest.heldLock}.
   */
  readonly liveness: ElectionLiveness;
  readonly spawn: SpawnSupervisorFn;
  readonly failureBound: FailureBoundConfig;
  readonly nowMs: () => number;
  readonly verifyAcl?: AclVerifier;
}

export interface ElectionRequest {
  readonly modelOwnerProof?: LinuxModelOwnerProof;
  readonly runtimeDirectory: string;
  /** The profile the elected supervisor would run. Stage A is `cpu` (§9.1 item 1). */
  readonly executionProvider: ExecutionProvider;
  /**
   * §4.11.6's escape: *"does not spawn a GPU-profile worker **without explicit user or
   * operator action**."* Defaults to `false`, so a GPU binding is not chosen unless a caller
   * deliberately opens the gate.
   *
   * **Corrected at Rev 45 — the previous sentence, *"absent means blocked, exactly as an
   * unreadable posture does"*, was false in both halves.** An absent `generations` record
   * resolves through `initialGenerations()`, whose posture is **`allowed`**, not blocked; and
   * an unreadable one does not resolve to a posture at all — it returns `records_unusable`
   * before this gate is ever reached. The only thing this flag's absence decides is that a
   * GPU binding is not *selected*; since Stage B it no longer decides whether a supervisor
   * starts, because a blocked posture now falls back to CPU rather than refusing.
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
   *
   * ## It also suppresses the liveness re-probe, and the reason is §4.11.3's own sequence
   *
   * A caller that hands in a lease is, by construction, inside §4.11.3 — whose **steps 1-2**
   * are precisely *"obtain a three-valued tree-liveness result"* and *"terminate … and verify
   * every descendant dead"*. The precondition {@link ElectionDependencies.liveness} exists to
   * establish is therefore already discharged, destructively, by the caller.
   *
   * **Re-asking is not free, and the cost falls the wrong way.** A monitor reaches step 4
   * having just proven the tree dead; a second probe can only agree — or disagree
   * transiently, because a terminated process's handles close asynchronously and the named
   * job may outlive its last process by a moment. That transient reads as `alive`, which
   * would return `lost_race` and start **no successor**, contradicting §4.11.3 step 4's
   * *"elect and start exactly one successor."* The redundant check would convert a completed
   * repair into a stall.
   *
   * The Principal's decision is scoped the same way — *"after `elect` **acquires** the
   * election lease"* — and this is the one path where it does not.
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
  const handle = request.heldLock ?? await deps.lock.tryAcquire(dir, request.lockWaitMs);
  if (handle === null) return { status: 'lost_race', reason: 'lock_unavailable' };

  try {
    // ---- SAMS-01: qualify `R` before ANY read, rotation or write in it --------------------
    //
    // First under the lease, ahead of the liveness re-probe, because that probe reads
    // `R/token` and `R/endpoint` and dials the name it finds: in a folder SAMS does not own,
    // those are not SAMS's records. On an existing `R` the check only reads, so a
    // `lost_race` below still leaves `R` byte-identical; on a missing one it creates `R`
    // already private, and a live supervisor implies `R` exists.
    if (deps.qualifyRuntimeDirectory) {
      const qualified = await deps.qualifyRuntimeDirectory(dir);
      if (!qualified.ok) {
        return { status: 'runtime_directory_refused', detail: qualified.reason ?? 'runtime directory refused' };
      }
    }

    if (request.heldLock && deps.validateModelOwnerProof
      && (!request.modelOwnerProof || !deps.validateModelOwnerProof(request.modelOwnerProof))) {
      return { status: 'liveness_unanswerable', detail: 'Linux handed-lease model-owner proof does not match' };
    }
    // ---- the under-lock liveness re-probe, BEFORE ANY issuance step ------------------
    //
    // §4.11.3 already owns this idiom for repair — *"one final under-lock record re-probe"*
    // before anything destructive. Issuance is destructive too: it rotates `R/token` and
    // `R/endpoint`, and doing that to a live generation orphans a supervisor that is holding
    // a resident model and serving other clients.
    //
    // **It sits above the record read deliberately, not merely early.** Reconciliation reads
    // `opened > closed` with no exit marker as an unclean prior death — which is exactly what
    // a *live* supervisor's records look like from here. Running it first would count the
    // winner of the race as a failure against §4.11.5's bound, and `electionBlock` would
    // persist that count on its way to refusing. Nothing above this line has written
    // anything, so a `lost_race` return leaves `R` byte-identical.
    //
    // Skipped on the handed-lease path — see `ElectionRequest.heldLock`.
    if (request.heldLock === undefined) {
      const verdict = await deps.liveness.recordedSupervisor(dir);

      if (verdict.liveness === 'alive') {
        // Attach, do not fork. The caller waits bounded for a starting supervisor and
        // re-discovers the fresh pair (§4.7) — the same path a client that had *found* a
        // supervisor takes, which is why this needs no new outcome member.
        return { status: 'lost_race', reason: 'supervisor_live' };
      }

      if (verdict.liveness === 'unanswerable') {
        // §4.11.3: *"never collapse uncertainty into death or elect beside a possibly-live
        // tree."* Still fails closed — nothing is issued — but as its OWN member rather than
        // borrowing §4.11.5's. The two conditions refuse identically and are remedied
        // oppositely: this one clears itself on retry, a corrupt `generations` record does not
        // and needs a destructive operator act. A `detail` prefix could not carry that to a
        // consumer switching on `status`.
        return { status: 'liveness_unanswerable', detail: verdict.detail };
      }
      // `dead` — verified. Fall through to the issuance path, unchanged.
    }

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

    const exitRead = readSupervisorExit(dir, deps.verifyAcl);
    const now = deps.nowMs();
    const bootEpoch = deps.bootEpochMs?.() ?? machineBootEpochMs(now);
    const recoveryRead = readGpuRecovery(dir, deps.verifyAcl);
    if (recoveryRead.status === 'unreadable') return { status: 'records_unusable', detail: 'gpu-recovery unreadable' };
    let recovery = recoveryRead.status === 'ok' && sameGpuRecoveryBoot(recoveryRead.record, bootEpoch)
      ? recoveryRead.record : null;
    let recoveryChanged = recoveryRead.status === 'invalid'
      || (recoveryRead.status === 'ok' && recovery === null);
    const reconciliation = reconcilePriorGeneration(
      current,
      exitRead,
      now,
      deps.failureBound,
    );

    if (reconciliation.priorClass === 'gpu_context_lost') {
      let markerAt: number | null;
      try { markerAt = supervisorExitModifiedAtMs(dir); }
      catch { return { status: 'records_unusable', detail: 'supervisor-exit metadata unreadable' }; }
      if (markerAt !== null && markerAt < bootEpoch) {
        // Old boot's failure is already in history, not a failure of this boot.
        recovery = initialGpuRecovery(bootEpoch);
        recoveryChanged = true;
      } else if (recovery?.countedGeneration !== current.generationsOpened) {
        const incident = failedGenerationIncident(dir, current.generationsOpened);
        recovery = advanceGpuRecovery(recovery, now, bootEpoch, {
          generationsOpened: current.generationsOpened, servedStable: incident?.servedStable,
        });
        recoveryChanged = true;
      }
    }

    // Before clearing a marker, ALWAYS durably write recovery then reconciled
    // generations. A crash at any boundary cannot recount this generation.
    // Pollers without a marker only read and compare: they move no deadline.
    const needsReconciliation = exitRead.status !== 'absent' || reconciliation.priorClass !== 'none';
    if (needsReconciliation || recoveryChanged) {
      if (recovery !== null || recoveryChanged) {
        recovery ??= initialGpuRecovery(bootEpoch);
        writeGpuRecovery(dir, recovery);
        deps.afterReconcileWrite?.('recovery');
      }
      writeGenerations(dir, reconciliation.record);
      deps.afterReconcileWrite?.('generations');
      clearSupervisorExit(dir);
      deps.afterReconcileWrite?.('marker_cleared');
    }

    // ---- the two gates, both BEFORE any issuance -------------------------------------
    const blocked = electionBlock(reconciliation.record, deps.nowMs(), deps.failureBound);
    if (blocked !== null) {
      // Persist the classification even though we are refusing: the failure we just counted
      // must survive, or a client that refuses and exits leaves the count where it was and
      // the loop resets one refusal at a time.
      return { status: 'blocked', reason: blocked };
    }

    // CP-stm-106: recovery is a timed refusal, never a CPU latch. The old
    // generations schema remains readable; old blocked postures read allowed.
    if (request.executionProvider !== 'cpu'
      && gpuRecoveryBlock(recovery, now, bootEpoch, request.userAuthorizedGpu)) {
      return { status: 'gpu_blocked' };
    }

    /* Historical CP-063 fallback rationale (superseded by CP-stm-106).
    //
    // `gpuPosture` is still carried across supervisor death by the record, so the knowledge of
    // a lost GPU context still reaches this client. What changed is what that knowledge does.
    //
    // **The refusal was the defect.** A blocked posture plus a GPU request returned
    // `gpu_blocked`, which reaches the caller as all-null and starts **no supervisor at all** —
    // so after a device loss embedding stayed unavailable until someone explicitly selected
    // CPU or authorized GPU. The user's ruling is one GPU retry *then CPU*, and §4.10 already
    // said the same in its own words: *"A second device loss in that window records blocked
    // GPU posture and **starts CPU/q8 instead**."* Instead is a mechanism; refusing is not.
    //
    // **What used to happen on the production path, and what happens now.** Until the sixth
    // supervisor flag, a spawned supervisor received no provider at all: `supervisor.ts`
    // recorded that *"no argv flag carries a provider"* and `runSupervisor` derived
    // `options.executionProvider ?? 'cpu'`, so the successor this elector issued ran CPU **by
    // construction**, whatever the caller asked for. This gate was therefore never preventing
    // a GPU worker on the spawned path; it was only withholding a CPU one — and no GPU result
    // obtained before B1 came through this path at all.
    //
    // Since Stage B the spawn carries `--execution-provider` (see `SupervisorArguments`), so
    // the request reaches `runSupervisor`, which applies the SAME posture gate through
    // `resolveStartBinding` and records `gpu_fallback_cpu` when it falls back. The fallback
    // now belongs to one function on both the spawned and the in-process compositions, rather
    // than being a property of the spawned path's silence.
    //
    // `userAuthorizedGpu` keeps its meaning: it selects a GPU binding where one can be run. An
    // untabled binding still refuses further down — a different rule, unchanged.
    //
    // **`ElectionOutcome.gpu_blocked` is now unreachable from this function.** It and its
    // `client.ts` mapping are retained deliberately rather than removed in this pass: deleting
    // the member ripples through `ElectionOutcomeLike`, `mapElectionOutcome`,
    // `AutoStartOutcome`'s `gpu_posture` reason and six arms, which is a wider change than a
    // behavioural fix should carry. Whether to retire it is queued for the CP revision that
    // also owes §4.11.6's text — that section still says a successor *"does not spawn a worker
    // without explicit user or operator action."*

    */
    // ---- issuance, in §4.11.5's NORMATIVE order --------------------------------------
    // Consume the prior marker first, so a stale one cannot later be credited to this
    // generation, and clear any stale pair unconditionally (§4.11.5: "The next lock holder
    // removes any stale matched pair before rotating both unconditionally").
    deps.beforeIssue?.();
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

    const endpoint = deps.freshEndpoint ? deps.freshEndpoint(dir) : freshEndpointName(dir);
    writeEndpoint(dir, endpoint);                                // 2. endpoint

    const opened = reconciliation.record.generationsOpened + 1;
    writeGenerations(dir, { ...reconciliation.record, generationsOpened: opened });   // 3. write-ahead

    // 3½. Initialize the diagnostics record — freeze row 5's *"one successful elector may
    //     initialize it under the election lease"*. It sits HERE, and both neighbours matter:
    //
    //     - **After the endpoint write**, because the endpoint is the key by which the
    //       spawned supervisor claims writership (`claimDiagnostics`). A record written
    //       before the endpoint existed could not name it.
    //     - **Before the spawn**, because the supervisor reads this record during its own
    //       start. A record written after would race the process that must claim it, and the
    //       loser would be a supervisor that silently never writes diagnostics.
    //
    //     **The branch can only be recorded HERE.** §4.8 step 4's launch allowlist carries
    //     `LOCALAPPDATA` and `XDG_CACHE_HOME` but NOT `XDG_STATE_HOME`, so a spawned
    //     supervisor's own environment would derive a *different* `R` than the one it was
    //     given — under a redirected harness it would report `localappdata` for an `R` that
    //     came from `xdg_state_home`. The elector is the only participant that both derived
    //     `R` and knows what it derived it from, which is precisely why freeze row 5 assigns
    //     the initialization to it.
    //
    //     A write failure is deliberately NOT fatal and NOT retried: §4.11.5's issuance order
    //     is the correctness contract and this record is a diagnostic aid. Failing an election
    //     — and therefore leaving the account with no embedding — because a 4 KiB advisory
    //     file could not be written would be a diagnostic that caused the outage it exists to
    //     explain. The refusal class is returned to nobody, by design; the absent record is
    //     itself the observable, and `claimDiagnostics` reports `absent` when the supervisor
    //     looks for it.
    //     **Mid-window patch 2: read the OUTGOING record before replacing it.** Every field of
    //     this file describes the generation that wrote it and is reset here — except
    //     `generationTransitions`, which is carried forward, because a transition log that
    //     reset at issuance would answer *"why did this generation start"* and never *"why did
    //     the last one end."* The second is the question reading 1b could not answer, having
    //     found the broker on generation 3 with two unexplained transitions behind it.
    //
    //     The read is `ok`-or-nothing on purpose. An `absent` record is a first election and a
    //     `malformed` one is a file no field of which may be believed — carrying a list out of
    //     either would be the optimistic parse the fail-closed rule exists to prevent. The cost
    //     of losing the history in those two cases is one generation of context; the cost of
    //     trusting a corrupt list is a fabricated generation history, which is worse than none.
    const outgoing = readDiagnostics(dir, deps.verifyAcl);
    const prior = outgoing.status === 'ok' ? outgoing.record : null;

    const derived = resolveRuntimeDirectoryWithBranch();
    writeDiagnostics(dir, initialDiagnostics({
      runtimeDirectory: dir,
      runtimeDirectoryBranch: branchFor(dir, {
        path: derived.path,
        branch: derived.branch as DiagnosticsBranch,
      }),
      endpoint,
      supervisorGeneration: opened,
      // §4.3 Stage-B: the scope of the objects that will own this generation's tree, taken
      // from the lease actually held rather than re-resolved. The elector is the only
      // participant that both created the outer job and knows which namespace accepted it,
      // and — as with `runtimeDirectoryBranch` directly above — the spawned supervisor could
      // not reconstruct it: its own resolution answers for its own token, not for the token
      // that created the job it lives in. `undefined` (an injected lock that resolved no
      // namespace) records as `null`, meaning not established.
      singletonScope: handle.singletonScope ?? null,
      nowMs: deps.nowMs(),
      // Mid-window patch 2 — the predecessor's account, and this caller's one piece of
      // first-hand knowledge about how it ended.
      priorTransitions: prior?.generationTransitions ?? [],
      priorGeneration: prior?.supervisorGeneration ?? null,
      priorWorkerExitClass: prior?.lastWorkerExitClass ?? null,
      // **`heldLock !== undefined` IS §4.11.3, established structurally rather than inferred.**
      // `ElectionRequest.heldLock` records that a caller handing in a lease is *"by
      // construction, inside §4.11.3 — whose steps 1-2 are 'obtain a three-valued tree-liveness
      // result' and 'terminate … and verify every descendant dead'."* So on this path the
      // predecessor did not merely vanish: this client killed it, and no other election path
      // can say so. Every other unrecorded end is recorded `unknown`, which is the truth.
      priorRepairedByCaller: request.heldLock !== undefined,
    }));

    // 4. spawn — after the write-ahead, so a supervisor that dies during startup is visible
    //    to the next election as `opened > closed` rather than vanishing.
    try {
      // `request.executionProvider` verbatim — the elector's belief, handed to the process
      // that must act on it. Before the sixth flag this value stopped here and the spawned
      // supervisor defaulted to CPU (see the §4.11.6 note above).
      await deps.spawn({ endpoint, runtimeDirectory: dir, executionProvider: request.executionProvider, supervisorGeneration: opened });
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
