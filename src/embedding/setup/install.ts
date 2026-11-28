/** CP-stm-097 B §5.4: the install job — claim, job record, staging, verified download or copy, engine assembly and
 * placement, forced detection, model placement, receipt, cancel. One writer per model folder M. */
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { brokerJoinOnly } from '../broker/runtime-root.js';
import { llamaBuildFor, type LlamaProvider } from '../../core/model-artifact-data.js';
import { linuxGpuSetupAction, MODEL_SETUP_CAUSES } from '../visibility.js';
import { verifyModelArtifactSubset, writeModelArtifactReceipt, type ArtifactStamp, type ModelArtifact } from '../../core/model-artifacts.js';
import { measureCudaGpu, measureVulkanGpu } from '../gpu-detection.js';
import { readDefaultSelectionFacts } from '../default-selection.js';
import { engineRegularBytes, optionFiles, stagedCredit, sumBytes, type SetupOption, type SetupSource } from './catalog.js';
import { downloadVerified, SetupFetchError, type FetchFailureCause } from './fetch.js';
import { SetupArchiveError } from './zip.js';
import { freeBytes } from './probe.js';
import {
  createClaim, currentOwner, isFinal, jobStaging, latestClaim, latestJobView, readJob, setupDirectory, stagingRoot, writeJob,
  type ClaimRecord, type FinalState, type JobPhase, type JobRecord, type SetupOwner,
} from './jobs.js';
import { assembleLinuxEngine, assembleWindowsEngine, checkEngineDirectory, noHardLinks, placeEngine, placeFile, providerReceiptPaths,
  placementOps, realDirectories, requireHardLinks, SetupStop } from './place.js';
import { cuda0Device } from '../default-selection.js';
import type { PlannedOption } from './plan.js';

