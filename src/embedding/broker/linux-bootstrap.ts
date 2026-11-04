/** CP-stm-093 B Linux-private bootstrap, not a public client protocol.
 * No model import or process creation. The sole model resolver remains in worker.ts
 * and may be reached only after acceptLinuxWorkerRelease returns true.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { linuxNative } from './ffi-linux.js';
import { LINUX_SERVER_RELEASE_SCHEMA, parseServerGo, type LinuxServerGoFrame } from './protocol.js';
export { LINUX_SERVER_RELEASE_SCHEMA } from './protocol.js';
import {
  exactLinuxKeys, LINUX_GUARD_POLICY, LINUX_LLAMA_GUARD_POLICY, LINUX_SERVER_GUARD_POLICY, LinuxProcessReference,
  parseLinuxProcStat, readLinuxIdentity, readLinuxScope, sameLinuxIdentity, sameLinuxScope,
  validLinuxIdentity, validLinuxNamespace,
  type LinuxGuardStage, type LinuxPidNamespace, type LinuxProcessIdentity, type LinuxScope,
} from './linux-ownership.js';

export const LINUX_GUARD_SCHEMA = 'sams.broker.linux-guard/1' as const;
export const LINUX_RELEASE_SCHEMA = 'sams.broker.linux-worker-release/1' as const;
interface GuardContext extends LinuxScope, LinuxProcessIdentity {
  readonly schema: typeof LINUX_GUARD_SCHEMA;
  readonly parent: LinuxProcessIdentity;
}
export interface LinuxGuardAck extends GuardContext {
  readonly type: 'guarded';
  readonly guardPolicy: typeof LINUX_GUARD_POLICY | typeof LINUX_LLAMA_GUARD_POLICY | typeof LINUX_SERVER_GUARD_POLICY;
  readonly guards: {
    readonly parentDeathSignal: 9;
    readonly noNewPrivileges: true;
    readonly coreLimit: 1;
    readonly seccompFilters: number;
  };
}
export interface LinuxGuardRefusal extends GuardContext {
  readonly type: 'refused';
  readonly cause: 'linux_worker_sandbox_unavailable';
  readonly stage: LinuxGuardStage;
  readonly retryable: boolean;
}
export interface LinuxWorkerRelease {
  readonly schema: typeof LINUX_RELEASE_SCHEMA;
  readonly type: 'go';
  readonly workerGeneration: string;
  readonly bootId: string;
  readonly pidNamespace: LinuxPidNamespace;
  readonly worker: LinuxProcessIdentity;
  readonly supervisor: LinuxProcessIdentity;
}
export type LinuxWorkerPrelude =
  | { readonly ok: true; readonly ack: LinuxGuardAck; readonly parent: LinuxProcessReference }
  | { readonly ok: false; readonly refusal: LinuxGuardRefusal | null };

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
function json(text: string): Record<string, unknown> | null {
  if (Buffer.byteLength(text) > 2048) return null;
  try { const x: unknown = JSON.parse(text); return isObject(x) ? x : null; } catch { return null; }
}
function validContext(x: Record<string, unknown>): boolean {
  return x.schema === LINUX_GUARD_SCHEMA && validLinuxIdentity({ pid: x.pid, startTicks: x.startTicks })
    && validLinuxIdentity(x.parent) && Number.isSafeInteger(x.uid) && (x.uid as number) >= 0 && (x.uid as number) <= 0xffffffff
    && typeof x.bootId === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x.bootId)
    && validLinuxNamespace(x.pidNamespace);
}
export function parseLinuxGuard(text: string): LinuxGuardAck | LinuxGuardRefusal | null {
  const x = json(text);
  if (!x || !validContext(x)) return null;
  const context = ['schema', 'pid', 'startTicks', 'parent', 'bootId', 'uid', 'pidNamespace', 'type'];
  if (x.type === 'refused') {
    if (!exactLinuxKeys(x, [...context, 'cause', 'stage', 'retryable'])
      || x.cause !== 'linux_worker_sandbox_unavailable' || typeof x.retryable !== 'boolean'
      || !['parent_guard', 'filter_install', 'filter_readback'].includes(x.stage as string)) return null;
    return x as unknown as LinuxGuardRefusal;
  }
  if (x.type !== 'guarded' || !exactLinuxKeys(x, [...context, 'guardPolicy', 'guards'])
    || ![LINUX_GUARD_POLICY, LINUX_LLAMA_GUARD_POLICY, LINUX_SERVER_GUARD_POLICY].includes(x.guardPolicy as LinuxGuardAck['guardPolicy']) || !isObject(x.guards)
    || !exactLinuxKeys(x.guards, ['parentDeathSignal', 'noNewPrivileges', 'coreLimit', 'seccompFilters'])
    || x.guards.parentDeathSignal !== 9 || x.guards.noNewPrivileges !== true || x.guards.coreLimit !== 1
    || !Number.isSafeInteger(x.guards.seccompFilters)
    || (x.guards.seccompFilters as number) < (x.guardPolicy === LINUX_SERVER_GUARD_POLICY ? 2 : 1)) return null;
  return x as unknown as LinuxGuardAck;
}
export function parseLinuxWorkerRelease(text: string): LinuxWorkerRelease | null {
  const x = json(text);
  if (!x || !exactLinuxKeys(x, ['schema', 'type', 'workerGeneration', 'bootId', 'pidNamespace', 'worker', 'supervisor'])
    || x.schema !== LINUX_RELEASE_SCHEMA || x.type !== 'go' || typeof x.workerGeneration !== 'string'
    || !/^[0-9a-f]{32}$/.test(x.workerGeneration) || typeof x.bootId !== 'string'
    || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x.bootId)
    || !validLinuxNamespace(x.pidNamespace) || !validLinuxIdentity(x.worker) || !validLinuxIdentity(x.supervisor)) return null;
  return x as unknown as LinuxWorkerRelease;
}

/** Read-only host preflight as well as worker recheck: no global policy writes.
 * Linux @/@@ socket sinks are NOT suppressed by CORE=1 and therefore refuse.
 */
