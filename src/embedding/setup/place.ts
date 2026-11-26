/** CP-stm-097 B §5.4 steps 5 and 8, §5.7: engine assembly in staging and no-replace placement in M.
 * Only verified bytes reach M. A file is placed by hard link, which creates its name only if nothing exists there;
 * there is no rename fallback, and nothing outside the job's staging is modified or deleted. */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rename, rm, stat, symlink, unlink, link, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyModelArtifactSubset, modelArtifactReceiptPath, LINUX_ARCHIVE_MEMBERS, type ArtifactStamp, type ModelArtifact,
  type LlamaProvider } from '../../core/model-artifacts.js';
import { LLAMA_MODELS } from '../llama-models.js';
import { LINUX_LINK_TARGETS, type SetupEngine } from './catalog.js';
import { extractZipMembers, listZipMembers } from './zip.js';

export type SetupCause = 'archive_layout' | 'existing_differs' | 'no_safe_placement' | 'insufficient_space' | 'integrity_mismatch'
  | 'source_mismatch' | 'source_unavailable' | 'proxy_refused' | 'network' | 'detection_retry' | 'needs_decision' | 'claimed_elsewhere' | 'busy'
  | 'join_only' | 'root_invalid' | 'internal' | `detection_failed:${string}`;
/** A stop with a fixed cause code and an optional short detail (pinned paths, never raw error text). */
export class SetupStop extends Error {
  constructor(readonly code: SetupCause, readonly detail?: string) { super(detail ? `${code}: ${detail}` : code); }
}
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL']);
/** The error codes a file system without hard links returns (FAT32, exFAT and some network shares). */
export const noHardLinks = (error: unknown): boolean => NO_HARD_LINKS.has((error as NodeJS.ErrnoException)?.code ?? '');
const NO_LINKS_DETAIL = 'the model folder\'s file system cannot make hard links; docs/model-setup.md ("No safe placement") gives the manual procedure';
/** Test seam for file systems this computer lacks (no hard links) and for identity races; production uses fs link. */
export const placementOps: { link: (existing: string, created: string) => Promise<void> } = { link };

/** Before anything is placed: M's file system must make hard links (staging is on it), else no_safe_placement with
 * nothing written outside M/.sams-setup. */
export async function requireHardLinks(stagingDir: string): Promise<void> {
  const probe = join(stagingDir, '.link-probe'), copy = `${probe}.2`;
  await rm(probe, { force: true }); await rm(copy, { force: true });
  await writeFile(probe, '');
  try { await placementOps.link(probe, copy); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && NO_HARD_LINKS.has(code)) throw new SetupStop('no_safe_placement', NO_LINKS_DETAIL);
    throw error;
  } finally { await rm(probe, { force: true }); await rm(copy, { force: true }); }
}

/** Every directory from just below `base` down to `directory` is a real directory, created when absent. */
export async function realDirectories(base: string, relative: string): Promise<void> {
  let current = base;
  for (const part of relative.split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; });
    if (!info) { await mkdir(current).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }); continue; }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new SetupStop('existing_differs', `${current} is not a real directory`);
  }
  const final = await lstat(current);
  if (final.isSymbolicLink() || !final.isDirectory()) throw new SetupStop('existing_differs', `${current} is not a real directory`);
}

/** Verify files in place without writing a receipt; existing tier receipts let unchanged files skip the hash. */
async function verifyInPlace(modelsRoot: string, artifacts: readonly ModelArtifact[], receiptPaths: readonly string[], signal?: AbortSignal) {
  return verifyModelArtifactSubset(modelsRoot, artifacts, { receiptPaths, signal });
}
/** Whole-bundle receipts of every tier for a provider: an installed engine verified under any tier skips its hash. */
export function providerReceiptPaths(modelsRoot: string, provider: LlamaProvider): string[] {
  return Object.keys(LLAMA_MODELS).map(manifest => modelArtifactReceiptPath(modelsRoot, manifest, provider));
}

/** Result of placing one verified staged file. stamp is null when the final name could not be shown to be the verified file. */
export interface Placed { readonly stamp: ArtifactStamp | null; readonly reused: boolean }
/** Step 8: link the staged file to its pinned path; reuse an existing equal file, stop on a different one. */
export async function placeFile(modelsRoot: string, artifact: ModelArtifact, staged: string, stagedStamp: ArtifactStamp,
  receiptPaths: readonly string[], signal?: AbortSignal): Promise<Placed> {
  const final = join(modelsRoot, artifact.path);
  await realDirectories(modelsRoot, dirname(artifact.path));
  try { await placementOps.link(staged, final); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      // Any existing entry, a dangling link included, is existing: hash it and reuse only an equal regular file.
      const existing = await lstat(final);
      if (!existing.isFile()) throw new SetupStop('existing_differs', artifact.path);
      const check = await verifyInPlace(modelsRoot, [artifact], receiptPaths, signal);
      if (!check.ok) throw new SetupStop('existing_differs', artifact.path);
      await unlink(staged).catch(() => {});
      return { stamp: check.receipt.files[0]!, reused: true };
    }
    if (code && NO_HARD_LINKS.has(code)) throw new SetupStop('no_safe_placement', artifact.path);
    throw error;
  }
  // The receipt stamp is bound to the verified bytes only when both names are the same file.
  const [placed, source] = await Promise.all([stat(final, { bigint: true }), stat(staged, { bigint: true })]);
  const same = placed.dev === source.dev && placed.ino === source.ino && placed.ino !== 0n
    && placed.size === BigInt(artifact.bytes) && placed.mtimeNs.toString() === stagedStamp.mtimeNs;
  await unlink(staged);
  return { stamp: same ? { ...artifact, mtimeNs: placed.mtimeNs.toString() } : null, reused: false };
}

