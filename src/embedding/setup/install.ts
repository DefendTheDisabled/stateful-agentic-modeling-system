/** CP-stm-097 B §5.4: the install job — claim, job record, staging, verified download or copy, engine assembly and
 * placement, forced detection, model placement, receipt, cancel. One writer per model folder M. */
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { brokerJoinOnly } from '../broker/runtime-root.js';
import { verifyModelArtifactSubset, writeModelArtifactReceipt, type ArtifactStamp, type ModelArtifact } from '../../core/model-artifacts.js';
import { measureCudaGpu, measureVulkanGpu } from '../gpu-detection.js';
import { readDefaultSelectionFacts } from '../default-selection.js';
import { optionFiles, sumBytes, type SetupOption, type SetupSource } from './catalog.js';
import { downloadVerified, SetupFetchError, type FetchFailureCause } from './fetch.js';
import { SetupArchiveError } from './zip.js';
import { freeBytes } from './probe.js';
import {
  createClaim, currentOwner, isFinal, jobStaging, latestClaim, readJob, setupDirectory, stagingRoot, writeJob,
  type ClaimRecord, type FinalState, type JobPhase, type JobRecord, type SetupOwner,
} from './jobs.js';
import { assembleLinuxEngine, assembleWindowsEngine, placeEngine, placeFile, providerReceiptPaths, realDirectories,
  requireHardLinks, SetupStop } from './place.js';
import type { PlannedOption } from './plan.js';

const GIB = 1024 ** 3;
/** What each download failure means for the user's next step (§5.11). Fixed text: no URL, path or error message. */
const FETCH_CAUSE_TEXT: Readonly<Record<FetchFailureCause, string>> = {
  source_mismatch: 'the download source no longer matches SAMS\'s pins (size, range, encoding or redirect); install from retained files with from, or update SAMS',
  source_unavailable: 'the download source refused the request or no longer has the file; install from retained files with from, or update SAMS',
  proxy_refused: 'the proxy refused the connection (HTTP 407): check the user and password in HTTPS_PROXY; NTLM, Negotiate, SOCKS and PAC proxies are not supported, so install from files obtained elsewhere with from',
  network: 'the download kept failing after three retries; the partial is kept, so run install again to resume. Behind a proxy the service must start with HTTPS_PROXY set (HTTP_PROXY does not apply)',
  insufficient_space: 'the disk filled; the partial is kept',
  integrity_mismatch: 'a file failed its pinned digest twice and nothing was placed; install from retained files with from, or update SAMS',
};
export interface InstallRequest {
  readonly option: SetupOption;
  readonly platform: 'win32' | 'linux';
  readonly modelsRoot: string;
  readonly runtimeRoot: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Absolute folder of files under their published names; no network request is made. */
  readonly from?: string;
  /** The option as planned before the install; detection's outcome is compared with it. */
  readonly planned: PlannedOption;
  /** Recomputes the option's outcome from the records detection has just written. */
  readonly replan: () => Promise<PlannedOption>;
  /** Test seams. */
  readonly download?: typeof downloadVerified;
  readonly detect?: { readonly cuda?: typeof measureCudaGpu; readonly vulkan?: typeof measureVulkanGpu };
}
export interface JobHandle {
  readonly id: string; readonly digest: string; readonly modelsRoot: string; readonly option: string;
  readonly abort: AbortController; readonly done: Promise<JobRecord>;
  progress: { phase: JobPhase; bytesDone: number; bytesTotal: number };
}
/** One running job per model folder per process, held outside any project activation: unloading a project does
 * not stop it; the service's exit does, and it never resumes without a new install (D5). */
const SLOT = Symbol.for('sams.cp097b.model-setup.jobs');
function jobs(): Map<string, JobHandle> {
  const holder = globalThis as unknown as Record<symbol, Map<string, JobHandle> | undefined>;
  return holder[SLOT] ??= new Map();
}
const slotKey = (modelsRoot: string) => process.platform === 'win32' ? resolve(modelsRoot).toLowerCase() : resolve(modelsRoot);
export const runningJob = (modelsRoot: string): JobHandle | undefined => jobs().get(slotKey(modelsRoot));
export const inProcess = (jobId: string): boolean => [...jobs().values()].some(job => job.id === jobId);