const GIB = 1024 ** 3;
/** What each download failure means for the user's next step (§5.11). Fixed text: no URL, path or error message. */
const FETCH_CAUSE_TEXT: Readonly<Record<FetchFailureCause, string>> = {
  source_mismatch: 'the download source no longer matches SAMS\'s pins (size, range, encoding or redirect); install from retained files with from, or update SAMS',
  source_unavailable: 'the download source refused the request or no longer has the file; install from retained files with from, or update SAMS',
  proxy_refused: 'the proxy refused the connection (HTTP 407): check the user and password in HTTPS_PROXY; NTLM, Negotiate, SOCKS and PAC proxies are not supported, so install from files obtained elsewhere with from',
  network: 'the download kept failing after three retries; the partial is kept, so run install again to resume. Behind a proxy the service must start with HTTPS_PROXY set (HTTP_PROXY does not apply)',
  insufficient_space: 'the disk filled; the partial is kept',
  integrity_mismatch: 'a download failed its pinned digest twice and was not placed (files placed earlier in this job stay); install from retained files with from, or update SAMS',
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
  /** Every file is placed: a cancel is too late (audit R2-05). */
  late?: boolean;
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

/** Admissions in progress in this process, per model folder: reserved before the first await, so a second call
 * cannot read this process's new claim as owned by a dead job (audit M01). */
const ADMITTING = Symbol.for('sams.cp097b.model-setup.admitting');
function admitting(): Map<string, { digest: string; settled: Promise<StartResult> }> {
  const holder = globalThis as unknown as Record<symbol, Map<string, { digest: string; settled: Promise<StartResult> }> | undefined>;
  return holder[ADMITTING] ??= new Map();
}

/** Claims M and starts the job in the background; returns once the job is admitted (or refused), not when it ends. */
export async function startInstall(request: InstallRequest, signal?: AbortSignal): Promise<StartResult> {
  const digest = planDigest(request), key = slotKey(request.modelsRoot);
  // A join-only home borrows another home's model folder and never writes it (porter Q5).
  const joinOnly = brokerJoinOnly(request.environment);
  if (joinOnly) throw new SetupStop('join_only', joinOnly === 'invalid' ? 'SAMS_BROKER_JOIN_ONLY must be unset, empty or exactly 1' : 'SAMS_BROKER_JOIN_ONLY=1');
  const running = jobs().get(key);
  if (running) return running.digest === digest ? { kind: 'joined', job: running }
    : { kind: 'busy', detail: `job ${running.id} (${running.option}) is running in this service` };
  const pending = admitting().get(key);
  if (pending) {
    if (pending.digest !== digest) return { kind: 'busy', detail: 'another install is being admitted for this model folder in this service' };
    const result = await pending.settled;
    return result.kind === 'started' ? { kind: 'joined', job: result.job } : result;
  }
  const settled = admit(request, digest, key, signal);
  admitting().set(key, { digest, settled });
  try { return await settled; } finally { admitting().delete(key); }
}

async function admit(request: InstallRequest, digest: string, key: string, signal?: AbortSignal): Promise<StartResult> {
  signal?.throwIfAborted(); // nothing, not even .sams-setup, is created for a call already cancelled (audit R2-11)
  if (request.from) {
    // Files from elsewhere are copied in, never moved; a folder inside setup's own tree is refused (audit M03).
    const inside = relative(slotKey(setupDirectory(request.modelsRoot)), slotKey(request.from));
    if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
      throw new SetupStop('source_unavailable', 'the from folder is inside the model folder\'s .sams-setup');
    }
  }
  await realDirectories(request.modelsRoot, '.sams-setup').catch(async error => {
    // M itself may not exist yet on a cold computer.
    if (error instanceof SetupStop) throw error;
    await mkdir(request.modelsRoot, { recursive: true });
    await realDirectories(request.modelsRoot, '.sams-setup');
  });
  // Claims are published by hard link, so the claim's own link is the hard-link check: a file system without them
  // gets the typed refusal and the manual procedure, and no claim exists (audit R2-06). No shared probe file is made
  // before arbitration, where two contenders could remove each other's (delta audit D-01).
  const owner = await currentOwner(); // this process, which liveness checks compare against
  const id = crypto.randomUUID();
  let claim: ClaimRecord | null = null;
  for (let attempt = 0; attempt < 8 && !claim; attempt++) {
    signal?.throwIfAborted(); // a caller cancelled before admission starts nothing
    const view = await latestClaim(request.modelsRoot, inProcess).catch(() => null);
    if (!view) return { kind: 'busy', detail: 'the model folder\'s setup claims cannot be listed, so another setup may hold it' };
    if (view.kind === 'held') {
      if (view.claim?.planDigest === digest && view.job) return { kind: 'claimed_elsewhere', holder: view.job,
        detail: `the same install is already running elsewhere (job ${view.job.id}); its progress is shown below` };
      return { kind: 'claimed_elsewhere', holder: view.job, detail: view.claim
        ? `job ${view.claim.jobId} (${view.claim.option}), started ${new Date(view.claim.startedAtMs).toISOString()} by process ${view.claim.owner.pid} on ${view.claim.owner.host} (${view.claim.owner.platform}), holds this model folder`
        : `claim-${view.n}.json cannot be read, so its owner cannot be established` };
    }
    const n = view.kind === 'none' ? 0 : view.n + 1;
    const candidate: ClaimRecord = { schema: 'sams.model-setup.claim/1', n, jobId: id, planDigest: digest, option: request.option.id, owner, startedAtMs: Date.now() };
    signal?.throwIfAborted();
    const created = await createClaim(request.modelsRoot, candidate, (a, b) => placementOps.link(a, b)).catch(error => {
      if (noHardLinks(error)) throw new SetupStop('no_safe_placement', 'the model folder\'s file system cannot make hard links; docs/model-setup.md ("No safe placement") gives the manual procedure');
      throw error;
    });
    if (created) claim = candidate;
  }
  if (!claim) return { kind: 'busy', detail: 'other setups keep taking the claim; try again' };
  // Published claim: from here the job owns it, so a late cancellation of the caller cancels the job itself.
  const abort = new AbortController();
  if (signal?.aborted) abort.abort(signal.reason);
  const handle: JobHandle = { id, digest, modelsRoot: request.modelsRoot, option: request.option.id, abort,
    progress: { phase: 'starting', bytesDone: 0, bytesTotal: 0 }, done: undefined as unknown as Promise<JobRecord> };
  jobs().set(key, handle);
  unwritten().delete(key);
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
  /** Set once model files start moving into M: a cancel after this leaves verified files in place. */
  placing?: boolean;
  /** Model files placed by this job, for the cancelled outcome. */
  placed?: number;
  /** Every file is in M: a cancel no longer stops the job (audit R2-05). */
  tooLate?: boolean;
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
    if (ctx.signal.aborted && !ctx.tooLate) final = { state: 'cancelled', outcome: ctx.placing
      ? `Cancelled during placement: ${ctx.placed ?? 0} of this job's model files were placed, are verified and stay in M; the rest were not placed. Run install again to finish.`
      : 'Cancelled. Partial downloads are kept; run install again to resume.' };
    else if (error instanceof SetupStop) final = { state: 'failed', cause: error.code, outcome: error.message };
    else if (error instanceof SetupFetchError) final = { state: 'failed', cause: error.cause, outcome: `${error.cause}: ${FETCH_CAUSE_TEXT[error.cause]}` };
    else if (error instanceof SetupArchiveError) final = { state: 'failed', cause: 'archive_layout', outcome: `archive_layout: ${error.detail}` };
    else if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') final = { state: 'failed', cause: 'insufficient_space', outcome: 'insufficient_space: the disk filled; the partial is kept' };
    // Fixed code only: raw error text can carry paths or a proxy URL.
    else {
      const code = (error as NodeJS.ErrnoException)?.code;
      final = { state: 'failed', cause: 'internal', outcome: `internal: ${typeof code === 'string' && /^E[A-Z0-9]{1,15}$/.test(code) ? code : 'error'}; `
        + 'files already placed stay verified in M and partial downloads are kept. Run install again; if it repeats, report it.' };
    }
  }
  // The final state is written last, after every write, extraction and child process of this job has settled. The
  // phase stays where the job stopped. If this record cannot be written, other processes keep seeing the claim held
  // until this process exits (then its owner is dead and the claim settles); say so rather than report success.
  // A failed terminal write is retried a bounded number of times (a transient share or permission error); if it still
  // fails the result is a typed non-success for the CLI and this process's status (audit R2-01).
  let written = false;
  for (const delay of [0, 250, 1000]) {
    if (delay) await Bun.sleep(delay);
    written = await update(ctx, { state: final.state, ...(final.cause ? { cause: final.cause } : {}), outcome: final.outcome })
      .then(() => true, () => false);
    if (written) break;
  }
  if (!written) {
    ctx.record = { ...ctx.record, recordUnwritten: true, outcome: `${final.outcome} The job record could not be written (record_unwritten): `
      + 'other services and the CLI see this model folder as busy until this process exits; run check again afterwards.' };
    unwritten().set(slotKey(M), ctx.record);
  }
  return ctx.record;
}
/** Final results this process could not write, per model folder, shown by this process's check and status. */
const UNWRITTEN = Symbol.for('sams.cp097b.model-setup.unwritten');
function unwritten(): Map<string, JobRecord> {
  const holder = globalThis as unknown as Record<symbol, Map<string, JobRecord> | undefined>;
  return holder[UNWRITTEN] ??= new Map();
}
export const unwrittenFinal = (modelsRoot: string): JobRecord | undefined => unwritten().get(slotKey(modelsRoot));
/** The newest job for check, status and the CLI: this process's unwritten final result where it is that job. */
export async function currentJobView(modelsRoot: string): Promise<{ readonly job: JobRecord; readonly display: string } | null> {
  const view = await latestJobView(modelsRoot, inProcess).catch(() => null);
  const lost = unwrittenFinal(modelsRoot);
  if (lost && (!view || view.job.id === lost.id)) return { job: lost, display: `${lost.state}, record_unwritten` };
  return view;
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
  // A pinned model path already holding something of another size or type stops before any transfer (audit M06).
  for (const source of option.models) {
    const info = await lstat(join(M, source.artifact.path)).catch(() => null);
    if (info && (!info.isFile() || info.size !== source.artifact.bytes)) throw new SetupStop('existing_differs', source.artifact.path);
  }

  let engineMissing = false;
  if (engine) {
    const missing = engineMissing = (await Promise.all(engine.files.map(present))).some(p => !p);
    // A complete-looking engine folder is checked for exactly the pinned names, types and links before detection
    // runs from it: ggml loads any backend library it finds there (audit M06). Content is verified by detection.
    if (!missing) await checkEngineDirectory(M, engine);
    if (missing) {
      await update(ctx, { phase: 'engine_download' });
      const archives = engine.archives;
      const total = sumBytes(archives.map(s => s.artifact));
      // An adopted predecessor's extraction output is disposable: cleared before budgeting its replacement, while
      // resumable downloads stay (audit R2-02). The whole engine is reassembled in staging, each regular file once.
      await rm(join(ctx.root, ...engine.directory.split('/')), { recursive: true, force: true });
      await rm(join(ctx.staging, 'extract'), { recursive: true, force: true, maxRetries: 5 });
      await requireSpace(ctx, await remainingBytes(ctx, archives) + engineRegularBytes(engine));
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
      ctx.placing = true;
      for (const [name, stamp] of await placeEngine(M, engine, ctx.root, staged, ctx.signal)) engineStamps.set(name, stamp);
      ctx.placing = false;
      for (const path of paths.values()) await unlink(path).catch(() => {});
    }
  }

  let edits = request.planned.edits;
  if (engine) {
    // Detection runs from the engine this job installed or found before any model transfer, so a broken runtime is
    // never vouched for by an older success (audit M10). An option already complete transfers nothing: there, as
    // §5.3 says, detection runs only if this boot has no record (audit R2-04). The model download waits on it.
    const nothingToTransfer = !engineMissing && !(await Promise.all(option.models.map(s => present(s.artifact)))).includes(false);
    // The ordinary (unforced) check is taken only where this boot already holds a record of this build and backend;
    // otherwise detection's own skip, which does not compare builds, could stand on a record setup then rejects on
    // every retry (delta audit, R2-04).
    const recordStands = nothingToTransfer && !!currentBootRecord(request, engine.provider, 0);
    await update(ctx, { phase: 'detection' });
    const measure = engine.provider === 'llamacpp-vulkan' ? request.detect?.vulkan ?? measureVulkanGpu : request.detect?.cuda ?? measureCudaGpu;
    const since = Date.now();
    const check = await measure({ platform: request.platform, runtimeRoot: request.runtimeRoot, modelsRoot: M,
      environment: request.environment, signal: ctx.signal, force: !recordStands });
    ctx.signal.throwIfAborted();
    if (check === null) {
      // Skipped: for a forced check only a record published by a check that finished after this one began stands in
      // (another check of this boot was running); an older success does not (audit R2-04).
      if (!currentBootRecord(request, engine.provider, recordStands ? 0 : since)) {
        throw new SetupStop('detection_retry', 'detection did not run (another check holds this boot); run install again');
      }
    } else if (check.outcome !== 'measured') {
      const cause = check.cause ?? check.outcome;
      throw new SetupStop(`detection_failed:${cause}`, `detection_failed: ${detectionFailureText(request.platform, cause)} The engine is installed and kept; no model was downloaded.`);
    }
    if (option.kind === 'measure') {
      await rm(ctx.staging, { recursive: true, force: true });
      return { state: 'measured', outcome: 'Measured. Run check to see the options this measurement allows.' };
    }
    const after = await request.replan();
    if (decisionNeeded(request.planned, after)) {
      // The claim settles, but resumable downloads adopted from an earlier job of this plan stay for the next
      // identical install; only disposable extraction output goes (audit R2-08).
      await rm(ctx.root, { recursive: true, force: true });
      await rm(join(ctx.staging, 'extract'), { recursive: true, force: true, maxRetries: 5 });
      // downloads/ is never removed recursively here: an unlistable folder is kept, and an empty one goes only by
      // non-recursive removals, which fail rather than delete anything that appeared (delta audit, R2-08).
      const kept = await readdir(ctx.downloads).catch(() => null);
      if (kept?.length === 0) await rmdir(ctx.downloads).then(() => rmdir(ctx.staging)).catch(() => {});
      return { state: 'needs_decision', outcome: `The measured computer changes this choice: ${after.unavailable ?? after.blocked ?? after.outcome}. Run check and install the option chosen.`
        + (kept?.length !== 0 ? ' Partial downloads are kept for the same install.' : '') };
    }
    edits = after.edits; // the measured computer's own key edits, which decisionNeeded found unchanged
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
    ctx.signal.throwIfAborted(); // a cancel up to here leaves M without this option's model files
    ctx.placing = true;
    await update(ctx, { phase: 'model_placement' });
    // A cancel during placement stops before the next file; files already placed are verified and stay. Once the
    // last file is placed the cancel is too late and the job reports what it installed (audit R2-05).
    for (const [source, path] of obtained) {
      ctx.signal.throwIfAborted();
      const stagedStat = await stat(path, { bigint: true });
      const placed = await placeFile(M, source.artifact, path, { ...source.artifact, mtimeNs: stagedStat.mtimeNs.toString() },
        modelReceipts, ctx.signal);
      modelStamps.set(source.artifact.path, placed.stamp);
      ctx.placed = (ctx.placed ?? 0) + 1;
    }
    // A cancel that arrived during the last placement is still observed, before the job declares it too late; the
    // placed files stay, verified, and a new install finishes from them (delta audit, R2-05).
    ctx.signal.throwIfAborted();
  }
  // From here a cancel is too late: every file is in M, and the receipt and cleanup finish without the signal.
  ctx.tooLate = ctx.handle.late = true;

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
      const check = await verifyModelArtifactSubset(M, [artifact], { receiptPaths: receipts });
      if (!check.ok) throw new SetupStop('existing_differs', artifact.path);
      stamps.push(check.receipt.files[0]!);
    }
    // An existing receipt that already lists exactly these stamps is left alone (audit M05); otherwise the receipt,
    // SAMS's own metadata, is replaced atomically by the service's own writer.
    const receiptPath = join(M, option.receipt.path);
    if (complete && await receiptMatches(receiptPath, stamps)) { /* unchanged */ }
    else if (!complete || !await writeModelArtifactReceipt(receiptPath, stamps)) {
      receiptNote = ' receipt_unwritten: the first start hashes the files once.';
    }
  }
  // Placed files stay placed: a cancel from here on still reports what is in M.
  await update(ctx, { phase: 'finishing' });
  await rm(ctx.staging, { recursive: true, force: true });
  const after = edits.length
    ? ` Then make this configuration change, with the user's consent: ${edits.map(e => e.value === undefined ? `remove ${e.key} from ${e.file}` : `set ${e.key} to "${e.value}" in ${e.file}`).join('; ')}.`
    : '';
  return { state: 'installed', outcome: `Installed ${option.id} (${files.length} files).${after} A coordinated OpenCode service restart applies it.${receiptNote}` };
}
/** Bytes still to obtain for these sources, counting files already in this job's downloads/ once: a network job
 * resumes partials; a from job reuses only complete copies and copies an incomplete one from zero (audit R2-02).
 * The same rule prices the plan (stagedCredit). */
