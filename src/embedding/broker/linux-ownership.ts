/** CP-stm-093 B: Linux-only identity instruments and private operational records.
 * node:fs reads procfs. No PID-number signaling, tree census, model, DB or spawn.
 * Later start ticks prove the RECORDED incarnation dead; earlier ticks do not.
 */
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readSync, realpathSync, renameSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { linuxNative, type LinuxNative } from './ffi-linux.js';

export const LINUX_GUARD_POLICY = 'linux-x64-process-closure-core1/1' as const;
export const LINUX_LLAMA_GUARD_POLICY = 'linux-x64-llama-worker/1' as const;
export const LINUX_SERVER_GUARD_POLICY = 'linux-x64-llama-server/1' as const;
export const LINUX_OWNERSHIP_SCHEMA = 'sams.broker.linux-ownership/1' as const;
export const LINUX_LLAMA_OWNERSHIP_SCHEMA = 'sams.broker.linux-ownership/2' as const;
export type LinuxRealmKind = 'cpu' | 'llama';
export const LINUX_STARTUP_SCHEMA = 'sams.broker.linux-startup/1' as const;
export interface LinuxPidNamespace { readonly device: string; readonly inode: string }
export interface LinuxSocketIdentity { readonly device: string; readonly inode: string }
export interface LinuxScope {
  readonly bootId: string;
  readonly uid: number;
  readonly pidNamespace: LinuxPidNamespace;
}
export interface LinuxProcessIdentity { readonly pid: number; readonly startTicks: string }
export interface LinuxWorkerIdentity extends LinuxProcessIdentity { readonly generation: string }
interface LinuxOwnershipCore extends LinuxScope {
  readonly platform: 'linux';
  readonly realmId: string;
  readonly supervisor: LinuxProcessIdentity;
  readonly supervisorGeneration: number;
  readonly endpoint: string;
  readonly worker: LinuxWorkerIdentity | null;
  /** Model-free current attempt, never substituted for the admitted owner. */
  readonly workerAttempt: LinuxWorkerIdentity | null;
  /** Bound listener's pathname identity, retained after model death/retirement. */
  readonly socketIdentity: LinuxSocketIdentity | null;
  readonly phase: 'admitting' | 'serving' | 'retired';
}
export type LinuxOwnership = LinuxOwnershipCore & (
  | { readonly schema: typeof LINUX_OWNERSHIP_SCHEMA; readonly guardPolicy: typeof LINUX_GUARD_POLICY; readonly server?: never }
  | { readonly schema: typeof LINUX_LLAMA_OWNERSHIP_SCHEMA; readonly guardPolicy: typeof LINUX_LLAMA_GUARD_POLICY;
    readonly server: LinuxProcessIdentity | null }
);
export type LinuxGuardStage = 'parent_guard' | 'filter_install' | 'filter_readback';
export interface LinuxStartup extends LinuxScope {
  readonly schema: typeof LINUX_STARTUP_SCHEMA;
  readonly realmId: string;
  readonly supervisorGeneration: number;
  readonly endpoint: string;
  readonly worker: LinuxWorkerIdentity;
  readonly cause: 'linux_worker_sandbox_unavailable';
  readonly retryable: boolean;
  readonly stage: LinuxGuardStage;
}

type JsonObject = Record<string, unknown>;
const decimal = (x: unknown): x is string =>
  typeof x === 'string' && /^(0|[1-9]\d{0,19})$/.test(x) && BigInt(x) <= 0xffffffffffffffffn;
const ticks = (x: unknown): x is string => decimal(x) && x !== '0';
const pid = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0 && (x as number) <= 0x7fffffff;
const uint = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) <= 0xffffffff;
const generation = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x);
const uuid = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
const realm = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const object = (x: unknown): x is JsonObject => !!x && typeof x === 'object' && !Array.isArray(x);
export const exactLinuxKeys = (x: JsonObject, keys: readonly string[]): boolean =>
  Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k));
export const validLinuxNamespace = (x: unknown): x is LinuxPidNamespace => object(x)
  && exactLinuxKeys(x, ['device', 'inode']) && decimal(x.device) && ticks(x.inode);