/** Same option, pins, roots and source mode (and folder) give the same digest; sizes and progress do not enter it. */
export function planDigest(request: Pick<InstallRequest, 'option' | 'platform' | 'modelsRoot' | 'runtimeRoot' | 'from'>): string {
  const { option } = request;
  const pins = [...(option.engine?.archives ?? []), ...option.models].map(s => [s.name, s.artifact.path, s.artifact.bytes, s.artifact.sha256]);
  return createHash('sha256').update(JSON.stringify({ option: option.id, platform: request.platform,
    modelsRoot: resolve(request.modelsRoot), runtimeRoot: resolve(request.runtimeRoot),
    source: request.from ? 'from' : 'network', from: request.from ? resolve(request.from) : null,
    pins, engine: option.engine?.files.map(f => [f.path, f.bytes, f.sha256]) ?? [] })).digest('hex');
}

export type StartResult =
  | { readonly kind: 'started'; readonly job: JobHandle }
  | { readonly kind: 'joined'; readonly job: JobHandle }
  | { readonly kind: 'busy'; readonly detail: string }
  | { readonly kind: 'claimed_elsewhere'; readonly detail: string; readonly holder: JobRecord | null };

/** Claims M and starts the job in the background; returns at once. */
export async function startInstall(request: InstallRequest): Promise<StartResult> {
  const digest = planDigest(request), key = slotKey(request.modelsRoot);
  // A join-only home borrows another home's model folder and never writes it (porter Q5).
  const joinOnly = brokerJoinOnly(request.environment);
  if (joinOnly) throw new SetupStop('join_only', joinOnly === 'invalid' ? 'SAMS_BROKER_JOIN_ONLY must be unset, empty or exactly 1' : 'SAMS_BROKER_JOIN_ONLY=1');
  const running = jobs().get(key);
  if (running) return running.digest === digest ? { kind: 'joined', job: running }
    : { kind: 'busy', detail: `job ${running.id} (${running.option}) is running in this service` };
  await realDirectories(request.modelsRoot, '.sams-setup').catch(async error => {
    // M itself may not exist yet on a cold computer.
    if (error instanceof SetupStop) throw error;
    await mkdir(request.modelsRoot, { recursive: true });
    await realDirectories(request.modelsRoot, '.sams-setup');
  });
  const owner = await currentOwner(); // this process, which liveness checks compare against
  const id = crypto.randomUUID();
  let claim: ClaimRecord | null = null;
  for (let attempt = 0; attempt < 8 && !claim; attempt++) {
    const view = await latestClaim(request.modelsRoot, inProcess);
    if (view.kind === 'held') {
      if (view.claim?.planDigest === digest && view.job) return { kind: 'claimed_elsewhere', holder: view.job,
        detail: `the same install is already running elsewhere (job ${view.job.id}); its progress is shown below` };
      return { kind: 'claimed_elsewhere', holder: view.job, detail: view.claim
        ? `job ${view.claim.jobId} (${view.claim.option}), started ${new Date(view.claim.startedAtMs).toISOString()} by process ${view.claim.owner.pid} on ${view.claim.owner.host} (${view.claim.owner.platform}), holds this model folder`
        : `claim-${view.n}.json cannot be read, so its owner cannot be established` };
    }
    const n = view.kind === 'none' ? 0 : view.n + 1;
    const candidate: ClaimRecord = { schema: 'sams.model-setup.claim/1', n, jobId: id, planDigest: digest, option: request.option.id, owner, startedAtMs: Date.now() };
    if (await createClaim(request.modelsRoot, candidate)) claim = candidate;
  }
  if (!claim) return { kind: 'busy', detail: 'other setups keep taking the claim; try again' };
  const abort = new AbortController();
  const handle: JobHandle = { id, digest, modelsRoot: request.modelsRoot, option: request.option.id, abort,
    progress: { phase: 'starting', bytesDone: 0, bytesTotal: 0 }, done: undefined as unknown as Promise<JobRecord> };
  jobs().set(key, handle);
  (handle as { done: Promise<JobRecord> }).done = runJob(request, claim, owner, handle).finally(() => {
    if (jobs().get(key) === handle) jobs().delete(key);
  });
  return { kind: 'started', job: handle };
}
/** Aborts only the named job; a successor never receives another job's cancellation. */
export function cancelJob(modelsRoot: string, id: string): JobHandle | null {
  const job = runningJob(modelsRoot);
  if (!job || job.id !== id) return null;
  job.abort.abort(new DOMException('cancelled', 'AbortError'));
  return job;
}

