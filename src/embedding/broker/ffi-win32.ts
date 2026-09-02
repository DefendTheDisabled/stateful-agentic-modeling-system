/**
 * CP-063 Stage A — the SINGLE `bun:ffi` binding surface for Windows custody.
 *
 * Authored: Partner-Opus 2026-09-01 (CP-063 Rev 31, Stage-A ordering step 2).
 * Frozen by: CP-063 §4.2a, §4.3, §4.11.1, §4.11.1a, §4.11.2, §4.11.3.
 *
 * ## Status: the Stage-A DEVELOPMENT backend, not the publication target
 *
 * §1.3a decides the mechanism: the **Node-API addon is the publication-target custody
 * backend**, and `bun:ffi` is permitted only as the Stage-A/B development backend, behind
 * `custody-backend.ts`. Bun documents `bun:ffi` as *"experimental, with known bugs and
 * limitations. Do not rely on it in production"*, and 1.3.14 carries issue #31941 (a
 * segfault in the FFI trampoline under sustained polling). Shipping this at publication
 * requires an argued, user-approved exception (§13.1 item 2).
 *
 * FFI was chosen for Stage A because A0/A1 executed every call below end-to-end with a
 * calibration control, making this close to a transcription target, and because it needs
 * no build toolchain before the composite choreography can be proven.
 *
 * ## Why the representation lives HERE and nowhere else
 *
 * Two facts stay inside this module, by §7.2a's normative constraint:
 *   - **Every HANDLE is `u64`, never `ptr`.**
 *   - **Every composed flag constant is `>>> 0`.** JavaScript's bitwise OR is signed
 *     32-bit, so `0x80000000 | 0x40000000` evaluates to `-1073741824` and hands Win32 a
 *     wrong access mask. At A0 that produced `ERROR_ACCESS_DENIED` on every contender and
 *     read like "the API is unusable" — a false negative from a real trap (§4.11.3).
 *
 * `adapter-win32.ts` consumes `custody-backend.ts` and never imports this module's
 * representation into its own signatures; that separation is what makes the §1.3a backend
 * swap a substitution rather than a redesign.
 *
 * ## Struct offsets are normative, and one of them exists because a probe lied
 *
 * `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` is 144 bytes on x64 and `LimitFlags` sits at byte
 * offset **16**. An A0 probe wrote it at offset **48** — which is `BasicLimitInformation.
 * Affinity` — and `SetInformationJobObject` **returned success anyway**, reporting a custody
 * guarantee that had never been configured. It was caught by an independent reviewer, not
 * by the probe author. That is why {@link readLimitFlags} exists and why §4.11.2 mandates
 * asserting the readback: **a setter that cannot fail is not evidence.**
 */

import { dlopen, FFIType, ptr } from 'bun:ffi';
import { release } from 'node:os';

/** Pointer-or-handle. ALWAYS `u64`, never `ptr` (§4.3 HANDLE note). */
const P = FFIType.u64;

