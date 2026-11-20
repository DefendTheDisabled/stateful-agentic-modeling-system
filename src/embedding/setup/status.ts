/** CP-stm-097 B §5.10: sams_status's embedding_service.model_setup block. Computed from the resolved configuration and
 * file metadata only (no hashing), so it is present whatever the realm's health. Local reports only. */
import { join } from 'node:path';
import { resolveModelsRoot } from '../broker/constants.js';
import { resolveRuntimeDirectoryWithBranch } from '../broker/runtime-root.js';
import type { LlamaProvider } from '../../core/model-artifact-data.js';
import { inspectFiles, optionFiles, setupOption, type FileState } from './catalog.js';
import { optionForSelection } from './plan.js';
import { inProcess, runningJob } from './install.js';
import { latestJobView } from './jobs.js';

export interface ModelSetupStatus {
  readonly models_root: string; readonly runtime_root: string;
  readonly needed_option: string | null;
  readonly files?: { readonly counts: Partial<Record<FileState, number>>; readonly paths?: Partial<Record<FileState, readonly string[]>> };
  readonly setup_action?: string;
  readonly job?: { readonly id: string; readonly option: string; readonly state: string; readonly phase?: string; readonly cause?: string };
}
const LISTED: readonly FileState[] = ['missing', 'mismatch', 'unreadable'];
export async function modelSetupStatus(input: { readonly platform: string; readonly arch: string; readonly environment: NodeJS.ProcessEnv;
  readonly mode?: string; readonly gpuSpace?: string; readonly provider?: LlamaProvider;
  /** Test seams; the service resolves both as the broker does. */
  readonly modelsRoot?: string; readonly runtimeRoot?: string }): Promise<ModelSetupStatus | { readonly error: string }> {
  let modelsRoot: string, runtimeRoot: string;
  try { modelsRoot = input.modelsRoot ?? resolveModelsRoot();
    runtimeRoot = input.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(input.environment, input.platform).path; }
  catch (error) { return { error: (error as Error).message }; }
  const id = input.gpuSpace ? optionForSelection({ mode: input.mode === 'cpu_only' ? 'cpu_only' : 'gpu', gpuSpace: input.gpuSpace,
    ...(input.provider ? { provider: input.provider } : {}) }, input.platform) : null;
  const option = id ? setupOption(id, input.platform, input.arch) : null;
  const block: { -readonly [K in keyof ModelSetupStatus]: ModelSetupStatus[K] } = { models_root: modelsRoot, runtime_root: runtimeRoot, needed_option: option ? id : null };
  if (option) {
    const receipts = option.receipt ? [join(modelsRoot, option.receipt.path)] : [];
    const reports = await inspectFiles(modelsRoot, optionFiles(option), receipts);
    const counts: Partial<Record<FileState, number>> = {}, paths: Partial<Record<FileState, string[]>> = {};
    for (const report of reports) {
      counts[report.state] = (counts[report.state] ?? 0) + 1;
      if (LISTED.includes(report.state)) (paths[report.state] ??= []).length < 8 && paths[report.state]!.push(report.path);
    }
    block.files = { counts, ...(Object.keys(paths).length ? { paths } : {}) };
    if (counts.mismatch) block.setup_action = 'Files at pinned paths differ from SAMS\'s pins (listed under mismatch). Moving them aside is the user\'s decision; SAMS never replaces them.';
    else if (counts.missing && !counts.unreadable) block.setup_action = 'Run sams_model_setup with check, discuss its options with the user, and install the one they choose.';
  }
  const live = runningJob(modelsRoot);
  if (live) block.job = { id: live.id, option: live.option, state: 'running', phase: live.progress.phase };
  else {
    const view = await latestJobView(modelsRoot, inProcess).catch(() => null);
    if (view) block.job = { id: view.job.id, option: view.job.option, state: view.display, ...(view.job.cause ? { cause: view.job.cause } : {}) };
  }
  return block;
}