interface JobContext {
  readonly request: InstallRequest; readonly handle: JobHandle; readonly staging: string;
  readonly downloads: string; readonly root: string; readonly signal: AbortSignal;
  record: JobRecord;
  /** Record writes are serialized, so a late progress write can never land after the final state. */
  writes: Promise<void>;
}
function update(ctx: JobContext, change: Partial<Pick<JobRecord, 'phase' | 'bytesDone' | 'bytesTotal' | 'state' | 'cause' | 'outcome'>>): Promise<void> {
  ctx.record = { ...ctx.record, ...change, updatedAtMs: Date.now() };
  ctx.handle.progress = { phase: ctx.record.phase, bytesDone: ctx.record.bytesDone, bytesTotal: ctx.record.bytesTotal };
  const record = ctx.record;
  ctx.writes = ctx.writes.catch(() => {}).then(() => writeJob(ctx.request.modelsRoot, record));
  return ctx.writes;
}

async function runJob(request: InstallRequest, claim: ClaimRecord, owner: SetupOwner, handle: JobHandle): Promise<JobRecord> {
  const M = request.modelsRoot, staging = jobStaging(M, handle.id);
  const ctx: JobContext = { request, handle, staging, downloads: join(staging, 'downloads'), root: join(staging, 'root'),
    signal: handle.abort.signal, writes: Promise.resolve(), record: { schema: 'sams.model-setup.job/1', id: handle.id, claim: claim.n, option: request.option.id,
      planDigest: handle.digest, source: request.from ? 'from' : 'network', state: 'running', phase: 'starting',
      bytesDone: 0, bytesTotal: 0, startedAtMs: claim.startedAtMs, updatedAtMs: Date.now(), owner } };
  let final: { state: FinalState; cause?: string; outcome: string };
  try {
    await update(ctx, {});
    final = await install(ctx);
  } catch (error) {
    if (ctx.signal.aborted) final = { state: 'cancelled', outcome: 'Cancelled. Partial downloads are kept; run install again to resume.' };
    else if (error instanceof SetupStop) final = { state: 'failed', cause: error.code, outcome: error.message };
    else if (error instanceof SetupFetchError) final = { state: 'failed', cause: error.cause, outcome: `${error.cause}: ${FETCH_CAUSE_TEXT[error.cause]}` };
    else if (error instanceof SetupArchiveError) final = { state: 'failed', cause: 'archive_layout', outcome: `archive_layout: ${error.detail}` };
    else if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') final = { state: 'failed', cause: 'insufficient_space', outcome: 'insufficient_space: the disk filled; the partial is kept' };
    // Fixed code only: raw error text can carry paths or a proxy URL.
    else final = { state: 'failed', cause: 'internal', outcome: `internal: ${(error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name ?? 'error'}` };
  }
  // The final state is written last, after every write, extraction and child process of this job has settled.
  await update(ctx, { state: final.state, ...(final.cause ? { cause: final.cause } : {}), outcome: final.outcome, phase: 'finishing' })
    .catch(() => {});
  return ctx.record;
}