const kernel32 = dlopen('kernel32.dll', {
  CreateProcessW: { args: [P, P, P, P, FFIType.i32, FFIType.u32, P, P, P, P], returns: FFIType.i32 },
  ResumeThread: { args: [P], returns: FFIType.u32 },
  CreateJobObjectW: { args: [P, P], returns: P },
  OpenJobObjectW: { args: [FFIType.u32, FFIType.i32, P], returns: P },
  AssignProcessToJobObject: { args: [P, P], returns: FFIType.i32 },
  IsProcessInJob: { args: [P, P, P], returns: FFIType.i32 },
  TerminateJobObject: { args: [P, FFIType.u32], returns: FFIType.i32 },
  SetInformationJobObject: { args: [P, FFIType.i32, P, FFIType.u32], returns: FFIType.i32 },
  QueryInformationJobObject: { args: [P, FFIType.i32, P, FFIType.u32, P], returns: FFIType.i32 },
  DuplicateHandle: { args: [P, P, P, P, FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
  CloseHandle: { args: [P], returns: FFIType.i32 },
  OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: P },
  TerminateProcess: { args: [P, FFIType.u32], returns: FFIType.i32 },
  WaitForSingleObject: { args: [P, FFIType.u32], returns: FFIType.u32 },
  GetExitCodeProcess: { args: [P, P], returns: FFIType.i32 },
  GetCurrentProcess: { args: [], returns: P },
  GetProcessTimes: { args: [P, P, P, P, P], returns: FFIType.i32 },
  GetProcessHandleCount: { args: [P, P], returns: FFIType.i32 },
  CreateMutexW: { args: [P, FFIType.i32, P], returns: P },
  ReleaseMutex: { args: [P], returns: FFIType.i32 },
  GetLastError: { args: [], returns: FFIType.u32 },
});

const S = kernel32.symbols;

/* ------------------------------------------------------------------------- */
/* Primitives                                                                 */
/* ------------------------------------------------------------------------- */

/** An opaque Win32 HANDLE value. Confined to this module and its direct caller. */
export type Win32Handle = bigint;

export const NULL_HANDLE: Win32Handle = 0n;

export const lastError = (): number => Number(S.GetLastError());

const bufPtr = (b: Buffer): bigint => BigInt(ptr(b));

/** NUL-terminated UTF-16LE, the encoding every `*W` entry point expects. */
function wstr(s: string): Buffer {
  const buf = Buffer.alloc((s.length + 1) * 2);
  buf.write(s, 0, 'utf16le');
  return buf;
}

/* ------------------------------------------------------------------------- */
/* Constants — every composed value coerced with `>>> 0`                      */
/* ------------------------------------------------------------------------- */

const CREATE_SUSPENDED = 0x00000004 >>> 0;
const CREATE_NO_WINDOW = 0x08000000 >>> 0;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400 >>> 0;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000 >>> 0;
const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_ALL_ACCESS = 0x1f001f >>> 0;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000 >>> 0;
const SYNCHRONIZE = 0x00100000 >>> 0;
const PROCESS_TERMINATE = 0x0001 >>> 0;
const DUPLICATE_SAME_ACCESS = 0x00000002 >>> 0;

const STILL_ACTIVE = 259;

export const WAIT_OBJECT_0 = 0;
export const WAIT_ABANDONED = 128;
export const WAIT_TIMEOUT = 258;
export const ERROR_FILE_NOT_FOUND = 2;
export const ERROR_ALREADY_EXISTS = 183;

/** `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` is 144 bytes on x64. */
const EXT_LIMIT_SIZE = 144;
/**
 * `BasicLimitInformation.LimitFlags` byte offset. **Offset 48 is `Affinity`** — the A0
 * false-positive site. Changing this constant without re-running the readback control
 * reintroduces a custody guarantee that reports success while configuring nothing.
 */
const LIMIT_FLAGS_OFFSET = 16;

const STARTUPINFOW_SIZE = 104;
const PROCESS_INFORMATION_SIZE = 24;

/** The semantic value `QueryInformationJobObject` must return for armed custody. */
export const KILL_ON_JOB_CLOSE_FLAG = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

/* ------------------------------------------------------------------------- */
/* Platform floor                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Nested jobs were introduced in Windows 8 / Server 2012 (kernel 6.2). On an earlier host
 * the two-level hierarchy cannot form at all, and §4.11.1a requires failing closed with an
 * explicit platform limitation rather than degrading to partial custody.
 */
export function supportsNestedJobs(): boolean {
  const [major = 0, minor = 0] = release().split('.').map((n) => Number.parseInt(n, 10) || 0);
  return major > 6 || (major === 6 && minor >= 2);
}

/* ------------------------------------------------------------------------- */
/* Job objects                                                                */
/* ------------------------------------------------------------------------- */

export function createNamedJob(name: string): { handle: Win32Handle; error: number } {
  const h = S.CreateJobObjectW(NULL_HANDLE, bufPtr(wstr(name))) as bigint;
  return { handle: h, error: h === NULL_HANDLE ? lastError() : 0 };
}

/** Unnamed: only the creating process can reference it, which is what §4.11.1a wants
 *  for an inner job — the supervisor is its sole owner. */
export function createUnnamedJob(): { handle: Win32Handle; error: number } {
  const h = S.CreateJobObjectW(NULL_HANDLE, NULL_HANDLE) as bigint;
  return { handle: h, error: h === NULL_HANDLE ? lastError() : 0 };
}

export function openJobByName(name: string): { handle: Win32Handle; error: number } {
  const h = S.OpenJobObjectW(JOB_OBJECT_ALL_ACCESS, 0, bufPtr(wstr(name))) as bigint;
  return { handle: h, error: h === NULL_HANDLE ? lastError() : 0 };
}

export function setKillOnJobClose(job: Win32Handle): { ok: boolean; error: number } {
  const b = Buffer.alloc(EXT_LIMIT_SIZE);
  b.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, LIMIT_FLAGS_OFFSET);
  const ok = S.SetInformationJobObject(job, JobObjectExtendedLimitInformation, bufPtr(b), EXT_LIMIT_SIZE) !== 0;
  return { ok, error: ok ? 0 : lastError() };
}

