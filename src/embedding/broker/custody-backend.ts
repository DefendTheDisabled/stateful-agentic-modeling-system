/**
 * CP-063 Stage A — `CustodyBackend`: process-custody expressed as PLATFORM SEMANTICS.
 *
 * Authored: Partner-Opus 2026-09-01T22:34-05:00 (CP-063 Rev 31, Stage-A ordering step 0).
 * Frozen by: CP-063 §1.3a, §4.2, §4.11.1, §4.11.1a, §4.11.2, §4.11.3.
 *
 * ## Why this file exists, and why it exists FIRST
 *
 * §7.2a ordering step 0 requires this interface to be defined **before either backend is
 * written**, so that it is derived from the platform semantics §4.11 requires rather than
 * from whichever binding happens to be implemented first. An interface reverse-engineered
 * from `bun:ffi` would carry HANDLE encoding and flag composition into its signatures and
 * would silently convert the Phase-D backend substitution into a redesign (§1.3a).
 *
 * ## The representation prohibition — normative, and the reason the file is reviewable
 *
 * This module MUST NOT leak binding-specific representation. Concretely, none of the
 * following may appear in any exported signature:
 *   - HANDLE encoding of any kind — no `u64`-versus-`ptr` choice, no numeric handles;
 *   - composed platform flag constants, and no `>>> 0` coercion of them;
 *   - `dlopen` symbol tables, library names, or FFI type descriptors;
 *   - platform error numbers (a Win32 `lastError`, an `errno`) as contract values.
 *
 * Each of those is real in the Windows backend and stays *inside* `ffi-win32.ts`. Two
 * concrete instances, recorded so a reader can see the prohibition is load-bearing rather
 * than stylistic: `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE == 0x2000` at `LimitFlags` byte
 * offset 16 is a Win32 fact, and it surfaces here only as the semantic witness
 * {@link CustodyOwnership.killOnOwnerRelease}; and JavaScript's signed-32-bit bitwise OR
 * (the `>>> 0` trap of §4.11.3) is a binding-authoring hazard that this interface never
 * exposes a caller to.
 *
 * ## PROVISIONAL
 *
 * §7.2a marks `CustodyBackend` **provisional until a second backend has actually exercised
 * it**. An interface with exactly one implementation is a hypothesis about substitutability,
 * not a demonstration of it. The pre-Stage-B Node-API feasibility gate (§1.3a) is the first
 * point at which that hypothesis is tested; until then, treat every abstraction here as a
 * considered guess and prefer changing this file over bending a second backend to fit it.
 *
 * ## What is deliberately NOT here
 *
 * The runtime directory and its ACL, endpoint creation and restriction, and the per-accept
 * peer-identity check are §4.2 items 1, 2 and 5 and belong to `adapter-win32.ts`. They are
 * adapter concerns that *consume* custody; folding them in would make this interface a
 * general platform adapter and lose the single reviewable seam §1.3a depends on.
 * Logoff/shutdown notification (§4.2 item 6) is likewise excluded: it is Unproven in §9.3,
 * carries no §9.1 Stage-A obligation, and adding a speculative shape for it now would
 * violate the same discipline this file exists to enforce.
 */

/* ------------------------------------------------------------------------- */
/* Opaque owned resources                                                     */
/* ------------------------------------------------------------------------- */

declare const CustodyResourceBrand: unique symbol;

/**
 * An opaque, owned platform resource. Callers may hold, pass and dispose one; they may
 * never inspect or reconstruct it. Every resource this interface yields has a defined
 * owner, a defined transfer point, and an explicit disposal call (§7.2a).
 */
export interface OwnedCustodyResource<Kind extends string> {
  readonly resourceKind: Kind;
  readonly [CustodyResourceBrand]: void;
}

/**
 * A monitor-addressable name for a process tree, usable by a process that does not hold
 * the original ownership handle (§4.11.2).
 *
 * Platform meaning, both of which this single abstraction covers:
 *   - **Windows**: a kernel object name for the outer job, derived from the runtime
 *     directory. A monitor opens the tree by this name.
 *   - **POSIX**: the recorded process-group identifier, which is definitionally the
 *     supervisor's PID and is therefore only safe when disambiguated by the recorded
 *     process start time — see {@link ProcessIdentity} and `refuse-on-mismatch` below.
 */
export type TreeAddress = OwnedCustodyResource<'tree-address'>;

/**
 * A process identity that is safe to compare across time.
 *
 * A bare PID is NOT an identity: PIDs are recycled, and §4.11.2 requires a monitor to
 * refuse to signal when the recorded start time does not match. This type therefore always
 * carries the start time alongside the PID, and the two are compared together.
 *
 * The residual is stated rather than hidden (§4.11.2): this bounds, and does not eliminate,
 * the PID-reuse race — it remains possible for a PID to be recycled *and* the replacement's
 * start time to match at the platform's clock resolution. Windows creation time is a 100 ns
 * value and is far finer than Linux's clock-tick `starttime`.
 */