/** Adopt a settled predecessor's staging for the identical plan; this is how partial downloads resume. */
async function adoptStaging(ctx: JobContext): Promise<void> {
  const M = ctx.request.modelsRoot;
  await realDirectories(M, '.sams-setup/staging');
  const candidates: JobRecord[] = [];
  for (const name of await readdir(stagingRoot(M))) {
    if (name === ctx.handle.id) continue;
    const job = await readJob(M, name);
    // Every other claim is settled once this job holds the newest one; the record still must be this plan's.
    if (job && job.planDigest === ctx.handle.digest && (isFinal(job) || job.state === 'running')) candidates.push(job);
  }
  candidates.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const from = candidates[0];
  if (from) {
    const info = await lstat(jobStaging(M, from.id)).catch(() => null);
    if (info?.isDirectory() && !info.isSymbolicLink()) await rename(jobStaging(M, from.id), ctx.staging);
  }
  await mkdir(ctx.downloads, { recursive: true });
  await mkdir(ctx.root, { recursive: true });
  for (const dir of [ctx.staging, ctx.downloads, ctx.root]) {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new SetupStop('existing_differs', `${dir} is not a real directory`);
  }
  await requireHardLinks(ctx.staging);
}

async function requireSpace(ctx: JobContext, bytes: number): Promise<void> {
  const free = await freeBytes(ctx.request.modelsRoot);
  if (free !== null && free < bytes + GIB) {
    throw new SetupStop('insufficient_space', `needs ${(bytes + GIB).toLocaleString('en-US')} bytes free, ${free.toLocaleString('en-US')} available`);
  }
}
const verifyOne = (dir: string, artifact: ModelArtifact, signal: AbortSignal) =>
  verifyModelArtifactSubset(dir, [artifact], { receiptPaths: [], signal });
/** A source in downloads/ under its published name, verified; returns its path. */
async function obtain(ctx: JobContext, source: SetupSource, done: number, total: number): Promise<string> {
  const destination = join(ctx.downloads, source.name);
  const artifact: ModelArtifact = { ...source.artifact, path: source.name };
  const verify = async (path: string) => (await verifyModelArtifactSubset(ctx.downloads, [{ ...artifact, path: relative(ctx.downloads, path) }],
    { receiptPaths: [], signal: ctx.signal })).ok;
  if (ctx.request.from) {
    if ((await verifyOne(ctx.downloads, artifact, ctx.signal)).ok) return destination;
    const input = join(ctx.request.from, source.name);
    const info = await stat(input).catch(() => null);
    if (!info?.isFile() || info.size !== source.artifact.bytes) throw new SetupStop('source_unavailable', `${source.name} at its pinned size is not in the folder`);
    // A hard link cannot cross file systems and would tie M to the user's copy: copy, leaving the source untouched.
    const partial = `${destination}.part`;
    await unlink(partial).catch(() => {});
    await copyFile(input, partial, fsConstants.COPYFILE_EXCL);
    ctx.signal.throwIfAborted();
    await rename(partial, destination);
    if (!(await verifyOne(ctx.downloads, artifact, ctx.signal)).ok) throw new SetupStop('integrity_mismatch', source.name);
    await update(ctx, { bytesDone: done + source.artifact.bytes, bytesTotal: total });
    return destination;
  }
  let last = 0;
  await (ctx.request.download ?? downloadVerified)({ url: source.url, bytes: source.artifact.bytes, sha256: source.artifact.sha256 }, destination, {
    signal: ctx.signal, verify,
    onBytes: bytes => {
      ctx.handle.progress = { phase: ctx.record.phase, bytesDone: done + bytes, bytesTotal: total };
      const now = Date.now();
      if (now - last >= 30_000) { last = now; void update(ctx, { bytesDone: done + bytes, bytesTotal: total }).catch(() => {}); }
    },
  });
  await update(ctx, { bytesDone: done + source.artifact.bytes, bytesTotal: total });
  return destination;
}

