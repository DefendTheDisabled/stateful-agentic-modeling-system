/** CP-stm-097 B: check / install / cancel over one module, for the v2 tool and the foreground CLI.
 * Loaded on first use only (T-BOOT). Text output stays far below the host's output limits (T-TOOL-1). */
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { readDefaultSelectionFacts } from '../default-selection.js';
import { brokerJoinOnly, EmbeddingRootInvalidError, embeddingRootOverride, resolveRuntimeDirectoryWithBranch } from '../broker/runtime-root.js';
import { resolveModelsRoot } from '../broker/constants.js';
import { inspectOption, isSetupOptionId, optionFiles, setupOption, setupOptions, type SetupOption, type SetupOptionId } from './catalog.js';
import { freeBytes, readLinuxFacts, readNvidia, type ProbeRunner } from './probe.js';
import { buildPlan, type EmbeddingConfigLayers, type PlanMachine, type PlannedOption, type SetupPlan } from './plan.js';
import { cancelJob, inProcess, runningJob, startInstall, type InstallRequest } from './install.js';
import { latestJobView, stagingRoot } from './jobs.js';
import { SetupStop } from './place.js';

export interface SetupContext {
  readonly platform: string; readonly arch: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Explicit roots (the CLI's --models-root/--runtime-root, or tests); otherwise the service's resolution. */
  readonly modelsRoot?: string; readonly runtimeRoot?: string;
  /** The service's configuration layers; absent in the CLI, whose outcomes are provision-only. */
  readonly layers?: () => EmbeddingConfigLayers;
  readonly probe?: ProbeRunner;
  readonly which?: (name: string, path: string) => string | null;
  readonly nowMs?: () => number;
  /** Test seam passed to the job. */
  readonly install?: Pick<InstallRequest, 'download' | 'detect'>;
}
interface Roots { readonly modelsRoot: string; readonly runtimeRoot: string | null; readonly refusal?: PlanMachine['installRefusal'] }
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
  const joinOnly = brokerJoinOnly(ctx.environment);
  if (joinOnly === 'invalid') refusal = { cause: 'join_only', action: 'SAMS_BROKER_JOIN_ONLY must be unset, empty or exactly 1. Correct this environment key and restart the service.' };
  else if (joinOnly) refusal = { cause: 'join_only', action: 'This home joins another home\'s embedding service (SAMS_BROKER_JOIN_ONLY=1) and never writes its model folder; install from the home that owns it.' };
  return { modelsRoot, runtimeRoot, ...(refusal ? { refusal } : {}) };
}
/** Published file name → bytes already in any staging directory (partials included), for remaining-download figures. */
async function stagedBytes(modelsRoot: string): Promise<Map<string, number>> {
  const staged = new Map<string, number>();
  const jobs = await readdir(stagingRoot(modelsRoot)).catch(() => [] as string[]);
  for (const job of jobs) {
    const downloads = join(stagingRoot(modelsRoot), job, 'downloads');
    for (const name of await readdir(downloads).catch(() => [] as string[])) {
      const size = (await stat(join(downloads, name)).catch(() => null))?.size ?? 0;
      const published = name.replace(/\.part$/, '');
      staged.set(published, Math.max(staged.get(published) ?? 0, size));
    }
  }
  return staged;
}
export async function gatherMachine(ctx: SetupContext): Promise<PlanMachine> {
  const r = roots(ctx);
  const valid = r.modelsRoot !== '(invalid)';
  const installed = new Map<SetupOptionId, Awaited<ReturnType<typeof inspectOption>>>();
  if (valid) for (const option of setupOptions(ctx.platform, ctx.arch)) installed.set(option.id, await inspectOption(r.modelsRoot, option));
  const [nvidia, linux, free, staged] = await Promise.all([
    ctx.platform === 'win32' || ctx.platform === 'linux' ? readNvidia({ platform: ctx.platform, environment: ctx.environment, probe: ctx.probe, which: ctx.which }) : null,
    ctx.platform === 'linux' ? readLinuxFacts({ environment: ctx.environment, probe: ctx.probe }) : undefined,
    valid ? freeBytes(r.modelsRoot) : null,
    valid ? stagedBytes(r.modelsRoot) : new Map<string, number>(),
  ]);
  let facts;
  try { embeddingRootOverride('SAMS_MODELS_ROOT', ctx.environment); facts = r.runtimeRoot ? readDefaultSelectionFacts(ctx.platform, { environment: ctx.environment, runtimeRoot: r.runtimeRoot }) : undefined; }
  catch { facts = undefined; }
  return { platform: ctx.platform, arch: ctx.arch, modelsRoot: r.modelsRoot, runtimeRoot: r.runtimeRoot,
    ...(r.refusal ? { installRefusal: r.refusal } : {}), nvidia, ...(linux ? { linux } : {}), facts, installed, staged,
    freeBytes: free, nowMs: ctx.nowMs?.() ?? Date.now() };
}
export async function planFor(ctx: SetupContext): Promise<SetupPlan> {
  return buildPlan(await gatherMachine(ctx), ctx.layers?.() ?? null);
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
    + (option.engine.files.some(f => f.path.endsWith('libomp.dll')) ? '; LLVM OpenMP (Apache-2.0 with LLVM exception)' : ''));
  if (option.models.some(s => s.artifact.path.endsWith('.gguf'))) parts.push('Qwen3-Embedding GGUF from huggingface.co/Qwen (Apache-2.0)');
  if (option.models.some(s => s.artifact.path.startsWith('nomic-ai/'))) parts.push('nomic-embed-text-v1.5 from huggingface.co/nomic-ai (Apache-2.0)');
  return parts.join('; ');
}
function editText(option: PlannedOption): string {
  return option.edits.map(e => e.value === undefined ? `remove ${e.key} from ${e.file}` : `set ${e.key} to "${e.value}" in ${e.file}`).join('; ');
}
export function renderPlan(plan: SetupPlan, detail?: SetupOptionId, job?: string): string {
  const m = plan.machine, lines: string[] = [];
  lines.push(`SAMS model setup — ${m.platform} ${m.arch}`);
  lines.push(`Model folder (M): ${m.modelsRoot}`);
  lines.push(`Broker runtime (R): ${m.runtimeRoot ?? 'unresolved'}`);
  const card = m.nvidia?.find(c => c.index === 0);
  lines.push(`NVIDIA: ${m.nvidia === null ? 'not read (nvidia-smi absent or failed; not a negative result)'
    : `${card?.name}, ${card?.totalMiB.toLocaleString('en-US')} MiB, driver ${card?.driver}, compute capability ${card?.computeCapability ?? 'unknown'}`
      + (m.nvidia.length > 1 ? `; ${m.nvidia.length} cards — preview uses index 0; detection's CUDA0 governs` : '')}`);
  const cuda = m.facts?.record.state === 'ok' ? m.facts.record.value.devices.find(d => d.backend === 'CUDA' && d.index === 0) : undefined;
  const vulkan = m.facts?.vulkanRecord?.state === 'ok' ? m.facts.vulkanRecord.value.devices : [];
  lines.push(`Detection: ${cuda ? `CUDA0 ${cuda.name ?? ''} ${cuda.totalMiB.toLocaleString('en-US')} MiB` : 'no CUDA0 record'}`
    + (m.platform === 'win32' ? `; ${vulkan.length ? `Vulkan ${vulkan.map(d => `${d.name ?? 'device'} (${d.deviceType ?? 'unknown type'})`).join(', ')}` : 'no Vulkan record'}` : ''));
  if (m.linux) lines.push(`Linux: glibc ${m.linux.glibc?.toFixed(2) ?? 'not read'}; /etc/llama.cpp/config.ini ${m.linux.systemConfig}${m.linux.wsl ? '; WSL (the start-time free-memory check cannot see Windows-side GPU use)' : ''}`);
  if (plan.current) lines.push(`Selection now: ${plan.current.mode === 'cpu_only' ? 'processor mode' : plan.current.gpuSpace}`
    + ` (mode key ${plan.current.modeKey} from ${plan.current.modeSource}, file ${plan.current.modeFile}${plan.current.spaceExplicit ? `; embedding_gpu_space set in ${plan.current.spaceFile}` : ''})`);
  else lines.push('Selection now: not computed (the CLI cannot see the service\'s configuration; outcomes are provision-only).');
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
  if (plan.options.length) lines.push('A new model file takes effect after a coordinated OpenCode service restart. Install only the option the user chooses.');
  if (detail) {
    const o = plan.options.find(option => option.id === detail);
    lines.push('');
    if (!o) lines.push(`${detail}: not an option on this platform.`);
    else {
      lines.push(`Files for ${detail} (published name, URL, bytes, SHA-256), for installing from files obtained elsewhere with install from=<folder>:`);
      for (const s of o.option.engine?.archives ?? []) lines.push(`- ${s.name} ${s.url} ${s.artifact.bytes} ${s.artifact.sha256}`);
      if (o.option.engine) lines.push(`  (the archives' ${o.option.engine.files.length} pinned members go to M/${o.option.engine.directory}/)`);
      for (const s of o.option.models) lines.push(`- ${s.name} ${s.url} ${s.artifact.bytes} ${s.artifact.sha256} → M/${s.artifact.path}`);
      lines.push(`Licences: ${licences(o.option)}.`);
    }
  }
  return lines.join('\n');
}

async function jobLine(modelsRoot: string): Promise<string | undefined> {
  const live = runningJob(modelsRoot);
  if (live) return `Setup job ${live.id} (${live.option}): running, ${live.progress.phase}, ${gb(live.progress.bytesDone)} of ${gb(live.progress.bytesTotal)}.`;
  const view = await latestJobView(modelsRoot, inProcess).catch(() => null);
  if (!view) return undefined;
  return `Latest setup job ${view.job.id} (${view.job.option}): ${view.display}${view.job.cause ? ` (${view.job.cause})` : ''}`
    + `${view.job.outcome && view.display !== 'running' ? ` — ${view.job.outcome}` : view.display === 'running' ? `, ${view.job.phase}` : ''}.`;
}

export async function checkText(ctx: SetupContext, option?: string): Promise<string> {
  if (option !== undefined && !isSetupOptionId(option)) return `Unknown option "${option}". Run check without an option to list this computer's options.`;
  const plan = await planFor(ctx);
  return renderPlan(plan, option as SetupOptionId | undefined, plan.machine.modelsRoot !== '(invalid)' ? await jobLine(plan.machine.modelsRoot) : undefined);
}

/** Permission metadata: the plan the user or a rule approves. */
export interface InstallApproval { readonly option: SetupOptionId; readonly metadata: Record<string, string> }
export type InstallAsk = (approval: InstallApproval) => Promise<void>;
export async function installText(ctx: SetupContext, optionId: string | undefined, from: string | undefined, ask: InstallAsk | null,
  signal?: AbortSignal): Promise<string> {
  if (!isSetupOptionId(optionId)) return 'install needs option: an option id from check\'s output.';
  if (from !== undefined && !isAbsolute(from)) return 'from must be an absolute folder path on the computer running OpenCode.';
  const prepare = async () => {
    const plan = await planFor(ctx), planned = plan.options.find(o => o.id === optionId);
    return { plan, planned };
  };
  const first = await prepare();
  const { plan, planned } = first;
  const m = plan.machine;
  if (!planned) return `${optionId} is not an option on this platform (${m.platform} ${m.arch}).`;
  if (m.installRefusal) return `Install refused (${m.installRefusal.cause}): ${m.installRefusal.action}`;
  if (planned.unavailable) return `${optionId} is unavailable here: ${planned.unavailable}`;
  if (planned.outcome === 'blocked') return `${optionId} is blocked: ${planned.blocked}`;
  // A --from install copies its inputs into staging on M's file system, so the same budget applies.
  if (m.freeBytes !== null && planned.requiredFreeBytes > m.freeBytes) {
    return `insufficient_space: ${optionId} needs ${gb(planned.requiredFreeBytes)} free on the model folder's disk; ${gb(m.freeBytes)} is available.`;
  }
  const option = setupOption(optionId, m.platform, m.arch)!;
  const fromFolder = from ? resolve(from) : undefined;
  const metadata = { option: optionId, model_folder: m.modelsRoot, source: fromFolder ? `files in ${fromFolder}` : 'network (publishers)',
    download_bytes: String(fromFolder ? 0 : planned.downloadBytes), disk_bytes: String(planned.diskBytes), outcome: OUTCOME_TEXT[planned.outcome],
    ...(planned.edits.length ? { configuration_change: editText(planned) } : {}) };
  if (ask) {
    await ask({ option: optionId, metadata });
    signal?.throwIfAborted();
    // The plan must not have changed while the check waited.
    const again = await prepare();
    const same = again.planned && !again.planned.unavailable && again.planned.outcome === planned.outcome
      && again.planned.downloadBytes <= planned.downloadBytes && JSON.stringify(again.planned.edits) === JSON.stringify(planned.edits);
    if (!same) return `The plan for ${optionId} changed while the permission check waited; run check again.`;
  }
  const request: InstallRequest = { option, platform: m.platform as 'win32' | 'linux', modelsRoot: m.modelsRoot, runtimeRoot: m.runtimeRoot!,
    environment: ctx.environment, ...(fromFolder ? { from: fromFolder } : {}), planned,
    replan: async () => (await prepare()).planned!, ...ctx.install };
  const started = await startInstall(request).catch(error => {
    if (error instanceof SetupStop) return { kind: 'refused' as const, detail: `Install refused (${error.code}): ${error.detail ?? ''}` };
    throw error;
  });
  if (started.kind === 'refused') return started.detail;
  if (started.kind === 'busy') return `busy: ${started.detail}.`;
  if (started.kind === 'claimed_elsewhere') return `claimed_elsewhere: ${started.detail}. If no setup is running there, the user can create claim-<n>.released beside the claim in ${join(m.modelsRoot, '.sams-setup')} after confirming it, as docs/model-setup.md describes.`;
  const verb = started.kind === 'joined' ? 'is already running' : 'started';
  return `Install of ${optionId} ${verb}: job ${started.job.id}. Download ${gb(planned.downloadBytes)}, disk ${gb(planned.diskBytes)}`
    + `${fromFolder ? ' (from the folder; no network)' : ''}. It runs in the background; check and sams_status show progress; cancel with job ${started.job.id}.`
    + (planned.edits.length ? ` Afterwards this configuration change is needed, with the user's consent: ${editText(planned)}.` : '')
    + ' New files take effect after a coordinated OpenCode service restart.';
}
export function cancelText(ctx: SetupContext, job: string | undefined): string {
  const r = roots(ctx);
  if (!job) return 'cancel needs job: the job id that install or check reported.';
  const cancelled = r.modelsRoot === '(invalid)' ? null : cancelJob(r.modelsRoot, job);
  return cancelled ? `Cancelling job ${job}; its partial downloads are kept for resuming. check shows it as cancelled once its writes and child processes stop.`
    : 'no matching job: no running setup job in this service has that id.';
}
/** CLI and tests wait for the job the tool would leave running. */
export async function waitForJob(ctx: SetupContext): Promise<string | undefined> {
  const r = roots(ctx);
  const job = r.modelsRoot === '(invalid)' ? undefined : runningJob(r.modelsRoot);
  if (!job) return undefined;
  const record = await job.done;
  return `Job ${record.id} (${record.option}): ${record.state}${record.cause ? ` (${record.cause})` : ''} — ${record.outcome ?? ''}`;
}
export { optionFiles };