export interface ProcessIdentity extends OwnedCustodyResource<'process-identity'> {
  /** Stable across a restart of the observing process; NOT unique over time by itself. */
  readonly processId: number;
  /** Opaque, monotonic-per-platform start-time witness. Compared, never interpreted. */
  readonly startToken: string;
}

/**
 * A serialized {@link ProcessIdentity}, suitable for the content-free record in the
 * per-user runtime directory (§4.11.5). Carries no request, project, path or vector data.
 */
export interface SerializedProcessIdentity {
  readonly processId: number;
  readonly startToken: string;
}

/* ------------------------------------------------------------------------- */
/* Failure vocabulary                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Closed, semantic failure vocabulary. Deliberately platform-neutral: a Win32 `lastError`
 * or a POSIX `errno` is a diagnostic, never a contract value.
 */
export type CustodyFailureReason =
  /** The host cannot form the required topology at all (§4.11.1a: Windows 8 / Server 2012
   *  is a hard floor). The adapter FAILS CLOSED rather than degrading to partial custody. */
  | 'platform_unsupported'
  /** The supervisor or worker process could not be created suspended. */
  | 'launch_failed'
  /** The ownership object could not be created. */
  | 'tree_creation_failed'
  /** The mandatory post-set readback did not confirm the ownership limit (§4.11.2).
   *  This exists because a setter returned success for a structurally valid buffer whose
   *  flags were zero, producing a reported custody guarantee that had never been
   *  configured. A setter that cannot fail is not evidence. */
  | 'custody_limit_readback_failed'
  /** The process could not be placed in the ownership object. §4.11.1a requires failing
   *  closed here: continuing would silently restore the single-job design, leaving the
   *  worker in the outer job only. Never infer that assignment succeeded. */
  | 'tree_assignment_failed'
  /** The nesting assertion failed: the worker is not in the inner tree, or — the case an
   *  incorrect implementation silently loses — the SUPERVISOR is in it (§4.11.1a step 9). */
  | 'nesting_assertion_failed'
  /** Ownership could not be transferred to the supervisor. */
  | 'handle_transfer_failed'
  /** The suspended process could not be resumed. */
  | 'resume_failed'
  /** No tree exists at the given address. */
  | 'tree_not_found'
  /** The recorded start time does not match the live process: the PID-reuse guard fired
   *  and the caller MUST NOT signal (§4.11.2). */
  | 'identity_mismatch'
  /** Termination was attempted but descendant death could NOT be verified. Per DD-10 the
   *  caller must not spawn a replacement on this outcome — unverifiable death blocks
   *  replacement rather than permitting it. */
  | 'termination_unverified'
  /** The election lease is held by a live holder. Not an error; the caller waits or
   *  returns null rather than acting (§4.11.3). */
  | 'lease_contended';

export interface CustodyFailure {
  readonly reason: CustodyFailureReason;
  /**
   * Optional bounded diagnostic. MUST be content-free and MUST NOT carry text, tokens,
   * tensors or vectors. Path material is governed by §13.1a (J), whose default — the path
   * prohibition stands — is in force unless the user drops that clause.
   */
  readonly diagnostic?: string;
}

export type CustodyResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: CustodyFailure };

/* ------------------------------------------------------------------------- */
/* Ownership witnesses                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Evidence that custody was configured AND verified, not merely requested.
 *
 * `killOnOwnerRelease: 'verified'` is the semantic form of §4.11.2's mandatory readback.
 * It can only be constructed after the backend has read the limit back and confirmed it;
 * a readback mismatch fails the whole operation with `custody_limit_readback_failed`
 * rather than yielding a witness with a negative value. There is deliberately no
 * `'unverified'` member: a value that could report its own absence would let a caller
 * proceed past it, which is the failure this witness exists to prevent.
 *
 * §9.1 item 12 asserts this on BOTH the outer tree and every inner tree.
 */
export interface CustodyOwnership {
  readonly killOnOwnerRelease: 'verified';
}

/**
 * Evidence that descendant death was **verified**, not merely requested.
 *
 * Same construction as {@link CustodyOwnership} and for the same reason: there is
 * deliberately no `'unverified'` member. The only way to obtain this value is for the tree's
 * live-process list to have been READ as zero within the caller's bound; a bound that expired
 * fails the whole operation with `termination_unverified` rather than yielding a witness with
 * a negative value, because a value that can report its own absence is one a caller can
 * proceed past — and DD-10 forbids exactly that proceeding.
 *
 * `elapsedMs` is the interval from the terminate call to that zero reading. It is a bounded
 * content-free number, and it exists because the bound is now a parameter (see
 * {@link TerminationOptions}): a caller that cannot see how long verification actually took
 * cannot tell a comfortable margin from a near miss, which is the state the ≈1 s hard-coded
 * deadline left this interface in.
 */
export interface TerminationOutcome {
  readonly death: 'verified';
  /** Milliseconds from the terminate call to the zero live-process reading. */
  readonly elapsedMs: number;
}

