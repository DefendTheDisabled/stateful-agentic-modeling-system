import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const SUPERVISION_SCHEMA_VERSION = 1 as const;
export const SUPERVISOR_DESCRIPTOR_ENV = 'SAMS_TEST_SUPERVISOR_DESCRIPTOR';
export const RUN_MARKER_FILENAME = '.sams-test-run.json';
export const INFRASTRUCTURE_EXIT_CODE = 98;
export const INFRASTRUCTURE_RECORD_PREFIX = 'SAMS_TEST_INFRASTRUCTURE_FAILURE ';
export const CLEANUP_RECORD_PREFIX = 'SAMS_TEST_CLEANUP_FAILURE ';
// This bounds retry scheduling and configured sleeps. The synchronous runtime
// removal syscall itself is not cancellable and therefore has no hard deadline.
export const CLEANUP_RETRY_BUDGET_MS = 5_000;
export const CLEANUP_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const;

const DESCRIPTOR_KEYS = [
  'schemaVersion',
  'runId',
  'exactRoot',
  'supervisorPid',
  'createdAt',
] as const;
const RETRYABLE_REMOVAL_CODES = new Set(['EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'EPERM']);
const LIVE_CUSTODY = new WeakSet<object>();

export interface SupervisionDescriptor {
  schemaVersion: typeof SUPERVISION_SCHEMA_VERSION;
  runId: string;
  exactRoot: string;
  supervisorPid: number;
  createdAt: string;
}

export interface PathIdentity {
  device: number;
  inode: number;
  birthtimeMs: number;
}

export interface PartialRunRoot {
  readonly systemTemp: string;
  readonly namespace: string;
  readonly exactRoot: string;
}

export interface OwnedRunRoot extends PartialRunRoot {
  readonly descriptor: SupervisionDescriptor;
  readonly rootIdentity: PathIdentity;
}

export interface PublishedRun extends OwnedRunRoot {
  readonly markerPath: string;
  readonly markerIdentity: PathIdentity;
}

export interface ValidatedSupervisedRun extends PartialRunRoot {
  readonly descriptor: SupervisionDescriptor;
  readonly markerPath: string;
}

export interface CleanupResult {
  ok: boolean;
  attempts: number;
  retained: boolean;
  errorCode?: string;
}

export interface RemovalOperations {
  remove?: (exactRoot: string) => void;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

export class SupervisionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SupervisionError';
    this.code = code;
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isDirectChild(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ''
    && rel !== '..'
    && !rel.startsWith(`..${sep}`)
    && !isAbsolute(rel)
    && !rel.includes(sep);
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function captureIdentity(path: string): PathIdentity {
  const stat = lstatSync(path);
  return {
    device: stat.dev,
    inode: stat.ino,
    birthtimeMs: stat.birthtimeMs,
  };
}

function sameIdentity(left: PathIdentity, right: PathIdentity): boolean {
  return left.device === right.device
    && left.inode === right.inode
    && left.birthtimeMs === right.birthtimeMs;
}

function assertCanonicalDirectory(path: string, label: string): string {
  const exact = resolve(path);
  const stat = lstatSync(exact);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new SupervisionError('reparse_path', `${label} must be a regular directory: ${exact}`);
  }
  const canonical = realpathSync.native(exact);
  if (canonical !== exact) {
    throw new SupervisionError('redirected_path', `${label} is redirected: ${exact}`);
  }
  return canonical;
}

function ensureCanonicalDirectory(path: string, label: string): string {
  if (!entryExists(path)) {
    try {
      mkdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return assertCanonicalDirectory(path, label);
}

function assertCanonicalRegularFile(path: string, label: string): string {
  const exact = resolve(path);
  const stat = lstatSync(exact);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new SupervisionError('reparse_path', `${label} must be a regular file: ${exact}`);
  }
  const canonical = realpathSync.native(exact);
  if (canonical !== exact) {
    throw new SupervisionError('redirected_path', `${label} is redirected: ${exact}`);
  }
  return canonical;
}

export function resolveSystemTemp(): string {
  const systemTemp = realpathSync.native(tmpdir());
  return assertCanonicalDirectory(systemTemp, 'System temp root');
}

/**
 * The directory the SAMS test namespace lives in (CP-stm-092 P8/C4).
 *
 * On Windows it stays `<temp>\opencode`, the established per-user OpenCode
 * temp root. On POSIX the system temp is shared by every local user, and a
 * fixed `<temp>/opencode/sams-test-runs` created by the first user locked out
 * every later one (measured: EACCES at root creation, exit 98). There the
 * namespace sits directly in the system temp and carries the user's uid.
 */
export function getNamespaceParent(systemTemp: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? join(systemTemp, 'opencode') : systemTemp;
}

export function getRunNamespace(systemTemp = resolveSystemTemp()): string {
  const name = process.platform === 'win32' ? 'sams-test-runs' : `sams-test-runs-${process.getuid!()}`;
  return join(getNamespaceParent(systemTemp), name);
}

/**
 * The parent is the system temp itself (POSIX) or its direct child (Windows),
 * and the namespace is a direct child of the parent.
 */
function namespaceTopologyHolds(systemTemp: string, parent: string, namespace: string): boolean {
  return (parent === systemTemp || isDirectChild(systemTemp, parent)) && isDirectChild(parent, namespace);
}

export function ensureRunNamespace(systemTemp = resolveSystemTemp()): string {
  const canonicalSystemTemp = assertCanonicalDirectory(systemTemp, 'System temp root');
  const parentPath = getNamespaceParent(canonicalSystemTemp);
  // POSIX's parent is the canonical system temp, which already exists.
  const parent = parentPath === canonicalSystemTemp
    ? canonicalSystemTemp
    : ensureCanonicalDirectory(parentPath, 'OpenCode temp root');
  if (!(parent === canonicalSystemTemp || isDirectChild(canonicalSystemTemp, parent))) {
    throw new SupervisionError('namespace_containment', 'SAMS test namespace parent is not the system temp or its direct child');
  }
  const namespace = ensureCanonicalDirectory(getRunNamespace(canonicalSystemTemp), 'SAMS test namespace');
  if (!namespaceTopologyHolds(canonicalSystemTemp, parent, namespace)) {
    throw new SupervisionError('namespace_containment', 'SAMS test namespace is not a direct child of its parent');
  }
  return namespace;
}

function assertExistingRunNamespace(systemTemp: string, namespace: string): void {
  const currentSystemTemp = assertCanonicalDirectory(systemTemp, 'Supervisor system temp root');
  if (currentSystemTemp !== systemTemp) {
    throw new SupervisionError('system_temp_drift', 'System temp root canonical identity changed');
  }
  const expectedNamespace = getRunNamespace(systemTemp);
  if (expectedNamespace !== namespace) {
    throw new SupervisionError('namespace_drift', 'SAMS test namespace changed during supervised test run');
  }
  const parent = assertCanonicalDirectory(getNamespaceParent(currentSystemTemp), 'SAMS test namespace parent');
  const currentNamespace = assertCanonicalDirectory(expectedNamespace, 'SAMS test namespace');
  if (!namespaceTopologyHolds(currentSystemTemp, parent, currentNamespace)) {
    throw new SupervisionError('namespace_containment', 'SAMS test namespace containment changed');
  }
}

function assertRunRootTopology(run: PartialRunRoot): string {
  assertExistingRunNamespace(run.systemTemp, run.namespace);
  if (!isDirectChild(run.namespace, run.exactRoot)) {
    throw new SupervisionError('root_containment', 'Supervised root is not a direct namespace child');
  }
  const canonical = assertCanonicalDirectory(run.exactRoot, 'Supervised test root');
  if (canonical !== run.exactRoot || !isWithin(run.systemTemp, canonical)) {
    throw new SupervisionError('root_redirection', 'Supervised root canonical identity changed');
  }
  return canonical;
}

function assertRootCustody(run: OwnedRunRoot): void {
  if (!LIVE_CUSTODY.has(run)) {
    throw new SupervisionError('custody_missing', 'Exact-root deletion requires live parent custody');
  }
  assertRunRootTopology(run);
  if (!sameIdentity(captureIdentity(run.exactRoot), run.rootIdentity)) {
    throw new SupervisionError('root_identity_changed', 'Supervised root identity changed');
  }
}

function validateDescriptorShape(value: unknown): SupervisionDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SupervisionError('descriptor_shape', 'Supervisor descriptor must be an object');
  }
  const record = value as Record<string, unknown>;
  const actualKeys = Object.keys(record).sort();
  const expectedKeys = [...DESCRIPTOR_KEYS].sort();
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new SupervisionError('descriptor_shape', 'Supervisor descriptor has unknown or missing fields');
  }
  if (record.schemaVersion !== SUPERVISION_SCHEMA_VERSION) {
    throw new SupervisionError('descriptor_schema', 'Unsupported supervisor descriptor schema');
  }
  if (typeof record.runId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.runId)) {
    throw new SupervisionError('descriptor_run_id', 'Supervisor descriptor run ID is invalid');
  }
  if (typeof record.exactRoot !== 'string' || !isAbsolute(record.exactRoot)) {
    throw new SupervisionError('descriptor_root', 'Supervisor descriptor root is invalid');
  }
  if (typeof record.supervisorPid !== 'number'
    || !Number.isSafeInteger(record.supervisorPid)
    || record.supervisorPid <= 0) {
    throw new SupervisionError('descriptor_pid', 'Supervisor descriptor PID is invalid');
  }
  if (typeof record.createdAt !== 'string') {
    throw new SupervisionError('descriptor_created_at', 'Supervisor descriptor timestamp is invalid');
  }
  const parsedTime = new Date(record.createdAt);
  if (Number.isNaN(parsedTime.getTime()) || parsedTime.toISOString() !== record.createdAt) {
    throw new SupervisionError('descriptor_created_at', 'Supervisor descriptor timestamp is not canonical ISO-8601');
  }
  return {
    schemaVersion: SUPERVISION_SCHEMA_VERSION,
    runId: record.runId,
    exactRoot: record.exactRoot,
    supervisorPid: record.supervisorPid,
    createdAt: record.createdAt,
  };
}

