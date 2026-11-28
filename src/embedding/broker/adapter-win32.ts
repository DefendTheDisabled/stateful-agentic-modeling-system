/**
 * CP-063 Stage A — the Windows custody backend.
 *
 * Authored: Partner-Opus 2026-09-01 (CP-063 Rev 31, Stage-A ordering step 2).
 * Frozen by: CP-063 §4.11.1, §4.11.1a, §4.11.2, §4.11.3.
 *
 * Implements {@link CustodyBackend} over `ffi-win32.ts`. **This module never exposes
 * binding representation** — no HANDLE values, no flag constants, no `bun:ffi` types cross
 * its public surface. That separation is what keeps the §1.3a Node-API substitution a
 * substitution rather than a redesign.
 *
 * ## The topology (§4.11.1a), and why it is two levels
 *
 * A single job cannot do the job. `TerminateJobObject` terminates **every** process in the
 * job including the supervisor, so a one-job design has no primitive that kills the worker
 * subtree while the supervisor survives to replace it — which is what §4.10 requires. Hence:
 *
 *   - **Outer job, named**, derived from the runtime directory: supervisor + worker + all
 *     descendants. Owned solely by the supervisor after handoff. Provides parent-death
 *     custody, monitor addressing of a hung supervisor, and whole-tree termination.
 *   - **Inner job, unnamed, one per worker generation**: worker + its descendants only,
 *     **never the supervisor**. Provides selective termination and replacement.
 *
 * Both carry kill-on-close and **both are asserted by readback**. A1 measured that either
 * flag alone suffices, against a no-flag control that left worker and grandchild alive —
 * so the redundancy is known to be redundancy rather than assumed.
 *
 * ## One thing deliberately NOT transcribed from the probe
 *
 * The A1 harness passed the duplicated handle's **value** to the child through a file,
 * because a command line is fixed at `CreateProcessW` time. Both probe files disclose that
 * as probe-only scaffolding. §4.11.1a step 4 is explicit: the supervisor *"does not need to
 * know the duplicated handle's value — it needs only to hold it, and holding it is what
 * arms the guarantee."* `DuplicateHandle` already placed it in the child's handle table, so
 * the real adapter is **simpler** than the probe. Transcribing the file-passing would have
 * carried a probe hack into production and added a failure mode that does not exist.
 */

import { createServer, type Server, type Socket } from 'node:net';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type {
  ChannelAdapter,
  DescriptorComparison,
  RestrictedEndpoint,
  SecurityDescriptorFacts,
} from './adapter.js';
import { compareDescriptorFacts } from './adapter.js';
import type {
  CustodyBackend,
  CustodyFailureReason,
  CustodyLaunchRequest,
  CustodyResult,
  ElectionLease,
  MonitoredTree,
  ProcessIdentity,
  ProcessLiveness,
  SerializedProcessIdentity,
  SingletonScope,
  SingletonScopeFacts,
  SupervisorCustody,
  TerminationOptions,
  TerminationOutcome,
  TreeAddress,
  WorkerGenerationCustody,
} from './custody-backend.js';
import { TREE_DEATH_VERIFICATION_MS, TREE_DEATH_VERIFICATION_POLL_MS } from './constants.js';
import * as w32 from './ffi-win32.js';
import { buildCommandLine, encodeEnvironmentBlock } from './launch.js';
import { windowsPathAmbiguity } from './runtime-root.js';

/** The 'error' listener every accepted socket gets: see the connection handler in createRestrictedEndpoint. */
const ignorePeerGone = (): void => { /* 'close' follows and its owner releases the connection */ };

/**
 * Render a platform-neutral {@link CustodyLaunchRequest} into the two Windows-specific
 * artifacts `CreateProcessW` needs.
 *
 * **This translation lives here deliberately.** `CustodyLaunchRequest` stays argv-plus-env
 * because it is part of the binding-independent contract a Node-API backend must also
 * satisfy; a fully-formed command line and a UTF-16 environment block are *Windows*
 * encodings, and putting them in the interface would leak this platform's representation
 * into the seam §1.3a depends on staying neutral. `launch.ts` owns the encoding rules.
 */
function renderWin32Launch(request: CustodyLaunchRequest): { commandLine: string; environmentBlock: Buffer } {
  return {
    commandLine: buildCommandLine(request.executablePath, request.arguments),
    environmentBlock: encodeEnvironmentBlock(request.environment),
  };
}

/* ------------------------------------------------------------------------- */
/* Internal state behind the opaque types                                     */
/* ------------------------------------------------------------------------- */

interface TreeAddressState {
  resourceKind: 'tree-address';
  /** The name creation uses — the resolved scope's name, and only that one. */
  jobName: string;
  /** The namespace {@link jobName} sits in (§4.3 Stage-B). */
  scope: SingletonScope;
  /**
   * The ordered names an **opener** tries, resolved name first.
   *
   * Creation picks exactly one name; opening must not, and the asymmetry is deliberate. A
   * monitor resolving a different scope than the creator would otherwise call
   * `OpenJobObjectW` on a name nothing ever created, get `tree_not_found`, and
   * `createCustodyTreeOps.treeLiveness` would map that to **`dead`** — electing a successor
   * beside a live tree, which is the two-live-model-owners case §4.11.3 exists to prevent.
   * That is not hypothetical bookkeeping: the DD-10 repair actor's trigger *is* a supervisor
   * that will not answer health, so the health instrument that would otherwise establish life
   * (§4.11.5's "either instrument may establish life") is exactly the one that has failed.
   *
   * Two processes of one user can resolve differently — an elevated and a filtered token
   * differ in `SeCreateGlobalPrivilege`, and freeze row 9 measured only same-session,
   * same-token behaviour. The residual is unmeasured, so the opener pays one extra
   * `OpenJobObjectW` on the miss path rather than assuming uniform resolution.
   */
  openNames: readonly string[];
  runtimeDirectory: string;
}

interface ProcessIdentityState {
  resourceKind: 'process-identity';
  processId: number;
  startToken: string;
}

/**
 * Supervisor-side state for one adopted worker generation.
 *
 * **No thread handle, and its absence is the Rev-37 substitution showing through.** The
 * retired suspended-launch form held one so it could `ResumeThread`; an adopted process is
 * already running and is released by the `go` frame instead, so there is no thread to
 * resume and no second handle to leak.
 */
interface WorkerCustodyState {
  innerJob: w32.Win32Handle;
  processHandle: w32.Win32Handle;
  pid: number;
  spent: boolean;
}

const opaque = <T>(state: object): T => state as unknown as T;
const stateOf = <T>(value: object): T => value as unknown as T;

const fail = (reason: CustodyFailureReason, diagnostic?: string): CustodyResult<never> => ({
  ok: false,
  failure: diagnostic === undefined ? { reason } : { reason, diagnostic },
});
const succeed = <T>(value: T): CustodyResult<T> => ({ ok: true, value });

/** The verified-ownership witness. Only constructible after a readback matched. */
const VERIFIED_OWNERSHIP = { killOnOwnerRelease: 'verified' } as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/**
 * Tolerance for the adoption start-time window (§4.11.1a step 9, adopt form).
 *
 * The caller reads `Date.now()` immediately before creating the process; the OS records the
 * creation as a `FILETIME`. Those are two different clocks sampled through two different
 * APIs, and the Windows system-time tick is coarse (~15.6 ms by default), so a correct
 * child's recorded creation time can legitimately read a little EARLIER than the caller's
 * pre-spawn reading. A zero-slack comparison would therefore reject correct adoptions
 * intermittently — a flaky guard, which is worse than none, because the failure would be
 * blamed on custody rather than on the comparison.
 *
 * Deliberately generous. The proposition under test is *"this PID does not name a
 * long-lived process that was already running"*, and seconds of slack leaves that intact
 * while removing clock-granularity noise entirely. Tightening it buys no discrimination:
 * the case it cannot separate — a PID recycled microseconds after our child died — is not
 * separable by any window, and is answered by outer-job membership instead.
 */
const ADOPTION_START_SLACK_MS = 2_000;

/**
 * Arm kill-on-close and **assert it by readback** (§4.11.2).
 *
 * The readback is not defensive padding. An A0 probe wrote the flag at the wrong struct
 * offset, `SetInformationJobObject` returned success anyway, and the probe reported custody
 * that had never been configured — caught by an independent reviewer, not the author.
 * The assertion is on the **exact** expected value, because a readback that only checks
 * "non-zero" would pass on a different limit entirely.
 */
function armKillOnClose(job: w32.Win32Handle): { ok: boolean; diagnostic?: string } {
  const set = w32.setKillOnJobClose(job);
  if (!set.ok) return { ok: false, diagnostic: `set failed (${set.error})` };
  const back = w32.readLimitFlags(job);
  if (!back.ok) return { ok: false, diagnostic: `readback failed (${back.error})` };
  if (back.limitFlags !== w32.KILL_ON_JOB_CLOSE_FLAG) {
    return { ok: false, diagnostic: `readback mismatch: ${back.limitFlags}` };
  }
  return { ok: true };
}

/* ------------------------------------------------------------------------- */
/* Death verification (§4.2, §4.11.1a, DD-10)                                 */
/* ------------------------------------------------------------------------- */

/**
 * `OpenProcess` on a PID that no longer exists (§4.11.2: A0's confusable negative, PID
 * `999999`, was rejected with `lastError 87`).
 *
 * **This is the ONLY `OpenProcess` failure that establishes non-existence**, which is why it
 * is the only one named. Every other error — `ERROR_ACCESS_DENIED` (5) above all — says the
 * caller was refused, a statement about the caller's rights and not about the process's
 * liveness; treating "refused" as an enumerated case would just be a second branch producing
 * the same `unanswerable` the default already produces.
 *
 * Declared here rather than imported because `ffi-win32.ts` is outside §7.2b's authorized
 * Stage-B set and exports no error vocabulary. A Win32 status number is not binding
 * representation, and it stays module-private, so nothing crosses the public surface the
 * module header protects.
 */
const ERROR_INVALID_PARAMETER = 87;

/** One `OpenProcess` outcome as `ffi-win32.ts` reports it: a handle, or NULL plus an error. */
interface ProcessOpenAttempt {
  readonly handle: w32.Win32Handle;
  readonly error: number;
}

/**
 * Attempts allowed while `OpenProcess`'s error channel returns a self-evidently invalid
 * reading. Five is far above the one re-read that was ever needed in measurement, and the
 * loop costs a syscall per attempt only on a path that has already failed to open.
 */
const OPEN_ERROR_READ_ATTEMPTS = 5;