/**
 * Caller-supplied bounds for one termination.
 *
 * **Why this is a parameter rather than a constant read inside the backend.** §4.2 names two
 * death instruments and requires both; the B2 preregistration's B-19 fixes the tree-death
 * deadline for the *measured* instrument at 60 s, while production's own deadline is a
 * separate engineering choice recorded at `TREE_DEATH_VERIFICATION_MS`. Before this parameter
 * existed the backend polled 50 × 20 ms and returned `termination_unverified` at ≈1 s, so a
 * tree that became empty at 1.5 s was a **verified death under B-19 and an unverified one
 * under the implementation** — an evidence instrument that could not report what the
 * specification required of it. An evidence consumer now passes its own bound without
 * altering what production does.
 */
export interface TerminationOptions {
  /**
   * Upper bound on waiting for the tree's live-process list to reach zero. Defaults to
   * `TREE_DEATH_VERIFICATION_MS`. The list is read at least once regardless of the bound, so
   * `0` means "one reading, no waiting" rather than "no reading".
   */
  readonly deathVerificationMs?: number;
}

/**
 * Three-valued process liveness (§4.11.3 step 1).
 *
 * **`unanswerable` is not a synonym for `dead`, and that is the whole reason this type
 * exists.** §4.11.3 requires *"a three-valued tree-liveness result: `alive`, `dead`
 * (verified), or `unavailable` — the last is the **unanswerable** state"*, and its step 2
 * requires the caller to **"never collapse uncertainty into death or elect beside a possibly-
 * live tree."* `createCustodyTreeOps().treeLiveness` in `monitor.ts` already answers in
 * exactly these three values one level up; before this type, the per-process primitive
 * beneath it did not — so the requirement was satisfied in the composition and defeated in
 * the instrument.
 *
 * Concretely: `OpenProcess` on a live process the caller may not open (PID 4, `System`) fails
 * with `ERROR_ACCESS_DENIED`, and on a PID that no longer exists it fails with
 * `ERROR_INVALID_PARAMETER`. A boolean predicate built on "could not open ⇒ not alive"
 * returns the same affirmative `false` for both — a **live** process reported as verified
 * dead, on the exact path where §4.11.3 forbids inferring death.
 *
 * A backend that cannot obtain a trustworthy reading returns `unanswerable`; it does NOT
 * return a `CustodyResult` failure for that case, so consumers have one state to handle
 * rather than two ways of saying the same thing, and a `switch` over this union is
 * exhaustiveness-checked.
 */
export type ProcessLiveness = 'alive' | 'dead' | 'unanswerable';

/* ------------------------------------------------------------------------- */
/* Launch request                                                             */
/* ------------------------------------------------------------------------- */

/**
 * A fully resolved launch specification. `launch.ts` owns *deriving* this — resolving the
 * interpreter (§7.2a notes `process.execPath` is NOT assumed correct, because OpenCode
 * launches via `bun x bun@1.3.14`), the fixed safe working directory, `.env`-disabled
 * environment and the minimal allowlist of §4.8 step 4. The backend only *executes* it.
 *
 * Note the division of labour that keeps binding detail out of this interface: Windows
 * `CreateProcessW` requires a single fully-formed command line rather than an argv array,
 * and forming it — with its quoting rules — is the BACKEND's job, not the caller's.
 */
export interface CustodyLaunchRequest {
  readonly executablePath: string;
  readonly arguments: readonly string[];
  readonly workingDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
}

/* ------------------------------------------------------------------------- */
/* Custody objects                                                            */
/* ------------------------------------------------------------------------- */

/**
 * The result of the transactional client-side custody operation.
 *
 * ## The transfer point, which is the whole contract
 *
 * By the time this object exists, the client's own ownership handle has ALREADY been
 * closed and the running supervisor is the sole owner (§4.11.1a; CP-107 M2). **This interface
 * therefore exposes no client-held ownership handle, by construction** — a client that
 * retained one would prevent kill-on-owner-release, and the worker would be orphaned
 * holding the GPU allocation when the supervisor died.
 *
 * That is precisely the leak §9.1 item 11 is written to catch, and it is worth restating
 * why the obvious test misses it: if an implementation accidentally retains the client's
 * handle, the client's later *exit* closes it anyway, the supervisor still survives, and a
 * test that merely watches the client exit still passes. The leak bites in the opposite
 * order — client alive, supervisor dead, tree not reaped. Item 11's second control
 * (duplicated handle PLUS a deliberately leaked client handle) is what discriminates.
 */
export interface SupervisorCustody {
  readonly supervisor: ProcessIdentity;
  /** Monitor-addressable address of the outer tree (§4.11.2). */
  readonly treeAddress: TreeAddress;
  /** Readback-verified ownership on the OUTER tree (§4.11.2, §9.1 item 12). */
  readonly ownership: CustodyOwnership;
  /**
   * Releases client-side observation resources ONLY.
   *
   * It does NOT terminate the supervisor and does NOT close the transferred ownership
   * handle — that handle is the supervisor's, and the client's copy was closed at
   * construction. The spawning client has no privileged role after handoff (§4.11.4):
   * the supervisor survives this client's exit because other clients may still be using
   * it, and it exits on its own idle timer (§4.9).
   */
  dispose(): Promise<void>;
}