/** Windows: stream each pinned member of the verified ZIPs into root/<build directory>/<name>. */
export async function assembleWindowsEngine(engine: SetupEngine, archivePaths: readonly string[], stagingRootDir: string, signal?: AbortSignal): Promise<void> {
  const members = await Promise.all(archivePaths.map(listZipMembers));
  const target = join(stagingRootDir, engine.directory);
  await mkdir(target, { recursive: true });
  const byArchive = archivePaths.map(() => [] as { name: string; bytes: number; destination: string }[]);
  for (const file of engine.files) {
    const name = basename(file.path), at = members.findIndex(set => set.has(name));
    if (at < 0) throw new SetupStop('archive_layout', `${name} is not in the pinned archives`);
    byArchive[at]!.push({ name, bytes: file.bytes, destination: join(target, name) });
  }
  for (const [i, path] of archivePaths.entries()) {
    signal?.throwIfAborted();
    if (byArchive[i]!.length) await extractZipMembers(path, byArchive[i]!, { signal });
  }
}

/** One tarball's pinned members into `out`, by a child process (extract-child.ts); a cancel kills it. Its stdin is a
 * pipe this process holds: if this process ends without a cancel (killed), the pipe ends and the child exits, so it
 * cannot keep writing after the job's claim is superseded (audit D2-01). */
async function extractInChild(archive: string, out: string, members: readonly string[], signal?: AbortSignal): Promise<void> {
  const script = fileURLToPath(new URL('./extract-child.ts', import.meta.url));
  signal?.throwIfAborted(); // a cancel during the folder's creation starts no child (final delta recheck)
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', script, archive, out,
    Buffer.from(JSON.stringify(members)).toString('base64url')],
    { cwd: out, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', windowsHide: true });
  const onAbort = () => child.kill();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const code = await child.exited;
    signal?.throwIfAborted();
    if (code !== 0) throw new SetupStop('archive_layout', `extracting ${basename(archive)} failed (exit ${code})`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { child.stdin.end(); } catch { /* already closed */ }
  }
}
/** Test seam: production extracts in a child process. */
export const extractionOps: { extract: (archive: string, out: string, members: readonly string[], signal?: AbortSignal) => Promise<void> } = { extract: extractInChild };

/** Linux: Bun.Archive extracts only the pinned members of both tarballs; setup maps them into one directory, where
 * the CUDA libraries sit beside libggml-cuda.so (RUNPATH $ORIGIN) and links stay relative within it. */
export async function assembleLinuxEngine(engine: SetupEngine, archivePaths: ReadonlyMap<string, string>, stagingDir: string,
  stagingRootDir: string, signal?: AbortSignal): Promise<void> {
  const target = join(stagingRootDir, engine.directory);
  await mkdir(target, { recursive: true });
  for (const [archive, path] of archivePaths) {
    signal?.throwIfAborted();
    // A folder of this extraction's own: no other job's extractor, even one still ending, resolves a path in it
    // (audit D2-01). The whole extract folder is cleared with the staging it belongs to.
    const out = join(stagingDir, 'extract', `${basename(archive).replace(/\.tar\.gz$/, '')}-${randomUUID()}`);
    await mkdir(out, { recursive: true });
    const members = LINUX_ARCHIVE_MEMBERS.filter(member => member.archive === archive).map(member => member.member);
    // Bun 1.4.2's Bun.Archive cannot read from a Bun.file (ReadError on Linux and Windows); it takes the bytes, so each
    // archive (the larger is 440 MB) is held in memory while it is extracted. In the service that blocked the event
    // loop for up to 392 ms, so a child process extracts and holds the bytes (event-loop bar; CP §12 item 8).
    await extractionOps.extract(path, out, members, signal);
    for (const member of LINUX_ARCHIVE_MEMBERS.filter(m => m.archive === archive)) {
      const source = join(out, ...member.member.split('/'));
      const info = await lstat(source).catch(() => null);
      if (!info) throw new SetupStop('archive_layout', `${member.member} is not in ${archive}`);
      if (member.link) {
        if (!info.isSymbolicLink() || await readlink(source) !== member.link) throw new SetupStop('archive_layout', `${member.member} is not the pinned link`);
        await symlink(member.link, join(target, member.name));
      } else {
        if (!info.isFile()) throw new SetupStop('archive_layout', `${member.member} is not a regular file`);
        await rename(source, join(target, member.name));
      }
    }
    await rm(out, { recursive: true, force: true, maxRetries: 5 });
  }
  // ggml loads every libggml-*.so it finds beside it: the directory must hold exactly the pinned names.
  const names = (await readdir(target)).sort(), pinned = engine.files.map(file => basename(file.path)).sort();
  if (names.length !== pinned.length || names.some((name, i) => name !== pinned[i])) throw new SetupStop('archive_layout', 'the assembled directory differs from the pinned set');
}