async function remainingBytes(ctx: JobContext, sources: readonly SetupSource[]): Promise<number> {
  let total = 0;
  for (const source of sources) {
    const complete = await stat(join(ctx.downloads, source.name)).catch(() => null);
    const partial = complete ? null : await stat(join(ctx.downloads, `${source.name}.part`)).catch(() => null);
    total += Math.max(0, source.artifact.bytes - stagedCredit(source.artifact.bytes, complete?.isFile() ? complete.size : null,
      partial?.isFile() ? partial.size : null, !!ctx.request.from));
  }
  return total;
}


async function receiptMatches(path: string, stamps: readonly ArtifactStamp[]): Promise<boolean> {
  const key = (s: ArtifactStamp) => `${s.path}\u0000${s.bytes}\u0000${s.sha256}\u0000${s.mtimeNs}`;
  try {
    const existing = JSON.parse(await readFile(path, 'utf8')) as { version?: unknown; files?: ArtifactStamp[] };
    if (existing.version !== 1 || !Array.isArray(existing.files) || existing.files.length !== stamps.length) return false;
    const want = new Set(stamps.map(key));
    return existing.files.every(file => want.has(key(file)));
  } catch { return false; }
}
/** Stands in for a skipped detection: this boot, this pinned build, measured at or after `sinceMs` (0 when this
 * option transfers nothing), and CUDA0 for CUDA or a Vulkan device for Vulkan (audit R2-04). */