/**
 * Custody of one worker generation — the inner tree of §4.11.1a.
 *
 * The worker's descendants land here automatically, and the SUPERVISOR is never a member;
 * that non-membership is what makes selective termination safe.
 *
 * **Single-use by contract.** A terminated inner tree is never reused (§4.11.1a step 7):
 * each generation gets its own. After {@link terminate} resolves, this object is spent and
 * every further call MUST fail; a replacement generation comes from a fresh process and a
 * fresh {@link CustodyBackend.adoptWorkerGeneration} call.
 */
export interface WorkerGenerationCustody {
  readonly worker: ProcessIdentity;
  /** Readback-verified ownership on THIS inner tree (§4.11.2, §9.1 item 12). */
  readonly ownership: CustodyOwnership;
  /**
   * Terminates this worker generation's subtree and verifies every descendant dead,
   * leaving the supervisor alive (§4.11.1a).
   *
   * Returns `termination_unverified` when death could not be confirmed within
   * {@link TerminationOptions.deathVerificationMs}. Per DD-10 the caller MUST NOT spawn a
   * replacement on that outcome, so the bound is load-bearing in one direction: a bound that
   * expires early converts a slow but real death into a permanent unavailable condition and
   * an external repair. It defaults to production's `TREE_DEATH_VERIFICATION_MS`.
   */
  terminate(exitCode: number, options?: TerminationOptions): Promise<CustodyResult<TerminationOutcome>>;
  /**
   * Read the inner tree's live process-ID list — the tree's POPULATION, not a per-process
   * membership query.
   *
   * **Read-only.** Terminates nothing, closes no handle, mutates no custody state, and stays
   * callable after {@link terminate} has spent this object — because "is the tree empty?" is
   * exactly the question a caller asks about a death it did NOT cause.
   *
   * **Added for CP-063 B2 (preregistration Amendment 3 §19.8), and the reason is recorded
   * because it is the third gap an evidence consumer has found in this PROVISIONAL
   * interface.** §4.2 names job-membership emptiness as one of two required death
   * instruments and named {@link CustodyBackend.containsProcess} as its realization. But
   * `containsProcess` opens the process by PID and returns `identity_mismatch` when
   * `OpenProcess` fails, so for a dead descendant — to which nothing holds a handle — it
   * **cannot return an affirmative `false`**. Requiring an unobtainable result is what
   * produced a substitute instrument that did not establish the property (third re-audit,
   * finding B5). The population read is what job-membership emptiness *is*, and it speaks
   * for the whole subtree including a descendant that was never captured.
   *
   * {@link terminate} already performs this read internally to verify death. This exposes
   * the same read for the case where the caller did **not** terminate — a process that
   * exited by itself — which is otherwise unreachable, the inner job being deliberately
   * unnamed (§4.11.1a).
   *
   * Yields `tree_not_found` when the handle is unavailable. **An unreadable job is never
   * reported as an empty one**: reporting zero for a job that could not be read would be an
   * assertion whose passing is not evidence of the property it names.
   */
  liveProcessIds(): Promise<CustodyResult<readonly number[]>>;
  /**
   * Windows only (CP-stm-108 follow-up). Once, after READY: trim the working set of every process in this tree except the
   * worker itself, that is the llama-server. Windows cannot release the uploaded part of a mapped model (llama.cpp's
   * unmap_fragment is a no-op there), so the whole GGUF otherwise stays in the server's working set. Best effort: it never
   * refuses, kills or changes the generation, and its result is diagnostic only.
   */
  trimServerWorkingSets?(): Promise<{ readonly trimmed: number; readonly failed: number }>;
  /** Releases supervisor-side resources for this generation without terminating it. */
  dispose(): Promise<void>;
}

/**
 * A monitor's handle to a tree it did not create, obtained by address (§4.11.2).
 *
 * This is the one case a supervisor cannot self-service: a hung supervisor cannot execute
 * its own cleanup, and its ownership handle lives inside it. A Job Object is an ownership
 * primitive, not a hang detector.
 */
export interface MonitoredTree {
  /**
   * Terminates the whole tree, verifying descendant death.
   *
   * The caller MUST have satisfied §4.11.3's ordering first: hold the election lease,
   * verify tree liveness, and confirm the recorded {@link ProcessIdentity} still matches
   * (`identity_mismatch` otherwise). A responsive endpoint is never repaired by a monitor
   * (§4.11.4) — responsiveness is not health, and the wedged-worker case is signalled by
   * the supervisor ceasing to report ready.
   *
   * Carries the same {@link TerminationOptions} bound as
   * {@link WorkerGenerationCustody.terminate}, and for a sharper reason: this is the
   * DD-10 repair actor's termination, taken **under the election lease**, and §4.11.3 makes
   * an unverified result mean `repair_incomplete` with no successor. A bound that expires
   * early here leaves the account with no supervisor at all.
   */
  terminate(exitCode: number, options?: TerminationOptions): Promise<CustodyResult<TerminationOutcome>>;
  dispose(): Promise<void>;
}