/**
 * The MANDATORY readback (§4.11.2). Never infer custody from the setter's return value.
 * Returns the raw `LimitFlags` so the caller can assert the exact expected value rather
 * than a boolean the callee chose.
 */
export function readLimitFlags(job: Win32Handle): { ok: boolean; limitFlags: number | null; error: number } {
  const b = Buffer.alloc(EXT_LIMIT_SIZE);
  const ret = Buffer.alloc(8);
  const ok = S.QueryInformationJobObject(job, JobObjectExtendedLimitInformation, bufPtr(b), EXT_LIMIT_SIZE, bufPtr(ret)) !== 0;
  if (!ok) return { ok: false, limitFlags: null, error: lastError() };
  return { ok: true, limitFlags: b.readUInt32LE(LIMIT_FLAGS_OFFSET), error: 0 };
}

export function assignProcessToJob(job: Win32Handle, process_: Win32Handle): { ok: boolean; error: number } {
  const ok = S.AssignProcessToJobObject(job, process_) !== 0;
  return { ok, error: ok ? 0 : lastError() };
}

export function isProcessInJob(process_: Win32Handle, job: Win32Handle): { ok: boolean; inJob: boolean | null; error: number } {
  const out = Buffer.alloc(4);
  const ok = S.IsProcessInJob(process_, job, bufPtr(out)) !== 0;
  if (!ok) return { ok: false, inJob: null, error: lastError() };
  return { ok: true, inJob: out.readInt32LE(0) !== 0, error: 0 };
}

export function terminateJob(job: Win32Handle, exitCode: number): { ok: boolean; error: number } {
  const ok = S.TerminateJobObject(job, exitCode >>> 0) !== 0;
  return { ok, error: ok ? 0 : lastError() };
}

const JobObjectBasicProcessIdList = 3;

/**
 * Read the job's LIVE process-ID list (`JOBOBJECT_BASIC_PROCESS_ID_LIST`).
 *
 * This is what makes "verify every descendant dead" (§4.11.1a, DD-10) an observation
 * rather than an inference. Checking only the direct child's handle would establish that
 * *it* died and say nothing about a grandchild; `NumberOfAssignedProcesses === 0` is a
 * statement about the whole job.
 *
 * Layout on x64: `NumberOfAssignedProcesses` (u32 @0), `NumberOfProcessIdsInList`
 * (u32 @4), then the `ULONG_PTR` array 8-byte aligned at offset 8.
 *
 * A truncated buffer makes Win32 return FALSE with `ERROR_MORE_DATA` while still filling
 * the counts, so `assigned` stays meaningful even when the list does not fit — which is
 * the number this function's callers actually gate on.
 */
export function readJobProcessIds(job: Win32Handle, capacity = 512): { ok: boolean; assigned: number | null; pids: number[]; error: number } {
  const size = 8 + capacity * 8;
  const b = Buffer.alloc(size);
  const ret = Buffer.alloc(8);
  const ok = S.QueryInformationJobObject(job, JobObjectBasicProcessIdList, bufPtr(b), size, bufPtr(ret)) !== 0;
  const err = ok ? 0 : lastError();
  const assigned = b.readUInt32LE(0);
  const inList = b.readUInt32LE(4);
  const pids: number[] = [];
  for (let i = 0; i < inList && i < capacity; i += 1) pids.push(Number(b.readBigUInt64LE(8 + i * 8)));
  if (!ok && assigned === 0 && inList === 0) return { ok: false, assigned: null, pids: [], error: err };
  return { ok: true, assigned, pids, error: err };
}

/* ------------------------------------------------------------------------- */
/* Processes                                                                  */
/* ------------------------------------------------------------------------- */