/** The steps of §5.4, in order. Returns the final state; stops throw. */
async function install(ctx: JobContext): Promise<{ state: FinalState; outcome: string }> {
  const { request } = ctx, { option } = request, M = request.modelsRoot;
  await adoptStaging(ctx);
  const files = optionFiles(option);
  const present = async (artifact: ModelArtifact) => (await lstat(join(M, artifact.path)).catch(() => null)) !== null;
  const engine = option.engine;
  const engineStamps = new Map<string, ArtifactStamp | null>();
  let engineInstalledNow = false;

  if (engine) {
    const missing = (await Promise.all(engine.files.map(present))).some(p => !p);
    if (missing) {
      await update(ctx, { phase: 'engine_download' });
      const archives = engine.archives;
      const total = sumBytes(archives.map(s => s.artifact));
      await requireSpace(ctx, await remainingBytes(ctx, archives) + sumBytes(engine.files));
      const paths = new Map<string, string>();
      let done = 0;
      for (const source of archives) { paths.set(source.name, await obtain(ctx, source, done, total)); done += source.artifact.bytes; }
      await update(ctx, { phase: 'engine_assembly' });
      await rm(join(ctx.root, ...engine.directory.split('/')), { recursive: true, force: true });
      if (request.platform === 'linux') await assembleLinuxEngine(engine, paths, ctx.staging, ctx.root, ctx.signal);
      else await assembleWindowsEngine(engine, [...paths.values()], ctx.root, ctx.signal);
      // Names, types and hashes; a Linux link is checked through its chain to the pinned regular file.
      const assembled = await verifyModelArtifactSubset(ctx.root, engine.files, { receiptPaths: [], signal: ctx.signal });
      if (!assembled.ok) throw new SetupStop('archive_layout', `${assembled.path} differs from its pin`);
      const staged = new Map(assembled.receipt.files.map(stamp => [stamp.path.split('/').at(-1)!, stamp]));
      await update(ctx, { phase: 'engine_placement' });
      for (const [name, stamp] of await placeEngine(M, engine, ctx.root, staged, ctx.signal)) engineStamps.set(name, stamp);
      for (const path of paths.values()) await unlink(path).catch(() => {});
      engineInstalledNow = true;
    }
  }

  if (engine) {
    // Detection runs after every engine install, and for an installed option without its record (§5.3).
    const record = await detectionNeeded(ctx, engineInstalledNow);
    if (record) {
      await update(ctx, { phase: 'detection' });
      const measure = engine.provider === 'llamacpp-vulkan' ? request.detect?.vulkan ?? measureVulkanGpu : request.detect?.cuda ?? measureCudaGpu;
      const check = await measure({ platform: request.platform, runtimeRoot: request.runtimeRoot, modelsRoot: M,
        environment: request.environment, signal: ctx.signal, force: true });
      ctx.signal.throwIfAborted();
      if (check === null) {
        if (!currentBootRecord(request, engine.provider)) throw new SetupStop('detection_retry', 'detection did not run (another check holds this boot); run install again');
      } else if (check.outcome !== 'measured') {
        throw new SetupStop(`detection_failed:${check.cause ?? check.outcome}`, 'the engine is kept');
      }
    }
    if (option.kind === 'measure') return { state: 'measured', outcome: 'Measured. Run check to see the options this measurement allows.' };
    const after = await request.replan();
    if (decisionNeeded(request.planned, after)) {
      return { state: 'needs_decision', outcome: `The measured computer changes this choice: ${after.unavailable ?? after.blocked ?? after.outcome}. Run check and install the option chosen.` };
    }
  }

  // Steps 7–8: model files, staged and verified, then placed without replacing anything. A file already at its
  // pinned path is verified in place (an existing receipt spares an unchanged GGUF its hash), never assumed.
  const models = [];
  const modelStamps = new Map<string, ArtifactStamp | null>();
  const modelReceipts = engine ? providerReceiptPaths(M, engine.provider) : [];
  for (const source of option.models) {
    if (!await present(source.artifact)) { models.push(source); continue; }
    const check = await verifyModelArtifactSubset(M, [source.artifact], { receiptPaths: modelReceipts, signal: ctx.signal });
    if (!check.ok) throw new SetupStop('existing_differs', source.artifact.path);
    modelStamps.set(source.artifact.path, check.receipt.files[0]!);
  }
  if (models.length) {
    await update(ctx, { phase: 'model_download', bytesDone: 0, bytesTotal: 0 });
    const total = sumBytes(models.map(s => s.artifact));
    await requireSpace(ctx, await remainingBytes(ctx, models));
    let done = 0;
    const obtained: [SetupSource, string][] = [];
    for (const source of models) { obtained.push([source, await obtain(ctx, source, done, total)]); done += source.artifact.bytes; }
    await update(ctx, { phase: 'model_placement' });
    for (const [source, path] of obtained) {
      const stagedStat = await stat(path, { bigint: true });
      const placed = await placeFile(M, source.artifact, path, { ...source.artifact, mtimeNs: stagedStat.mtimeNs.toString() },
        modelReceipts, ctx.signal);
      modelStamps.set(source.artifact.path, placed.stamp);
    }
  }

  let receiptNote = '';
  if (option.receipt) {
    await update(ctx, { phase: 'receipt' });
    const stamps: ArtifactStamp[] = [];
    let complete = true;
    const receipts = providerReceiptPaths(M, engine!.provider);
    for (const artifact of option.receipt.artifacts) {
      const name = artifact.path.split('/').at(-1)!;
      const known = modelStamps.has(artifact.path) ? modelStamps.get(artifact.path) : engineStamps.get(name);
      if (known) { stamps.push(known); continue; }
      // A placed file whose identity was not confirmed: no receipt rather than a hash of up to 8 GB here.
      if (known === null) { complete = false; break; }
      // A reused file's stamp comes from its own in-place verification (existing receipts spare unchanged files a hash).
      const check = await verifyModelArtifactSubset(M, [artifact], { receiptPaths: receipts, signal: ctx.signal });
      if (!check.ok) throw new SetupStop('existing_differs', artifact.path);
      stamps.push(check.receipt.files[0]!);
    }
    if (!complete || !await writeModelArtifactReceipt(join(M, option.receipt.path), stamps)) {
      receiptNote = ' receipt_unwritten: the first start hashes the files once.';
    }
  }
  await update(ctx, { phase: 'finishing' });
  await rm(ctx.staging, { recursive: true, force: true });
  const after = request.planned.edits.length
    ? ` Then make this configuration change, with the user's consent: ${request.planned.edits.map(e => e.value === undefined ? `remove ${e.key} from ${e.file}` : `set ${e.key} to "${e.value}" in ${e.file}`).join('; ')}.`
    : '';
  return { state: 'installed', outcome: `Installed ${option.id} (${files.length} files).${after} A coordinated OpenCode service restart applies it.${receiptNote}` };
}
/** Bytes still to obtain for these sources, counting complete or partial files already in this job's downloads/. */
async function remainingBytes(ctx: JobContext, sources: readonly SetupSource[]): Promise<number> {
  let total = 0;
  for (const source of sources) {
    const done = await stat(join(ctx.downloads, source.name)).catch(() => stat(join(ctx.downloads, `${source.name}.part`))).catch(() => null);
    total += Math.max(0, source.artifact.bytes - (done?.isFile() ? Math.min(done.size, source.artifact.bytes) : 0));
  }
  return total;
}