/**
 * An exclusive election lease whose lifetime is bound to its HOLDER (§4.11.3).
 *
 * **Normative:** the underlying primitive must be an OS primitive released when its holder
 * dies — never the existence of a file. An `O_EXCL` lock file is the natural misreading and
 * it bricks the broker permanently: a client crashing mid-election leaves the file behind,
 * every subsequent election fails, repair requires the lease, and nothing repairs the lease.
 *
 * A0 measured this, and it is the case where the obvious test proves nothing: a named
 * mutex, a byte-range lock AND an `O_EXCL` file all elect exactly one winner, so a suite
 * asserting only exclusivity passes on the primitive that bricks. Only the crash arm
 * discriminates (§9.1 item 13).
 */
export interface ElectionLease {
  /**
   * Whether the backend could determine that the PREVIOUS holder died without releasing.
   *
   * `'undetermined'` is a first-class, expected answer and callers MUST tolerate it: with
   * a named mutex, abandonment is observable only while some process keeps a handle open,
   * and a sole handle-holder cannot distinguish "I am first" from "the previous holder
   * died mid-transaction" (§4.11.3). A design that depends on receiving an abandonment
   * signal gets silence instead; derive the same conclusion from the tree-liveness check.
   */
  readonly priorHolderAbandoned: boolean | 'undetermined';
  /**
   * The namespace this lease's object was actually created in (§4.3 Stage-B).
   *
   * Reported rather than assumed: the selected scope is *"one broker for the user's ordinary
   * production `R` across logon sessions"*, but the fallback is real, and §13.5.1 requires
   * the evidence to record *"which singleton scope was actually achieved."* A caller that
   * printed the intended scope would be recording a decision, not a result.
   */
  readonly scope: SingletonScope;
  release(): Promise<void>;
}

/* ------------------------------------------------------------------------- */
/* §4.3 Stage-B — which namespace the singleton objects live in               */
/* ------------------------------------------------------------------------- */

/**
 * The namespace the election mutex and the outer job are actually created in.
 *
 * **`global` is the selected scope and `local` is a diagnosed narrowing, not a variant.**
 * §4.3 records the user's 2026-09-03 ruling — *"respect the structural isolation of user
 * accounts"* — formalized as **one broker per user across logon sessions**, the Windows
 * per-user-single-instance convention. Stage A only ever established one owner per
 * `(logon session × R)`, because both objects were session-local.
 *
 * `local` means `Global\` creation was refused (or the current user's SID could not be
 * obtained, so the qualified name could not be formed at all). §4.3: the implementation
 * *"falls back to the existing `Local\` names and writes a content-free diagnostic that the
 * scope narrowed to `(logon session × R)`; it does not fail startup, but evidence reports
 * non-delivery of the selected cross-session scope."*
 */
export type SingletonScope = 'global' | 'local';

/**
 * What one process resolved about its own singleton namespace, and why.
 *
 * The `why` fields are what make a `local` result *diagnosable* rather than merely reported:
 * the two causes have different remedies, and a record that carried only `'local'` would tell
 * an operator nothing about which one occurred.
 */
export interface SingletonScopeFacts {
  readonly scope: SingletonScope;
  /**
   * The Win32 last-error that refused `Global\` creation, or `null` when none was attempted
   * or none failed. Content-free: a numeric OS code, never a message.
   */
  readonly denialError: number | null;
  /**
   * Whether the current user's SID was obtainable. `false` forces `local` **before** any
   * `Global\` attempt, because the qualified name cannot be formed without it — a distinct
   * cause from a namespace refusal, and it leaves `denialError` null.
   */
  readonly sidAvailable: boolean;
}

/* ------------------------------------------------------------------------- */
/* The backend                                                                */
/* ------------------------------------------------------------------------- */

export interface CustodyBackend {
  /** Legacy/injected Windows backends may omit the tag; Linux is always explicit. */
  readonly platform?: 'win32';
  /**
   * Whether this host can form the required custody topology at all.
   *
   * Checked before any custody claim is relied upon. On an unsupported host the adapter
   * fails closed with an explicit platform limitation rather than degrading to partial
   * custody (§4.11.1a).
   */
  probeSupport(): Promise<CustodyResult<void>>;