/**
 * Open a process, **re-reading when a FAILED open reports error `0`.**
 *
 * ## This exists because the error channel is not reliable, which was measured, not assumed
 *
 * Win32 guarantees a failed `OpenProcess` sets a non-zero last error, so `{handle: NULL,
 * error: 0}` is not a value — it is the instrument failing. `ffi-win32.ts` reads
 * `GetLastError()` as a **separate FFI call** after `OpenProcess`, and under load that
 * thread-local reading is intermittently clobbered before it is taken.
 *
 * **Measured**, running `embedding-broker-lifecycle-process.test.ts` whole: `error: 0` on a
 * genuinely reaped PID in **3 of 3** runs, and in **3 of 3** a single immediate re-read
 * returned the true `87`. Isolated single-test runs never reproduced it, which is why it
 * survived until the full-file run.
 *
 * **Why this is worth a helper rather than a shrug.** `isProcessAlive` is the only caller in
 * this backend that *classifies* on the error value — every other open failure here
 * (`containsProcess`, `readProcessIdentity`, `verifyRecordedIdentity`, tree assignment) either
 * ignores the code or puts it in a diagnostic string. So the blast radius is exactly this
 * mapping, and an unrecovered `0` would send a genuinely dead worker to `unanswerable`,
 * blocking the replacement DD-10 makes conditional on verified death. That is BF-1's own
 * failure mode inverted, and it is worse: it fires on the ordinary path rather than a rare one.
 *
 * **The honest limit.** If the channel never becomes readable, this returns `error: 0` and the
 * caller must treat it as *unreadable* — never as absence. The durable fix is to capture
 * `GetLastError` atomically inside the binding, which is a `ffi-win32.ts` change and therefore
 * outside §7.2b: it needs a CP revision, not an implementation-time edit.
 *
 * `open` is injectable so the recovery is provable without having to reproduce a race.
 */
export function openProcessWithReadableError(
  processId: number,
  open: (pid: number) => ProcessOpenAttempt = w32.openProcess,
): ProcessOpenAttempt {
  let opened = open(processId);
  for (
    let attempt = 1;
    attempt < OPEN_ERROR_READ_ATTEMPTS && opened.handle === w32.NULL_HANDLE && opened.error === 0;
    attempt += 1
  ) {
    opened = open(processId);
  }
  return opened;
}

/** One reading of a job's live-process list, reduced to what death verification needs. */
interface JobPopulationReading {
  readonly ok: boolean;
  readonly assigned: number | null;
}

/** Injectable clock and sleep, so the 60 s production bound is testable in milliseconds. */
export interface DeathVerificationClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Defaults to {@link TREE_DEATH_VERIFICATION_POLL_MS}. */
  readonly pollMs?: number;
}

/**
 * Poll a job's live-process list until it reads zero, or until `boundMs` elapses.
 *
 * ## Why this is exported, and why exporting it leaks nothing
 *
 * The production bound is 60 s (`TREE_DEATH_VERIFICATION_MS`), and the property that must be
 * proven is *what the bound does* — that a tree becoming empty at 1.5 s is verified under a
 * 60 s bound and unverified under a 1 s one. A test that proves that by waiting is a test
 * nobody runs. So the loop takes its clock, and the test drives simulated time.
 *
 * `read` hands back `{ok, assigned}` — plain data. **No `Win32Handle`, flag constant or
 * `bun:ffi` type crosses this signature**, so the module header's representation prohibition
 * and the §1.3a Node-API substitution seam both hold.
 *
 * ## Two properties the shape encodes
 *
 * **The list is read before the bound is consulted**, so `boundMs = 0` means one reading and
 * no waiting rather than no reading — a zero bound must still be able to observe an
 * already-empty tree.
 *
 * **An unreadable list is never reported as an empty one.** `readJobProcessIds` failing
 * yields `assigned: null`, which is not `0`, so the caller fails `termination_unverified`.
 * Reporting zero for a job that could not be read would be an assertion whose passing is not
 * evidence of the property it names — the same defect `liveProcessIds` was added to prevent.
 */
export async function awaitTreeEmpty(
  read: () => JobPopulationReading,
  boundMs: number,
  clock: DeathVerificationClock = { now: Date.now, sleep },
): Promise<{ readonly empty: boolean; readonly assigned: number | null; readonly elapsedMs: number }> {
  const pollMs = clock.pollMs ?? TREE_DEATH_VERIFICATION_POLL_MS;
  const startedAt = clock.now();
  let assigned: number | null = null;
  for (;;) {
    const list = read();
    assigned = list.ok ? list.assigned : null;
    if (assigned === 0) return { empty: true, assigned: 0, elapsedMs: clock.now() - startedAt };
    if (clock.now() - startedAt >= boundMs) break;
    await clock.sleep(pollMs);
  }
  return { empty: false, assigned, elapsedMs: clock.now() - startedAt };
}

/** Job-object names may not contain a backslash, so the runtime directory is hashed
 *  rather than embedded. Deterministic, so any client derives the same name.
 *
 *  This is the **base** identity only. Since Stage B the namespace prefix and SID
 *  qualification are added by {@link resolveSingletonNames}, which is the sole naming
 *  authority for both the election mutex and the outer job (§4.11.5: *"the seam carries `R`,
 *  never a second lock name, so the adapter remains the sole naming authority"*). */
function jobNameFor(runtimeDirectory: string): string {
  const normalized = runtimeDirectory.replace(/[\\/]+$/, '').toLowerCase();
  const digest = new Bun.CryptoHasher('sha256').update(normalized).digest('hex');
  return `sams-cp063-broker-${digest.slice(0, 32)}`;
}

/* ------------------------------------------------------------------------- */
/* §4.3 Stage-B — the singleton namespace, resolved once                      */
/* ------------------------------------------------------------------------- */

/** Everything derived from one `R`. One derivation, one home. */
export interface SingletonNames extends SingletonScopeFacts {
  /** What creation uses. */
  readonly jobName: string;
  /** What `acquireElectionLease` creates. */
  readonly electionName: string;
  /** What an opener tries, in order. See {@link TreeAddressState.openNames}. */
  readonly openNames: readonly string[];
}

/**
 * The `Local\` names are Stage A's, **unchanged and unqualified**.
 *
 * §4.3 says the fallback uses *"the existing `Local\` names"*, and that is taken literally:
 * the job name stays bare (an unprefixed kernel-object name already resolves in the caller's
 * session namespace, which is what made Stage A session-local), and the mutex keeps its
 * explicit `Local\` prefix. Adding the SID here would buy nothing — a logon session belongs
 * to exactly one user — while changing the fallback path's observable behaviour, which is the
 * one path that must remain exactly what Stage A proved.
 */
function localNames(base: string): { jobName: string; electionName: string } {
  return { jobName: base, electionName: `Local\\${base}-election` };
}

/** The `Global\` names carry the SID, because that namespace is machine-wide. */
function globalNames(base: string, sid: string): { jobName: string; electionName: string } {
  return { jobName: `Global\\${base}-${sid}`, electionName: `Global\\${base}-${sid}-election` };
}

/**
 * Can this process create named objects in `Global\`, and does the mutex agree with the job?
 *
 * **Both object types are probed, and that is not belt-and-braces.** The election mutex and
 * the outer job MUST end up in the same namespace: they are two halves of one singleton, and
 * a design that took the lock in `Global\` while addressing the tree in the session namespace
 * would serialize electors correctly and then repair the wrong tree. Probing one object type
 * and concluding for the other would be an assertion whose passing is not evidence of the
 * property it names — so both are asked, and either refusal narrows both.
 *
 * The probe **creates and immediately closes**; it never waits on the mutex, so it cannot
 * acquire the lease or disturb a holder. Creating a name that already exists returns a handle
 * to the existing object (`ERROR_ALREADY_EXISTS` as last error) — which is the singleton
 * working, not a failure, and is deliberately **not** a fallback trigger. Only a NULL handle
 * is.
 */
function probeGlobalNamespace(names: { jobName: string; electionName: string }): number | null {
  const mutex = w32.createMutex(names.electionName);
  if (mutex.handle === w32.NULL_HANDLE) return w32.lastError() || -1;
  w32.closeHandle(mutex.handle);

  const job = w32.createNamedJob(names.jobName);
  if (job.handle === w32.NULL_HANDLE) return job.error || -1;
  w32.closeHandle(job.handle);

  return null;
}

/**
 * Open the outer job under the first of `names` that exists.
 *
 * One home for the open-side fallback rule, for the same reason {@link resolveSingletonNames}
 * is one home for the naming rule: two copies of a fallback are two chances for one of them
 * to stop matching the other. Reports the LAST failure's error, so a total miss is still
 * attributable rather than reported as a bare absence.
 */
function openJobByAnyName(names: readonly string[]): { handle: w32.Win32Handle; error: number } {
  let error = 0;
  for (const name of names) {
    const attempt = w32.openJobByName(name);
    if (attempt.handle !== w32.NULL_HANDLE) return attempt;
    error = attempt.error;
  }
  return { handle: w32.NULL_HANDLE, error };
}

/** One resolution per `R` per process. The probe is a syscall pair, not a policy. */
const scopeCache = new Map<string, SingletonNames>();

/**
 * §4.3 Stage-B: resolve which namespace this process's singleton objects live in, and name
 * them.
 *
 * **Every consumer goes through here** — `deriveTreeAddress`, `spawnCustodiedSupervisor`,
 * `openTreeByAddress`, `containsProcess` and `acquireElectionLease`. Before Stage B the
 * election mutex derived its own `Local\` name at the acquire site while the job derived a
 * bare one at the address site, and `election.ts` carried a *third*, divergent rule that
 * nothing called. Two live derivations of one singleton is the fork §4.3 forbids arriving
 * through the path that looks like correct wiring, so there is now one.
 *
 * Never throws and never fails: `local` is always available, so a denial narrows the scope
 * rather than stopping the broker. That is §4.3's requirement — *"it does not fail startup,
 * but evidence reports non-delivery of the selected cross-session scope."*
 */
/**
 * The scope DECISION, separated from the syscalls that inform it.
 *
 * Split for the reason `client.ts` split `mapElectionOutcome` out of `runElection`: *"what is
 * decidable without a platform becomes a pure function, so each branch is drivable directly
 * instead of only through a path that needs FFI to reach."* Three of this function's four
 * outcomes — no SID, denial, and the confusable no-fallback case — cannot be produced on a
 * host where `Global\` simply works, so testing them through {@link resolveSingletonNames}
 * would mean asserting only the branch this machine happens to take.
 *
 * `probe` returns the refusing last-error, or `null` for success. **A non-null return is the
 * only fallback trigger.** `probeGlobalNamespace` deliberately reports success for a create
 * that opened an existing object (`ERROR_ALREADY_EXISTS`), because that is the singleton
 * working: the second process must open the same object to lose the race on it. A design that
 * read collision as failure would hand every subsequent process its own `Local\` lock, and
 * the "singleton" would be one broker per session — the exact fork §4.3 forbids, produced by
 * the safety check meant to prevent it.
 */