function currentBootRecord(request: InstallRequest, provider: string): boolean {
  const facts = readDefaultSelectionFacts(request.platform, { environment: request.environment, runtimeRoot: request.runtimeRoot });
  const record = provider === 'llamacpp-vulkan' ? facts?.vulkanRecord : facts?.record;
  return record?.state === 'ok' && !!facts?.bootId && record.value.measuredBootId === facts.bootId && record.value.devices.length > 0;
}
async function detectionNeeded(ctx: JobContext, engineInstalledNow: boolean): Promise<boolean> {
  if (engineInstalledNow) return true;
  const { request } = ctx, facts = readDefaultSelectionFacts(request.platform, { environment: request.environment, runtimeRoot: request.runtimeRoot });
  const record = request.option.engine!.provider === 'llamacpp-vulkan' ? facts?.vulkanRecord : facts?.record;
  return record?.state !== 'ok';
}
/** needs_decision only when the measured computer no longer runs the choice, or selects another backend or tier. */
export function decisionNeeded(before: PlannedOption, after: PlannedOption): boolean {
  if (after.unavailable || after.outcome === 'blocked') return true;
  if (before.outcome === 'runs_after_edits') return after.outcome !== 'runs_after_edits' && after.outcome !== 'runs_by_default';
  if (before.outcome === 'provision_only') return false;
  return after.outcome !== 'runs_by_default';
}
export { setupDirectory };