  /**
   * THE primary operation: establish the outer tree and return a running supervisor
   * as its sole owner, as ONE transaction (§4.11.1a). On Windows, create inside the
   * armed job suspended, read back membership, resume BEFORE transferring ownership,
   * then close the client's own ownership handle last (CP-107 M2).
   *
   * The interface exposes this as a single operation rather than as the individual calls
   * precisely because every constituent step can fail, and a partial failure otherwise
   * leaves a suspended supervisor, an armed tree, or an unowned handle. The sequence is
   * this operation's *implementation*, not its contract.
   *
   * **Rollback is normative, not left to the implementer (§4.11.1a).** On failure at any
   * step the backend disposes every resource acquired so far — terminating an
   * already-launched supervisor, suspended or running, and releasing the client's own
   * tree claim — and returns a failure. **A partially built custody arrangement is
   * never returned.** A caller receiving `ok: false` therefore owns nothing and must
   * clean up nothing.
   *
   * On success the supervisor is running, is the sole owner of the tree, and survives this
   * client's exit.
   */
  spawnCustodiedSupervisor(
    request: CustodyLaunchRequest,
    treeAddress: TreeAddress,
  ): Promise<CustodyResult<SupervisorCustody>>;

  /**
   * Derive the monitor-addressable tree address for a runtime directory (§4.11.2).
   *
   * Name-squatting by another process on the same account is already accepted exposure
   * under F4 (§4.3) and is not a new hazard introduced here.
   */
  deriveTreeAddress(runtimeDirectory: string): Promise<CustodyResult<TreeAddress>>;

  /**
   * Supervisor-side: create a FRESH inner tree for one worker generation and **adopt an
   * already-created process into it**, asserting both halves of the nesting (§4.11.1a
   * steps 7–10).
   *
   * ## Why this ADOPTS rather than launches, and why the launching form had to go
   *
   * Through Rev 36 this operation was `beginWorkerGeneration(CustodyLaunchRequest)`: it
   * spawned the worker **suspended** via `CreateProcessW(CREATE_SUSPENDED)`, assigned,
   * asserted, and resumed. Pass 6 measured that this cannot coexist with §4.8a's transport.
   * The suspended spawn passes a zeroed `STARTUPINFOW` (`dwFlags = 0`, no
   * `STARTF_USESTDHANDLES`) with `bInheritHandles = 0`, so a worker created that way
   * **inherits no stdio at all** — and `worker.ts` speaks its entire protocol over inherited
   * stdin/stdout. Two correct sections, jointly unrealizable (evidence §21.2).
   *
   * Rev 37's gated start resolves it by swapping the *mechanism* and keeping the
   * *invariant*: the host spawns with `Bun.spawn` and piped stdio, adopts the child here,
   * and only then releases it with a `go` frame. Between spawn and `go` the worker creates
   * nothing — asserted statically over its whole module closure, not merely promised — so
   * the descendant window `CREATE_SUSPENDED` existed to close is closed by quiescence
   * instead, and **every worker descendant is still inside the inner tree from creation**,
   * which is what keeps descendant-death verification a sound proof rather than a statement
   * about the direct child.
   *
   * §7.2a is explicit that after that substitution **"no second worker-launch authority
   * remains"**, so the launching form is removed rather than kept alongside this one. A
   * backend that retained both would leave a path that compiles, looks correct, and produces
   * a worker whose READY frame reaches nothing.
   *
   * ## What the implementation must establish before returning
   *
   * Asserts both halves of the nesting: the worker IS in the inner tree, and the supervisor
   * is NOT. The second is not decoration — it is the property that makes selective
   * termination safe, and it is the one an incorrect implementation silently loses. Failure
   * of either yields `nesting_assertion_failed`; failure to place the process yields
   * `tree_assignment_failed`. Both fail closed.
   *
   * **Adoption takes a PID, so it must also establish that the PID still names the process
   * the caller created.** `spawnedAfterMs` is the caller's wall-clock reading taken
   * immediately *before* it created the process; the backend requires the adopted process's
   * start time to fall at or after it, which rejects a handle naming a pre-existing process.
   * That check bounds, and does not eliminate, PID reuse — a process created *after* the
   * caller's own child died would satisfy it — so it is a cheap guard against the ordinary
   * error (a wrong or stale PID), not the discriminator. The discriminator is the caller's:
   * §4.11.1a puts the child in the OUTER tree from birth by automatic association, so
   * {@link CustodyBackend.containsProcess} against the outer address distinguishes a
   * descendant of this supervisor from any foreign process. Both are required; neither is
   * described as doing the other's work.
   *
   * Same transactional guarantee as {@link spawnCustodiedSupervisor}: no partially built
   * arrangement is returned. On failure the backend disposes the inner tree and every handle
   * it opened. **It does NOT terminate the adopted process** — the caller created it and
   * owns that decision; §4.11.1a step 10 has the caller kill the child by its own handle
   * and record a nesting failure.
   */
  adoptWorkerGeneration(params: {
    /** The process to adopt, as returned by the caller's own process creation. */
    readonly processId: number;
    /** The caller's wall-clock reading taken immediately BEFORE creating that process. */
    readonly spawnedAfterMs: number;
  }): Promise<CustodyResult<WorkerGenerationCustody>>;

  /**
   * Open a tree by address from a process that did not create it, for the hung-supervisor
   * case (§4.11.2). Yields `tree_not_found` when no tree exists at that address.
   */
  openTreeByAddress(address: TreeAddress): Promise<CustodyResult<MonitoredTree>>;

