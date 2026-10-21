/** CP-stm-093 B Linux-private bootstrap, not a public client protocol.
 * No model import or process creation. The sole model resolver remains in worker.ts
 * and may be reached only after acceptLinuxWorkerRelease returns true.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { linuxNative } from './ffi-linux.js';
import {
  exactLinuxKeys, LINUX_GUARD_POLICY, LinuxProcessReference,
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
  readonly guardPolicy: typeof LINUX_GUARD_POLICY;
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
    || x.guardPolicy !== LINUX_GUARD_POLICY || !isObject(x.guards)
    || !exactLinuxKeys(x.guards, ['parentDeathSignal', 'noNewPrivileges', 'coreLimit', 'seccompFilters'])
    || x.guards.parentDeathSignal !== 9 || x.guards.noNewPrivileges !== true || x.guards.coreLimit !== 1
    || !Number.isSafeInteger(x.guards.seccompFilters) || (x.guards.seccompFilters as number) < 1) return null;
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
export function prepareLinuxWorker(): LinuxWorkerPrelude {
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
    if (!self || !expectedParent) return refuse(true);
    context = { ...scope, ...self, parent: expectedParent };
    const captured = LinuxProcessReference.capture(scope, expectedParent);
    if (captured.status !== 'live') return refuse(true);
    parent = captured.reference;
    const armed = linuxNative.armParentDeath(expectedParent.pid);
    if (armed !== 0 || parent.liveness() !== 'alive') return refuse(armed !== -1 && armed !== -38);
    stage = 'filter_install';
    const policy = inspectLinuxCorePolicy();
    if (policy.status === 'refused') return refuse(policy.retryable);
    const core = linuxNative.establishCoreOne();
    if (core !== 0) return refuse(core !== -1 && core !== -22);
    const before = threadGuards(process.pid);
    const baseline = before.get(process.pid)!;
    const nnp = linuxNative.setNoNewPrivileges();
    if (nnp !== 0) return refuse(nnp !== -1 && nnp !== -38);
    const installed = linuxNative.installWorkerFilter();
    if (installed !== 0) return refuse(installed !== -1 && installed !== -13 && installed !== -22 && installed !== -38);
    stage = 'filter_readback';
    const after = threadGuards(process.pid), selfGuards = after.get(process.pid)!;
    if (linuxNative.parentDeathSignal() !== 9 || linuxNative.noNewPrivileges() !== 1 || linuxNative.coreIsOne() !== 1
      || !coreOneAt(process.pid) || selfGuards.filters !== baseline.filters + 1
      || [...after].some(([tid, guards]) => guards.noNewPrivileges !== 1 || guards.seccomp !== 2
        || guards.filters < (before.get(tid)?.filters ?? baseline.filters) + 1)
      || parent.liveness() !== 'alive' || linuxNative.parentPid() !== expectedParent.pid) return refuse(true);
    return { ok: true, parent, ack: { ...context, schema: LINUX_GUARD_SCHEMA, type: 'guarded', guardPolicy: LINUX_GUARD_POLICY,
      guards: { parentDeathSignal: 9, noNewPrivileges: true, coreLimit: 1, seccompFilters: selfGuards.filters } } };
  } catch { return refuse(true); }
}

/** Supervisor's independent live-kernel verification before publishing identity/GO. */
export function verifyLinuxWorkerGuard(ack: LinuxGuardAck, expected: {
  readonly scope: LinuxScope; readonly worker: LinuxProcessIdentity; readonly supervisor: LinuxProcessIdentity;
}): LinuxProcessReference | null {
  let reference: LinuxProcessReference | null = null;
  try {
    const parsed = parseLinuxGuard(JSON.stringify(ack));
    if (!parsed || parsed.type !== 'guarded' || !sameLinuxScope(ack, expected.scope)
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
      || guards.filters < ack.guards.seccompFilters)) return null;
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

/** Commit is a single byte, not a deadline. EOF/invalid input is model-free exit. */
export async function consumeLinuxLaunchCommit(input: AsyncIterable<Uint8Array | string>): Promise<boolean> {
  for await (const part of input) {
    const bytes = typeof part === 'string' ? Buffer.from(part) : part;
    if (!bytes.length) continue;
    return bytes.length === 1 && bytes[0] === 0x43;
  }
  return false;
}
