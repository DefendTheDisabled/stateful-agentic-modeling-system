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

import { dlopen, FFIType, ptr, read } from 'bun:ffi';
import { release } from 'node:os';

/** Pointer-or-handle. ALWAYS `u64`, never `ptr` (§4.3 HANDLE note). */
const P = FFIType.u64;

const kernel32 = dlopen('kernel32.dll', {
  CreateProcessW: { args: [P, P, P, P, FFIType.i32, FFIType.u32, P, P, P, P], returns: FFIType.i32 },
  InitializeProcThreadAttributeList: { args: [P, FFIType.u32, FFIType.u32, P], returns: FFIType.i32 },
  UpdateProcThreadAttribute: { args: [P, FFIType.u32, P, P, P, P, P], returns: FFIType.i32 },
  DeleteProcThreadAttributeList: { args: [P], returns: FFIType.void },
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
  CreateFileW: { args: [P, FFIType.u32, FFIType.u32, P, FFIType.u32, FFIType.u32, P], returns: P },
  CreateDirectoryW: { args: [P, P], returns: FFIType.i32 },
  GetFileAttributesW: { args: [P], returns: FFIType.u32 },
  LocalFree: { args: [P], returns: P },
  K32EmptyWorkingSet: { args: [P], returns: FFIType.i32 },
});

/**
 * The security surface (§4.2 items 1/2/5, §4.3 mechanism 1).
 *
 * **Nothing here queries a peer's identity.** §7.2a requires this module to *"remove or
 * never introduce `ImpersonateNamedPipeClient`, `GetTokenInformation`, `RevertToSelf`, and
 * named-pipe peer-PID calls"* — Rev 33 retired the mechanism that needed them, and admission
 * is decided by §4.4's possession proof. Every symbol below acts on **our own** objects: the
 * runtime directory we create, the endpoint we bind, and our own account name.
 *
 * `GetUserNameW` + `LookupAccountNameW` is how the current user's SID is obtained **without**
 * a token query. Measured (pass-3 probe Q1): `GetUserNameW` → the account name, `LookupAccountNameW`
 * → `S-1-5-21-…-1000` with `SidTypeUser`, and that value **agrees with the owner of a
 * freshly created directory** — two independent derivations, which is what stops §9.1 item
 * 9's *"owner is the current user's SID"* from being a comparison of a value with itself.
 * Where they disagree the adapter refuses rather than granting a principal it inferred.
 */
const advapi32 = dlopen('advapi32.dll', {
  GetNamedSecurityInfoW: { args: [P, FFIType.i32, FFIType.u32, P, P, P, P, P], returns: FFIType.u32 },
  SetNamedSecurityInfoW: { args: [P, FFIType.i32, FFIType.u32, P, P, P, P], returns: FFIType.u32 },
  GetSecurityInfo: { args: [P, FFIType.i32, FFIType.u32, P, P, P, P, P], returns: FFIType.u32 },
  SetSecurityInfo: { args: [P, FFIType.i32, FFIType.u32, P, P, P, P], returns: FFIType.u32 },
  ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: [P, FFIType.u32, FFIType.u32, P, P], returns: FFIType.i32 },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [P, FFIType.u32, P, P], returns: FFIType.i32 },
  GetSecurityDescriptorDacl: { args: [P, P, P, P], returns: FFIType.i32 },
  GetUserNameW: { args: [P, P], returns: FFIType.i32 },
  LookupAccountNameW: { args: [P, P, P, P, P, P, P], returns: FFIType.i32 },
  ConvertSidToStringSidW: { args: [P, P], returns: FFIType.i32 },
});

const S = kernel32.symbols;
const A = advapi32.symbols;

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
const EXTENDED_STARTUPINFO_PRESENT = 0x00080000 >>> 0;
const PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000dn;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000 >>> 0;
const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_ALL_ACCESS = 0x1f001f >>> 0;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000 >>> 0;
const SYNCHRONIZE = 0x00100000 >>> 0;
const PROCESS_TERMINATE = 0x0001 >>> 0;
/** Required by `AssignProcessToJobObject` on the PROCESS handle, alongside
 *  `PROCESS_TERMINATE`. Its absence is why {@link openProcess} cannot serve the gated
 *  worker start — see {@link openProcessForJobAssignment}. */