/** Pinned members whose name is a link, ordered so each link is created after its target (target before alias). */
function linkOrder(engine: SetupEngine): string[] {
  const depth = (name: string): number => { const next = LINUX_LINK_TARGETS.get(name); return next ? 1 + depth(next) : 0; };
  return engine.files.map(file => basename(file.path)).filter(name => LINUX_LINK_TARGETS.has(name)).sort((a, b) => depth(a) - depth(b));
}
const isExecutable = (mode: number) => (mode & 0o111) !== 0;

/** A complete existing engine folder, before detection runs from it (audit M06): exactly the pinned names, each a
 * regular file or its pinned relative link, Linux llama-server executable. Metadata only; detection and the receipt
 * step verify contents. Anything else stops with existing_differs and nothing is changed. */
export async function checkEngineDirectory(modelsRoot: string, engine: SetupEngine): Promise<void> {
  const directory = join(modelsRoot, engine.directory);
  await realDirectories(modelsRoot, engine.directory);
  const pinned = new Map(engine.files.map(file => [basename(file.path), file])), links = new Set(linkOrder(engine));
  const names = await readdir(directory);
  for (const name of names) {
    const pin = pinned.get(name), entry = pin ? await lstat(join(directory, name)) : null;
    const ok = !!entry && (links.has(name)
      ? entry.isSymbolicLink() && await readlink(join(directory, name)) === LINUX_LINK_TARGETS.get(name)
      : entry.isFile() && entry.size === pin!.bytes && (name !== 'llama-server' || isExecutable(entry.mode)));
    if (!ok) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
  }
  if (names.length !== pinned.size) throw new SetupStop('existing_differs', `${engine.directory} does not hold exactly the pinned files`);
}

/** Step 5's placement. Creates M/<build directory> exclusively, or checks every entry of an existing one (an
 * interrupted placement resumes); then adds only the missing members, regular files first and links after. */
export async function placeEngine(modelsRoot: string, engine: SetupEngine, stagingRootDir: string,
  staged: ReadonlyMap<string, ArtifactStamp>, signal?: AbortSignal): Promise<Map<string, ArtifactStamp | null>> {
  const directory = join(modelsRoot, engine.directory), stamps = new Map<string, ArtifactStamp | null>();
  const receipts = providerReceiptPaths(modelsRoot, engine.provider);
  await realDirectories(modelsRoot, dirname(engine.directory));
  const pinnedByName = new Map(engine.files.map(file => [basename(file.path), file]));
  const links = new Set(linkOrder(engine));
  try { await mkdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new SetupStop('existing_differs', engine.directory);
    for (const name of await readdir(directory)) {
      signal?.throwIfAborted();
      const pin = pinnedByName.get(name), path = join(directory, name);
      if (!pin) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) {
        const target = LINUX_LINK_TARGETS.get(name);
        if (!target || await readlink(path) !== target) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
        // A link whose target is not present yet is accepted only when that target is a pinned REGULAR file held
        // verified in staging. Staging also stamps alias names (the verifier follows them), so a missing alias target
        // is refused explicitly: SAMS creates targets before aliases, so only another writer leaves one (audit R2-07).
        const targetPresent = await lstat(join(directory, target)).then(() => true, () => false);
        if (!targetPresent && (links.has(target) || !staged.has(target))) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
        continue;
      }
      if (!entry.isFile() || links.has(name)) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
      // Only the Linux build pins an extensionless llama-server, which must keep its executable mode.
      if (name === 'llama-server' && !isExecutable(entry.mode)) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
      const check = await verifyInPlace(modelsRoot, [pin], receipts, signal);
      if (!check.ok) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
      stamps.set(name, check.receipt.files[0]!);
    }
  }
  for (const [name, pin] of pinnedByName) {
    if (links.has(name) || stamps.has(name)) continue;
    signal?.throwIfAborted();
    const stagedStamp = staged.get(name);
    if (!stagedStamp) throw new SetupStop('internal', `${name} was not staged`);
    const placed = await placeFile(modelsRoot, pin, join(stagingRootDir, ...pin.path.split('/')), stagedStamp, receipts, signal);
    stamps.set(name, placed.stamp);
  }
  for (const name of links) {
    signal?.throwIfAborted();
    const path = join(directory, name);
    const existing = await lstat(path).catch(() => null);
    if (!existing) await symlink(LINUX_LINK_TARGETS.get(name)!, path);
    // stat follows the chain to the pinned regular file; its stamp is the target's (verifyModelArtifactSubset does the same).
    const check = await verifyInPlace(modelsRoot, [pinnedByName.get(name)!], receipts, signal);
    if (!check.ok) throw new SetupStop('existing_differs', `${engine.directory}/${name}`);
    stamps.set(name, check.receipt.files[0]!);
  }
  return stamps;
}