export function decideSingletonNames(
  base: string,
  sid: string | null,
  probe: (names: { jobName: string; electionName: string }) => number | null,
): SingletonNames {
  const local = localNames(base);

  if (sid === null) {
    // No SID, no qualified name — the `Global\` name cannot even be formed, so no attempt is
    // made. A distinct cause from a namespace refusal, and it must not be reported as one:
    // `denialError` stays null so a reader cannot mistake it for an attempt that was denied.
    return {
      ...local, scope: 'local', denialError: null, sidAvailable: false,
      openNames: [local.jobName],
    };
  }

  const global = globalNames(base, sid);
  const denial = probe(global);
  return denial === null
    ? {
      ...global, scope: 'global', denialError: null, sidAvailable: true,
      openNames: [global.jobName, local.jobName],
    }
    : {
      ...local, scope: 'local', denialError: denial, sidAvailable: true,
      openNames: [local.jobName, global.jobName],
    };
}

export function resolveSingletonNames(runtimeDirectory: string): SingletonNames {
  const base = jobNameFor(runtimeDirectory);
  const cached = scopeCache.get(base);
  if (cached !== undefined) return cached;

  const looked = w32.currentUserSid();
  const resolved = decideSingletonNames(
    base,
    looked.ok ? looked.sid : null,
    probeGlobalNamespace,
  );

  scopeCache.set(base, resolved);
  return resolved;
}

/** The scope facts alone, for the elector's diagnostics record and for evidence. */
export function resolveSingletonScope(runtimeDirectory: string): SingletonScopeFacts {
  const { scope, denialError, sidAvailable } = resolveSingletonNames(runtimeDirectory);
  return { scope, denialError, sidAvailable };
}

/**
 * **TEST SEAM.** Discard the per-process resolution so an arm can drive a different one.
 *
 * The cache exists so the probe costs two syscalls per process rather than per call; it is
 * also what would make a fallback arm invisible to a later arm in the same process.
 */
export function resetSingletonScopeCache(): void {
  scopeCache.clear();
}

/* ------------------------------------------------------------------------- */
/* Backend                                                                    */
/* ------------------------------------------------------------------------- */

export type SupervisorSpawnStep = 'after-create' | 'after-readback' | 'after-resume' | 'after-transfer' | 'after-close';