export interface SpawnedProcess {
  process: Win32Handle;
  thread: Win32Handle;
  pid: number;
}

/**
 * `CreateProcessW` with `CREATE_SUSPENDED`.
 *
 * **`Bun.spawn` cannot do this and — worse — will not say so.** It exposes no
 * `creationFlags`, and A0 established that passing `creationFlags`, `windowsCreationFlags`
 * or `suspended: true` is **silently ignored**: no throw, and the child runs to completion.
 * A custody design built on it would appear to work and would not have worked (§4.11.1).
 *
 * `commandLine` must be a fully-formed Win32 command line — `launch.ts` owns building it.
 */
export function spawnSuspended(commandLine: string, environmentBlock: Buffer | null, workingDirectory: string | null): { ok: boolean; error: number; spawned?: SpawnedProcess } {
  const si = Buffer.alloc(STARTUPINFOW_SIZE);
  si.writeUInt32LE(STARTUPINFOW_SIZE, 0);
  const pi = Buffer.alloc(PROCESS_INFORMATION_SIZE);
  const cl = wstr(commandLine);
  let flags = (CREATE_SUSPENDED | CREATE_NO_WINDOW) >>> 0;
  if (environmentBlock) flags = (flags | CREATE_UNICODE_ENVIRONMENT) >>> 0;
  const env = environmentBlock ? bufPtr(environmentBlock) : NULL_HANDLE;
  const cwd = workingDirectory ? bufPtr(wstr(workingDirectory)) : NULL_HANDLE;
  const ok = S.CreateProcessW(NULL_HANDLE, bufPtr(cl), NULL_HANDLE, NULL_HANDLE, 0, flags, env, cwd, bufPtr(si), bufPtr(pi)) !== 0;
  if (!ok) return { ok: false, error: lastError() };
  return {
    ok: true,
    error: 0,
    spawned: { process: pi.readBigUInt64LE(0), thread: pi.readBigUInt64LE(8), pid: pi.readUInt32LE(16) },
  };
}

/** Returns the PRIOR suspend count. `1` is the canonical signature that `CREATE_SUSPENDED`
 *  actually took effect — A0 used exactly this as its positive control. */
export function resumeThread(thread: Win32Handle): number {
  return Number(S.ResumeThread(thread));
}

export function duplicateHandleInto(target: Win32Handle, source: Win32Handle): { ok: boolean; error: number; valueInTarget: Win32Handle } {
  const out = Buffer.alloc(8);
  const ok = S.DuplicateHandle(S.GetCurrentProcess() as bigint, source, target, bufPtr(out), 0, 0, DUPLICATE_SAME_ACCESS) !== 0;
  return { ok, error: ok ? 0 : lastError(), valueInTarget: out.readBigUInt64LE(0) };
}

export function closeHandle(h: Win32Handle): boolean {
  return S.CloseHandle(h) !== 0;
}

export function currentProcess(): Win32Handle {
  return S.GetCurrentProcess() as bigint;
}

/**
 * Open handle count for a process — the leak detector for the repeated-lifecycle custody
 * check (§1.3a).
 *
 * Custody makes roughly 5–20 FFI calls per child lifecycle, each acquiring and releasing
 * kernel handles. A leak would not surface as a crash; it would surface as unbounded
 * growth over many cycles, which is invisible to any check that only reads exit codes.
 * A0 used a handle-count instrument proven able to detect a deliberate 2,000-handle leak.
 */
export function processHandleCount(process_: Win32Handle): { ok: boolean; count: number | null; error: number } {
  const b = Buffer.alloc(4);
  const ok = S.GetProcessHandleCount(process_, bufPtr(b)) !== 0;
  if (!ok) return { ok: false, count: null, error: lastError() };
  return { ok: true, count: b.readUInt32LE(0), error: 0 };
}

export function openProcess(pid: number, forTerminate = false): { handle: Win32Handle; error: number } {
  const access = forTerminate
    ? (PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE) >>> 0
    : (PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE) >>> 0;
  const h = S.OpenProcess(access, 0, pid >>> 0) as bigint;
  return { handle: h, error: h === NULL_HANDLE ? lastError() : 0 };
}

export function terminateProcess(process_: Win32Handle, exitCode: number): boolean {
  return S.TerminateProcess(process_, exitCode >>> 0) !== 0;
}

