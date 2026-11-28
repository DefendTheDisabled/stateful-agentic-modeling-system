/** CP-stm-097 B: check / install / cancel over one module, for the v2 tool and the foreground CLI.
 * Loaded on first use only (T-BOOT). Text output stays far below the host's output limits (T-TOOL-1). */
import { readdir, stat } from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readDefaultSelectionFacts } from '../default-selection.js';
import { brokerJoinOnly, EmbeddingRootInvalidError, embeddingRootOverride, resolveRuntimeDirectoryWithBranch,
  windowsPathAmbiguity } from '../broker/runtime-root.js';
import { resolveModelsRoot } from '../broker/constants.js';
import { inspectOption, isSetupOptionId, LINUX_LINK_TARGETS, optionFiles, setupOption, setupOptions, stagedCredit, type SetupOption, type SetupOptionId } from './catalog.js';
import { freeBytes, readLinuxFacts, readNvidia, type ProbeRunner } from './probe.js';
import { buildPlan, type EmbeddingConfigLayers, type PlanMachine, type PlannedOption, type SetupPlan } from './plan.js';
import { cancelJob, currentJobView, inProcess, planDigest, runningJob, startInstall, type InstallRequest, type JobHandle } from './install.js';
import { latestClaim, latestJobView, readJob, stagingRoot, type JobRecord } from './jobs.js';
import { SetupStop } from './place.js';