export function createWindowsCustodyBackend(
  /** Test-only synchronous crash boundary observer; absent in production. */
  onSupervisorSpawnStep?: (step: SupervisorSpawnStep, processId: number) => void,
): CustodyBackend {
  const backend: CustodyBackend = {
    platform: 'win32',
    async probeSupport(): Promise<CustodyResult<void>> {
      if (process.platform !== 'win32') {
        return fail('platform_unsupported', `not windows: ${process.platform}`);
      }
      // CP-107 M2 needs atomic assignment at birth, not only nested-job support.
      if (!w32.supportsJobList()) {
        return fail('platform_unsupported', 'atomic job assignment requires Windows 10 / Server 2016 or later');
      }
      return succeed(undefined as void);
    },

    async deriveTreeAddress(runtimeDirectory: string): Promise<CustodyResult<TreeAddress>> {
      const names = resolveSingletonNames(runtimeDirectory);
      return succeed(opaque<TreeAddress>({
        resourceKind: 'tree-address',
        jobName: names.jobName,
        scope: names.scope,
        openNames: names.openNames,
        runtimeDirectory,
      } satisfies TreeAddressState));
    },

    /**
     * The §4.11.1a transaction. Rollback is normative: on any failure every acquired
     * resource is disposed and **no partially built arrangement is returned**.
     */
    async spawnCustodiedSupervisor(
      request: CustodyLaunchRequest,
      treeAddress: TreeAddress,
    ): Promise<CustodyResult<SupervisorCustody>> {
      const support = await backend.probeSupport();
      if (!support.ok) return support;

      const { jobName } = stateOf<TreeAddressState>(treeAddress);

      let outer: w32.Win32Handle = w32.NULL_HANDLE;
      let spawned: w32.SpawnedProcess | undefined;
      let handedOff = false;

      const rollback = (): void => {
        // After handoff the client holds nothing, but the SUPERVISOR holds the duplicated
        // handle — so killing it closes that handle, kill-on-close fires, and the tree
        // dies. Before handoff we still own the outer handle and must close it ourselves.
        if (spawned) {
          w32.terminateProcess(spawned.process, 1);
          w32.closeHandle(spawned.thread);
          w32.closeHandle(spawned.process);
        }
        if (!handedOff && outer !== w32.NULL_HANDLE) w32.closeHandle(outer);
      };

      // 1. Outer named job.
      const created = w32.createNamedJob(jobName);
      if (created.handle === w32.NULL_HANDLE) {
        return fail('tree_creation_failed', `CreateJobObjectW (${created.error})`);
      }
      outer = created.handle;

      // 2. Arm + MANDATORY readback.
      const armed = armKillOnClose(outer);
      if (!armed.ok) {
        rollback();
        return fail('custody_limit_readback_failed', armed.diagnostic);
      }

      // 3. Create INSIDE the armed job, still suspended. There is no create→assign gap.
      const rendered = renderWin32Launch(request);
      const spawn = w32.spawnSuspended(rendered.commandLine, rendered.environmentBlock, request.workingDirectory, outer);
      if (!spawn.ok || !spawn.spawned) {
        rollback();
        return fail('launch_failed', `CreateProcessW (${spawn.error})`);
      }
      spawned = spawn.spawned;
      onSupervisorSpawnStep?.('after-create', spawned.pid);

      // 4. Assert membership by the returned PROCESS handle, not the creation flag.
      const member = w32.isProcessInJob(spawned.process, outer);
      if (!member.ok || member.inJob !== true) {
        rollback();
        return fail('tree_assignment_failed', `IsProcessInJob (${member.error}, ${member.inJob})`);
      }
      onSupervisorSpawnStep?.('after-readback', spawned.pid);

      // 5. Resume BEFORE donating a handle. Otherwise a dead elector can strand a
      // suspended sole job-owner, unable to run its idle-retirement clock (CP-107 M2).
      const priorSuspendCount = w32.resumeThread(spawned.thread);
      if (priorSuspendCount !== 1) {
        rollback();
        return fail('resume_failed', `ResumeThread prior count ${priorSuspendCount}`);
      }
      onSupervisorSpawnStep?.('after-resume', spawned.pid);

      // 6. Transfer ownership INTO the now-running supervisor. Its value is never communicated.
      const dup = w32.duplicateHandleInto(spawned.process, outer);
      if (!dup.ok) {
        rollback();
        return fail('handle_transfer_failed', `DuplicateHandle (${dup.error})`);
      }
      onSupervisorSpawnStep?.('after-transfer', spawned.pid);

      // 7. The client closes its OWN handle LAST. This makes the supervisor
      //    sole owner, and the step whose omission §9.1 item 11's second control catches.
      w32.closeHandle(outer);
      handedOff = true;
      outer = w32.NULL_HANDLE;
      onSupervisorSpawnStep?.('after-close', spawned.pid);

      // 8. Identity, including the start-time witness the PID-reuse guard needs.
      const token = w32.processStartToken(spawned.pid);
      if (!token.ok || token.token === null) {
        rollback();
        return fail('launch_failed', `GetProcessTimes (${token.error})`);
      }

      const supervisorHandle = spawned.process;
      const threadHandle = spawned.thread;
      const supervisorPid = spawned.pid;
      spawned = undefined; // ownership passes to the returned custody object

      return succeed<SupervisorCustody>({
        supervisor: opaque<ProcessIdentity>({ resourceKind: 'process-identity', processId: supervisorPid, startToken: token.token } satisfies ProcessIdentityState),
        treeAddress,
        ownership: VERIFIED_OWNERSHIP,
        async dispose(): Promise<void> {
          // Observation resources ONLY. Does not terminate the supervisor and does not
          // close the transferred handle — that one is the supervisor's, and the client's
          // copy was closed at step 7. The spawning client has no privileged role after
          // handoff (§4.11.4).
          w32.closeHandle(threadHandle);
          w32.closeHandle(supervisorHandle);
        },
      });
    },

    async adoptWorkerGeneration(params: {
      readonly processId: number;
      readonly spawnedAfterMs: number;
    }): Promise<CustodyResult<WorkerGenerationCustody>> {
      let inner: w32.Win32Handle = w32.NULL_HANDLE;
      let child: w32.Win32Handle = w32.NULL_HANDLE;

      /**
       * **Rollback never terminates the adopted process, and that is a contract point
       * rather than an omission.** The retired launching form created the process, so
       * killing it on failure was its job. Here the CALLER created it and holds its own
       * `Bun.spawn` handle; §4.11.1a step 10 assigns the kill to the caller — *"terminate
       * the child by its process handle, verify it dead, record a nesting failure"*. A
       * backend that also killed it would race the caller's own kill and make the
       * fail-closed path's evidence ambiguous about which actor ended the process.
       */
      const rollback = (): void => {
        if (child !== w32.NULL_HANDLE) w32.closeHandle(child);
        if (inner !== w32.NULL_HANDLE) w32.closeHandle(inner);
      };

      // 7. FRESH unnamed inner job. A terminated inner job is never reused.
      const created = w32.createUnnamedJob();
      if (created.handle === w32.NULL_HANDLE) {
        return fail('tree_creation_failed', `CreateJobObjectW/unnamed (${created.error})`);
      }
      inner = created.handle;

      const armed = armKillOnClose(inner);
      if (!armed.ok) {
        rollback();
        return fail('custody_limit_readback_failed', armed.diagnostic);
      }

      // 8. Open the child. `Bun.spawn` yields a PID, not a handle, and the ordinary opener
      //    cannot request `PROCESS_SET_QUOTA` — see `openProcessForJobAssignment`.
      const opened = w32.openProcessForJobAssignment(params.processId);
      if (opened.handle === w32.NULL_HANDLE) {
        rollback();
        return fail('tree_assignment_failed', `OpenProcess/assign (${opened.error})`);
      }
      child = opened.handle;

      // 8a. The process must still be RUNNING. A handle to an exited process opens fine
      //     (a terminated process stays open-able while any handle survives), so "the open
      //     succeeded" is not "there is something to adopt".
      const live = w32.livenessByHandle(child);
      if (live.state !== 'alive' || !live.consistent) {
        rollback();
        return fail('tree_assignment_failed', `adopted process is not alive (${live.state})`);
      }

      // 8b. Identity witness, read through THE HANDLE WE ARE ABOUT TO ASSIGN — not by a
      //     fresh open on the PID, which would witness a different object than the one
      //     entering the job. Rejects a PID naming a process that predates our spawn.
      //
      //     **What this does and does not establish, stated because conflating them would
      //     overclaim.** It rejects a stale or wrong PID — the ordinary implementation
      //     error. It does NOT discriminate a PID recycled *after* our own child died,
      //     whose creation time would also fall inside the window. That discrimination is
      //     the caller's: §4.11.1a puts our child in the OUTER job from birth, so outer
      //     membership separates a descendant of this supervisor from any foreign process.
      const token = w32.processStartTokenFromHandle(child);
      if (!token.ok || token.token === null) {
        rollback();
        return fail('tree_assignment_failed', `GetProcessTimes (${token.error})`);
      }
      const startedAtMs = w32.filetimeToEpochMs(token.token);
      if (startedAtMs === null) {
        rollback();
        return fail('identity_mismatch', 'process creation time is not a well-formed FILETIME');
      }
      if (startedAtMs < params.spawnedAfterMs - ADOPTION_START_SLACK_MS) {
        rollback();
        return fail('identity_mismatch', 'adopted process predates the caller-recorded spawn instant');
      }

      // 9. Assign, then assert BOTH halves of the nesting.
      const assigned = w32.assignProcessToJob(inner, child);
      if (!assigned.ok) {
        rollback();
        return fail('tree_assignment_failed', `AssignProcessToJobObject/inner (${assigned.error})`);
      }
      const workerIn = w32.isProcessInJob(child, inner);
      if (!workerIn.ok || workerIn.inJob !== true) {
        rollback();
        return fail('nesting_assertion_failed', 'worker is not a member of the inner job');
      }
      // The decisive one. If the supervisor were in the inner job, terminating that job
      // would kill the supervisor too — silently restoring the single-job design this
      // topology replaced. An incorrect implementation loses exactly this property.
      const selfIn = w32.isProcessInJob(w32.currentProcess(), inner);
      if (!selfIn.ok || selfIn.inJob !== false) {
        rollback();
        return fail('nesting_assertion_failed', 'supervisor is a member of the inner job');
      }

      const st: WorkerCustodyState = {
        innerJob: inner,
        processHandle: child,
        pid: params.processId,
        spent: false,
      };
      const workerPid = params.processId;
      child = w32.NULL_HANDLE;
      inner = w32.NULL_HANDLE;

      const custody = {
        worker: opaque<ProcessIdentity>({ resourceKind: 'process-identity', processId: workerPid, startToken: token.token } satisfies ProcessIdentityState),
        ownership: VERIFIED_OWNERSHIP,
        async terminate(exitCode: number, options?: TerminationOptions): Promise<CustodyResult<TerminationOutcome>> {
          if (st.spent) return fail('termination_unverified', 'custody object already spent');
          const killed = w32.terminateJob(st.innerJob, exitCode);
          if (!killed.ok) return fail('termination_unverified', `TerminateJobObject (${killed.error})`);

          // Verify EVERY descendant dead, not just the direct child. The job's live
          // process-ID list is a statement about the whole subtree; the child's own handle
          // would only speak for the child (DD-10).
          //
          // **The bound is a parameter with a cited production default** (§4.11.1a; see
          // `TREE_DEATH_VERIFICATION_MS`). It used to be `50 × 20 ms` — an uncited ≈1 s
          // deadline against a specification that requires a verdict, under which a tree
          // becoming empty at 1.5 s was reported `termination_unverified` and DD-10 then
          // forbade the replacement that death had earned.
          const waited = await awaitTreeEmpty(
            () => w32.readJobProcessIds(st.innerJob),
            options?.deathVerificationMs ?? TREE_DEATH_VERIFICATION_MS,
          );
          if (!waited.empty) {
            return fail(
              'termination_unverified',
              `job still reports ${waited.assigned ?? 'unknown'} live process(es) after ${waited.elapsedMs} ms`,
            );
          }
          st.spent = true;
          return succeed<TerminationOutcome>({ death: 'verified', elapsedMs: waited.elapsedMs });
        },
        async liveProcessIds(): Promise<CustodyResult<readonly number[]>> {
          // Deliberately NOT gated on `st.spent`: the question this answers is asked AFTER a
          // death, including one this custody object caused. It IS gated on the handle still
          // being open, because a closed handle cannot distinguish "empty" from "unreadable",
          // and zero-for-unreadable is the exact failure this accessor exists to prevent.
          if (st.innerJob === w32.NULL_HANDLE) return fail('tree_not_found', 'inner job handle is closed');
          const list = w32.readJobProcessIds(st.innerJob);
          if (!list.ok || list.assigned === null) {
            return fail('tree_not_found', `QueryInformationJobObject (${list.error})`);
          }
          return succeed<readonly number[]>(list.pids.slice(0, list.assigned));
        },
        async trimServerWorkingSets(): Promise<{ readonly trimmed: number; readonly failed: number }> {
          // Best effort, once after READY (custody-backend.ts). The worker itself is not trimmed.
          if (st.spent || st.innerJob === w32.NULL_HANDLE) return { trimmed: 0, failed: 0 };
          const list = w32.readJobProcessIds(st.innerJob);
          if (!list.ok || list.assigned === null) return { trimmed: 0, failed: 1 };
          let trimmed = 0, failed = 0;
          for (const pid of list.pids.slice(0, list.assigned)) {
            if (pid === workerPid) continue;
            if (w32.emptyProcessWorkingSet(pid, st.innerJob).ok) trimmed++; else failed++;
          }
          return { trimmed, failed };
        },
        async dispose(): Promise<void> {
          // No thread handle to close: an adopted process was never suspended, so none was
          // ever opened. Closing the inner job is what disarms this generation's
          // kill-on-close, so it is closed LAST, after the process handle it governs.
          w32.closeHandle(st.processHandle);
          w32.closeHandle(st.innerJob);
          // NULL the handles after closing so a later read cannot use a closed handle. Without
          // this, `liveProcessIds` and `containsProcess` would query a stale handle value and
          // could report a result about whatever the OS had since put at that slot.
          st.processHandle = w32.NULL_HANDLE;
          st.innerJob = w32.NULL_HANDLE;
          st.spent = true;
        },
      };
      Object.defineProperty(custody, '__state', { value: st, enumerable: false });
      return succeed<WorkerGenerationCustody>(custody as WorkerGenerationCustody);
    },

    async openTreeByAddress(address: TreeAddress): Promise<CustodyResult<MonitoredTree>> {
      const { openNames } = stateOf<TreeAddressState>(address);
      // Every formable name, resolved scope first (see `TreeAddressState.openNames`). A miss
      // costs one extra `OpenJobObjectW`; assuming uniform resolution across processes costs
      // a live tree read as dead.
      const opened = openJobByAnyName(openNames);
      if (opened.handle === w32.NULL_HANDLE) {
        return fail('tree_not_found', `OpenJobObjectW (${opened.error})`);
      }
      const job = opened.handle;
      return succeed<MonitoredTree>({
        async terminate(exitCode: number, options?: TerminationOptions): Promise<CustodyResult<TerminationOutcome>> {
          const killed = w32.terminateJob(job, exitCode);
          if (!killed.ok) return fail('termination_unverified', `TerminateJobObject (${killed.error})`);
          // Same bound as the inner-job path, and the stakes are higher: this is the DD-10
          // repair actor's termination, taken under the election lease, and an unverified
          // result is §4.11.3's `repair_incomplete` with NO successor started.
          const waited = await awaitTreeEmpty(
            () => w32.readJobProcessIds(job),
            options?.deathVerificationMs ?? TREE_DEATH_VERIFICATION_MS,
          );
          if (!waited.empty) {
            return fail(
              'termination_unverified',
              `tree still reports ${waited.assigned ?? 'unknown'} live process(es) after ${waited.elapsedMs} ms`,
            );
          }
          return succeed<TerminationOutcome>({ death: 'verified', elapsedMs: waited.elapsedMs });
        },
        async dispose(): Promise<void> {
          w32.closeHandle(job);
        },
      });
    },

    async containsProcess(
      tree: TreeAddress | MonitoredTree | WorkerGenerationCustody,
      identity: ProcessIdentity,
    ): Promise<CustodyResult<boolean>> {
      const { processId } = stateOf<ProcessIdentityState>(identity);
      const proc = w32.openProcess(processId);
      if (proc.handle === w32.NULL_HANDLE) return fail('identity_mismatch', 'process not open-able (may have exited)');

      let job: w32.Win32Handle = w32.NULL_HANDLE;
      let closeJob = false;
      const asAddress = tree as unknown as Partial<TreeAddressState>;
      const asWorker = (tree as unknown as { __state?: WorkerCustodyState }).__state;

      if (asWorker) {
        job = asWorker.innerJob;
      } else if (asAddress.resourceKind === 'tree-address' && asAddress.openNames) {
        // Same open-side fallback as `openTreeByAddress`, through the same helper: a
        // membership question answered against a name nobody created is `tree_not_found`,
        // which a caller cannot distinguish from "this process is not in the tree."
        const opened = openJobByAnyName(asAddress.openNames);
        if (opened.handle === w32.NULL_HANDLE) {
          w32.closeHandle(proc.handle);
          return fail('tree_not_found', `OpenJobObjectW (${opened.error})`);
        }
        job = opened.handle;
        closeJob = true;
      } else {
        w32.closeHandle(proc.handle);
        return fail('tree_not_found', 'unsupported tree reference for membership query');
      }

      const res = w32.isProcessInJob(proc.handle, job);
      w32.closeHandle(proc.handle);
      if (closeJob) w32.closeHandle(job);
      if (!res.ok || res.inJob === null) return fail('tree_not_found', `IsProcessInJob (${res.error})`);
      return succeed(res.inJob);
    },

    async readProcessIdentity(processId: number): Promise<CustodyResult<ProcessIdentity>> {
      const token = w32.processStartToken(processId);
      if (!token.ok || token.token === null) return fail('identity_mismatch', `GetProcessTimes (${token.error})`);
      return succeed(opaque<ProcessIdentity>({ resourceKind: 'process-identity', processId, startToken: token.token } satisfies ProcessIdentityState));
    },

    serializeIdentity(identity: ProcessIdentity): SerializedProcessIdentity {
      const s = stateOf<ProcessIdentityState>(identity);
      return { processId: s.processId, startToken: s.startToken };
    },

    /**
     * Liveness, NOT openability — and **three-valued**, because "the OS refused to answer"
     * is not an answer of "no" (§4.11.3 step 1).
     *
     * `OpenProcess` keeps succeeding on a terminated process while any handle to it
     * survives, and `GetProcessTimes` keeps answering — so identity-readability reports a
     * killed worker as alive. `WaitForSingleObject` + `GetExitCodeProcess`, cross-checked
     * against each other as A0 did on every reading, is what actually discriminates.
     *
     * ## Why this does not call `livenessByPid`, which is the obvious helper
     *
     * `livenessByPid` opens the PID and, on failure, returns `pid-does-not-exist` while
     * **discarding the `OpenProcess` error**. Measured on three arms: a readable live process
     * → `openError 0`; **PID 4 (`System`) → `openError 5` (`ERROR_ACCESS_DENIED`)**; PID
     * 999999 → `openError 87` (`ERROR_INVALID_PARAMETER`). The last two are indistinguishable
     * once the error is dropped, so the boolean form reported a **live, unopenable process as
     * verified dead** — and `worker-host.ts`'s `killChild` then emitted `worker_terminated`
     * about a worker it had merely been denied a handle to.
     *
     * `ffi-win32.ts` is outside §7.2b, so the fix is composed **here** from primitives it
     * already exports — `openProcess` (which does return the error) and `livenessByHandle`.
     * No FFI edit and no new bound symbol; the premise §7.2b relies on is undisturbed.
     *
     * ## The mapping, and what each arm is evidence of
     *
     * - open fails with `ERROR_INVALID_PARAMETER` → **`dead`**. Established non-existence:
     *   §4.11.2 records this as A0's confusable negative for exactly this question.
     * - open fails any other way (`ERROR_ACCESS_DENIED` above all) → **`unanswerable`**.
     * - open succeeds, the two APIs **disagree** → **`unanswerable`**. A0's cross-check exists
     *   because a disagreeing reading is untrustworthy; this is also the arm that catches a
     *   process whose real exit code happens to be `STILL_ACTIVE`.
     * - open succeeds and the reading is consistent → **`alive`** or **`dead`** (exited, with
     *   its exit code set — a verified death, not an inference from unopenability).
     *
     * There is therefore no `CustodyResult` failure path left on Windows: every question gets
     * an answer, and one of the answers is "I cannot answer". The wrapper stays because the
     * contract must also fit a backend that can fail structurally.
     */
    async isProcessAlive(identity: ProcessIdentity): Promise<CustodyResult<ProcessLiveness>> {
      const { processId } = stateOf<ProcessIdentityState>(identity);
      const opened = openProcessWithReadableError(processId);
      if (opened.handle === w32.NULL_HANDLE) {
        // `ERROR_INVALID_PARAMETER` is the ONLY code that establishes non-existence. Error `0`
        // means the channel never became readable and lands here as `unanswerable` by the same
        // rule that sends `ERROR_ACCESS_DENIED` there: we could not open, and we do not know why.
        return succeed<ProcessLiveness>(
          opened.error === ERROR_INVALID_PARAMETER ? 'dead' : 'unanswerable',
        );
      }
      const liveness = w32.livenessByHandle(opened.handle);
      w32.closeHandle(opened.handle);
      // Measured transient: a process mid-teardown can report `WaitForSingleObject` unsignalled
      // while `GetExitCodeProcess` already carries its code (observed `state=exited code=71
      // consistent=false`). A0's cross-check exists precisely so that reading is not trusted.
      // Pre-existing behaviour: the boolean form returned a `termination_unverified` FAILURE
      // here, which every consumer already had to treat as "not a death" — so routing it to
      // `unanswerable` changes the vocabulary, not the outcome.
      if (!liveness.consistent) return succeed<ProcessLiveness>('unanswerable');
      return succeed<ProcessLiveness>(liveness.state === 'alive' ? 'alive' : 'dead');
    },

    /**
     * The PID-reuse guard (§4.11.2). A live process at the recorded PID whose creation
     * time differs is a DIFFERENT process, and the caller must refuse to signal it.
     */
    async verifyRecordedIdentity(recorded: SerializedProcessIdentity): Promise<CustodyResult<ProcessIdentity>> {
      const token = w32.processStartToken(recorded.processId);
      if (!token.ok || token.token === null) return fail('identity_mismatch', 'recorded process is not present');
      if (token.token !== recorded.startToken) {
        return fail('identity_mismatch', 'start time differs: PID has been reused');
      }
      return succeed(opaque<ProcessIdentity>({ resourceKind: 'process-identity', processId: recorded.processId, startToken: token.token } satisfies ProcessIdentityState));
    },

    /**
     * Named mutex — an OS primitive bound to its holder's lifetime (§4.11.3).
     *
     * Never a lock file: A0 measured all three candidates electing exactly one winner, so
     * exclusivity does not discriminate; only the crash arm does, where `O_EXCL` bricks
     * permanently while a named mutex survives.
     */
    async acquireElectionLease(runtimeDirectory: string): Promise<CustodyResult<ElectionLease>> {
      // §4.3 Stage-B: the mutex name comes from the ONE resolver, so the lease and the outer
      // job can never end up in different namespaces (see `probeGlobalNamespace`).
      const names = resolveSingletonNames(runtimeDirectory);
      const created = w32.createMutex(names.electionName);
      if (created.handle === w32.NULL_HANDLE) {
        // **Not a fallback trigger, and this is the confusable case.** A NULL handle here is
        // a create that failed *after* the namespace was already resolved — narrowing scope
        // now would hand this caller a second, per-session lock while another process holds
        // the first, which is two owners rather than one. The resolver is the only place a
        // namespace decision is made, and it is made once.
        return fail('lease_contended', `CreateMutexW (${created.error})`);
      }
      const waited = w32.waitForSingleObject(created.handle, 0);
      if (waited !== w32.WAIT_OBJECT_0 && waited !== w32.WAIT_ABANDONED) {
        // Contention is the singleton WORKING. `ERROR_ALREADY_EXISTS` on the create above is
        // likewise not a failure: it means this process opened the existing object, which is
        // exactly what must happen for a second contender to lose here.
        w32.closeHandle(created.handle);
        return fail('lease_contended');
      }
      const handle = created.handle;
      let released = false;
      return succeed<ElectionLease>({
        scope: names.scope,
        // WAIT_ABANDONED is only observable while some process keeps a handle open. A sole
        // holder gets WAIT_OBJECT_0 after a crash and cannot distinguish "I am first" from
        // "the previous holder died mid-transaction" — so this reports 'undetermined'
        // rather than claiming a signal it may never receive (§4.11.3).
        priorHolderAbandoned: waited === w32.WAIT_ABANDONED ? true : 'undetermined',
        async release(): Promise<void> {
          if (released) return;
          released = true;
          w32.releaseMutex(handle);
          w32.closeHandle(handle);
        },
      });
    },
  };

  return backend;
}