export const validLinuxIdentity = (x: unknown): x is LinuxProcessIdentity => object(x)
  && exactLinuxKeys(x, ['pid', 'startTicks']) && pid(x.pid) && ticks(x.startTicks);
export const validLinuxWorkerIdentity = (x: unknown): x is LinuxWorkerIdentity => object(x)
  && exactLinuxKeys(x, ['pid', 'startTicks', 'generation'])
  && pid(x.pid) && ticks(x.startTicks) && generation(x.generation);
export const sameLinuxIdentity = (a: LinuxProcessIdentity, b: LinuxProcessIdentity): boolean =>
  a.pid === b.pid && a.startTicks === b.startTicks;
export const sameLinuxScope = (a: LinuxScope, b: LinuxScope): boolean =>
  a.bootId === b.bootId && a.uid === b.uid && a.pidNamespace.device === b.pidNamespace.device
  && a.pidNamespace.inode === b.pidNamespace.inode;
function validScope(x: JsonObject): boolean {
  return uuid(x.bootId) && uint(x.uid) && validLinuxNamespace(x.pidNamespace);
}
function validEndpoint(x: unknown): x is string {
  return typeof x === 'string' && isAbsolute(x) && !x.includes('\0') && Buffer.byteLength(x) <= 107;
}
function parseObject(text: string, cap: number): JsonObject | null {
  if (Buffer.byteLength(text) > cap) return null;
  try { const x: unknown = JSON.parse(text); return object(x) ? x : null; } catch { return null; }
}
export function parseLinuxOwnership(text: string, kind: LinuxRealmKind = 'cpu'): LinuxOwnership | null {
  const x = parseObject(text, 4096);
  const llama = kind === 'llama';
  if (!x || !exactLinuxKeys(x, ['schema', 'platform', 'bootId', 'uid', 'pidNamespace', 'realmId',
    'supervisor', 'supervisorGeneration', 'endpoint', 'worker', 'workerAttempt', 'socketIdentity', 'guardPolicy', 'phase', ...(llama ? ['server'] : [])])
    || x.schema !== (llama ? LINUX_LLAMA_OWNERSHIP_SCHEMA : LINUX_OWNERSHIP_SCHEMA) || x.platform !== 'linux' || !validScope(x)
    || !realm(x.realmId) || !validLinuxIdentity(x.supervisor)
    || !Number.isSafeInteger(x.supervisorGeneration) || (x.supervisorGeneration as number) <= 0
    || !validEndpoint(x.endpoint) || x.guardPolicy !== (llama ? LINUX_LLAMA_GUARD_POLICY : LINUX_GUARD_POLICY)
    || (llama && !(x.server === null || validLinuxIdentity(x.server)))
    || !(x.worker === null || validLinuxWorkerIdentity(x.worker))
    || !(x.workerAttempt === null || validLinuxWorkerIdentity(x.workerAttempt))
    || !(x.socketIdentity === null || validLinuxNamespace(x.socketIdentity))
    || !['admitting', 'serving', 'retired'].includes(x.phase as string)
    || (x.phase === 'retired' && (x.worker !== null || x.workerAttempt !== null || (llama && x.server !== null)))
    || (x.phase === 'serving' && (x.worker === null || x.workerAttempt !== null))) return null;
  return x as unknown as LinuxOwnership;
}
export function parseLinuxStartup(text: string): LinuxStartup | null {
  const x = parseObject(text, 2048);
  if (!x || !exactLinuxKeys(x, ['schema', 'bootId', 'uid', 'pidNamespace', 'realmId',
    'supervisorGeneration', 'endpoint', 'worker', 'cause', 'retryable', 'stage'])
    || x.schema !== LINUX_STARTUP_SCHEMA || !validScope(x) || !realm(x.realmId)
    || !Number.isSafeInteger(x.supervisorGeneration) || (x.supervisorGeneration as number) <= 0
    || !validEndpoint(x.endpoint) || !validLinuxWorkerIdentity(x.worker)
    || x.cause !== 'linux_worker_sandbox_unavailable' || typeof x.retryable !== 'boolean'
    || !['parent_guard', 'filter_install', 'filter_readback'].includes(x.stage as string)) return null;
  return x as unknown as LinuxStartup;
}