function currentBootRecord(request: InstallRequest, provider: string, sinceMs: number): boolean {
  const facts = readDefaultSelectionFacts(request.platform, { environment: request.environment, runtimeRoot: request.runtimeRoot });
  const record = provider === 'llamacpp-vulkan' ? facts?.vulkanRecord : facts?.record;
  const build = llamaBuildFor(request.platform, provider as LlamaProvider);
  return record?.state === 'ok' && !!facts?.bootId && record.value.measuredBootId === facts.bootId
    && record.value.measuredBuild === `${build.tag}-${build.commit}` && record.value.measuredAtMs >= sinceMs
    && (provider === 'llamacpp-vulkan' ? record.value.devices.some(device => device.backend === 'Vulkan') : !!cuda0Device(record.value));
}
/** Fixed action text for a detection failure: the existing setup-refusal wording where SAMS has one (audit S01). */
const LINUX_DETECTION_ACTIONS = new Set(['system_config', 'runtime_library', 'device', 'artifact', 'identity_unavailable', 'record_unwritable']);
function detectionFailureText(platform: string, cause: string): string {
  if (platform === 'linux' && LINUX_DETECTION_ACTIONS.has(cause)) return linuxGpuSetupAction(cause);
  // SAMS-01 round 2: on Windows too an unusable broker folder (one SAMS refused and left unchanged
  // included) is a folder-access cause, never a driver or runtime one.
  if (cause === 'record_unwritable') return linuxGpuSetupAction(cause);
  const meaning = MODEL_SETUP_CAUSES[cause];
  return `${meaning ? `${meaning}. ` : ''}Fix the driver or runtime the cause names, then run install again.`;
}
/** needs_decision only when the measured computer no longer runs the choice, selects another backend or tier, or
 * needs a different configuration change from the one the user approved. */
export function decisionNeeded(before: PlannedOption, after: PlannedOption): boolean {
  if (after.unavailable || after.outcome === 'blocked') return true;
  if (before.outcome === 'runs_after_edits') {
    if (after.outcome === 'runs_after_edits') return JSON.stringify(after.edits) !== JSON.stringify(before.edits);
    return after.outcome !== 'runs_by_default';
  }
  if (before.outcome === 'provision_only') return false;
  return after.outcome !== 'runs_by_default';
}
export { setupDirectory };