  /**
   * Whether a process is currently a member of a tree.
   *
   * Exposed so §9.1 item 11 can assert the two-level topology directly — worker-in-inner
   * true, supervisor-in-inner false — through this interface, keeping that evidence
   * backend-agnostic (§7.2a).
   *
   * **Widened at Stage-A step 2, and the reason is recorded because it is the first
   * evidence about this interface's provisional status.** Step 0 accepted only
   * `TreeAddress | MonitoredTree`. Both are reachable *by name*; the inner job is
   * deliberately **unnamed** (§4.11.1a), so item 11's decisive assertion — that the
   * SUPERVISOR is *not* in the inner job — was unreachable through this interface. The
   * alternatives were worse: exposing the inner handle would breach the representation
   * prohibition, and accepting a boolean the implementation recorded during construction
   * would let the implementation grade its own homework. Accepting the custody object
   * instead lets a caller re-ask the OS at assertion time.
   */
  containsProcess(
    tree: TreeAddress | MonitoredTree | WorkerGenerationCustody,
    process: ProcessIdentity,
  ): Promise<CustodyResult<boolean>>;

  /**
   * Read a live process's identity, including its start-time witness (§4.11.2).
   *
   * Platform sourcing note carried from §4.11.2 because it guards a silent failure: on
   * Linux the start time comes from `/proc/<pid>/stat` and MUST be read through `node:fs`,
   * never `Bun.file`. That rule stands as defensive practice — its original justification
   * was falsified by measurement for one path on one kernel — and it remains mandatory
   * rather than stylistic because the failure it guards is silent: an empty read, no
   * error, and a start-time comparison that FAILS OPEN, letting a PID-reuse kill through
   * while looking like working code.
   */
  readProcessIdentity(processId: number): Promise<CustodyResult<ProcessIdentity>>;

  /** Serialize an identity for the content-free runtime-directory record (§4.11.5). */
  serializeIdentity(identity: ProcessIdentity): SerializedProcessIdentity;

  /**
   * Whether a process is still RUNNING — distinct from whether its identity can still be
   * read.
   *
   * **Added at Stage-A step 2 after a test measured the difference**, and the distinction
   * is the point. A terminated process remains open-able while any handle to it survives,
   * so "I could read its identity" is not "it is alive": a liveness predicate built on
   * `readProcessIdentity` reports a killed worker as living, and the assertion that
   * descendants died then fails against a correct implementation.
   *
   * This is the second gap the first consumer found in a PROVISIONAL interface, and it is
   * recorded rather than patched into the caller because every backend owes the same
   * distinction — a Node-API implementation would face it identically.
   *
   * **Widened to {@link ProcessLiveness} for Stage B, and this is the FOURTH gap an evidence
   * consumer has found in this provisional interface.** The boolean form could not express
   * the state §4.11.3 step 1 names: a live process the caller may not open answered `false`,
   * identically to a PID that no longer exists, so `killChild` reported *"verified dead"*
   * about a worker it had merely been denied a handle to. Every backend owes this
   * distinction for the same reason it owes liveness-versus-openability — the OS can decline
   * to answer, and declining is not a negative answer.
   *
   * A backend returns `unanswerable` rather than a failure for an unreadable process, so
   * this method's `CustodyResult` failure channel is reserved for structural faults (an
   * identity this backend cannot interpret at all). Consumers MUST treat `unanswerable`
   * exactly as they treat a failure — never as death.
   */
  isProcessAlive(identity: ProcessIdentity): Promise<CustodyResult<ProcessLiveness>>;

  /**
   * Confirm a live process still matches a previously recorded identity.
   *
   * Returns `identity_mismatch` when the start time differs — the PID-reuse guard firing,
   * on which the caller MUST refuse to signal (§4.11.2, §9.1 item 12).
   */
  verifyRecordedIdentity(
    recorded: SerializedProcessIdentity,
  ): Promise<CustodyResult<ProcessIdentity>>;

  /**
   * Acquire the singleton election lease for a runtime directory (§4.11.3).
   *
   * Used both for spawn and for repair; holding it is what makes repair safe, since two
   * clients cannot repair concurrently. A caller that cannot obtain it waits or returns
   * null rather than acting, and receives `lease_contended` rather than an error.
   */
  acquireElectionLease(runtimeDirectory: string): Promise<CustodyResult<ElectionLease>>;
}

/** CP-stm-093: the second OS backend does not pretend to own a Windows job.
 * The existing Windows interface above remains its stronger tree contract.
 * Linux covers the exact admitted model owner; a model-free helper is not a tree.
 */