export interface SetupContext {
  readonly platform: string; readonly arch: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Explicit roots (the CLI's --models-root/--runtime-root, or tests); otherwise the service's resolution. */
  readonly modelsRoot?: string; readonly runtimeRoot?: string;
  /** The configuration layers outcomes are computed from: the service's own, or the CLI's shell resolution (layersNote
   * then says so). Without them outcomes are provision-only. */
  readonly layers?: () => EmbeddingConfigLayers | null;
  /** Printed after the selection line when the layers are not the service's own (the CLI). */
  readonly layersNote?: string;
  readonly probe?: ProbeRunner;
  readonly which?: (name: string, path: string) => string | null;
  readonly nowMs?: () => number;
  /** Test seam passed to the job. */
  readonly install?: Pick<InstallRequest, 'download' | 'detect'>;
  /** The service's projectRoots and projectRootsExclude plugin options as loaded (release K-03); absent in the CLI. */
  readonly projectRoots?: { readonly include: unknown; readonly exclude: unknown };
}
/** Where SAMS runs in this service, and how a folder is added: the agent edits the entry with its file tools. */
function projectRootsText(roots: NonNullable<SetupContext['projectRoots']>): string {
  const list = (value: unknown) => Array.isArray(value) && value.length ? value.map(v => JSON.stringify(v)).join(', ') : 'none';
  return ['', `Project roots (this service): projectRoots ${list(roots.include)}; projectRootsExclude ${list(roots.exclude)}.`,
    'To use SAMS in another folder, ask the user, then add that folder or one above it to projectRoots in the options of the SAMS entry '
      + 'under "plugins" in the OpenCode config (keeping it out of projectRootsExclude), and restart OpenCode.'].join('\n');
}
interface Roots {
  readonly modelsRoot: string; readonly runtimeRoot: string | null; readonly refusal?: PlanMachine['installRefusal'];
  readonly runtimeRefusal?: string;
}
/**
 * SAMS-01 round 2: the folder a path names after its existing part is resolved through links and
 * junctions, with any missing tail appended; case-folded on Windows. Read-only. Used so that model
 * setup, which creates folders under M, can never create or write in R, by any spelling. Only a
 * component that `lstat` confirms absent joins the tail: one that exists but cannot be resolved
 * (a link or junction whose target is gone) or cannot be inspected gives `null`, never a guess.
 */
function physicalPath(path: string, platform: string): string | null {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try { head = realpathSync.native(head); break; } catch {
      try { lstatSync(head); return null; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      const parent = dirname(head);
      if (parent === head) return null;
      tail.unshift(basename(head));
      head = parent;
    }
  }
  const full = tail.length ? join(head, ...tail) : head;
  return platform === 'win32' ? full.toLowerCase() : full;
}
/** True when `inner` is `outer` or lies inside it, comparing whole components with the native separator. */
function within(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
/**
 * SAMS-01 round 2: on Windows, why the broker would refuse the existing runtime folder, read without
 * changing or creating anything (`null` when it is absent or qualifies). Shown by check and status,
 * so a user whose meaning search is off can see the cause and the remedy. Lazy and string-literal:
 * the adapter binds Windows DLLs when it loads.
 */
function runtimeFolderRefusal(runtimeRoot: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const inspected = (require('../broker/adapter-win32.js') as typeof import('../broker/adapter-win32.js')).inspectRuntimeFolders([runtimeRoot]);
    return inspected.ok ? null : (inspected.reason ?? 'the broker would refuse this folder');
  } catch (error) { return `its access could not be read: ${(error as Error).message}`; }
}
function roots(ctx: SetupContext): Roots {
  let modelsRoot: string, runtimeRoot: string | null = null, refusal: PlanMachine['installRefusal'];
  try { modelsRoot = ctx.modelsRoot ?? resolveModelsRoot(); }
  catch (error) {
    if (!(error instanceof EmbeddingRootInvalidError)) throw error;
    return { modelsRoot: '(invalid)', runtimeRoot: null, refusal: { cause: 'root_invalid', action: `${error.message}. Correct or unset it before restarting the service.` } };
  }
  try { runtimeRoot = ctx.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(ctx.environment, ctx.platform).path; }
  catch (error) {
    if (!(error instanceof EmbeddingRootInvalidError)) throw error;
    refusal = { cause: 'root_invalid', action: `${error.message}. Correct or unset it before restarting the service.` };
  }
  // SAMS-01 round 2. The command line's --runtime-root takes the same Windows spelling check as
  // SAMS_BROKER_RUNTIME_DIR; and the model folder may not be R or lie inside it, where setup's own
  // folder creation would make R an ordinary folder before the broker could create it private.
  const ambiguity = runtimeRoot !== null && ctx.platform === 'win32' ? windowsPathAmbiguity(resolve(runtimeRoot)) : null;
  if (ambiguity !== null) {
    refusal = { cause: 'root_invalid', action: `The broker runtime folder ${runtimeRoot} cannot be used: on Windows, ${ambiguity}. Choose another path.` };
  } else if (runtimeRoot !== null) {
    const m = physicalPath(modelsRoot, ctx.platform), r = physicalPath(runtimeRoot, ctx.platform);
    if (m === null || r === null) {
      refusal = { cause: 'root_invalid', action: `SAMS could not resolve the model folder ${modelsRoot} or the broker runtime folder ${runtimeRoot}: `
        + 'a link or junction on the path has a target that cannot be followed, or a folder on it cannot be inspected. '
        + 'Give both as folders that can be reached directly.' };
    } else if (within(r, m) || within(m, r)) {
      refusal = { cause: 'root_invalid', action: `The model folder ${modelsRoot} and the broker runtime folder ${runtimeRoot} overlap: one is the other or lies inside it. `
        + 'Give them separate locations (SAMS_MODELS_ROOT and SAMS_BROKER_RUNTIME_DIR, or --models-root and --runtime-root).' };
    }
  }
  const joinOnly = brokerJoinOnly(ctx.environment);
  if (joinOnly === 'invalid') refusal = { cause: 'join_only', action: 'SAMS_BROKER_JOIN_ONLY must be unset, empty or exactly 1. Correct this environment key and restart the service.' };
  else if (joinOnly) refusal = { cause: 'join_only', action: 'This home joins another home\'s embedding service (SAMS_BROKER_JOIN_ONLY=1) and never writes its model folder; install from the home that owns it.' };
  const runtimeRefusal = runtimeRoot !== null && ambiguity === null ? runtimeFolderRefusal(runtimeRoot) : null;
  return { modelsRoot, runtimeRoot, ...(refusal ? { refusal } : {}), ...(runtimeRefusal ? { runtimeRefusal } : {}) };
}
/** The roots check, install and status use, also for the CLI's own lines (audit R2-11). */
export const setupRoots = (ctx: SetupContext): Roots => roots(ctx);
/** Bytes already staged that an install of each option from this source would not obtain again. Mirrors install.ts:
 * the ONE predecessor adoptStaging would take (the newest settled job of the identical plan digest, source and folder
 * included), credited by stagedCredit's rule (audit M08, R2-02). Keyed `<option>:<published name>`. */
/** Bytes that removing a folder would free (0 when absent): regular files with no other name; links, and files
 * hard-linked elsewhere (an engine member already placed in M), count nothing (final delta recheck, R2-02). */
async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    else if (entry.isFile()) { const info = await stat(path).catch(() => null); if (info && info.nlink === 1) total += info.size; }
  }
  return total;
}
async function stagedBytes(ctx: SetupContext, modelsRoot: string, runtimeRoot: string | null, from?: string): Promise<Map<string, number>> {
  const staged = new Map<string, number>();
  if (!runtimeRoot) return staged;
  const options = setupOptions(ctx.platform, ctx.arch);
  const byDigest = new Map(options.map(option =>
    [planDigest({ option, platform: ctx.platform as 'win32' | 'linux', modelsRoot, runtimeRoot, ...(from ? { from } : {}) }), option] as const));
  const held = await latestClaim(modelsRoot, inProcess).then(view => view.kind === 'held' ? view.claim?.jobId : undefined, () => undefined);
  const newest = new Map<string, JobRecord>();
  for (const id of await readdir(stagingRoot(modelsRoot)).catch(() => [] as string[])) {
    const record = await readJob(modelsRoot, id);
    const option = record ? byDigest.get(record.planDigest) : undefined;
    if (!option || !record || id === held) continue;
    const prior = newest.get(option.id);
    if (!prior || record.updatedAtMs > prior.updatedAtMs) newest.set(option.id, record);
  }
  for (const [optionId, record] of newest) {
    const option = options.find(o => o.id === optionId)!;
    const downloads = join(stagingRoot(modelsRoot), record.id, 'downloads');
    // The job adopting this staging clears its assembled root and extraction before it budgets the engine phase, so
    // the space they hold is counted as reclaimable (delta audit, R2-02).
    const reclaim = await treeBytes(join(stagingRoot(modelsRoot), record.id, 'root')) + await treeBytes(join(stagingRoot(modelsRoot), record.id, 'extract'));
    if (reclaim) staged.set(`${optionId}:reclaim`, reclaim);
    for (const source of [...(option.engine?.archives ?? []), ...option.models]) {
      const size = async (name: string) => { const s = await stat(join(downloads, name)).catch(() => null); return s?.isFile() ? s.size : null; };
      const complete = await size(source.name), partial = complete === null ? await size(`${source.name}.part`) : null;
      const credit = stagedCredit(source.artifact.bytes, complete, partial, !!from);
      if (credit) staged.set(`${optionId}:${source.name}`, credit);
    }
  }
  return staged;
}
export async function gatherMachine(ctx: SetupContext, from?: string): Promise<PlanMachine> {
  const r = roots(ctx);
  const valid = r.modelsRoot !== '(invalid)';
  const installed = new Map<SetupOptionId, Awaited<ReturnType<typeof inspectOption>>>();
  if (valid) for (const option of setupOptions(ctx.platform, ctx.arch)) installed.set(option.id, await inspectOption(r.modelsRoot, option));
  const [nvidia, linux, free, staged] = await Promise.all([
    ctx.platform === 'win32' || ctx.platform === 'linux' ? readNvidia({ platform: ctx.platform, environment: ctx.environment, probe: ctx.probe, which: ctx.which }) : null,
    ctx.platform === 'linux' ? readLinuxFacts({ environment: ctx.environment, probe: ctx.probe }) : undefined,
    valid ? freeBytes(r.modelsRoot) : null,
    valid ? stagedBytes(ctx, r.modelsRoot, r.runtimeRoot, from) : new Map<string, number>(),
  ]);
  let facts;
  try { embeddingRootOverride('SAMS_MODELS_ROOT', ctx.environment); facts = r.runtimeRoot ? readDefaultSelectionFacts(ctx.platform, { environment: ctx.environment, runtimeRoot: r.runtimeRoot }) : undefined; }
  catch { facts = undefined; }
  return { platform: ctx.platform, arch: ctx.arch, modelsRoot: r.modelsRoot, runtimeRoot: r.runtimeRoot,
    ...(r.refusal ? { installRefusal: r.refusal } : {}), ...(r.runtimeRefusal ? { runtimeRefusal: r.runtimeRefusal } : {}), nvidia, ...(linux ? { linux } : {}), facts, installed, staged,
    ...(from ? { from } : {}), freeBytes: free, nowMs: ctx.nowMs?.() ?? Date.now() };
}
/** The plan for installs from this source: from-folder installs transfer nothing over the network but copy. */
export async function planFor(ctx: SetupContext, from?: string): Promise<SetupPlan> {
  return buildPlan(await gatherMachine(ctx, from), ctx.layers?.() ?? null);
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;
const OUTCOME_TEXT: Readonly<Record<PlannedOption['outcome'], string>> = {
  runs_by_default: 'runs by default', runs_after_edits: 'runs after the named change', measurement_pending: 'measurement pending',
  provision_only: 'provision-only', blocked: 'blocked',
};
function licences(option: SetupOption): string {
  const parts: string[] = [];
  if (option.engine) parts.push('llama.cpp/ggml engine from github.com/ggml-org/llama.cpp release b11811 (MIT)'
    + (option.engine.provider === 'llamacpp-cuda' ? '; its CUDA runtime libraries are NVIDIA\'s, under the NVIDIA CUDA Toolkit EULA' : '')
    + (option.engine.files.some(f => f.path.endsWith('libomp.dll')) ? '; LLVM OpenMP (Apache-2.0 with LLVM exception)' : '')
    + (option.engine.files.some(f => f.path.endsWith('llama-server-impl.dll')) ? '; BoringSSL, statically linked (Apache-2.0)' : ''));
  if (option.models.some(s => s.artifact.path.endsWith('.gguf'))) parts.push('Qwen3-Embedding GGUF from huggingface.co/Qwen (Apache-2.0)');
  if (option.models.some(s => s.artifact.path.startsWith('nomic-ai/'))) parts.push('nomic-embed-text-v1.5 from huggingface.co/nomic-ai (Apache-2.0)');
  return parts.join('; ');
}
function editText(option: PlannedOption): string {
  return option.edits.map(e => e.value === undefined ? `remove ${e.key} from ${e.file}` : `set ${e.key} to "${e.value}" in ${e.file}`).join('; ');
}
export function renderPlan(plan: SetupPlan, detail?: SetupOptionId, job?: string, layersNote?: string): string {
  const m = plan.machine, lines: string[] = [];
  lines.push(`SAMS model setup — ${m.platform} ${m.arch}`);
  lines.push(`Model folder (M): ${m.modelsRoot}`);
  lines.push(`Broker runtime (R): ${m.runtimeRoot ?? 'unresolved'}`);
  if (m.runtimeRefusal) lines.push(`Meaning search cannot start here (keyword search still works): ${m.runtimeRefusal}`);
  const card = m.nvidia?.find(c => c.index === 0);
  lines.push(`NVIDIA: ${m.nvidia === null ? 'not read (nvidia-smi absent or failed; not a negative result)'
    : `${card?.name}, ${card?.totalMiB.toLocaleString('en-US')} MiB, driver ${card?.driver}, compute capability ${card?.computeCapability ?? 'unknown'}`
      + (m.nvidia.length > 1 ? `; ${m.nvidia.length} cards — preview uses index 0; detection's CUDA0 governs` : '')}`);
  const cuda = m.facts?.record.state === 'ok' ? m.facts.record.value.devices.find(d => d.backend === 'CUDA' && d.index === 0) : undefined;
  const vulkan = m.facts?.vulkanRecord?.state === 'ok' ? m.facts.vulkanRecord.value.devices : [];
  lines.push(`Detection: ${cuda ? `CUDA0 ${cuda.name ?? ''} ${cuda.totalMiB.toLocaleString('en-US')} MiB` : 'no CUDA0 record'}`
    + (m.platform === 'win32' ? `; ${vulkan.length ? `Vulkan ${vulkan.map(d => `${d.name ?? 'device'} (${d.deviceType ?? 'unknown type'})`).join(', ')}` : 'no Vulkan record'}` : ''));
  if (m.linux) lines.push(`Linux: glibc ${m.linux.glibc?.toFixed(2) ?? 'not read'}; /etc/llama.cpp/config.ini ${m.linux.systemConfig}${m.linux.wsl ? '; WSL' : ''}`);
  if (plan.current) lines.push(`Selection now: ${plan.current.mode === 'cpu_only' ? 'processor mode' : plan.current.gpuSpace}`
    + ` (mode key ${plan.current.modeKey} from ${plan.current.modeSource}, file ${plan.current.modeFile}${plan.current.spaceExplicit ? `; embedding_gpu_space set in ${plan.current.spaceFile}` : ''})`);
  else lines.push('Selection now: not computed (the CLI cannot see the service\'s configuration; outcomes are provision-only).');
  if (plan.current && layersNote) lines.push(layersNote);
  lines.push(`Free disk: ${m.freeBytes === null ? 'unknown' : gb(m.freeBytes)}`);
  if (job) lines.push(job);
  if (m.installRefusal) lines.push(`Install refused here (${m.installRefusal.cause}): ${m.installRefusal.action}`);
  lines.push('');
  lines.push(`Recommendation: ${plan.recommendation ?? 'none'}${plan.alternative ? ` (alternative: ${plan.alternative})` : ''} — ${plan.why}`);
  const recommended = plan.options.find(o => o.id === plan.recommendation);
  if (recommended) lines.push(`Sources and licences: ${licences(recommended.option)}.`);
  for (const note of plan.notes) lines.push(note);
  lines.push('');
  lines.push('Options (download / disk to add / outcome):');
  for (const o of plan.options) {
    const installed = o.install.state === 'installed' ? 'installed' : o.install.state === 'unverified' ? 'installed, receipt missing'
      : o.install.state === 'absent' ? null : o.install.state;
    if (o.unavailable) { lines.push(`- ${o.id}: unavailable — ${o.unavailable}`); continue; }
    lines.push(`- ${o.id}: ${gb(o.downloadBytes)} / ${gb(o.diskBytes)} / ${OUTCOME_TEXT[o.outcome]}${installed ? ` [${installed}]` : ''}`
      + (o.edits.length ? `; change: ${editText(o)}` : '') + (o.blocked ? `; ${o.blocked}` : '')
      + (m.freeBytes !== null && o.requiredFreeBytes > m.freeBytes ? `; insufficient_space: needs ${gb(o.requiredFreeBytes)} free` : ''));
    for (const note of o.notes) lines.push(`    ${note}`);
  }
  if (plan.options.some(o => !o.unavailable && o.option.engine?.provider === 'llamacpp-cuda')) {
    lines.push('The CUDA options install NVIDIA\'s CUDA runtime libraries, which are under the NVIDIA CUDA Toolkit EULA (THIRD-PARTY-NOTICES.md).');
  }
  if (plan.options.length) lines.push('A new model file takes effect after a coordinated OpenCode service restart. Install only the option the user chooses.');
  if (detail) {
    const o = plan.options.find(option => option.id === detail);
    lines.push('');
    if (!o) lines.push(`${detail}: not an option on this platform.`);
    else {
      lines.push(`Files for ${detail} (published name, URL, bytes, SHA-256), for installing from files obtained elsewhere with install from=<folder>:`);
      for (const s of o.option.engine?.archives ?? []) lines.push(`- ${s.name} ${s.url} ${s.artifact.bytes} ${s.artifact.sha256}`);
      if (o.option.engine) {
        // Exact members, so the manual procedure (no hard links on M's file system) can place them (audit S02).
        lines.push(`  The archives' ${o.option.engine.files.length} pinned members go to M/${o.option.engine.directory}/, exactly these and nothing else:`);
        for (const f of o.option.engine.files) {
          const name = f.path.split('/').at(-1)!, target = LINUX_LINK_TARGETS.get(name);
          lines.push(target ? `  - ${name} -> ${target} (relative link)` : `  - ${name} ${f.bytes} ${f.sha256}`);
        }
      }
      for (const s of o.option.models) lines.push(`- ${s.name} ${s.url} ${s.artifact.bytes} ${s.artifact.sha256} → M/${s.artifact.path}`);
      lines.push(`Licences: ${licences(o.option)}.`);
    }
  }
  return lines.join('\n');
}

async function jobLine(modelsRoot: string): Promise<string | undefined> {
  const live = runningJob(modelsRoot);
  if (live) return `Setup job ${live.id} (${live.option}): running, ${live.progress.phase}, ${gb(live.progress.bytesDone)} of ${gb(live.progress.bytesTotal)}.`;
  const view = await currentJobView(modelsRoot);
  if (!view) return undefined;
  return `Latest setup job ${view.job.id} (${view.job.option}): ${view.display}${view.job.cause ? ` (${view.job.cause})` : ''}`
    + `${view.job.outcome && view.display !== 'running' ? ` — ${view.job.outcome}` : view.display === 'running' ? `, ${view.job.phase}` : ''}.`;
}

export async function checkText(ctx: SetupContext, option?: string): Promise<string> {
  if (option !== undefined && !isSetupOptionId(option)) return `Unknown option "${option}". Run check without an option to list this computer's options.`;
  const plan = await planFor(ctx);
  return renderPlan(plan, option as SetupOptionId | undefined, plan.machine.modelsRoot !== '(invalid)' ? await jobLine(plan.machine.modelsRoot) : undefined, ctx.layersNote)
    + (option === undefined && ctx.projectRoots ? projectRootsText(ctx.projectRoots) : '');
}

/** Permission metadata: the plan the user or a rule approves. */
export interface InstallApproval { readonly option: SetupOptionId; readonly metadata: Record<string, string> }
export type InstallAsk = (approval: InstallApproval) => Promise<void>;
export async function installText(ctx: SetupContext, optionId: string | undefined, from: string | undefined, ask: InstallAsk | null,
  signal?: AbortSignal): Promise<string> {
  return (await installJob(ctx, optionId, from, ask, signal)).text;
}
/** What the user or a rule approves, compared again after the permission check: anything that would change the
 * consent (roots, source, refusal, outcome, the configuration change, transfer and space) stops the install (M07). */
function approvalSnapshot(m: PlanMachine, planned: PlannedOption, fromFolder: string | undefined) {
  return { models_root: m.modelsRoot, runtime_root: m.runtimeRoot ?? '', refusal: m.installRefusal?.cause ?? '',
    source: fromFolder ?? 'network', unavailable: planned.unavailable ?? '', outcome: planned.outcome, edits: editText(planned),
    download_bytes: planned.downloadBytes, disk_bytes: planned.diskBytes, free_needed: planned.requiredFreeBytes };
}
/** install's admission: the text the tool returns and, when a job was started or joined, its handle (the CLI awaits it). */
export async function installJob(ctx: SetupContext, optionId: string | undefined, from: string | undefined, ask: InstallAsk | null,
  signal?: AbortSignal): Promise<{ readonly text: string; readonly job?: JobHandle }> {
  if (!isSetupOptionId(optionId)) return { text: 'install needs option: an option id from check\'s output.' };
  if (from !== undefined && !isAbsolute(from)) return { text: 'from must be an absolute folder path on the computer running OpenCode.' };
  const fromFolder = from ? resolve(from) : undefined;
  const prepare = async () => {
    const plan = await planFor(ctx, fromFolder), planned = plan.options.find(o => o.id === optionId);
    return { plan, planned };
  };
  const refusal = (m: PlanMachine, planned: PlannedOption | undefined): string | null => {
    if (!planned) return `${optionId} is not an option on this platform (${m.platform} ${m.arch}).`;
    if (m.installRefusal) return `Install refused (${m.installRefusal.cause}): ${m.installRefusal.action}`;
    if (planned.unavailable) return `${optionId} is unavailable here: ${planned.unavailable}`;
    if (planned.outcome === 'blocked') return `${optionId} is blocked: ${planned.blocked}`;
    // A --from install copies its inputs into staging on M's file system, so the same budget applies.
    if (m.freeBytes !== null && planned.requiredFreeBytes > m.freeBytes) {
      return `insufficient_space: ${optionId} needs ${gb(planned.requiredFreeBytes)} free on the model folder's disk; ${gb(m.freeBytes)} is available.`;
    }
    return null;
  };
  const first = await prepare();
  let { plan, planned } = first;
  const m = plan.machine;
  const refused = refusal(m, planned);
  if (refused || !planned) return { text: refused! };
  const option = setupOption(optionId, m.platform, m.arch)!;
  const approved = approvalSnapshot(m, planned, fromFolder);
  const metadata = { option: optionId, model_folder: m.modelsRoot, broker_root: m.runtimeRoot ?? '',
    source: fromFolder ? `files in ${fromFolder}` : 'network (publishers)',
    download_bytes: String(approved.download_bytes), disk_bytes: String(planned.diskBytes), free_space_needed: String(planned.requiredFreeBytes),
    outcome: OUTCOME_TEXT[planned.outcome], ...(planned.edits.length ? { configuration_change: editText(planned) } : {}) };
  if (ask) {
    await ask({ option: optionId, metadata });
    signal?.throwIfAborted();
    // The approved plan must still be the one that will run.
    const again = await prepare();
    signal?.throwIfAborted();
    const now = again.planned && approvalSnapshot(again.plan.machine, again.planned, fromFolder);
    const same = !!now && !refusal(again.plan.machine, again.planned) && now.models_root === approved.models_root
      && now.runtime_root === approved.runtime_root && now.refusal === approved.refusal && now.outcome === approved.outcome
      && now.edits === approved.edits && now.download_bytes <= approved.download_bytes && now.disk_bytes <= approved.disk_bytes
      && now.free_needed <= approved.free_needed;
    if (!same) return { text: `The plan for ${optionId} changed while the permission check waited; run check again.` };
    // The job runs the rechecked plan, which can only be equal or smaller than the approved one (audit R2-02).
    ({ plan, planned } = again);
  }
  if (!planned) return { text: `${optionId} is not an option on this platform.` };
  const request: InstallRequest = { option, platform: m.platform as 'win32' | 'linux', modelsRoot: m.modelsRoot, runtimeRoot: m.runtimeRoot!,
    environment: ctx.environment, ...(fromFolder ? { from: fromFolder } : {}), planned,
    replan: async () => (await prepare()).planned!, ...ctx.install };
  const started = await startInstall(request, signal).catch(error => {
    if (error instanceof SetupStop) return { kind: 'refused' as const, detail: `Install refused (${error.code}): ${error.detail ?? ''}` };
    throw error;
  });
  if (started.kind === 'refused') return { text: started.detail };
  if (started.kind === 'busy') return { text: `busy: ${started.detail}.` };
  if (started.kind === 'claimed_elsewhere') return { text: `claimed_elsewhere: ${started.detail}. If no setup is running there, the user can create claim-<n>.released beside the claim in ${join(m.modelsRoot, '.sams-setup')} after confirming it, as docs/model-setup.md describes.` };
  const verb = started.kind === 'joined' ? 'is already running' : 'started';
  return { job: started.job, text: `Install of ${optionId} ${verb}: job ${started.job.id}. Download ${gb(approved.download_bytes)}, disk ${gb(planned.diskBytes)}`
    + `${fromFolder ? ' (from the folder; no network)' : ''}. It runs in the background; check and sams_status show progress; cancel with job ${started.job.id}.`
    + (planned.edits.length ? ` Afterwards this configuration change is needed, with the user's consent: ${editText(planned)}.` : '')
    + ' New files take effect after a coordinated OpenCode service restart.' };
}
export function cancelText(ctx: SetupContext, job: string | undefined): string {
  const r = roots(ctx);
  if (!job) return 'cancel needs job: the job id that install or check reported.';
  const running = r.modelsRoot === '(invalid)' ? undefined : runningJob(r.modelsRoot);
  if (running?.id === job && running.late) return `Too late to cancel job ${job}: every file is already placed in the model folder; it is finishing its receipt and cleanup, and check shows its result.`;
  const cancelled = r.modelsRoot === '(invalid)' ? null : cancelJob(r.modelsRoot, job);
  return cancelled ? `Cancelling job ${job}; its partial downloads are kept for resuming, and files already placed stay. check shows it as cancelled once its writes and child processes stop.`
    : 'no matching job: no running setup job in this service has that id.';
}
/** CLI and tests wait for the job the tool would leave running. */
export async function waitForJob(ctx: SetupContext): Promise<string | undefined> {
  const r = roots(ctx);
  const job = r.modelsRoot === '(invalid)' ? undefined : runningJob(r.modelsRoot);
  return job ? jobResultText(await job.done) : undefined;
}
export function jobResultText(record: JobRecord): string {
  return `Job ${record.id} (${record.option}): ${record.state}${record.cause ? ` (${record.cause})` : ''} — ${record.outcome ?? ''}`;
}
export { optionFiles };