export function serializeDescriptor(descriptor: SupervisionDescriptor): string {
  return JSON.stringify({
    schemaVersion: descriptor.schemaVersion,
    runId: descriptor.runId,
    exactRoot: descriptor.exactRoot,
    supervisorPid: descriptor.supervisorPid,
    createdAt: descriptor.createdAt,
  });
}

export function parseDescriptor(serialized: string): SupervisionDescriptor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new SupervisionError('descriptor_json', 'Supervisor descriptor is not valid JSON');
  }
  const descriptor = validateDescriptorShape(parsed);
  if (serializeDescriptor(descriptor) !== serialized) {
    throw new SupervisionError('descriptor_encoding', 'Supervisor descriptor encoding is not canonical');
  }
  return descriptor;
}

function markerContents(descriptor: SupervisionDescriptor): string {
  return `${serializeDescriptor(descriptor)}\n`;
}

function assertMarker(
  run: Pick<OwnedRunRoot, 'exactRoot' | 'descriptor'>,
  expectedIdentity?: PathIdentity,
): PathIdentity {
  const markerPath = join(run.exactRoot, RUN_MARKER_FILENAME);
  if (!entryExists(markerPath)) {
    throw new SupervisionError('marker_missing', 'SAMS test marker is missing');
  }
  assertCanonicalRegularFile(markerPath, 'SAMS test marker');
  if (!isDirectChild(run.exactRoot, markerPath)) {
    throw new SupervisionError('marker_containment', 'SAMS test marker is not a direct root child');
  }
  const identity = captureIdentity(markerPath);
  if (expectedIdentity && !sameIdentity(identity, expectedIdentity)) {
    throw new SupervisionError('marker_identity_changed', 'SAMS test marker identity changed');
  }
  if (readFileSync(markerPath, 'utf8') !== markerContents(run.descriptor)) {
    throw new SupervisionError('marker_mismatch', 'SAMS test marker does not match the supervisor descriptor');
  }
  return identity;
}