interface LinuxCustodyOwnershipBase {
  readonly platform: 'linux';
  readonly guarantee: 'exact_admitted_model_owner';
  readonly parentDeathSignal: 9;
  readonly allThreadFilter: 'verified';
}
export type LinuxCustodyOwnership = LinuxCustodyOwnershipBase & (
  | { readonly guardPolicy: 'linux-x64-process-closure-core1/1' }
  | { readonly guardPolicy: 'linux-x64-llama-worker/1'; readonly workerFilter: 'guard_freeze';
    readonly serverGuardPolicy: 'linux-x64-llama-server/1'; readonly serverFilter: 'required_before_exec' }
);
export interface LinuxWorkerGenerationCustody {
  readonly platform: 'linux';
  readonly worker: ProcessIdentity;
  readonly ownership: LinuxCustodyOwnership;
  /** Private versioned frame, never a Windows/public protocol value. */
  readonly release: unknown;
  terminate(exitCode: number, options?: TerminationOptions): Promise<CustodyResult<TerminationOutcome>>;
  dispose(): Promise<void>;
}
export type BrokerWorkerGenerationCustody = WorkerGenerationCustody | LinuxWorkerGenerationCustody;

/** Exact last-owner snapshot proved safe under the election lease. A bare boolean
 * cannot authorize a handed-lease successor for another generation. */
export interface LinuxModelOwnerProof {
  readonly platform: 'linux';
  readonly realmId: string;
  readonly supervisorGeneration: number | null;
  readonly endpoint: string | null;
  readonly ownershipDigest: string | null;
}
export interface BrokerStartupDetail {
  readonly cause: 'linux_kernel_capability_unavailable' | 'linux_worker_sandbox_unavailable'
    | 'linux_runtime_directory_unavailable' | 'linux_interpreter_unavailable';
  readonly retryable: boolean;
  readonly source: 'this_provider';
  readonly setup_action: string;
}
export function linuxStartupDetail(cause: BrokerStartupDetail['cause'], retryable: boolean): BrokerStartupDetail {
  const actions: Record<BrokerStartupDetail['cause'], string> = {
    linux_kernel_capability_unavailable: 'Use a qualified Linux x64/glibc runtime with working SAMS native bindings/assets, pidfd and seccomp support and readable process identity; permit those capabilities and retry. Repair an incomplete installation and reopen if a native asset is missing.',
    linux_worker_sandbox_unavailable: 'Use a launcher hard core limit of at least 1 and a readable file/pipe core policy, and permit the worker guards. Restart after changing that setup or global core policy.',
    linux_runtime_directory_unavailable: 'Set SAMS_BROKER_RUNTIME_DIR in the service environment to a private owner-only (0700) directory on qualified local Linux storage, then restart the service. If it already names one, the broker socket folder is the cause: make XDG_RUNTIME_DIR or /run/user/<uid> a private folder of yours on qualified local storage, or put /tmp on such storage. Do not delete or chmod another owner\'s directory.',
    linux_interpreter_unavailable: 'Select a qualified Bun script-capable interpreter and retry; a timed-out proof may be retried without resetting broker records.',
  };
  return { cause, retryable, source: 'this_provider', setup_action: actions[cause] };
}
export interface LinuxCustodyBackend {
  readonly platform: 'linux';
  readonly kind: 'cpu' | 'llama';
  readonly runtimeDirectory: string;
  readonly realmId: string;
  probeSupport(): Promise<CustodyResult<void>>;
  preflight(): BrokerStartupDetail | null;
  ownsSupervisor(endpoint: string): boolean;
  acquireElectionLease(runtimeDirectory: string): Promise<CustodyResult<ElectionLease>>;
  readProcessIdentity(processId: number): Promise<CustodyResult<ProcessIdentity>>;
  isProcessAlive(identity: ProcessIdentity): Promise<CustodyResult<ProcessLiveness>>;
  modelOwnerLiveness(): 'alive' | 'dead' | 'unknown';
  modelOwnerProof(): LinuxModelOwnerProof | null;
  validateModelOwnerProof(proof: LinuxModelOwnerProof): boolean;
  cleanupProvedDeadSocket(proof: LinuxModelOwnerProof): boolean;
  repair(timeoutMs?: number): Promise<boolean>;
  spawnSupervisor(request: CustodyLaunchRequest, generation: {
    readonly endpoint: string; readonly supervisorGeneration: number;
  }): Promise<{ readonly identity: { readonly pid: number; readonly startTicks: string }; dispose(): void }>;
  beginWorkerAttempt(actualChild: number, workerGeneration: string): void;
  recordWorkerRefusal(actualChild: number, workerGeneration: string, frame: unknown): void;
  admitWorkerGeneration(actualChild: number, workerGeneration: string, ack: unknown): LinuxWorkerGenerationCustody | null;
  /** Synchronous independent verification/publication; current is rechecked at
   * publication. No permission can race a generation's termination fence. */
  admitServer(actualWorker: number, workerGeneration: string, ack: unknown, current: () => boolean): import('./protocol.js').LinuxServerGoFrame | null;
  markWorkerServing(workerGeneration: string): boolean;
  readStartupDetail(): BrokerStartupDetail | null;
  retire(): boolean;
}
export type BrokerCustodyBackend = CustodyBackend | LinuxCustodyBackend;