/* ------------------------------------------------------------------------- */
/* The channel half (§4.2 items 1, 2, 5; §4.3 mechanism 1)                    */
/* ------------------------------------------------------------------------- */

/**
 * SDDL aliases that can appear in the principal field of an ACE here, mapped to the SIDs
 * they abbreviate.
 *
 * Normalization is **required, not cosmetic**: measured output spells the same principal two
 * ways depending on the object — `R`'s own ACE comes back as a raw `S-1-5-21-…` while the
 * referent's inherited ACEs come back as `SY` and `BA`. A set comparison over unnormalized
 * strings would report two disjoint sets for identical principals.
 *
 * An alias **not** in this table is left verbatim, which fails closed in both directions: an
 * unrecognised principal in a *subject* stays in the normalized set and fails the
 * same-or-narrower test, and one in a *referent* fails that referent's own validity
 * predicate (its raw set must lie within `{user, SYSTEM, Administrators}`).
 */
const SID_ALIASES: Readonly<Record<string, string>> = {
  WD: 'S-1-1-0',            // Everyone
  AN: 'S-1-5-7',            // Anonymous Logon
  SY: 'S-1-5-18',           // Local System
  BA: 'S-1-5-32-544',       // BUILTIN\Administrators
  BU: 'S-1-5-32-545',       // BUILTIN\Users
  AU: 'S-1-5-11',           // Authenticated Users
  CO: 'S-1-3-0',            // Creator Owner
  LS: 'S-1-5-19',           // Local Service
  NS: 'S-1-5-20',           // Network Service
  IU: 'S-1-5-4',            // Interactive
  WR: 'S-1-5-33',           // Write Restricted
};

/** The two DACL-override principals §4.3 places outside F4 on **both** sides (§9.1 item 9.3). */
export const WINDOWS_OVERRIDE_PRINCIPALS: readonly string[] = [SID_ALIASES.SY!, SID_ALIASES.BA!];

/**
 * How many connections `createRestrictedEndpoint` makes to its own pipe: one `WRITE_DAC`
 * open to restrict, one `READ_CONTROL` open to read back. Measured, not assumed — probe Q3
 * observed exactly one server-side connection per `CreateFileW`.
 */
const SELF_OPENS_PER_START = 2;

/** How long to wait for those to be dispatched before serving anyway. A start must not hang
 *  on a completion that never arrives; anything unshed becomes an ordinary pre-handshake
 *  connection under §4.4's deadline. */
const SELF_OPEN_SHED_BOUND_MS = 250;

const normalizePrincipal = (raw: string): string => SID_ALIASES[raw] ?? raw;

/** ACE type codes that GRANT access. Conditional allow (`XA`) is included deliberately:
 *  counting it as a grant can only make a subject look wider, which fails closed. */
const GRANTING_ACE_TYPES = new Set(['A', 'OA', 'XA']);

interface SddlSections {
  owner: string | null;
  group: string | null;
  dacl: { flags: string; aces: string[] } | null;
  sacl: { flags: string; aces: string[] } | null;
}

/**
 * Split an SDDL string into its four sections **without a regular expression**.
 *
 * §16.7 records why: a `/O:([A-Za-z0-9-]+)/` over-match swallowed the adjacent `G:` field's
 * leading letter, produced a malformed SID, and made an entire probe branch vanish with no
 * output — reading as "not reached" rather than "instrument broken". The failure mode of a
 * pattern over this grammar is silent and directional, so this walks the string instead,
 * tracking parenthesis depth and only recognising a section marker at depth 0.
 *
 * Exported because it is the load-bearing instrument in the item-9 chain and must be
 * calibrated against confusable inputs on its own, not only through a live descriptor.
 */