/** /proc/stat's comm can itself contain ')' and whitespace. starttime is field22. */
export function parseLinuxProcStat(text: string): (LinuxProcessIdentity & { parentPid: number; state: string }) | null {
  if (text.length > 16384) return null;
  const match = /^([1-9]\d*) \(/.exec(text);
  const end = text.lastIndexOf(')');
  if (!match || end < match[0].length) return null;
  const fields = text.slice(end + 1).trim().split(/\s+/);
  const processId = Number(match[1]);
  const parent = Number(fields[1]);
  if (!pid(processId) || !Number.isSafeInteger(parent) || parent < 0 || !/^[RSDZTWtXxKPI]$/.test(fields[0] ?? '')
    || !ticks(fields[19])) return null;
  return { pid: processId, startTicks: fields[19], parentPid: parent, state: fields[0] };
}

function namespaceAt(path: string): LinuxPidNamespace {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    if (linuxNative.closeOnExec(fd) !== 1) throw new Error('linux_descriptor_unqualified');
    const s = fstatSync(fd, { bigint: true });
    return { device: s.dev.toString(), inode: s.ino.toString() };
  } finally { closeSync(fd); }
}
/** This also calibrates /proc's view to the caller's PID namespace (not a mounted ancestor view). */
export function readLinuxScope(): LinuxScope {
  if (process.platform !== 'linux' || !process.getuid) throw new Error('linux_scope_unavailable');
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const self = parseLinuxProcStat(readFileSync('/proc/self/stat', 'utf8'));
  if (!uuid(bootId) || self?.pid !== process.pid) throw new Error('linux_proc_view_unqualified');
  const pidNamespace = namespaceAt('/proc/self/ns/pid');
  const numeric = namespaceAt(`/proc/${process.pid}/ns/pid`);
  if (pidNamespace.device !== numeric.device || pidNamespace.inode !== numeric.inode) throw new Error('linux_proc_view_unqualified');
  return { bootId, uid: process.getuid(), pidNamespace };
}
function sameNamespace(a: LinuxPidNamespace, b: LinuxPidNamespace): boolean {
  return a.device === b.device && a.inode === b.inode;
}
function readStat(processId: number) {
  const result = parseLinuxProcStat(readFileSync(`/proc/${processId}/stat`, 'utf8'));
  if (!result || result.pid !== processId) throw new Error('linux_proc_identity_unreadable');
  return result;
}
function uidMatches(processId: number, uid: number): boolean {
  const match = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/m.exec(readFileSync(`/proc/${processId}/status`, 'utf8'));
  return !!match && match.slice(1).every(value => Number(value) === uid);
}
const absent = (e: unknown): boolean => object(e) && e.code === 'ENOENT';

declare const deathBrand: unique symbol;
export interface LinuxDeathProof {
  readonly identity: LinuxProcessIdentity;
  readonly scope: LinuxScope;
  readonly basis: 'pidfd_exit' | 'absent' | 'later_incarnation';
  readonly [deathBrand]: true;
}
function death(scope: LinuxScope, identity: LinuxProcessIdentity, basis: LinuxDeathProof['basis']): LinuxDeathProof {
  return { scope, identity, basis } as LinuxDeathProof;
}
export type LinuxCapture =
  | { readonly status: 'live'; readonly reference: LinuxProcessReference }
  | { readonly status: 'dead'; readonly proof: LinuxDeathProof }
  | { readonly status: 'unknown' };

