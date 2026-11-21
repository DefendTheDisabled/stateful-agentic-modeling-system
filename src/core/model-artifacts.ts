/** Pinned artifact verification. Pure supply records live in model-artifact-data;
 * re-export them unchanged so existing preparation/native importers keep their API. */
import { createHash } from 'node:crypto';
import { createReadStream, type BigIntStats } from 'node:fs';
import { lstat, readFile, readdir, readlink, stat, writeFile, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { samsDebug } from './debug.js';
import { QWEN3_8B_ARTIFACTS, modelArtifactReceiptPath, type ModelArtifact } from './model-artifact-data.js';
export * from './model-artifact-data.js';

export interface ArtifactStamp extends ModelArtifact { readonly mtimeNs: string }
export interface ModelArtifactReceipt { readonly version: 1; readonly files: readonly ArtifactStamp[] }
export type ArtifactVerification = {
  readonly ok: true; readonly receipt: ModelArtifactReceipt; readonly rehashed: number;
  /** A matching receipt is on disk (newly written or reused). False does not invalidate verified artifact bytes. */
  readonly receiptPersisted: boolean;
} | { readonly ok: false; readonly reason: 'artifact_absent' | 'artifact_size' | 'artifact_hash' | 'artifact_changed'; readonly path: string };
export interface ArtifactVerificationOptions {
  /** Compiled manifests only. Injection supports small deterministic fixtures without hashing an 8 GB model. */
  readonly artifacts?: readonly ModelArtifact[];
  readonly receiptPath?: string;
}
/** Diagnostic deduplication only; this never caches artifact validity or avoids a hash. */
const warnedReceiptWrites = new Set<string>();
function artifactPath(root: string, relative: string): string {
  if (isAbsolute(relative) || relative.split(/[\\/]/).some(part => part === '..' || part === '')) {
    throw new Error('CP108_INVALID_ARTIFACT_PATH');
  }
  return join(root, relative);
}
async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Preparation hashes every pinned byte; subsequent host/worker checks use the exact same verifier.
 * A receipt is a same-user performance shortcut, not an additional confidentiality/security boundary.
 */
export function prepareModelArtifacts(root: string, options: ArtifactVerificationOptions = {}): Promise<ArtifactVerification> {
  return checkModelArtifacts(root, options, true);
}
export function verifyModelArtifacts(root: string, options: ArtifactVerificationOptions = {}): Promise<ArtifactVerification> {
  return checkModelArtifacts(root, options, false);
}
async function checkModelArtifacts(root: string, options: ArtifactVerificationOptions, full: boolean): Promise<ArtifactVerification> {
  const artifacts = options.artifacts ?? QWEN3_8B_ARTIFACTS;
  const receiptPath = options.receiptPath ?? modelArtifactReceiptPath(root);
  let prior: ModelArtifactReceipt | null = null;
  if (!full) {
    try {
      const parsed = JSON.parse(await readFile(receiptPath, 'utf8'));
      if (parsed?.version === 1 && Array.isArray(parsed.files)) prior = parsed;
    } catch { /* Absent/malformed receipts require a full hash, not assumed validity. */ }
  }
  const files: ArtifactStamp[] = [];
  let rehashed = 0;
  for (const artifact of artifacts) {
    const path = artifactPath(root, artifact.path);
    let before: BigIntStats;
    try { before = await stat(path, { bigint: true }); }
    catch { return { ok: false, reason: 'artifact_absent', path: artifact.path }; }
    if (!before.isFile() || before.size !== BigInt(artifact.bytes)) return { ok: false, reason: 'artifact_size', path: artifact.path };
    const cached = prior?.files.find(f => f?.path === artifact.path);
    if (!cached || cached.bytes !== artifact.bytes || cached.sha256 !== artifact.sha256 || cached.mtimeNs !== before.mtimeNs.toString()) {
      let digest: string;
      try { digest = await hashFile(path); }
      catch { return { ok: false, reason: 'artifact_absent', path: artifact.path }; }
      rehashed++;
      if (digest !== artifact.sha256) return { ok: false, reason: 'artifact_hash', path: artifact.path };
      const after = await stat(path, { bigint: true }).catch(() => null);
      if (!after || before.size !== after.size || before.mtimeNs !== after.mtimeNs) return { ok: false, reason: 'artifact_changed', path: artifact.path };
    }
    files.push({ ...artifact, mtimeNs: before.mtimeNs.toString() });
  }
  const receipt: ModelArtifactReceipt = { version: 1, files };
  if (full || rehashed || prior?.files.length !== files.length) {
    if (!await writeModelArtifactReceipt(receiptPath, files)) return { ok: true, receipt, rehashed, receiptPersisted: false };
  }
  return { ok: true, receipt, rehashed, receiptPersisted: true };
}

/** Release item B (state-model:1456 #3): ggml loads the backend libraries it finds beside the running executable
 * (located through /proc/self/exe), and the bundle's RUNPATH $ORIGIN resolves NEEDED libraries there before system
 * ones. So the executable's directory must hold exactly the pinned names of that directory; any other entry, of
 * any type, refuses. The executable must be a regular file there (a link would move /proc/self/exe elsewhere), and
 * a pinned SONAME link may only name another pinned entry of the same directory, so the loaded closure stays in
 * it. The pinned files' bytes are verified separately, by the same artifact list. Callers apply this on Linux only.
 */
export async function bundleDirectoryHoldsOnlyPinned(root: string, artifacts: readonly ModelArtifact[], executable: string): Promise<boolean> {
  const directory = dirname(executable);
  const pinned = new Set(artifacts.map(artifact => artifactPath(root, artifact.path))
    .filter(path => dirname(path) === directory).map(path => basename(path)));
  if (!pinned.has(basename(executable))) return false;
  try {
    const names = await readdir(directory);
    if (names.length !== pinned.size || !names.every(name => pinned.has(name))) return false;
    for (const name of names) {
      const entry = await lstat(join(directory, name));
      if (entry.isFile()) continue;
      if (!entry.isSymbolicLink() || name === basename(executable)) return false;
      const target = await readlink(join(directory, name));
      if (target.includes('/') || !pinned.has(target)) return false;
    }
    return true;
  } catch { return false; }
}

/** The one receipt writer (CP-stm-097 B factors it out for setup): temporary file, then an atomic rename.
 * Callers pass stamps from their own verification of the same files; a failure warns once and returns false. */
export async function writeModelArtifactReceipt(receiptPath: string, stamps: readonly ArtifactStamp[]): Promise<boolean> {
  const temporary = `${receiptPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, files: stamps } satisfies ModelArtifactReceipt) + '\n', { flag: 'wx' });
    await rename(temporary, receiptPath);
    return true;
  } catch {
    await unlink(temporary).catch(() => {});
    if (!warnedReceiptWrites.has(receiptPath)) {
      warnedReceiptWrites.add(receiptPath);
      samsDebug.warn('model-artifacts', 'Verified artifacts have no new receipt; later starts will rehash', { reason: 'receipt_unwritable' });
    }
    return false;
  }
}

/** CP-stm-121: check only the bytes a model-free device probe executes. Never publish a
 * subset receipt over the full model receipt, and never inspect or hash the GGUF.
 */
export async function verifyModelArtifactSubset(root: string, artifacts: readonly ModelArtifact[],
  options: { readonly receiptPath?: string; readonly receiptPaths?: readonly string[]; readonly signal?: AbortSignal } = {}): Promise<ArtifactVerification> {
  let prior: ModelArtifactReceipt | null = null;
  for (const receiptPath of options.receiptPath != null ? [options.receiptPath] : options.receiptPaths ?? [modelArtifactReceiptPath(root)]) {
    options.signal?.throwIfAborted();
    try {
      const parsed = JSON.parse(await readFile(receiptPath, 'utf8'));
      if (parsed?.version === 1 && Array.isArray(parsed.files) && artifacts.every(a => parsed.files.some((f: ArtifactStamp) =>
        f?.path === a.path && f.bytes === a.bytes && f.sha256 === a.sha256 && typeof f.mtimeNs === 'string'))) { prior = parsed; break; }
    } catch { /* Read-only: try the next whole-bundle receipt; never publish a subset receipt. */ }
  }
  const files: ArtifactStamp[] = [];
  let rehashed = 0;
  for (const artifact of artifacts) {
    options.signal?.throwIfAborted();
    const path = artifactPath(root, artifact.path);
    const before = await stat(path, { bigint: true }).catch(() => null);
    if (!before) return { ok: false, reason: 'artifact_absent', path: artifact.path };
    if (!before.isFile() || before.size !== BigInt(artifact.bytes)) return { ok: false, reason: 'artifact_size', path: artifact.path };
    const cached = prior?.files.find(f => f?.path === artifact.path);
    if (!cached || cached.bytes !== artifact.bytes || cached.sha256 !== artifact.sha256 || cached.mtimeNs !== before.mtimeNs.toString()) {
      let digest: string;
      try { digest = await hashFile(path); } catch { return { ok: false, reason: 'artifact_absent', path: artifact.path }; }
      rehashed++;
      if (digest !== artifact.sha256) return { ok: false, reason: 'artifact_hash', path: artifact.path };
      const after = await stat(path, { bigint: true }).catch(() => null);
      if (!after || before.size !== after.size || before.mtimeNs !== after.mtimeNs) return { ok: false, reason: 'artifact_changed', path: artifact.path };
    }
    files.push({ ...artifact, mtimeNs: before.mtimeNs.toString() });
  }
  options.signal?.throwIfAborted();
  return { ok: true, receipt: { version: 1, files }, rehashed, receiptPersisted: prior !== null && rehashed === 0 };
}