export function splitSddlSections(sddl: string): SddlSections {
  const sections: SddlSections = { owner: null, group: null, dacl: null, sacl: null };
  const marks: Array<{ key: 'O' | 'G' | 'D' | 'S'; at: number }> = [];

  let depth = 0;
  for (let i = 0; i < sddl.length; i += 1) {
    const c = sddl[i]!;
    if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (depth === 0 && sddl[i + 1] === ':' && (c === 'O' || c === 'G' || c === 'D' || c === 'S')) {
      marks.push({ key: c, at: i });
    }
  }

  for (let m = 0; m < marks.length; m += 1) {
    const mark = marks[m]!;
    const end = m + 1 < marks.length ? marks[m + 1]!.at : sddl.length;
    const body = sddl.slice(mark.at + 2, end);
    if (mark.key === 'O') sections.owner = body;
    else if (mark.key === 'G') sections.group = body;
    else {
      const firstParen = body.indexOf('(');
      const flags = firstParen === -1 ? body : body.slice(0, firstParen);
      const aces = firstParen === -1 ? [] : splitAces(body.slice(firstParen));
      if (mark.key === 'D') sections.dacl = { flags, aces };
      else sections.sacl = { flags, aces };
    }
  }
  return sections;
}

/** Split a run of `(...)` ACEs, honouring nesting so a conditional ACE is not torn apart. */
function splitAces(run: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < run.length; i += 1) {
    const c = run[i]!;
    if (c === '(') {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (c === ')') {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        out.push(run.slice(start, i));
        start = -1;
      }
    }
  }
  return out;
}

/**
 * Reduce an SDDL string to the three things §9.1 item 9 compares.
 *
 * `null` when the string carries no owner or no DACL — an unreadable descriptor is not an
 * empty one, and returning a fact record with an empty grant set would read as "grants
 * nobody", the most permissive-looking possible false negative.
 */
export function parseSddlFacts(sddl: string): SecurityDescriptorFacts | null {
  const sections = splitSddlSections(sddl);
  if (sections.owner === null || sections.owner === '' || sections.dacl === null) return null;

  const granted: string[] = [];
  for (const ace of sections.dacl.aces) {
    const fields = ace.split(';');
    if (fields.length < 6) continue;
    if (!GRANTING_ACE_TYPES.has(fields[0]!)) continue;
    const principal = normalizePrincipal(fields[5]!);
    if (principal !== '' && !granted.includes(principal)) granted.push(principal);
  }

  // The mandatory label lives in the SACL as an `ML` ACE. Its ABSENCE is a fact, not a
  // failure: most objects carry no explicit label and default to medium integrity.
  const labelAce = sections.sacl?.aces.find((ace) => ace.split(';')[0] === 'ML') ?? null;

  return {
    ownerSid: normalizePrincipal(sections.owner),
    grantedPrincipals: granted,
    mandatoryLabel: labelAce,
  };
}

/** True when no ACE in the DACL was inherited — the *"inheritance-blocked"* half of §4.2
 *  item 1. Asserted as **no inherited ACE** rather than as "auto-inherit disabled": pass-3
 *  probe Q2 measured that `AI` survives a protected set, so a check written the other way
 *  fails on correct output. */
export function daclIsInheritanceBlocked(sddl: string): boolean {
  const dacl = splitSddlSections(sddl).dacl;
  if (dacl === null) return false;
  if (!dacl.flags.includes('P')) return false;
  return dacl.aces.every((ace) => {
    const flags = ace.split(';')[1] ?? '';
    return !flags.includes('ID');
  });
}

/**
 * The DACL ACE flags Windows recorded for `sid`, or `null` when no *granting* ACE names it.
 *
 * `SecurityDescriptorFacts` deliberately reduces a descriptor to owner / granted principals /
 * label and **discards ACE flags**. That is the right reduction for §9.1 item 9's parity
 * comparison and the wrong one for §4.2 item 1's inheritance predicate, because `OI` and `CI`
 * live nowhere but the flags field. A readback through the fact record cannot tell
 * `(A;OICI;FA;;;<user>)` from `(A;;FA;;;<user>)` — and the second silently stops `R/token`
 * being user-only by inheritance, which is the one property keeping `T` out of other
 * principals' reach. So this reads the flags from the SDDL rather than from the facts.
 */
export function grantingAceFlagsFor(sddl: string, sid: string): string | null {
  const dacl = splitSddlSections(sddl).dacl;
  if (dacl === null) return null;
  for (const ace of dacl.aces) {
    const fields = ace.split(';');
    if (fields.length < 6) continue;
    if (!GRANTING_ACE_TYPES.has(fields[0]!)) continue;
    if (normalizePrincipal(fields[5]!) === sid) return fields[1] ?? '';
  }
  return null;
}

/**
 * True when the DACL is **wholly inherited** — not protected, and every ACE carrying `ID`.
 *
 * This is the *child* half of §4.2 item 1 and the **dual** of {@link daclIsInheritanceBlocked},
 * not a repeat of it. Measured directly (pass-16 probe; pass-3 Q2f before it): a file created
 * inside `D:P(A;OICI;FA;;;<user>)` reads back `D:AI(A;ID;FA;;;<user>)`, and a subdirectory
 * reads `D:AI(A;OICIID;FA;;;<user>)`. **On a child, `ID` is the evidence that inheritance
 * happened** — asserting its absence there, as the parent predicate does, would fail on
 * correct output and force a "fix" that broke a working system.
 *
 * What it rejects is an ACE `R` did not put there: a child carrying a non-`ID` ACE was
 * written to directly, and a *protected* child has stopped tracking `R` altogether, so
 * re-verifying `R` on every start would no longer say anything about that child.
 */
export function daclIsWhollyInherited(sddl: string): boolean {
  const dacl = splitSddlSections(sddl).dacl;
  if (dacl === null) return false;
  if (dacl.flags.includes('P')) return false;
  if (dacl.aces.length === 0) return false;
  return dacl.aces.every((ace) => (ace.split(';')[1] ?? '').includes('ID'));
}

/**
 * The mandatory label the OS gives an object in the same-user profile shape.
 *
 * Measured rather than assumed (pass-3 Q4, re-measured pass-16): an ordinary file or
 * directory carries **no `S:` section at all**, so the reader returns `null` — and the reader
 * is known to be able to see a label when one exists, since setting `S:(ML;;NW;;;LW)` makes
 * it read back. `null` here is therefore a *reading of the referent shape*, not a failure to
 * read, and requiring it is the label half of §4.2's parity obligation.
 *
 * Refusing on any other value is deliberate and has a cost worth naming: a host whose
 * `%LOCALAPPDATA%` carried an inheritable `ML` ACE would refuse to start the broker rather
 * than serve under a descriptor whose parity with same-user files it cannot establish. That
 * is the enforce-or-refuse response, and the refusal names its cause. Ordering integrity
 * levels instead (treating a *higher* label as narrower and acceptable) would need SID
 * parsing and an ordering rule that nothing here has measured, so it is not done.
 */
const PROFILE_SHAPE_MANDATORY_LABEL: string | null = null;

/** The one DACL SAMS gives a runtime directory: protected, the current user only, `OICI`. */
const runtimeDirectoryDacl = (userSid: string): string => `D:P(A;OICI;FA;;;${userSid})`;

export type RuntimeDirectoryCreation =
  | { readonly ok: true; readonly origin: 'created' | 'existing' }
  | { readonly ok: false; readonly reason: string };

/**
 * SAMS-01: create `path` as a private runtime directory, or report that something is already
 * there. **It never changes the descriptor of anything that exists.**
 *
 * Missing ancestors are created as ordinary folders, with the access their parents give them;
 * only `path` itself is made private, and only by the call that creates it. That creation is
 * `CreateDirectoryW` with the descriptor, one kernel operation, so the folder never exists with
 * inherited access: a concurrent SAMS process that finds it, or a start after a crash, sees
 * either nothing or the finished private folder. `origin: 'created'` therefore means this call
 * made it; `'existing'` means something was already at the path (a folder, a file or a link),
 * and the caller decides whether to use it.
 */
export function createRuntimeDirectoryIfAbsent(path: string, userSid: string): RuntimeDirectoryCreation {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    return { ok: false, reason: `mkdir failed: ${(error as Error).message}` };
  }
  const made = w32.createDirectoryWithDacl(path, runtimeDirectoryDacl(userSid));
  if (made.created) return { ok: true, origin: 'created' };
  if (made.error === w32.ERROR_ALREADY_EXISTS) return { ok: true, origin: 'existing' };
  return { ok: false, reason: `mkdir failed: CreateDirectoryW error ${made.error}` };
}

/**
 * The refusal for a folder SAMS found rather than created, naming the cause and the remedies.
 * Round 2 (review wording): an inherited default `...\ACF\sams\broker` from pre-release code is
 * refused too, so the text says how to reuse a path safely. It offers no permission change: an
 * ACL edit can leave explicit grants elsewhere in the tree (measured in review), and a broker
 * supervisor can outlive OpenCode, so the folder is moved aside only once every process using it
 * has stopped.
 */
function existingFolderRefusal(path: string, cause: string): string {
  return `the existing folder ${path} does not have the access SAMS requires (${cause}). `
    + 'SAMS sets permissions only on a folder it creates, so it has left this one unchanged. '
    + 'Choose a new, unused NTFS folder and set SAMS_BROKER_RUNTIME_DIR to it before restarting OpenCode. '
    + 'Do not change the refused folder\'s permissions. To reuse the old path, move the old folder aside only if it is a real, '
    + 'dedicated folder containing only SAMS broker runtime files (not model or project files) and every service and broker '
    + 'process using it has stopped. SAMS recreates runtime files as needed; it does not restore their history.';
}

/** `FILE_ALL_ACCESS`, the mask SDDL writes as `FA`. */
const FILE_ALL_ACCESS_HEX = 0x1f01ff;
const SDDL_DACL_FLAGS = ['NO_ACCESS_CONTROL', 'AR', 'AI', 'P'] as const;

/** Split a flags field into its tokens, or `null` if anything in it is not one of `known`. */
function sddlTokens(field: string, known: readonly string[]): string[] | null {
  const tokens: string[] = [];
  for (let rest = field; rest.length > 0;) {
    const token = known.find(k => rest.startsWith(k));
    if (token === undefined) return null;
    tokens.push(token);
    rest = rest.slice(token.length);
  }
  return tokens;
}

/**
 * SAMS-01 round 2: why a folder's DACL is not exactly the one SAMS gives a runtime folder, or
 * `null` when it is. Exactly one ACE: allow, the current user, full control, the flags `OI` and
 * `CI` and no other; the DACL protected, its flags only `P`, `AI` or `AR`. That accepts both the
 * `D:P(A;OICI;FA;;;<user>)` SAMS's creation writes and the `D:PAI(...)` the pre-SAMS-01 code
 * applied, which DTD's production folders carry. It refuses what the separate predicates let
 * through: a read-only or inherit-only grant (a child write fails), a no-propagate grant (a
 * grandchild inherits other principals) and any second ACE.
 */