/** An owned stable process reference. Closing it makes EVERY later operation inert. */
export class LinuxProcessReference {
  #closed = false;
  private constructor(
    private readonly fd: number,
    readonly scope: LinuxScope,
    readonly identity: LinuxProcessIdentity,
    private readonly native: LinuxNative,
  ) {}
  static capture(scope: LinuxScope, identity: LinuxProcessIdentity, native: LinuxNative = linuxNative): LinuxCapture {
    if (!validLinuxIdentity(identity)) return { status: 'unknown' };
    let fd = -1;
    try {
      if (!sameLinuxScope(scope, readLinuxScope())) return { status: 'unknown' };
      let first;
      try { first = readStat(identity.pid); } catch (error) {
        if (!absent(error)) return { status: 'unknown' };
        // ENOENT alone could be a hidden procfs. Require the calibrated view AND
        // the kernel's independent ESRCH for this PID, no guessed numeric kill.
        fd = native.openPid(identity.pid);
        return fd === -3 && sameLinuxScope(scope, readLinuxScope())
          ? { status: 'dead', proof: death(scope, identity, 'absent') } : { status: 'unknown' };
      }
      const liveStart = BigInt(first.startTicks), recorded = BigInt(identity.startTicks);
      if (liveStart > recorded) return { status: 'dead', proof: death(scope, identity, 'later_incarnation') };
      if (liveStart < recorded || !uidMatches(identity.pid, scope.uid)) return { status: 'unknown' };
      fd = native.openPid(identity.pid);
      if (fd < 0) return { status: 'unknown' };
      const exited = native.exited(fd);
      if (exited === 1) return { status: 'dead', proof: death(scope, identity, 'pidfd_exit') };
      if (exited !== 0) return { status: 'unknown' };
      const second = readStat(identity.pid);
      if (!sameLinuxIdentity(identity, second) || !uidMatches(identity.pid, scope.uid)
        || !sameNamespace(scope.pidNamespace, namespaceAt(`/proc/${identity.pid}/ns/pid`))
        || !sameLinuxScope(scope, readLinuxScope())) return { status: 'unknown' };
      const reference = new LinuxProcessReference(fd, scope, { ...identity }, native);
      fd = -1; // exactly one owner, including all exceptional paths
      return { status: 'live', reference };
    } catch { return { status: 'unknown' }; }
    finally { if (fd >= 0) native.close(fd); }
  }
  liveness(): 'alive' | 'dead' | 'unknown' {
    if (this.#closed) return 'unknown';
    const value = this.native.exited(this.fd);
    return value === 1 ? 'dead' : value === 0 ? 'alive' : 'unknown';
  }
  async terminate(timeoutMs = 5000): Promise<LinuxDeathProof | null> {
    if (this.#closed || !Number.isFinite(timeoutMs) || timeoutMs < 0) return null;
    const end = performance.now() + timeoutMs;
    if (this.liveness() !== 'dead') {
      const result = this.native.kill(this.fd);
      if (result !== 0 && result !== -3) return null;
    }
    do {
      const alive = this.liveness();
      if (alive === 'dead') return death(this.scope, this.identity, 'pidfd_exit');
      if (alive === 'unknown' || performance.now() >= end) return null;
      await new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(1, end - performance.now()))));
    } while (!this.#closed);
    return null;
  }
  close(): void {
    if (!this.#closed) { this.#closed = true; this.native.close(this.fd); }
  }
}

export function readLinuxIdentity(processId: number, scope: LinuxScope): LinuxProcessIdentity | null {
  if (!pid(processId)) return null;
  try {
    if (!sameLinuxScope(scope, readLinuxScope()) || !uidMatches(processId, scope.uid)
      || !sameNamespace(scope.pidNamespace, namespaceAt(`/proc/${processId}/ns/pid`))) return null;
    const result = readStat(processId);
    return { pid: result.pid, startTicks: result.startTicks };
  } catch { return null; }
}

/** Existing parents are not chmodded. The exact owned directory must be 0700.
 * Resolve ancestor aliases, but never accept a symlink at the private root itself.
 */
class LinuxQualificationRefusal extends Error {}
export function ensurePrivateLinuxDirectory(path: string): string {
  if (!isAbsolute(path) || path.includes('\0') || !process.getuid) throw new LinuxQualificationRefusal('linux_directory_unqualified');
  const target = resolve(path);
  try { mkdirSync(target, { mode: 0o700 }); } catch (error) {
    if (object(error) && error.code === 'ENOENT') {
      ensurePrivateLinuxDirectory(dirname(target));
      mkdirSync(target, { mode: 0o700 });
    } else if (!(object(error) && error.code === 'EEXIST')) throw error;
  }
  return verifyPrivateLinuxDirectory(target);
}
export function verifyPrivateLinuxDirectory(path: string): string {
  if (!isAbsolute(path) || path.includes('\0') || !process.getuid) throw new LinuxQualificationRefusal('linux_directory_unqualified');
  const target = resolve(path);
  const s = lstatSync(target);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o7777) !== 0o700) {
    throw new LinuxQualificationRefusal('linux_directory_unqualified');
  }
  return realpathSync(target);
}
function privateFile(fd: number, cap: number): boolean {
  const s = fstatSync(fd);
  return s.isFile() && s.uid === process.getuid!() && (s.mode & 0o7777) === 0o600 && s.nlink === 1 && s.size <= cap;
}
export function readPrivateLinuxRecord(path: string, cap: number): string | null {
  let fd = -1;
  try {
    verifyPrivateLinuxDirectory(dirname(path));
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (linuxNative.closeOnExec(fd) !== 1 || !privateFile(fd, cap)) return null;
    const bytes = Buffer.alloc(cap + 1);
    let offset = 0, count: number;
    while ((count = readSync(fd, bytes, offset, bytes.length - offset, null)) > 0) {
      offset += count;
      if (offset > cap) return null;
    }
    return bytes.subarray(0, offset).toString('utf8');
  } catch { return null; }
  finally { if (fd >= 0) closeSync(fd); }
}
export function writePrivateLinuxRecord(path: string, value: unknown, cap: number): void {
  const directory = ensurePrivateLinuxDirectory(dirname(path));
  if (directory !== realpathSync(dirname(path))) throw new Error('linux_directory_changed');
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  if (bytes.length > cap) throw new Error('linux_record_oversized');
  // Refuse an unsafe existing object; don't replace another owner's/symlinked file.
  try {
    const prior = lstatSync(path);
    if (!prior.isFile() || prior.isSymbolicLink() || prior.uid !== process.getuid!()
      || (prior.mode & 0o7777) !== 0o600 || prior.nlink !== 1) throw new Error('linux_record_unqualified');
  } catch (error) { if (!absent(error)) throw error; }
  const temporary = join(directory, `.write-${randomBytes(12).toString('hex')}`);
  let fd = -1;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    if (linuxNative.closeOnExec(fd) !== 1 || !privateFile(fd, cap)) throw new Error('linux_record_unqualified');
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd); fd = -1;
    renameSync(temporary, path);
    const parentFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (linuxNative.closeOnExec(parentFd) !== 1) throw new Error('linux_descriptor_unqualified');
      fsyncSync(parentFd);
    } finally { closeSync(parentFd); }
  } finally {
    if (fd >= 0) closeSync(fd);
    try { unlinkSync(temporary); } catch (error) { if (!absent(error)) throw error; }
  }
}
export function linuxRealmId(canonicalRuntime: string): string {
  return createHash('sha256').update(canonicalRuntime, 'utf8').digest('hex');
}
/** A fixed qualification refusal needs operator repair, not an automatic retry.
 * Unknown observation/compiler/resource errors remain retryable; no raw error
 * text is exposed as a startup cause.
 */
