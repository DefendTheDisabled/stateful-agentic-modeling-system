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

import type {
  CustodyBackend,
  CustodyFailureReason,
  CustodyLaunchRequest,
  CustodyResult,
  ElectionLease,
  MonitoredTree,
  ProcessIdentity,
  SerializedProcessIdentity,
  SupervisorCustody,
  TreeAddress,
  WorkerGenerationCustody,
} from './custody-backend.js';
import * as w32 from './ffi-win32.js';
import { buildCommandLine, encodeEnvironmentBlock } from './launch.js';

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
  jobName: string;
  runtimeDirectory: string;
}

interface ProcessIdentityState {
  resourceKind: 'process-identity';
  processId: number;
  startToken: string;
}

interface WorkerCustodyState {
  innerJob: w32.Win32Handle;
  processHandle: w32.Win32Handle;
  threadHandle: w32.Win32Handle;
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

/** Job-object names may not contain a backslash, so the runtime directory is hashed
 *  rather than embedded. Deterministic, so any client derives the same name. */
async function jobNameFor(runtimeDirectory: string): Promise<string> {
  const normalized = runtimeDirectory.replace(/[\\/]+$/, '').toLowerCase();
  const digest = new Bun.CryptoHasher('sha256').update(normalized).digest('hex');
  return `sams-cp063-broker-${digest.slice(0, 32)}`;
}

/* ------------------------------------------------------------------------- */
/* Backend                                                                    */
/* ------------------------------------------------------------------------- */

export function createWindowsCustodyBackend(): CustodyBackend {
  const backend: CustodyBackend = {
    async probeSupport(): Promise<CustodyResult<void>> {
      if (process.platform !== 'win32') {
        return fail('platform_unsupported', `not windows: ${process.platform}`);
      }
      // Nested jobs arrived in Windows 8 / Server 2012. On an earlier host the hierarchy
      // cannot form, and §4.11.1a requires failing closed rather than degrading to the
      // single-job design this topology replaced.
      if (!w32.supportsNestedJobs()) {
        return fail('platform_unsupported', 'nested job objects require Windows 8 / Server 2012 or later');
      }
      return succeed(undefined as void);
    },

    async deriveTreeAddress(runtimeDirectory: string): Promise<CustodyResult<TreeAddress>> {
      const jobName = await jobNameFor(runtimeDirectory);
      return succeed(opaque<TreeAddress>({ resourceKind: 'tree-address', jobName, runtimeDirectory } satisfies TreeAddressState));
    },

    /**
     * The §4.11.1a transaction. Rollback is normative: on any failure every acquired
     * resource is disposed and **no partially built arrangement is returned or resumed**.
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

      // 3. Spawn suspended. Bun.spawn cannot do this and silently ignores creation flags.
      const rendered = renderWin32Launch(request);
      const spawn = w32.spawnSuspended(rendered.commandLine, rendered.environmentBlock, request.workingDirectory);
      if (!spawn.ok || !spawn.spawned) {
        rollback();
        return fail('launch_failed', `CreateProcessW (${spawn.error})`);
      }
      spawned = spawn.spawned;

      // 4. Assign. FAIL CLOSED — never infer that assignment succeeded (§4.11.1a).
      const assigned = w32.assignProcessToJob(outer, spawned.process);
      if (!assigned.ok) {
        rollback();
        return fail('tree_assignment_failed', `AssignProcessToJobObject (${assigned.error})`);
      }

      // 5. Transfer ownership INTO the supervisor. Its value is never communicated.
      const dup = w32.duplicateHandleInto(spawned.process, outer);
      if (!dup.ok) {
        rollback();
        return fail('handle_transfer_failed', `DuplicateHandle (${dup.error})`);
      }

      // 6. The client closes its OWN handle. This is the step that makes the supervisor
      //    sole owner, and the step whose omission §9.1 item 11's second control catches.
      w32.closeHandle(outer);
      handedOff = true;
      outer = w32.NULL_HANDLE;

      // 7. Resume. Prior suspend count 1 is A0's canonical signature that CREATE_SUSPENDED
      //    actually took effect; 0xFFFFFFFF is the documented failure value.
      const priorSuspendCount = w32.resumeThread(spawned.thread);
      if (priorSuspendCount === 0xffffffff) {
        rollback();
        return fail('resume_failed', 'ResumeThread returned -1');
      }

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
          // copy was closed at step 6. The spawning client has no privileged role after
          // handoff (§4.11.4).
          w32.closeHandle(threadHandle);
          w32.closeHandle(supervisorHandle);
        },
      });
    },

    async beginWorkerGeneration(request: CustodyLaunchRequest): Promise<CustodyResult<WorkerGenerationCustody>> {
      let inner: w32.Win32Handle = w32.NULL_HANDLE;
      let spawned: w32.SpawnedProcess | undefined;

      const rollback = (): void => {
        if (spawned) {
          w32.terminateProcess(spawned.process, 1);
          w32.closeHandle(spawned.thread);
          w32.closeHandle(spawned.process);
        }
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

      // 8. Spawn suspended so no descendant can be created before the nesting exists.
      const rendered = renderWin32Launch(request);
      const spawn = w32.spawnSuspended(rendered.commandLine, rendered.environmentBlock, request.workingDirectory);
      if (!spawn.ok || !spawn.spawned) {
        rollback();
        return fail('launch_failed', `CreateProcessW (${spawn.error})`);
      }
      spawned = spawn.spawned;

      // 9. Assign, then assert BOTH halves of the nesting.
      const assigned = w32.assignProcessToJob(inner, spawned.process);
      if (!assigned.ok) {
        rollback();
        return fail('tree_assignment_failed', `AssignProcessToJobObject/inner (${assigned.error})`);
      }
      const workerIn = w32.isProcessInJob(spawned.process, inner);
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

      // 10. Resume.
      const prior = w32.resumeThread(spawned.thread);
      if (prior === 0xffffffff) {
        rollback();
        return fail('resume_failed', 'ResumeThread returned -1');
      }

      const token = w32.processStartToken(spawned.pid);
      if (!token.ok || token.token === null) {
        rollback();
        return fail('launch_failed', `GetProcessTimes (${token.error})`);
      }

      const st: WorkerCustodyState = {
        innerJob: inner,
        processHandle: spawned.process,
        threadHandle: spawned.thread,
        pid: spawned.pid,
        spent: false,
      };
      const workerPid = spawned.pid;
      spawned = undefined;
      inner = w32.NULL_HANDLE;

      const custody = {
        worker: opaque<ProcessIdentity>({ resourceKind: 'process-identity', processId: workerPid, startToken: token.token } satisfies ProcessIdentityState),
        ownership: VERIFIED_OWNERSHIP,
        async terminate(exitCode: number): Promise<CustodyResult<void>> {
          if (st.spent) return fail('termination_unverified', 'custody object already spent');
          const killed = w32.terminateJob(st.innerJob, exitCode);
          if (!killed.ok) return fail('termination_unverified', `TerminateJobObject (${killed.error})`);

          // Verify EVERY descendant dead, not just the direct child. The job's live
          // process-ID list is a statement about the whole subtree; the child's own handle
          // would only speak for the child (DD-10).
          let assigned: number | null = null;
          for (let i = 0; i < 50; i += 1) {
            const list = w32.readJobProcessIds(st.innerJob);
            assigned = list.assigned;
            if (list.ok && list.assigned === 0) break;
            await sleep(20);
          }
          if (assigned !== 0) {
            return fail('termination_unverified', `job still reports ${assigned ?? 'unknown'} live process(es)`);
          }
          st.spent = true;
          return succeed(undefined as void);
        },
        async dispose(): Promise<void> {
          w32.closeHandle(st.threadHandle);
          w32.closeHandle(st.processHandle);
          w32.closeHandle(st.innerJob);
          st.spent = true;
        },
      };
      Object.defineProperty(custody, '__state', { value: st, enumerable: false });
      return succeed<WorkerGenerationCustody>(custody as WorkerGenerationCustody);
    },

    async openTreeByAddress(address: TreeAddress): Promise<CustodyResult<MonitoredTree>> {
      const { jobName } = stateOf<TreeAddressState>(address);
      const opened = w32.openJobByName(jobName);
      if (opened.handle === w32.NULL_HANDLE) {
        return fail('tree_not_found', `OpenJobObjectW (${opened.error})`);
      }
      const job = opened.handle;
      return succeed<MonitoredTree>({
        async terminate(exitCode: number): Promise<CustodyResult<void>> {
          const killed = w32.terminateJob(job, exitCode);
          if (!killed.ok) return fail('termination_unverified', `TerminateJobObject (${killed.error})`);
          let assigned: number | null = null;
          for (let i = 0; i < 50; i += 1) {
            const list = w32.readJobProcessIds(job);
            assigned = list.assigned;
            if (list.ok && list.assigned === 0) break;
            await sleep(20);
          }
          if (assigned !== 0) return fail('termination_unverified', `tree still reports ${assigned ?? 'unknown'} live process(es)`);
          return succeed(undefined as void);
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
      } else if (asAddress.resourceKind === 'tree-address' && asAddress.jobName) {
        const opened = w32.openJobByName(asAddress.jobName);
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
     * Liveness, NOT openability.
     *
     * `OpenProcess` keeps succeeding on a terminated process while any handle to it
     * survives, and `GetProcessTimes` keeps answering — so identity-readability reports a
     * killed worker as alive. `WaitForSingleObject` + `GetExitCodeProcess`, cross-checked
     * against each other as A0 did on every reading, is what actually discriminates.
     */
    async isProcessAlive(identity: ProcessIdentity): Promise<CustodyResult<boolean>> {
      const { processId } = stateOf<ProcessIdentityState>(identity);
      const liveness = w32.livenessByPid(processId);
      if (!liveness.consistent) {
        return fail('termination_unverified', 'WaitForSingleObject and GetExitCodeProcess disagree');
      }
      return succeed(liveness.state === 'alive');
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
      const name = `Local\\${await jobNameFor(runtimeDirectory)}-election`;
      const created = w32.createMutex(name);
      if (created.handle === w32.NULL_HANDLE) {
        return fail('lease_contended', `CreateMutexW (${created.error})`);
      }
      const waited = w32.waitForSingleObject(created.handle, 0);
      if (waited !== w32.WAIT_OBJECT_0 && waited !== w32.WAIT_ABANDONED) {
        w32.closeHandle(created.handle);
        return fail('lease_contended');
      }
      const handle = created.handle;
      let released = false;
      return succeed<ElectionLease>({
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