export function runtimeDaclProblem(sddl: string, userSid: string): string | null {
  const dacl = splitSddlSections(sddl).dacl;
  if (dacl === null) return 'it has no DACL';
  const daclFlags = sddlTokens(dacl.flags, SDDL_DACL_FLAGS);
  if (daclFlags === null || !daclFlags.includes('P') || daclFlags.includes('NO_ACCESS_CONTROL')) {
    return `DACL flags '${dacl.flags}' are not protected`;
  }
  if (dacl.aces.length !== 1) return `it has ${dacl.aces.length} entries, not one`;
  const [type, flags, rights, objectType, inheritedType, principal, ...extra] = dacl.aces[0]!.split(';');
  if (type !== 'A' || objectType !== '' || inheritedType !== '' || extra.length > 0) return `its entry (${dacl.aces[0]}) is not a plain allow`;
  if (normalizePrincipal(principal ?? '') !== userSid) return `its entry grants ${principal}, not the current user`;
  const aceFlags = sddlTokens(flags ?? '', ['OI', 'CI', 'NP', 'IO', 'ID', 'SA', 'FA', 'TP', 'CR']);
  if (aceFlags === null || aceFlags.length !== 2 || !aceFlags.includes('OI') || !aceFlags.includes('CI')) {
    return `its entry's inheritance flags are '${flags}', not exactly OICI`;
  }
  const mask = rights === 'FA' ? FILE_ALL_ACCESS_HEX : /^0x[0-9a-f]+$/i.test(rights ?? '') ? Number.parseInt(rights!, 16) : -1;
  if (mask !== FILE_ALL_ACCESS_HEX) return `its entry grants '${rights}', not full control`;
  return null;
}

export interface RuntimeFolderVerdict {
  readonly ok: boolean;
  readonly reason?: string;
  readonly facts?: SecurityDescriptorFacts;
  /** Set only by {@link inspectRuntimeDirectory}: nothing is at the path. */
  readonly absent?: boolean;
}

/**
 * Judge a runtime folder: read only, never written. `found` marks a folder this call did not
 * create, whose own attributes are checked and whose refusal names the remedy.
 */