export function linuxRuntimeQualificationRetryable(error: unknown): boolean {
  if (error instanceof LinuxQualificationRefusal) return false;
  if (object(error) && ['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'ELOOP', 'ENOSYS'].includes(String(error.code))) return false;
  return true;
}
/** statfs f_type values of the qualified local filesystems: each is a local filesystem
 * whose flock, same-directory rename, directory fsync and private-record checks the Linux broker
 * suites exercised with the runtime records on it. Network, cluster, FUSE, overlay, 9p/drvfs and
 * unknown types stay refused: flock success there is not evidence. */
const QUALIFIED_LOCAL_FILESYSTEMS: ReadonlySet<bigint> = new Set([
  0xef53n,      // ext2/ext3/ext4
  0x01021994n,  // tmpfs
  0x58465342n,  // xfs (CP-stm-093 B publication follow-up)
  0x9123683en,  // btrfs (CP-stm-093 B publication follow-up)
]);
function requireLocalFilesystem(fd: number): void {
  const kind = linuxNative.filesystemType(fd);
  if (kind < 0n) throw Object.assign(new Error('linux_filesystem_observation_unavailable'), {
    code: kind === -1n ? 'EPERM' : kind === -13n ? 'EACCES' : kind === -38n ? 'ENOSYS' : undefined,
  });
  if (!QUALIFIED_LOCAL_FILESYSTEMS.has(kind)) throw new LinuxQualificationRefusal('linux_filesystem_unqualified');
}
/** Known-local filesystem classes only; success of flock itself is not evidence. */
export function qualifyLinuxRuntime(base: string): { runtimeDirectory: string; scope: LinuxScope; realmId: string } {
  const canonical = ensurePrivateLinuxDirectory(base);
  const fd = openSync(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (linuxNative.closeOnExec(fd) !== 1) throw new Error('linux_descriptor_unqualified');
    requireLocalFilesystem(fd);
  } finally { closeSync(fd); }
  const scope = readLinuxScope();
  const linux = ensurePrivateLinuxDirectory(join(canonical, 'linux'));
  const boot = ensurePrivateLinuxDirectory(join(linux, scope.bootId));
  const runtimeDirectory = ensurePrivateLinuxDirectory(join(boot,
    `${scope.pidNamespace.device}-${scope.pidNamespace.inode}`));
  return { runtimeDirectory, scope, realmId: linuxRealmId(runtimeDirectory) };
}

export type LinuxLock =
  | { readonly status: 'held'; readonly release: () => void }
  | { readonly status: 'contended' | 'unknown' };
/** One stable inode, never unlinked. Native CLOEXEC is read back before return. */
export function acquireLinuxLock(runtimeDirectory: string): LinuxLock {
  let fd = -1;
  try {
    const directory = verifyPrivateLinuxDirectory(runtimeDirectory);
    const path = join(directory, 'election.lock');
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    if (!privateFile(fd, 4096) || linuxNative.closeOnExec(fd) !== 1) return { status: 'unknown' };
    const result = linuxNative.tryLock(fd);
    if (result === -11) return { status: 'contended' };
    if (result !== 0) return { status: 'unknown' };
    const opened = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
    if (opened.dev !== named.dev || opened.ino !== named.ino) return { status: 'unknown' };
    const held = fd; fd = -1;
    let released = false;
    return { status: 'held', release() {
      if (!released) { released = true; try { linuxNative.unlock(held); } finally { closeSync(held); } }
    } };
  } catch { return { status: 'unknown' }; }
  finally { if (fd >= 0) closeSync(fd); }
}

export function linuxOwnershipInScope(record: LinuxOwnership, scope: LinuxScope, realmId: string, kind: LinuxRealmKind = 'cpu'): boolean {
  return parseLinuxOwnership(JSON.stringify(record), kind) !== null && sameLinuxScope(record, scope) && record.realmId === realmId;
}
export type LinuxOwnershipRead = { readonly status: 'ok'; readonly record: LinuxOwnership }
  | { readonly status: 'absent' | 'unusable' };
export function readLinuxOwnership(runtimeDirectory: string, scope: LinuxScope, realmId: string, kind: LinuxRealmKind = 'cpu'): LinuxOwnershipRead {
  const path = join(runtimeDirectory, 'linux-ownership');
  try { lstatSync(path); } catch (error) { return { status: absent(error) ? 'absent' : 'unusable' }; }
  const text = readPrivateLinuxRecord(path, 4096), record = text === null ? null : parseLinuxOwnership(text, kind);
  return record && linuxOwnershipInScope(record, scope, realmId, kind) ? { status: 'ok', record } : { status: 'unusable' };
}
/** Supplied effective R is consumed, not qualified a second time under private HOME. */
export function validateEffectiveLinuxRuntime(runtimeDirectory: string): { runtimeDirectory: string; scope: LinuxScope; realmId: string } {
  const scope = readLinuxScope(), canonical = verifyPrivateLinuxDirectory(runtimeDirectory);
  if (canonical !== resolve(runtimeDirectory) || !canonical.endsWith(
    `/linux/${scope.bootId}/${scope.pidNamespace.device}-${scope.pidNamespace.inode}`)) throw new Error('linux_runtime_scope_mismatch');
  verifyPrivateLinuxDirectory(dirname(canonical));
  verifyPrivateLinuxDirectory(dirname(dirname(canonical)));
  verifyLocalLinuxDirectory(canonical);
  return { runtimeDirectory: canonical, scope, realmId: linuxRealmId(canonical) };
}
export function verifyLocalLinuxDirectory(path: string): string {
  const canonical = verifyPrivateLinuxDirectory(path);
  const fd = openSync(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (linuxNative.closeOnExec(fd) !== 1) throw new Error('linux_descriptor_unqualified');
    requireLocalFilesystem(fd);
  } finally { closeSync(fd); }
  return canonical;
}
export function linuxRetirementCertificate(record: LinuxOwnership): boolean {
  return record.phase === 'retired' && record.worker === null && record.workerAttempt === null
    && (record.schema === LINUX_OWNERSHIP_SCHEMA || record.server === null)
    && parseLinuxOwnership(JSON.stringify(record), record.schema === LINUX_LLAMA_OWNERSHIP_SCHEMA ? 'llama' : 'cpu') !== null;
}
/** Must run UNDER the election lease after the existing monitor has authorized repair.
 * Kill/verify supervisor first. Only then invoke reread: its sole writer is dead.
 * Captured workers no longer need their current PPID to be their deceased parent.
 */
export async function repairLinuxModelOwner(options: {
  readonly expected: LinuxOwnership;
  readonly scope: LinuxScope;
  readonly realmId: string;
  readonly kind?: LinuxRealmKind;
  readonly reread: () => LinuxOwnership | null;
  readonly timeoutMs?: number;
}): Promise<{ readonly safe: true; readonly last: LinuxOwnership } | { readonly safe: false }> {
  const { expected, scope, realmId, reread, kind = 'cpu' } = options;
  if (!linuxOwnershipInScope(expected, scope, realmId, kind)) return { safe: false };
  try { if (!sameLinuxScope(scope, readLinuxScope())) return { safe: false }; }
  catch { return { safe: false }; }
  if (linuxRetirementCertificate(expected)) return { safe: true, last: expected };
  const end = performance.now() + (options.timeoutMs ?? 5000);
  const supervisor = LinuxProcessReference.capture(scope, expected.supervisor);
  if (supervisor.status === 'unknown') return { safe: false };
  if (supervisor.status === 'live') {
    try {
      if (!await supervisor.reference.terminate(Math.max(0, end - performance.now()))) return { safe: false };
    } finally { supervisor.reference.close(); }
  }
  // No earlier snapshot can stand in for this read: inner replacement may have
  // published a different admitted worker while the supervisor was being killed.
  const last = reread();
  if (!last || !linuxOwnershipInScope(last, scope, realmId, kind)
    || last.supervisorGeneration !== expected.supervisorGeneration || last.endpoint !== expected.endpoint
    || !sameLinuxIdentity(last.supervisor, expected.supervisor)) return { safe: false };
  // /1's null/dead-worker shortcuts cannot skip /2's independently recorded
  // server. Parentage is intentionally NOT required after reparenting.
  for (const identity of [last.worker, ...(kind === 'llama' ? [last.server] : [])]) {
    if (!identity) continue;
    const captured = LinuxProcessReference.capture(scope, { pid: identity.pid, startTicks: identity.startTicks });
    if (captured.status === 'unknown') return { safe: false };
    if (captured.status === 'live') {
      try { if (!await captured.reference.terminate(Math.max(0, end - performance.now()))) return { safe: false }; }
      finally { captured.reference.close(); }
    }
  }
  return { safe: true, last };
}