export type LinuxCorePolicyObservation = { readonly status: 'qualified' }
  | { readonly status: 'refused'; readonly retryable: boolean };
export function inspectLinuxCorePolicy(
  readPattern: () => string = () => readFileSync('/proc/sys/kernel/core_pattern', 'utf8'),
  hardAvailable: () => number = () => linuxNative.coreHardAvailable(),
): LinuxCorePolicyObservation {
  try {
    const pattern = readPattern();
    if (!pattern.length || Buffer.byteLength(pattern) > 4096 || pattern.includes('\0')
      || pattern.startsWith('@') || pattern.trim().length <= (pattern.startsWith('|') ? 1 : 0)) {
      return { status: 'refused', retryable: false };
    }
    const available = hardAvailable();
    if (available === 1) return { status: 'qualified' };
    return { status: 'refused', retryable: ![0, -1, -13, -22, -38].includes(available) };
  } catch { return { status: 'refused', retryable: true }; }
}
export function linuxCorePolicyQualified(): boolean {
  return inspectLinuxCorePolicy().status === 'qualified';
}
interface ThreadGuards { readonly noNewPrivileges: number; readonly seccomp: number; readonly filters: number }
function threadGuards(processId: number): Map<number, ThreadGuards> {
  const directory = `/proc/${processId}/task`;
  const result = new Map<number, ThreadGuards>();
  for (const entry of readdirSync(directory)) {
    if (!/^[1-9]\d*$/.test(entry)) throw new Error('linux_tid_unreadable');
    let text: string;
    try { text = readFileSync(`${directory}/${entry}/status`, 'utf8'); }
    catch (error) {
      // Threads can exit normally during the read. Any other error is unknown.
      if (isObject(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    const nnp = /^NoNewPrivs:\s+([01])\s*$/m.exec(text);
    const seccomp = /^Seccomp:\s+([012])\s*$/m.exec(text);
    const filters = /^Seccomp_filters:\s+(\d+)\s*$/m.exec(text);
    if (!nnp || !seccomp || !filters) throw new Error('linux_tid_unreadable');
    result.set(Number(entry), { noNewPrivileges: Number(nnp[1]), seccomp: Number(seccomp[1]), filters: Number(filters[1]) });
  }
  if (!result.has(processId)) throw new Error('linux_tid_unreadable');
  return result;
}
function coreOneAt(processId: number): boolean {
  return /^Max core file size\s+1\s+1\s+bytes\s*$/m.test(readFileSync(`/proc/${processId}/limits`, 'utf8'));
}
/** Actual irreversible worker-only prelude. NEVER invoke in the OpenCode host. */
export function prepareLinuxWorker(policy: typeof LINUX_GUARD_POLICY | typeof LINUX_LLAMA_GUARD_POLICY = LINUX_GUARD_POLICY): LinuxWorkerPrelude {
  return prepareLinuxGuard(policy);
}
/** The shim verifies inherited CORE/NNP; rewriting CORE here is forbidden by the
 * inherited freeze filter, even for another write of 1/1. */
export function prepareLinuxServer(expectedParent: LinuxProcessIdentity, install: () => number): LinuxWorkerPrelude {
  return prepareLinuxGuard(LINUX_SERVER_GUARD_POLICY, expectedParent, install);
}
function prepareLinuxGuard(policy: LinuxGuardAck['guardPolicy'], expected?: LinuxProcessIdentity, install?: () => number): LinuxWorkerPrelude {
  let context: Omit<GuardContext, 'schema'> | null = null;
  let parent: LinuxProcessReference | null = null;
  let stage: LinuxGuardStage = 'parent_guard';
  const refuse = (retryable: boolean): LinuxWorkerPrelude => {
    parent?.close();
    return { ok: false, refusal: context ? { ...context, schema: LINUX_GUARD_SCHEMA, type: 'refused',
      cause: 'linux_worker_sandbox_unavailable', stage, retryable } : null };
  };
  try {
    const scope = readLinuxScope();
    const self = readLinuxIdentity(process.pid, scope), expectedParent = readLinuxIdentity(linuxNative.parentPid(), scope);
    if (!self || !expectedParent || (expected && !sameLinuxIdentity(expected, expectedParent))) return refuse(true);
    context = { ...scope, ...self, parent: expectedParent };
    const captured = LinuxProcessReference.capture(scope, expectedParent);
    if (captured.status !== 'live') return refuse(true);
    parent = captured.reference;
    const armed = linuxNative.armParentDeath(expectedParent.pid);
    if (armed !== 0 || parent.liveness() !== 'alive') return refuse(armed !== -1 && armed !== -38);
    stage = 'filter_install';
    const corePolicy = inspectLinuxCorePolicy();
    if (corePolicy.status === 'refused') return refuse(corePolicy.retryable);
    const server = policy === LINUX_SERVER_GUARD_POLICY;
    const core = server ? (linuxNative.coreIsOne() === 1 ? 0 : -1) : linuxNative.establishCoreOne();
    if (core !== 0) return refuse(core !== -1 && core !== -22);
    const before = threadGuards(process.pid);
    const baseline = before.get(process.pid)!;
    if (server && [...before.values()].some(g => g.noNewPrivileges !== 1 || g.seccomp !== 2 || g.filters < 1)) return refuse(false);
    const nnp = server ? (linuxNative.noNewPrivileges() === 1 ? 0 : -1) : linuxNative.setNoNewPrivileges();
    if (nnp !== 0) return refuse(nnp !== -1 && nnp !== -38);
    const installed = server ? install!() : policy === LINUX_LLAMA_GUARD_POLICY
      ? linuxNative.installWorkerFreezeFilter() : linuxNative.installWorkerFilter();
    if (installed !== 0) return refuse(installed !== -1 && installed !== -13 && installed !== -22 && installed !== -38);
    stage = 'filter_readback';
    const after = threadGuards(process.pid), selfGuards = after.get(process.pid)!;
    if (linuxNative.parentDeathSignal() !== 9 || linuxNative.noNewPrivileges() !== 1 || linuxNative.coreIsOne() !== 1
      || !coreOneAt(process.pid) || selfGuards.filters !== baseline.filters + 1
      || [...after].some(([tid, guards]) => guards.noNewPrivileges !== 1 || guards.seccomp !== 2
        || guards.filters < (before.get(tid)?.filters ?? baseline.filters) + 1)
      || parent.liveness() !== 'alive' || linuxNative.parentPid() !== expectedParent.pid) return refuse(true);
    return { ok: true, parent, ack: { ...context, schema: LINUX_GUARD_SCHEMA, type: 'guarded', guardPolicy: policy,
      guards: { parentDeathSignal: 9, noNewPrivileges: true, coreLimit: 1, seccompFilters: selfGuards.filters } } };
  } catch { return refuse(true); }
}

/** Supervisor's independent live-kernel verification before publishing identity/GO. */
export function verifyLinuxWorkerGuard(ack: LinuxGuardAck, expected: {
  readonly scope: LinuxScope; readonly worker: LinuxProcessIdentity; readonly supervisor: LinuxProcessIdentity;
  readonly policy?: LinuxGuardAck['guardPolicy'];
  readonly minimumSeccompFilters?: number;
}): LinuxProcessReference | null {
  let reference: LinuxProcessReference | null = null;
  try {
    const parsed = parseLinuxGuard(JSON.stringify(ack));
    if (!parsed || parsed.type !== 'guarded' || ack.guardPolicy !== (expected.policy ?? LINUX_GUARD_POLICY) || !sameLinuxScope(ack, expected.scope)
      || !sameLinuxIdentity(ack, expected.worker) || !sameLinuxIdentity(ack.parent, expected.supervisor)
      || !sameLinuxScope(expected.scope, readLinuxScope())) return null;
    const child = LinuxProcessReference.capture(expected.scope, expected.worker);
    if (child.status !== 'live') return null;
    reference = child.reference;
    const stat = parseLinuxProcStat(readFileSync(`/proc/${expected.worker.pid}/stat`, 'utf8'));
    if (stat?.parentPid !== expected.supervisor.pid
      || !coreOneAt(expected.worker.pid) || !linuxCorePolicyQualified()) return null;
    const threads = threadGuards(expected.worker.pid);
    if ([...threads.values()].some(guards => guards.noNewPrivileges !== 1 || guards.seccomp !== 2
      || guards.filters < Math.max(ack.guards.seccompFilters, expected.minimumSeccompFilters ?? 1))) return null;
    const result = reference; reference = null; return result;
  } catch { return null; }
  finally { reference?.close(); }
}

/** Final worker-side gate immediately before the sole model import. A pre-filter
 * helper with copied stdin/GO has the wrong kernel PID/start and fails here.
 */
export function acceptLinuxWorkerRelease(release: LinuxWorkerRelease, prepared: Extract<LinuxWorkerPrelude, { ok: true }>): boolean {
  try {
    if (!parseLinuxWorkerRelease(JSON.stringify(release)) || prepared.parent.liveness() !== 'alive') return false;
    const scope = readLinuxScope(), self = readLinuxIdentity(process.pid, scope);
    const parent = readLinuxIdentity(linuxNative.parentPid(), scope);
    return sameLinuxScope(scope, prepared.ack) && release.bootId === scope.bootId
      && release.pidNamespace.device === scope.pidNamespace.device && release.pidNamespace.inode === scope.pidNamespace.inode
      && !!self && sameLinuxIdentity(self, release.worker) && sameLinuxIdentity(self, prepared.ack)
      && !!parent && sameLinuxIdentity(parent, release.supervisor) && sameLinuxIdentity(parent, prepared.ack.parent)
      && linuxNative.parentDeathSignal() === 9 && linuxNative.coreIsOne() === 1
      && linuxNative.noNewPrivileges() === 1 && linuxCorePolicyQualified();
  } catch { return false; }
}

export function verifyLinuxServerGuard(ack: LinuxGuardAck, expected: {
  readonly scope: LinuxScope; readonly server: LinuxProcessIdentity; readonly worker: LinuxProcessIdentity;
}): LinuxProcessReference | null {
  try {
    if (ack.guards?.seccompFilters < 2) return null;
    // Read the admitted parent's actual count, not the shim's self-report. An
    // inherited outer filter cannot stand in for the server's extra filter.
    const worker = readLinuxIdentity(expected.worker.pid, expected.scope);
    if (!worker || !sameLinuxIdentity(worker, expected.worker)) return null;
    const filters = Number(/^Seccomp_filters:\s+(\d+)\s*$/m.exec(readFileSync(`/proc/${worker.pid}/status`, 'utf8'))?.[1]);
    const last = readLinuxIdentity(worker.pid, expected.scope);
    if (!Number.isSafeInteger(filters) || filters < 1
      || !last || !sameLinuxIdentity(last, worker)) return null;
    return verifyLinuxWorkerGuard(ack, { scope: expected.scope, worker: expected.server,
      supervisor: expected.worker, policy: LINUX_SERVER_GUARD_POLICY, minimumSeccompFilters: filters + 1 });
  } catch { return null; }
}

export type LinuxServerRelease = LinuxServerGoFrame;
export function parseLinuxServerRelease(text: string): LinuxServerRelease | null {
  return parseServerGo(text);
}
export function acceptLinuxServerRelease(release: LinuxServerRelease, prepared: Extract<LinuxWorkerPrelude, { ok: true }>): boolean {
  if (!parseLinuxServerRelease(JSON.stringify(release)) || prepared.ack.guardPolicy !== LINUX_SERVER_GUARD_POLICY) return false;
  return sameLinuxScope(release, prepared.ack) && acceptLinuxWorkerRelease({ schema: LINUX_RELEASE_SCHEMA,
    type: 'go', workerGeneration: release.workerGeneration, bootId: release.bootId, pidNamespace: release.pidNamespace,
    worker: release.server, supervisor: release.worker }, prepared);
}

export const LINUX_EXEC_CAP = 16_384;
/** C + hex-128 generation + UUID-128 + uid32 + ns(dev64,ino64) +
 * server(pid32,ticks64) + parent(pid32,ticks64) + exec-length32; all LE.
 * Fixed 81-byte header; no JSON ambiguity, variable identity sizes or deadline. */
export const LINUX_COMMIT_HEADER_BYTES = 81;
export const LINUX_COMMIT_CAP = LINUX_COMMIT_HEADER_BYTES + LINUX_EXEC_CAP;
export function encodeLinuxExecBlock(path: string, args: readonly string[], env: Readonly<Record<string, string>>): Buffer {
  const argv = [path, ...args], entries = Object.entries(env);
  if (!path.startsWith('/') || argv.length > 64 || entries.length > 32
    || argv.some(a => !a.length || a.includes('\0'))
    || entries.some(([k, v]) => !k.length || k.includes('=') || k.includes('\0') || v.includes('\0'))) throw new Error('linux_exec_block_invalid');
  const result = Buffer.from(`${argv.join('\0')}\0\0` + (entries.length
    ? `${entries.map(([k, v]) => `${k}=${v}`).join('\0')}\0\0` : '\0\0'));
  if (result.length > LINUX_EXEC_CAP) throw new Error('linux_exec_block_oversized');
  return result;
}
export function encodeLinuxServerCommit(release: LinuxServerRelease, execBlock: Uint8Array): Buffer {
  if (!parseLinuxServerRelease(JSON.stringify(release)) || execBlock.length < 5 || execBlock.length > LINUX_EXEC_CAP) throw new Error('linux_commit_invalid');
  const b = Buffer.alloc(LINUX_COMMIT_HEADER_BYTES + execBlock.length); b[0] = 0x43;
  Buffer.from(release.workerGeneration, 'hex').copy(b, 1);
  Buffer.from(release.bootId.replaceAll('-', ''), 'hex').copy(b, 17);
  b.writeUInt32LE(release.uid, 33);
  b.writeBigUInt64LE(BigInt(release.pidNamespace.device), 37); b.writeBigUInt64LE(BigInt(release.pidNamespace.inode), 45);
  b.writeUInt32LE(release.server.pid, 53); b.writeBigUInt64LE(BigInt(release.server.startTicks), 57);
  b.writeUInt32LE(release.worker.pid, 65); b.writeBigUInt64LE(BigInt(release.worker.startTicks), 69);
  b.writeUInt32LE(execBlock.length, 77); b.set(execBlock, LINUX_COMMIT_HEADER_BYTES);
  return b;
}
export function decodeLinuxServerCommit(bytes: Uint8Array): { release: LinuxServerRelease; execBlock: Buffer } | null {
  if (bytes.length < LINUX_COMMIT_HEADER_BYTES || bytes.length > LINUX_COMMIT_CAP) return null;
  const b = Buffer.from(bytes);
  const length = b.readUInt32LE(77);
  if (b[0] !== 0x43 || length < 5 || length > LINUX_EXEC_CAP || b.length !== LINUX_COMMIT_HEADER_BYTES + length) return null;
  const h = b.subarray(17, 33).toString('hex');
  const release = parseLinuxServerRelease(JSON.stringify({ schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go',
    workerGeneration: b.subarray(1, 17).toString('hex'), bootId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
    uid: b.readUInt32LE(33), pidNamespace: { device: b.readBigUInt64LE(37).toString(), inode: b.readBigUInt64LE(45).toString() },
    server: { pid: b.readUInt32LE(53), startTicks: b.readBigUInt64LE(57).toString() },
    worker: { pid: b.readUInt32LE(65), startTicks: b.readBigUInt64LE(69).toString() } }));
  return release ? { release, execBlock: b.subarray(LINUX_COMMIT_HEADER_BYTES) } : null;
}
/** Only EOF commits. Short reads are ordinary fragmentation; trailing data is
 * observable because the writer closes before the receiver considers exec. */
export async function consumeLinuxServerCommit(input: AsyncIterable<Uint8Array>): Promise<ReturnType<typeof decodeLinuxServerCommit>> {
  const storage = Buffer.alloc(LINUX_COMMIT_CAP); let length = 0;
  for await (const part of input) {
    if (length + part.length > storage.length) return null;
    storage.set(part, length); length += part.length;
  }
  return decodeLinuxServerCommit(storage.subarray(0, length));
}

/** Commit is a single byte, not a deadline. EOF/invalid input is model-free exit. */
export async function consumeLinuxLaunchCommit(input: AsyncIterable<Uint8Array | string>): Promise<boolean> {
  for await (const part of input) {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    if (!bytes.length) continue;
    return bytes.length === 1 && bytes[0] === 0x43;
  }
  return false;
}