function judgeRuntimeFolder(path: string, userSid: string, childRecords: readonly string[], found: boolean): RuntimeFolderVerdict {
  const refuse = (cause: string, facts?: SecurityDescriptorFacts): RuntimeFolderVerdict =>
    ({ ok: false, reason: found ? existingFolderRefusal(path, cause) : cause, ...(facts ? { facts } : {}) });

  if (found) {
    // The path's OWN attributes: `GetNamedSecurityInfoW` below follows a junction or symbolic
    // link and would read, and judge, its target.
    const attributes = w32.readPathAttributes(path);
    if (!attributes.ok) return refuse(`its attributes are unreadable: error ${attributes.error}`);
    if ((attributes.attributes & w32.FILE_ATTRIBUTE_DIRECTORY) === 0) return refuse('it is not a folder');
    if ((attributes.attributes & w32.FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return refuse('it is a link or junction to another folder');
  }

  const read = w32.readPathSecurity(path);
  if (read.rc !== 0 || read.sddl === null) return refuse(`readback rc ${read.rc}`);

  const facts = parseSddlFacts(read.sddl);
  if (facts === null) return refuse('readback descriptor unparseable');

  // Enforce-or-refuse, each predicate separately so the refusal names its cause.
  if (facts.ownerSid !== userSid) {
    // The two independent derivations disagree — see `w32.currentUserSid`. Refuse rather than
    // grant a principal we inferred but the OS does not agree is us.
    return refuse(`owner ${facts.ownerSid} is not the current user ${userSid}`, facts);
  }
  if (!(facts.grantedPrincipals.length === 1 && facts.grantedPrincipals[0] === userSid)) {
    return refuse(`granted set is not current-user-only: ${facts.grantedPrincipals.join(',')}`, facts);
  }
  if (!daclIsInheritanceBlocked(read.sddl)) {
    return refuse('DACL is not protected, or an inherited ACE survives', facts);
  }
  if (facts.mandatoryLabel !== PROFILE_SHAPE_MANDATORY_LABEL) {
    return refuse(`mandatory label ${facts.mandatoryLabel} is not the same-user profile shape`, facts);
  }

  // **`OI`/`CI` retained.** The four predicates above all pass on `(A;;FA;;;<user>)` — an ACE
  // that grants the right principal and inherits to nothing. `R` would be conformant and
  // `R/token` would take the token's default DACL, which grants SYSTEM too, so item 9's
  // current-user-only predicate would fail for a reason no care at the write site could fix.
  // The flags are the only place that distinction lives, and the fact record does not carry
  // them.
  const aceFlags = grantingAceFlagsFor(read.sddl, userSid);
  if (aceFlags === null || !(aceFlags.includes('OI') && aceFlags.includes('CI'))) {
    return refuse(`user ACE did not retain OI/CI inheritance: flags '${aceFlags ?? '(no granting ACE)'}'`, facts);
  }
  // SAMS-01 round 2: and nothing but SAMS's own entry, at full strength (see the function).
  const shape = runtimeDaclProblem(read.sddl, userSid);
  if (shape !== null) return refuse(`its access list is not the one SAMS sets: ${shape}`, facts);

  // **The children `R` already has.** The check above establishes that *future* children
  // inherit correctly — it is read back from the descriptor the OS reports, and with one
  // protected `OICI` ACE the inheritance is settled by construction. What it cannot say is
  // anything about a record created **before** the shaping, or one an explicit `Set` call
  // re-ACLed afterwards. Those hold `T` and the endpoint name, so they are read.
  //
  // Absence is not a discrepancy here: §4.11.5's issuance order has the lock holder write both
  // records before the supervisor is spawned, and `Supervisor.start` refuses on an absent
  // `R/token` immediately after this returns. Unreadable-but-present IS a discrepancy — a child
  // we cannot establish anything about is not a passing child.
  for (const child of childRecords) {
    const childPath = join(path, child);
    if (!existsSync(childPath)) continue;
    const childRead = w32.readPathSecurity(childPath);
    if (childRead.rc !== 0 || childRead.sddl === null) {
      return { ok: false, reason: `child ${child} descriptor unreadable: rc ${childRead.rc}`, facts };
    }
    const childFacts = parseSddlFacts(childRead.sddl);
    if (childFacts === null) return { ok: false, reason: `child ${child} descriptor unparseable`, facts };
    if (childFacts.ownerSid !== userSid) {
      return { ok: false, reason: `child ${child} owner ${childFacts.ownerSid} is not the current user`, facts };
    }
    if (!(childFacts.grantedPrincipals.length === 1 && childFacts.grantedPrincipals[0] === userSid)) {
      return { ok: false, reason: `child ${child} is not current-user-only: ${childFacts.grantedPrincipals.join(',')}`, facts };
    }
    if (childFacts.mandatoryLabel !== PROFILE_SHAPE_MANDATORY_LABEL) {
      return { ok: false, reason: `child ${child} mandatory label ${childFacts.mandatoryLabel} is not the profile shape`, facts };
    }
    if (!daclIsWhollyInherited(childRead.sddl)) {
      return { ok: false, reason: `child ${child} carries a non-inherited or protected ACE`, facts };
    }
  }
  return { ok: true, facts };
}

/** A path that names a different folder to the Win32 calls than to Bun's file APIs is never used. */
function ambiguityRefusal(path: string): RuntimeFolderVerdict | null {
  const ambiguity = windowsPathAmbiguity(path);
  return ambiguity === null ? null : { ok: false, reason: `the runtime folder ${path} cannot be used: ${ambiguity}` };
}

/**
 * §4.2 item 1 with SAMS-01: create a missing runtime folder private, or judge the one found;
 * never change an existing folder's descriptor.
 */
export function establishRuntimeDirectory(path: string, childRecords: readonly string[], userSid: string): RuntimeFolderVerdict {
  const ambiguous = ambiguityRefusal(path);
  if (ambiguous !== null) return ambiguous;
  const made = createRuntimeDirectoryIfAbsent(path, userSid);
  if (!made.ok) return { ok: false, reason: made.reason };
  return judgeRuntimeFolder(path, userSid, childRecords, made.origin === 'existing');
}

/**
 * SAMS-01 round 2: judge a runtime folder without creating anything, before a client reads a
 * record in it. Nothing at the path is reported as `absent` (there is nothing to read), not
 * refused.
 */
export function inspectRuntimeDirectory(path: string, childRecords: readonly string[], userSid: string): RuntimeFolderVerdict {
  const ambiguous = ambiguityRefusal(path);
  if (ambiguous !== null) return ambiguous;
  const attributes = w32.readPathAttributes(path);
  if (!attributes.ok && (attributes.error === w32.ERROR_FILE_NOT_FOUND || attributes.error === w32.ERROR_PATH_NOT_FOUND)) {
    return { ok: true, absent: true };
  }
  return judgeRuntimeFolder(path, userSid, childRecords, true);
}

let processUserSid: string | null | undefined;
/** The current user's SID for the module-level entry points below, looked up once per process. */
function currentProcessUserSid(): string | null {
  if (processUserSid === undefined) {
    const looked = w32.currentUserSid();
    processUserSid = looked.ok ? looked.sid : null;
  }
  return processUserSid;
}

/**
 * SAMS-01 round 2: the broker runtime folders a client uses, in order (the configured base `R`,
 * then a Qwen realm's `R\spaces\<key>`), checked before anything in them is read. Nothing is
 * created; the first absent folder ends the check, since nothing under it can exist to be read.
 * The election creates them (`ElectionDependencies.qualifyRuntimeDirectory`).
 */
export function inspectRuntimeFolders(folders: readonly string[]): { readonly ok: boolean; readonly reason?: string } {
  const userSid = currentProcessUserSid();
  if (userSid === null) return { ok: false, reason: 'current user SID unavailable' };
  for (const folder of folders) {
    const verdict = inspectRuntimeDirectory(folder, [], userSid);
    if (!verdict.ok) return { ok: false, ...(verdict.reason ? { reason: verdict.reason } : {}) };
    if (verdict.absent) break;
  }
  return { ok: true };
}

/**
 * For SAMS code that writes into the base runtime folder before any broker has started there:
 * GPU detection's records and claims, often the first thing written. A missing folder is created
 * exactly as a broker creates it, so a broker that starts later finds its own private folder; an
 * existing one is used only if it qualifies, and is never changed. Throws with the reason when it
 * cannot be used, so that the caller writes nothing (round 2: a record could otherwise replace a
 * same-named file in a folder the broker refuses).
 */
export function prepareRuntimeDirectoryForRecords(path: string): void {
  const userSid = currentProcessUserSid();
  if (userSid === null) throw new Error('current user SID unavailable');
  const verdict = establishRuntimeDirectory(path, [], userSid);
  if (!verdict.ok) throw new Error(verdict.reason ?? 'runtime folder refused');
}

const readFacts = (target: { kind: 'path' | 'endpoint'; value: string }): SecurityDescriptorFacts | null => {
  const read = target.kind === 'path' ? w32.readPathSecurity(target.value) : w32.readEndpointSecurity(target.value);
  return read.rc === 0 && read.sddl !== null ? parseSddlFacts(read.sddl) : null;
};

/**
 * The Windows {@link ChannelAdapter}.
 *
 * Every mechanism here was measured before it was written — §16.5 for the endpoint route and
 * pass-3 probe Q1–Q3 for the SID derivation, the directory DACL, child inheritance, and
 * instance scope. Nothing below is inferred from documentation.
 */
export function createWindowsChannelAdapter(): ChannelAdapter {
  let cachedSid: string | null | undefined;

  const sid = (): string | null => {
    if (cachedSid === undefined) {
      const looked = w32.currentUserSid();
      cachedSid = looked.ok ? looked.sid : null;
    }
    return cachedSid;
  };

  return {
    currentUserSid: sid,

    /**
     * §4.2 item 1 — establish `R` as a protected current-user-only folder and **read it back
     * every start**, refusing service on any discrepancy.
     *
     * **SAMS-01: SAMS sets the DACL only on a folder it creates.** A missing `R` is created
     * with the DACL already on it ({@link createRuntimeDirectoryIfAbsent}). An `R` that already
     * exists is read and never written: it is used only if it is exactly what SAMS makes (a
     * real folder, not a link or junction, owned by the current user, granting only that user
     * through a protected `OICI` ACE with no inherited ACE, and the profile-shape label), and
     * otherwise refused, unchanged, with the remedy. Before SAMS-01 this applied the DACL to
     * whatever was at the path, so a `SAMS_BROKER_RUNTIME_DIR` naming an existing folder had
     * its access list replaced, SYSTEM, Administrators and backup services included, and the
     * change flowed into its children by inheritance. The cost is deliberate: an `R` SAMS made
     * that someone later widened is now refused rather than corrected, because what is there
     * cannot show who made it.
     *
     * The ACE is `OICI` (object- and container-inherit) so the records written inside — the
     * generation `token`, `endpoint`, and the two durable failure records — are user-only
     * **by inheritance** rather than by a second Set call per file. Pass-3 probe Q2f measured
     * that a file created in such a directory carries exactly `(A;ID;FA;;;<user>)`. Without
     * the inheritable ACE a new file would instead take the token's default DACL, which
     * grants SYSTEM as well — and `R/token` would then fail item 9's current-user-only
     * predicate for a reason no amount of care at the write site could fix.
     */
    async ensureRuntimeDirectory(path: string, childRecords: readonly string[]) {
      const userSid = sid();
      if (userSid === null) return { ok: false, reason: 'current user SID unavailable' };
      // What this call creates is verified as created; what it finds is judged as found, never
      // changed, and a refusal of a found folder names the remedy.
      return establishRuntimeDirectory(path, childRecords, userSid);
    },

    /**
     * §4.2 item 2 / §4.3 mechanism 1 — bind, restrict, read back, and refuse on failure.
     *
     * **Connections arriving before the restriction completes are refused — as hygiene, not
     * as the TOCTOU closure.** §4.11.5 publishes `R/endpoint` *before* the supervisor
     * starts, so a client can be mid-connect while this runs, and during that window the
     * pipe still carries the permissive default granting Everyone and Anonymous read. §4.3
     * **accepts** that window rather than claiming to close it — *"a handle obtained while
     * the Bun pipe still has its permissive descriptor keeps the access granted at open"* —
     * and puts the real closure at the handshake: *"A window-holder can reach the handshake
     * but cannot complete it without `T`."* Refusing here only avoids serving a peer we know
     * connected under the wrong descriptor; a legitimate one reconnects under §4.7's retry.
     *
     * **The yield below is what stops that gate being inert, and it was not obvious.** The
     * restriction and readback are synchronous FFI, so without it `phase` flips to
     * `'serving'` before the event loop ever dispatches the `connection` events queued
     * during that block — and the gate refuses nothing while appearing to guard. A first
     * version had exactly that defect and a failing arm exposed it: `refusedDuringRestriction`
     * came back `0` where the probe had measured three connections. A mechanism that cannot
     * fire is worse than an absent one, because it reads as protection.
     *
     * The adapter's own descriptor work opens the pipe by name and therefore **appears as a
     * connection** (§16.5 residual 2, confirmed by probe Q3: the server observed one
     * connection per `CreateFileW`), which is why `observedConnections` is surfaced.
     */
    async createRestrictedEndpoint(params) {
      const userSid = sid();
      if (userSid === null) return { ok: false, reason: 'current user SID unavailable' };

      let phase: 'restricting' | 'serving' = 'restricting';
      let refused = 0;
      const server: Server = createServer();
      server.on('connection', (socket: Socket) => {
        // A peer that goes away before a write lands is an EPIPE 'error' on this socket; unheard, Bun 1.4.x exits
        // the process (measured on 1.4.2 and 1.4.4, 2026-11-20; 1.3.14 did not). 'close' follows, and its owner
        // releases the connection, so the error itself needs no handling here.
        socket.on('error', ignorePeerGone);
        if (phase === 'restricting') {
          refused += 1;
          socket.destroy();
          return;
        }
        params.onConnection(socket as unknown as NodeJS.ReadWriteStream & { destroy(): void });
      });

      const closeServer = async (): Promise<void> => {
        await new Promise<void>((resolve) => { server.close(() => resolve()); });
      };

      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(params.endpoint, () => resolve());
        });
      } catch (error) {
        return { ok: false, reason: `listen failed: ${(error as Error).message}` };
      }

      const restricted = w32.restrictEndpointToPrincipal(params.endpoint, userSid);
      if (!restricted.ok) {
        await closeServer();
        return { ok: false, reason: `SetSecurityInfo rc ${restricted.rc} (error ${restricted.error})` };
      }

      // Fresh-handle readback — stronger than re-reading the handle we wrote through, which
      // could report our own intent rather than the object's state.
      //
      // **Divergence from CP §4.2, decided in favour of the code (Rev 40 records it).** The
      // CP says the readback handle opens *"while the restriction handle remains open."*
      // `restrictEndpointToPrincipal` closes the restriction handle before returning, so this
      // read happens after it. That is the stronger order, not a shortfall: a readback taken
      // while the writing handle is still open establishes that *one handle sees* the new
      // descriptor, whereas a fresh open after the writer closed establishes that the
      // descriptor **persisted on the object** — which is the property §4.2 is actually
      // about. The CP text is corrected to the code rather than the code to the text.
      const facts = readFacts({ kind: 'endpoint', value: params.endpoint });
      if (facts === null) {
        await closeServer();
        return { ok: false, reason: 'post-restriction descriptor unreadable' };
      }
      if (!(facts.grantedPrincipals.length === 1 && facts.grantedPrincipals[0] === userSid)) {
        await closeServer();
        return { ok: false, reason: `endpoint grants more than the current user: ${facts.grantedPrincipals.join(',')}` };
      }

      // **Parity, not just the grant set.** §9.1 item 9 compares the endpoint against a
      // same-user referent on *owner, granted-principal set, and mandatory label*; checking
      // only the third leaves two of the three unenforced in production, and this module
      // already exposes the comparator that does all three (`compareDescriptor`, below).
      //
      // The referent is the runtime directory, and the ordering is what makes that sound:
      // `Supervisor.start` calls `ensureRuntimeDirectory` — which refuses on any descriptor
      // discrepancy — *before* it reaches this bind, so by here `R` is a **validated**
      // referent rather than whatever happened to be on disk. An unreadable referent yields
      // an all-false comparison by construction (see `compareDescriptorFacts`), so it
      // refuses rather than passing vacuously; it is named separately so the reason says
      // which side could not be read.
      const referentFacts = readFacts({ kind: 'path', value: params.referentPath });
      if (referentFacts === null) {
        await closeServer();
        return { ok: false, reason: `referent ${params.referentPath} descriptor unreadable` };
      }
      const parity = compareDescriptorFacts(facts, referentFacts, WINDOWS_OVERRIDE_PRINCIPALS);
      if (!parity.ownerMatches) {
        await closeServer();
        return { ok: false, reason: `endpoint owner ${facts.ownerSid} differs from referent ${referentFacts.ownerSid}` };
      }
      if (!parity.mandatoryLabelMatches) {
        await closeServer();
        return { ok: false, reason: `endpoint mandatory label ${facts.mandatoryLabel} differs from referent ${referentFacts.mandatoryLabel}` };
      }

      // Shed our OWN descriptor opens before serving, deterministically rather than by
      // hoping one loop turn is enough.
      //
      // Everything above is synchronous FFI, so at this point the `connection` events for
      // the two opens we just made — the `WRITE_DAC` open that restricted, and the fresh
      // `READ_CONTROL` open that read back — are queued but undispatched. Flipping the phase
      // here without waiting is what made the gate inert. A bare `setImmediate` would fix the
      // common case and leave the rest to IOCP timing; waiting *for the observation* instead
      // makes it deterministic, and the bound keeps a missing completion from stalling a
      // start. Anything still unshed is an ordinary pre-handshake connection that §4.4's
      // 5,000 ms deadline closes.
      const deadline = Date.now() + SELF_OPEN_SHED_BOUND_MS;
      while (refused < SELF_OPENS_PER_START && Date.now() < deadline) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 1); });
      }

      phase = 'serving';
      let closed = false;
      return {
        ok: true,
        value: {
          endpoint: params.endpoint,
          facts,
          refusedDuringRestriction: refused,
          async close() {
            if (closed) return;
            closed = true;
            await closeServer();
          },
        } satisfies RestrictedEndpoint,
      };
    },

    async readDescriptorFacts(target) {
      return readFacts(target);
    },

    async compareDescriptor(subject, referentFile): Promise<DescriptorComparison> {
      const subjectFacts = readFacts(subject);
      const referentFacts = readFacts({ kind: 'path', value: referentFile });
      if (subjectFacts === null || referentFacts === null) {
        // A comparison that cannot read one side is not a passing comparison. Returning an
        // all-false record keeps the caller's assertion honest: there is no branch on which
        // an unreadable descriptor can be mistaken for a satisfied predicate.
        const empty: SecurityDescriptorFacts = { ownerSid: '', grantedPrincipals: [], mandatoryLabel: null };
        return {
          ownerMatches: false,
          mandatoryLabelMatches: false,
          normalizedSameOrNarrower: false,
          rawSetIsCurrentUserOnly: false,
          referent: referentFacts ?? empty,
          subject: subjectFacts ?? empty,
        };
      }
      return compareDescriptorFacts(subjectFacts, referentFacts, WINDOWS_OVERRIDE_PRINCIPALS);
    },
  };
}