export type LivenessState = 'alive' | 'exited' | 'pid-does-not-exist';

export interface Liveness {
  state: LivenessState;
  exitCode: number | null;
  /** Whether `WaitForSingleObject` and `GetExitCodeProcess` agree. A0 cross-checked both
   *  APIs on every reading; a disagreement means the reading is not trustworthy. */
  consistent: boolean;
}

/**
 * Liveness by PID. Note the limitation this carries by construction: once the PID is
 * reaped the handle cannot be opened at all, which reads as `pid-does-not-exist` — strong
 * evidence of death, but not an exit code. Use {@link livenessByHandle} when the exit code
 * matters, since a retained handle survives reaping.
 */
export function livenessByPid(pid: number): Liveness {
  const { handle } = openProcess(pid);
  if (handle === NULL_HANDLE) return { state: 'pid-does-not-exist', exitCode: null, consistent: true };
  const l = livenessByHandle(handle);
  closeHandle(handle);
  return l;
}

export function livenessByHandle(process_: Win32Handle): Liveness {
  const w = Number(S.WaitForSingleObject(process_, 0));
  const ec = Buffer.alloc(4);
  S.GetExitCodeProcess(process_, bufPtr(ec));
  const code = ec.readUInt32LE(0);
  const alive = w === WAIT_TIMEOUT && code === STILL_ACTIVE;
  return {
    state: alive ? 'alive' : 'exited',
    exitCode: alive ? null : code,
    consistent: (w === WAIT_TIMEOUT) === (code === STILL_ACTIVE),
  };
}

/**
 * Process creation time as an opaque comparison token (§4.11.2).
 *
 * Windows creation time is a 100 ns `FILETIME`, far finer than Linux's clock-tick
 * `starttime`, so a `(pid, creationTime)` pair is a sound identity here. A0 measured two
 * siblings ~800 ms apart returning readable and **distinct** creation times, with a
 * confusable negative (PID 999999) rejected with `lastError 87`.
 */
export function processStartToken(pid: number): { ok: boolean; token: string | null; error: number } {
  const { handle, error } = openProcess(pid);
  if (handle === NULL_HANDLE) return { ok: false, token: null, error };
  const creation = Buffer.alloc(8);
  const exit = Buffer.alloc(8);
  const kernel = Buffer.alloc(8);
  const user = Buffer.alloc(8);
  const ok = S.GetProcessTimes(handle, bufPtr(creation), bufPtr(exit), bufPtr(kernel), bufPtr(user)) !== 0;
  const err = ok ? 0 : lastError();
  closeHandle(handle);
  if (!ok) return { ok: false, token: null, error: err };
  return { ok: true, token: creation.readBigUInt64LE(0).toString(), error: 0 };
}

/* ------------------------------------------------------------------------- */
/* Election primitive                                                         */
/* ------------------------------------------------------------------------- */

/**
 * A named mutex — an OS primitive whose lifetime is bound to its HOLDER (§4.11.3).
 *
 * **Never a lock file.** A0 measured all three candidate primitives electing exactly one
 * winner, so exclusivity alone does not discriminate; only the crash arm does, where
 * `O_EXCL` **bricks permanently** while a named mutex and `LockFileEx` both survive.
 *
 * `WAIT_ABANDONED` is reported when a prior holder died without releasing — **but only if
 * some process kept a handle open**. A sole handle-holder gets `WAIT_OBJECT_0` instead and
 * cannot distinguish "I am first" from "the previous holder died mid-transaction", which
 * is why the adapter treats abandonment as `'undetermined'` rather than as a signal it
 * can rely on.
 */
export function createMutex(name: string): { handle: Win32Handle; alreadyExisted: boolean; error: number } {
  const h = S.CreateMutexW(NULL_HANDLE, 0, bufPtr(wstr(name))) as bigint;
  const err = h === NULL_HANDLE ? lastError() : lastError();
  return { handle: h, alreadyExisted: err === ERROR_ALREADY_EXISTS, error: h === NULL_HANDLE ? err : 0 };
}

export function waitForSingleObject(h: Win32Handle, timeoutMs: number): number {
  return Number(S.WaitForSingleObject(h, timeoutMs >>> 0));
}

export function releaseMutex(h: Win32Handle): boolean {
  return S.ReleaseMutex(h) !== 0;
}