export function createOwnedRunRoot(
  onRootCreated?: (partial: PartialRunRoot) => void,
  supervisorPid = process.pid,
): OwnedRunRoot {
  const systemTemp = resolveSystemTemp();
  const namespace = ensureRunNamespace(systemTemp);
  const createdRoot = mkdtempSync(join(namespace, 'run-'));
  const partial = { systemTemp, namespace, exactRoot: createdRoot };
  onRootCreated?.(partial);
  const exactRoot = assertRunRootTopology(partial);
  const rootIdentity = captureIdentity(exactRoot);
  const descriptor: SupervisionDescriptor = {
    schemaVersion: SUPERVISION_SCHEMA_VERSION,
    runId: randomUUID(),
    exactRoot,
    supervisorPid,
    createdAt: new Date().toISOString(),
  };
  const run = { systemTemp, namespace, exactRoot, rootIdentity, descriptor };
  LIVE_CUSTODY.add(run);
  return run;
}

export function publishRunMarker(run: OwnedRunRoot): PublishedRun {
  assertRootCustody(run);
  const markerPath = join(run.exactRoot, RUN_MARKER_FILENAME);
  writeFileSync(markerPath, markerContents(run.descriptor), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  const markerIdentity = assertMarker(run);
  const published = { ...run, markerPath, markerIdentity };
  LIVE_CUSTODY.add(published);
  return published;
}

export function validateSupervisorDescriptor(
  serialized: string | undefined,
  expectedSupervisorPid = process.ppid,
  suppliedSystemTemp = process.env.SAMS_TEST_SYSTEM_TEMP_ROOT,
): ValidatedSupervisedRun {
  if (!serialized) {
    throw new SupervisionError(
      'descriptor_missing',
      'SAMS tests require the external supervisor; use `bun run test`',
    );
  }
  const descriptor = parseDescriptor(serialized);
  if (descriptor.supervisorPid !== expectedSupervisorPid) {
    throw new SupervisionError('descriptor_parent', 'Supervisor descriptor does not name the direct parent');
  }
  if (!suppliedSystemTemp) {
    throw new SupervisionError('system_temp_missing', 'Supervisor did not provide the system temp boundary');
  }
  const systemTemp = assertCanonicalDirectory(suppliedSystemTemp, 'Supervisor system temp root');
  const namespace = getRunNamespace(systemTemp);
  const partial = { systemTemp, namespace, exactRoot: descriptor.exactRoot };
  const exactRoot = assertRunRootTopology(partial);
  if (exactRoot !== descriptor.exactRoot) {
    throw new SupervisionError('descriptor_root', 'Supervisor descriptor root is not byte-canonical');
  }
  const markerPath = join(exactRoot, RUN_MARKER_FILENAME);
  assertMarker({ exactRoot, descriptor });
  return { ...partial, exactRoot, descriptor, markerPath };
}

export function revalidatePublishedRun(run: PublishedRun): void {
  assertRootCustody(run);
  if (join(run.exactRoot, RUN_MARKER_FILENAME) !== run.markerPath) {
    throw new SupervisionError('marker_path_changed', 'SAMS test marker path changed');
  }
  assertMarker(run, run.markerIdentity);
}

function errorCode(error: unknown): string {
  return normalizeInfrastructureError(error);
}

function restoreMarkerAfterPartialRemoval(run: PublishedRun): PublishedRun {
  assertRootCustody(run);
  if (entryExists(run.markerPath)) {
    assertMarker(run, run.markerIdentity);
    return run;
  }
  writeFileSync(run.markerPath, markerContents(run.descriptor), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  const restored = { ...run, markerIdentity: assertMarker(run) };
  LIVE_CUSTODY.add(restored);
  return restored;
}

export async function removeOwnedRun(
  authority: { kind: 'marked'; run: PublishedRun } | { kind: 'markerless'; run: OwnedRunRoot },
  operations: RemovalOperations = {},
): Promise<CleanupResult> {
  const remove = operations.remove ?? ((exactRoot: string) => {
    rmSync(exactRoot, { recursive: true, force: true, maxRetries: 0 });
  });
  const sleep = operations.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  const now = operations.now ?? Date.now;
  const startedAt = now();
  let attempts = 0;
  let markedRun = authority.kind === 'marked' ? authority.run : null;

  if (!LIVE_CUSTODY.has(authority.run)) {
    return { ok: false, attempts, retained: true, errorCode: 'custody_missing' };
  }

  try {
    if (!entryExists(authority.run.exactRoot)) {
      return { ok: true, attempts, retained: false };
    }
    if (markedRun) revalidatePublishedRun(markedRun);
    else assertRootCustody(authority.run);
  } catch (error) {
    return {
      ok: false,
      attempts,
      retained: entryExists(authority.run.exactRoot),
      errorCode: errorCode(error),
    };
  }

  for (let index = 0; index <= CLEANUP_RETRY_DELAYS_MS.length; index += 1) {
    let removalStarted = false;
    try {
      if (!entryExists(authority.run.exactRoot)) {
        return { ok: true, attempts, retained: false };
      }
      assertRootCustody(authority.run);
      // Every removal attempt starts from a currently valid marker. A marker
      // may be restored only after this validation passed and removal began.
      if (markedRun) assertMarker(markedRun, markedRun.markerIdentity);
      attempts += 1;
      removalStarted = true;
      remove(authority.run.exactRoot);
      if (entryExists(authority.run.exactRoot)) {
        throw new SupervisionError('root_retained', 'Runtime removal returned while the exact root remained');
      }
      return { ok: true, attempts, retained: false };
    } catch (error) {
      if (!entryExists(authority.run.exactRoot)) {
        return { ok: true, attempts, retained: false };
      }
      if (!removalStarted) {
        return {
          ok: false,
          attempts,
          retained: true,
          errorCode: errorCode(error),
        };
      }
      if (markedRun) {
        try {
          markedRun = restoreMarkerAfterPartialRemoval(markedRun);
        } catch (markerError) {
          return {
            ok: false,
            attempts,
            retained: true,
            errorCode: `marker_restore_${errorCode(markerError)}`,
          };
        }
      }
      const code = errorCode(error);
      const delay = CLEANUP_RETRY_DELAYS_MS[index];
      // A slow synchronous removal cannot be interrupted, but once it returns
      // its elapsed time prevents any further retry or configured sleep.
      const elapsedAfterRemoval = now() - startedAt;
      if (!delay
        || !RETRYABLE_REMOVAL_CODES.has(code)
        || elapsedAfterRemoval >= CLEANUP_RETRY_BUDGET_MS
        || elapsedAfterRemoval + delay > CLEANUP_RETRY_BUDGET_MS) {
        return { ok: false, attempts, retained: true, errorCode: code };
      }
      await sleep(delay);
      // Scheduler overshoot must not authorize another removal attempt.
      if (now() - startedAt >= CLEANUP_RETRY_BUDGET_MS) {
        return { ok: false, attempts, retained: true, errorCode: code };
      }
    }
  }
  return { ok: false, attempts, retained: true, errorCode: 'cleanup_exhausted' };
}

export function normalizeInfrastructureError(error: unknown): string {
  try {
    if (error instanceof SupervisionError) return error.code;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === 'string' && code) return code;
    if (error instanceof Error && error.name) return error.name;
  } catch {
    // Hostile or exotic thrown values may expose throwing prototype/name/code
    // traps. Reporting must never replace the authoritative supervisor result.
  }
  return 'unknown_error';
}

export function structuredLine(prefix: string, record: Record<string, unknown>): string {
  return `${prefix}${JSON.stringify(record)}\n`;
}