const PROCESS_SET_QUOTA = 0x0100 >>> 0;
const DUPLICATE_SAME_ACCESS = 0x00000002 >>> 0;

const STILL_ACTIVE = 259;

export const WAIT_OBJECT_0 = 0;
export const WAIT_ABANDONED = 128;
export const WAIT_TIMEOUT = 258;
export const ERROR_FILE_NOT_FOUND = 2;
export const ERROR_PATH_NOT_FOUND = 3;
export const ERROR_ALREADY_EXISTS = 183;
export const FILE_ATTRIBUTE_DIRECTORY = 0x10;
export const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF;
/** `SECURITY_ATTRIBUTES` on x64: `nLength` (4) + pad (4) + `lpSecurityDescriptor` (8) + `bInheritHandle` (4) + pad (4). */
const SECURITY_ATTRIBUTES_SIZE = 24;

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

/** Atomic JOB_LIST assignment requires Windows 10 / Server 2016 or later. */
export function supportsJobList(): boolean {
  return Number.parseInt(release(), 10) >= 10;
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
export function spawnSuspended(commandLine: string, environmentBlock: Buffer | null, workingDirectory: string | null, job?: Win32Handle): { ok: boolean; error: number; spawned?: SpawnedProcess } {
  // x64 STARTUPINFOEXW: STARTUPINFOW (104 bytes), then lpAttributeList.
  const si = Buffer.alloc(STARTUPINFOW_SIZE + (job === undefined ? 0 : 8));
  si.writeUInt32LE(si.length, 0);
  const pi = Buffer.alloc(PROCESS_INFORMATION_SIZE);
  const cl = wstr(commandLine);
  let flags = (CREATE_SUSPENDED | CREATE_NO_WINDOW) >>> 0;
  let attributes: Buffer | undefined;
  const jobs = Buffer.alloc(8);
  if (job !== undefined) {
    const size = Buffer.alloc(8);
    S.InitializeProcThreadAttributeList(NULL_HANDLE, 1, 0, bufPtr(size));
    const bytes = Number(size.readBigUInt64LE(0));
    if (bytes === 0) return { ok: false, error: lastError() };
    attributes = Buffer.alloc(bytes);
    if (S.InitializeProcThreadAttributeList(bufPtr(attributes), 1, 0, bufPtr(size)) === 0) {
      return { ok: false, error: lastError() };
    }
    jobs.writeBigUInt64LE(job);
    if (S.UpdateProcThreadAttribute(bufPtr(attributes), 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, bufPtr(jobs), 8n, NULL_HANDLE, NULL_HANDLE) === 0) {
      const error = lastError();
      S.DeleteProcThreadAttributeList(bufPtr(attributes));
      return { ok: false, error };
    }
    si.writeBigUInt64LE(bufPtr(attributes), STARTUPINFOW_SIZE);
    flags = (flags | EXTENDED_STARTUPINFO_PRESENT) >>> 0;
  }
  if (environmentBlock) flags = (flags | CREATE_UNICODE_ENVIRONMENT) >>> 0;
  const env = environmentBlock ? bufPtr(environmentBlock) : NULL_HANDLE;
  const cwd = workingDirectory ? bufPtr(wstr(workingDirectory)) : NULL_HANDLE;
  const ok = S.CreateProcessW(NULL_HANDLE, bufPtr(cl), NULL_HANDLE, NULL_HANDLE, 0, flags, env, cwd, bufPtr(si), bufPtr(pi)) !== 0;
  const error = ok ? 0 : lastError();
  if (attributes) S.DeleteProcThreadAttributeList(bufPtr(attributes));
  // Keep lpValue alive through CreateProcessW and DeleteProcThreadAttributeList.
  jobs.fill(0);
  if (!ok) return { ok: false, error };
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

/**
 * Open a process handle with the access `AssignProcessToJobObject` requires (§4.11.1a).
 *
 * **This exists because the gated worker start has no other way to obtain a handle, and
 * the existing opener cannot produce one with the right access.** `Bun.spawn` yields a
 * **PID, not a handle** — the custody path's `CreateProcessW` returned a handle directly,
 * which is why {@link openProcess} was never asked for this. `AssignProcessToJobObject`
 * requires `PROCESS_SET_QUOTA | PROCESS_TERMINATE` on the process handle;
 * {@link openProcess} requests neither `PROCESS_SET_QUOTA` in either mode nor
 * `PROCESS_TERMINATE` in its default one. Widening {@link openProcess} instead would grant
 * quota and terminate rights to its liveness and start-token callers, which need only to
 * read — so this is a separate entry point rather than a looser shared one.
 *
 * `PROCESS_TERMINATE` is included because §4.11.1a step 10 requires the fail-closed path to
 * *"terminate the child by its process handle"* when assignment or either readback fails.
 * `SYNCHRONIZE` and `PROCESS_QUERY_LIMITED_INFORMATION` let the same handle serve
 * {@link livenessByHandle} and {@link processStartTokenFromHandle}, so the sequence never
 * re-opens by PID and never reopens a second identity window.
 *
 * **This is the only new FFI surface the gated start adds, and it adds no new bound
 * symbol** — `OpenProcess` was already in the kernel32 table (§1.3a: Rev 37 adds zero FFI;
 * this is Rev 38's single measured exception, recorded as such).
 */
export function openProcessForJobAssignment(pid: number): { handle: Win32Handle; error: number } {
  const access = (
    PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE
  ) >>> 0;
  const h = S.OpenProcess(access, 0, pid >>> 0) as bigint;
  return { handle: h, error: h === NULL_HANDLE ? lastError() : 0 };
}

/**
 * Trim one owned process's working set (CP-stm-108 follow-up). Clean mapped pages move to the standby list, where they count
 * as available memory; private pages stay committed and fault back on use. Commit is unchanged. Needs only
 * PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION; the handle is closed before return.
 */
export function emptyProcessWorkingSet(pid: number, job?: Win32Handle): { ok: boolean; error: number } {
  const h = S.OpenProcess((PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION) >>> 0, 0, pid >>> 0) as bigint;
  if (h === NULL_HANDLE) return { ok: false, error: lastError() };
  try {
    // A pid read from the job's list could be reused before it is opened: trim only if THIS handle is in the job.
    if (job !== undefined) {
      const member = isProcessInJob(h, job);
      if (!member.ok || member.inJob !== true) return { ok: false, error: member.ok ? 0 : member.error };
    }
    const ok = S.K32EmptyWorkingSet(h) !== 0;
    return { ok, error: ok ? 0 : lastError() };
  } finally { S.CloseHandle(h); }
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
  const result = processStartTokenFromHandle(handle);
  closeHandle(handle);
  return result;
}

/**
 * The same creation-time witness, read from a handle the caller **already holds**.
 *
 * Introduced for the gated worker start, where re-opening by PID would be a second identity
 * window rather than a convenience: the whole point of the identity check there is that the
 * handle about to be assigned into our job names the child we spawned, and a token read
 * through a *different* handle says nothing about *this* one. Reading through the held
 * handle makes the witness and the assignment target the same object by construction.
 *
 * Adds no bound symbol — `GetProcessTimes` was already in the kernel32 table.
 *
 * The returned token is the raw `FILETIME` (100 ns intervals since 1601-01-01 UTC) rendered
 * as a decimal string. §4.11.2 treats it as **opaque and compared, never interpreted**; the
 * one place interpretation is legitimate is inside the Windows backend that owns the
 * representation, where {@link filetimeToEpochMs} converts it for the spawn-window check.
 */
export function processStartTokenFromHandle(
  process_: Win32Handle,
): { ok: boolean; token: string | null; error: number } {
  const creation = Buffer.alloc(8);
  const exit = Buffer.alloc(8);
  const kernel = Buffer.alloc(8);
  const user = Buffer.alloc(8);
  const ok = S.GetProcessTimes(process_, bufPtr(creation), bufPtr(exit), bufPtr(kernel), bufPtr(user)) !== 0;
  if (!ok) return { ok: false, token: null, error: lastError() };
  return { ok: true, token: creation.readBigUInt64LE(0).toString(), error: 0 };
}

/**
 * Convert a {@link processStartToken} value to epoch milliseconds.
 *
 * `FILETIME` counts 100 ns intervals from 1601-01-01 UTC; the Unix epoch is
 * 11,644,473,600 seconds later. Both are UTC, so the conversion is exact and involves no
 * timezone reasoning.
 *
 * Returns `null` for a token that is not a well-formed unsigned decimal, so a malformed
 * witness fails the caller's window check rather than silently converting to `NaN` — a
 * comparison against `NaN` is always false, which would make a window check that *cannot
 * reject* look exactly like one that passed.
 */
export function filetimeToEpochMs(token: string): number | null {
  if (!/^\d+$/u.test(token)) return null;
  return Number(BigInt(token) / 10_000n) - 11_644_473_600_000;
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

/* ------------------------------------------------------------------------- */
/* Security descriptors (§4.2 items 1/2/5, §4.3 mechanism 1)                  */
/* ------------------------------------------------------------------------- */

const SE_FILE_OBJECT = 1;
const SE_KERNEL_OBJECT = 6;

const OWNER_SECURITY_INFORMATION = 0x1 >>> 0;
const GROUP_SECURITY_INFORMATION = 0x2 >>> 0;
const DACL_SECURITY_INFORMATION = 0x4 >>> 0;
const LABEL_SECURITY_INFORMATION = 0x10 >>> 0;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000 >>> 0;

/**
 * What every read requests, and what every SDDL rendering emits.
 *
 * `LABEL_SECURITY_INFORMATION` is deliberately included even though most objects carry no
 * label: §9.1 item 9 compares the mandatory integrity label, and an object with **no** label
 * is a recordable fact rather than a missing reading. Note it is *not* `SACL_SECURITY_
 * INFORMATION` — the label lives in the SACL but is readable without `SeSecurityPrivilege`,
 * which the ordinary SACL bit is not.
 */
const READ_INFORMATION = (
  OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION
) >>> 0;

const SDDL_REVISION_1 = 1;
const READ_CONTROL = 0x00020000 >>> 0;
const WRITE_DAC = 0x00040000 >>> 0;
const OPEN_EXISTING = 3;
const INVALID_HANDLE_VALUE: Win32Handle = 0xFFFFFFFFFFFFFFFFn;

/**
 * Read a NUL-terminated UTF-16LE string out of native memory.
 *
 * The cast is at this one boundary deliberately. `bun:ffi`'s `Pointer` is a **branded**
 * type (`{ __pointer__: null }`), so a numeric address can never satisfy it structurally —
 * but every address here arrives as a `u64` return value or an out-parameter read, which is
 * a `bigint`. Casting once, where the address is narrowed from 64 to 53 significant bits,
 * keeps that lossy step visible instead of scattering it across call sites. The bound is
 * safe for user-mode addresses on x64 Windows, which stay below 2^47.
 */
function readWide(address: bigint): string {
  const base = Number(address) as unknown as Parameters<typeof read.u16>[0];
  let out = '';
  for (let i = 0; i < 8192; i += 1) {
    const unit = read.u16(base, i * 2);
    if (unit === 0) break;
    out += String.fromCharCode(unit);
  }
  return out;
}

/**
 * A NUL-terminated UTF-16LE string in a native buffer of `capacity` units, or `null` when the
 * buffer holds no terminator (see {@link readWide} for the cast).
 */
function readWideWithin(address: bigint, capacity: number): string | null {
  const base = Number(address) as unknown as Parameters<typeof read.u16>[0];
  const units: number[] = [];
  for (let i = 0; i < capacity; i += 1) {
    const unit = read.u16(base, i * 2);
    if (unit === 0) {
      let out = '';
      for (let j = 0; j < units.length; j += 4096) out += String.fromCharCode(...units.slice(j, j + 4096));
      return out;
    }
    units.push(unit);
  }
  return null;
}

/**
 * Render a `PSECURITY_DESCRIPTOR` as SDDL, then free the string Win32 allocated.
 *
 * SAMS-01 round 2: the whole string, bounded by the buffer size Win32 reports rather than a fixed
 * count. This used {@link readWide}, which stops at 8,192 units, so a long descriptor with a grant
 * near its end (measured: 8,814 characters ending in an inheritable Everyone grant) read back
 * without that grant and passed the current-user-only predicate. The reported size is the
 * buffer's, terminator and padding included (measured: 233 units for a 228-character string),
 * so the string ends at the first NUL inside it. No NUL inside it, or an empty string, is an
 * unreadable descriptor, never a shorter one.
 */
function sddlFrom(securityDescriptor: bigint): string | null {
  const out = Buffer.alloc(8);
  const len = Buffer.alloc(4);
  const ok = A.ConvertSecurityDescriptorToStringSecurityDescriptorW(
    securityDescriptor, SDDL_REVISION_1, READ_INFORMATION, bufPtr(out), bufPtr(len),
  ) !== 0;
  if (!ok) return null;
  const p = out.readBigUInt64LE(0);
  const text = readWideWithin(p, len.readUInt32LE(0));
  S.LocalFree(p);
  return text === null || text.length === 0 ? null : text;
}

export interface SddlRead {
  /** Win32 error code; `0` is success. Not a boolean — 87 versus 161 versus 2 is exactly
   *  what distinguished "wrong route" from "wrong name" at §16.5. */
  readonly rc: number;
  readonly sddl: string | null;
}

/** Read a filesystem object's descriptor by path. */
export function readPathSecurity(path: string): SddlRead {
  const psd = Buffer.alloc(8);
  const rc = Number(A.GetNamedSecurityInfoW(
    bufPtr(wstr(path)), SE_FILE_OBJECT, READ_INFORMATION, NULL_HANDLE, NULL_HANDLE, NULL_HANDLE, NULL_HANDLE, bufPtr(psd),
  ));
  if (rc !== 0) return { rc, sddl: null };
  const sd = psd.readBigUInt64LE(0);
  const sddl = sddlFrom(sd);
  S.LocalFree(sd);
  return { rc, sddl };
}

/**
 * Convert an SDDL fragment to a descriptor and hand back its DACL pointer.
 *
 * The caller MUST `LocalFree` the returned `securityDescriptor` — the ACL points into it, so
 * freeing before the `Set*` call would pass Win32 a dangling pointer.
 */
function daclFromSddl(sddl: string): { ok: boolean; securityDescriptor: bigint; dacl: bigint; error: number } {
  const psd = Buffer.alloc(8);
  const converted = A.ConvertStringSecurityDescriptorToSecurityDescriptorW(
    bufPtr(wstr(sddl)), SDDL_REVISION_1, bufPtr(psd), NULL_HANDLE,
  ) !== 0;
  if (!converted) return { ok: false, securityDescriptor: 0n, dacl: 0n, error: lastError() };
  const sd = psd.readBigUInt64LE(0);
  const pAcl = Buffer.alloc(8);
  const present = Buffer.alloc(4);
  const defaulted = Buffer.alloc(4);
  const got = A.GetSecurityDescriptorDacl(sd, bufPtr(present), bufPtr(pAcl), bufPtr(defaulted)) !== 0;
  if (!got) {
    const err = lastError();
    S.LocalFree(sd);
    return { ok: false, securityDescriptor: 0n, dacl: 0n, error: err };
  }
  return { ok: true, securityDescriptor: sd, dacl: pAcl.readBigUInt64LE(0), error: 0 };
}

/**
 * Replace a filesystem object's DACL with the one this SDDL describes, **protected** so it
 * inherits nothing from its parent (§4.2 item 1).
 *
 * Measured (pass-3 probe Q2): `D:P(A;OICI;FA;;;<user>)` returns rc 0 and reads back as
 * `D:PAI(A;OICI;FA;;;<user>)` — protected, with **no ACE carrying `ID`**. Note the `AI`
 * flag survives, so "inheritance-blocked" must be asserted as *no inherited ACE*, not as
 * *auto-inherit disabled*; a check written the second way fails on correct output.
 */
export function applyProtectedDaclToPath(path: string, daclSddl: string): { rc: number; error: number } {
  const built = daclFromSddl(daclSddl);
  if (!built.ok) return { rc: -1, error: built.error };
  const rc = Number(A.SetNamedSecurityInfoW(
    bufPtr(wstr(path)), SE_FILE_OBJECT, (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
    NULL_HANDLE, NULL_HANDLE, built.dacl, NULL_HANDLE,
  ));
  S.LocalFree(built.securityDescriptor);
  return { rc, error: rc === 0 ? 0 : rc };
}

/**
 * Create ONE directory whose DACL is `daclSddl` from the moment it exists (SAMS-01).
 *
 * `CreateDirectoryW` with a `SECURITY_ATTRIBUTES` is a single kernel operation: there is no
 * window in which the directory exists with its parent's inherited access, and success means
 * **this call** created it. `ERROR_ALREADY_EXISTS` (183) is returned for anything already at
 * the path — a directory, a file or a junction — so `created: false` with that error says only
 * that something is there; the caller inspects it. The parent must already exist (error 3
 * otherwise). Owner and group are not in the descriptor, so the OS assigns them exactly as for
 * an ordinary directory. Measured: `D:P(A;OICI;FA;;;<user>)` reads back as that DACL, protected,
 * with no inherited ACE, and children read back `(A;ID;…)` / `(A;OICIID;…)` for the user only.
 */
export function createDirectoryWithDacl(path: string, daclSddl: string): { created: boolean; error: number } {
  const psd = Buffer.alloc(8);
  if (A.ConvertStringSecurityDescriptorToSecurityDescriptorW(bufPtr(wstr(daclSddl)), SDDL_REVISION_1, bufPtr(psd), NULL_HANDLE) === 0) {
    return { created: false, error: lastError() };
  }
  const sd = psd.readBigUInt64LE(0);
  const attributes = Buffer.alloc(SECURITY_ATTRIBUTES_SIZE);
  attributes.writeUInt32LE(SECURITY_ATTRIBUTES_SIZE, 0);
  attributes.writeBigUInt64LE(sd, 8);
  attributes.writeInt32LE(0, 16);
  const ok = S.CreateDirectoryW(bufPtr(wstr(path)), bufPtr(attributes)) !== 0;
  const error = ok ? 0 : lastError();
  S.LocalFree(sd);
  return { created: ok, error };
}

/**
 * A path's own attributes, **not** following a reparse point: a junction or symbolic link
 * reports `FILE_ATTRIBUTE_REPARSE_POINT` here (measured: a junction reads `0x410`, a plain
 * directory `0x10`), while `GetNamedSecurityInfoW` reads its target's descriptor.
 */
export function readPathAttributes(path: string): { ok: boolean; attributes: number; error: number } {
  const attributes = Number(S.GetFileAttributesW(bufPtr(wstr(path))));
  if (attributes === INVALID_FILE_ATTRIBUTES) return { ok: false, attributes: 0, error: lastError() };
  return { ok: true, attributes, error: 0 };
}

/**
 * Open a named pipe **by name** for descriptor work.
 *
 * **This is a client connection, and the server will see it** (§16.5 residual 2, confirmed
 * by pass-3 probe Q3: the listening server observed one connection per `CreateFileW`). It is
 * a design consequence the handshake layer must absorb, not an artifact — every descriptor
 * read of a live endpoint costs one pre-handshake connection slot.
 */
function openPipeForSecurity(name: string, write: boolean): { handle: Win32Handle; error: number } {
  const access = write ? (READ_CONTROL | WRITE_DAC) >>> 0 : READ_CONTROL;
  const h = S.CreateFileW(bufPtr(wstr(name)), access, 0, NULL_HANDLE, OPEN_EXISTING, 0, NULL_HANDLE) as bigint;
  return { handle: h, error: h === INVALID_HANDLE_VALUE ? lastError() : 0 };
}

/**
 * Read an NPFS endpoint's descriptor — **by the route that works, not the one §4.3 states.**
 *
 * §16.5 measured `GetNamedSecurityInfoW` rejecting every pipe-name form (87 for `\\.\pipe\…`
 * and `\\?\pipe\…` under `SE_FILE_OBJECT`, 161 under `SE_KERNEL_OBJECT`) against a directory
 * positive control returning 0 and a non-existent-pipe confusable negative returning 2 — so
 * the 87s are a route failure, not generic failure. `Get`/`SetSecurityInfo` need a HANDLE,
 * and Bun exposes none for its listener (`listenerFd: -1`). The route that works opens the
 * name with `CreateFileW`.
 */
export function readEndpointSecurity(endpoint: string): SddlRead {
  const opened = openPipeForSecurity(endpoint, false);
  if (opened.handle === INVALID_HANDLE_VALUE) return { rc: opened.error, sddl: null };
  const psd = Buffer.alloc(8);
  const rc = Number(A.GetSecurityInfo(
    opened.handle, SE_KERNEL_OBJECT, READ_INFORMATION, NULL_HANDLE, NULL_HANDLE, NULL_HANDLE, NULL_HANDLE, bufPtr(psd),
  ));
  let sddl: string | null = null;
  if (rc === 0) {
    const sd = psd.readBigUInt64LE(0);
    sddl = sddlFrom(sd);
    S.LocalFree(sd);
  }
  closeHandle(opened.handle);
  return { rc, sddl };
}

/**
 * Restrict a live NPFS endpoint's DACL (§4.3 mechanism 1), then verify on a **fresh** handle.
 *
 * The fresh-handle read is stronger than re-reading the handle we just wrote through, which
 * could report our own in-memory intent. Measured at §16.5 and re-measured at pass-3 Q3,
 * including **after** a real client forced further pipe instances to exist: an opener still
 * faces `D:P(A;;FA;;;<user>)`, while an identically-driven unrestricted control pipe still
 * reads back the permissive default — so the read discriminates.
 */
export function restrictEndpointToPrincipal(endpoint: string, sid: string): { ok: boolean; rc: number; error: number } {
  const opened = openPipeForSecurity(endpoint, true);
  if (opened.handle === INVALID_HANDLE_VALUE) return { ok: false, rc: -1, error: opened.error };
  const built = daclFromSddl(`D:P(A;;FA;;;${sid})`);
  if (!built.ok) {
    closeHandle(opened.handle);
    return { ok: false, rc: -1, error: built.error };
  }
  const rc = Number(A.SetSecurityInfo(
    opened.handle, SE_KERNEL_OBJECT, (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
    NULL_HANDLE, NULL_HANDLE, built.dacl, NULL_HANDLE,
  ));
  S.LocalFree(built.securityDescriptor);
  closeHandle(opened.handle);
  return { ok: rc === 0, rc, error: rc };
}

/**
 * The current user's SID, obtained **without any token query** (§7.2a).
 *
 * `LookupAccountNameW` resolves a bare account name against the local machine first, so on a
 * domain-joined host it could in principle answer with a domain principal. That is not
 * papered over: every consumer compares this value against the **owner Win32 itself reports**
 * for an object we just created, and refuses when they disagree (§4.2 item 1's
 * enforce-or-refuse). A wrong SID therefore stops service rather than silently granting the
 * wrong principal.
 */
export function currentUserSid(): { ok: boolean; sid: string | null; error: number } {
  const nameBuf = Buffer.alloc(257 * 2);
  const cch = Buffer.alloc(4);
  cch.writeUInt32LE(257, 0);
  if (A.GetUserNameW(bufPtr(nameBuf), bufPtr(cch)) === 0) return { ok: false, sid: null, error: lastError() };
  const userName = readWide(BigInt(ptr(nameBuf)));

  const sid = Buffer.alloc(256);
  const cbSid = Buffer.alloc(4);
  cbSid.writeUInt32LE(256, 0);
  const domain = Buffer.alloc(257 * 2);
  const cchDomain = Buffer.alloc(4);
  cchDomain.writeUInt32LE(257, 0);
  const use = Buffer.alloc(4);
  if (A.LookupAccountNameW(NULL_HANDLE, bufPtr(wstr(userName)), bufPtr(sid), bufPtr(cbSid), bufPtr(domain), bufPtr(cchDomain), bufPtr(use)) === 0) {
    return { ok: false, sid: null, error: lastError() };
  }
  const out = Buffer.alloc(8);
  if (A.ConvertSidToStringSidW(bufPtr(sid), bufPtr(out)) === 0) return { ok: false, sid: null, error: lastError() };
  const p = out.readBigUInt64LE(0);
  const text = readWide(p);
  S.LocalFree(p);
  return { ok: true, sid: text, error: 0 };
}
