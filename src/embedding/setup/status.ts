/** CP-stm-097 B §5.10: sams_status's embedding_service.model_setup block. Computed from the resolved configuration and
 * file metadata only (no hashing), so it is present whatever the realm's health. Local reports only. */
import { join } from 'node:path';
import { resolveModelsRoot } from '../broker/constants.js';
import { brokerJoinOnly, resolveRuntimeDirectoryWithBranch } from '../broker/runtime-root.js';
import { defaultEmbeddingSelection, readDefaultSelectionFacts } from '../default-selection.js';
import type { LlamaProvider } from '../../core/model-artifact-data.js';
import { inspectFiles, optionFiles, setupOption, type FileState } from './catalog.js';
import { optionForSelection } from './plan.js';
import { currentJobView, runningJob } from './install.js';

export interface ModelSetupStatus {
  readonly models_root: string; readonly runtime_root: string;
  readonly needed_option: string | null;
  readonly files?: { readonly counts: Partial<Record<FileState, number>>; readonly paths?: Partial<Record<FileState, readonly string[]>> };
  readonly setup_action?: string;
  readonly job?: { readonly id: string; readonly option: string; readonly state: string; readonly phase?: string; readonly cause?: string;
    readonly bytes_done?: number; readonly bytes_total?: number };
}
const LISTED: readonly FileState[] = ['missing', 'mismatch', 'unreadable'];
export async function modelSetupStatus(input: { readonly platform: string; readonly arch: string; readonly environment: NodeJS.ProcessEnv;
  readonly mode?: string; readonly gpuSpace?: string; readonly provider?: LlamaProvider; readonly brokerEnabled?: boolean;
  /** The activation captured its selection (provider absent means it selected none): status reports that activation
   * and never pairs its space with a backend read later (audit R2-12). */
  readonly selectionCaptured?: boolean;
  /** Test seams; the service resolves both as the broker does. */
  readonly modelsRoot?: string; readonly runtimeRoot?: string }): Promise<ModelSetupStatus | { readonly error: string }> {
  let modelsRoot: string, runtimeRoot: string;
  try { modelsRoot = input.modelsRoot ?? resolveModelsRoot();
    runtimeRoot = input.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(input.environment, input.platform).path; }
  catch (error) { return { error: (error as Error).message }; }
  // The backend is detection's: the running selection's own snapshot when the provider carries one, otherwise the
  // records as activation reads them (a cold Windows route has only a placeholder provider; audit M14).
  let provider = input.provider;
  if (!provider && !input.selectionCaptured && input.mode !== 'cpu_only' && (input.platform === 'win32' || input.platform === 'linux')) {
    try { provider = defaultEmbeddingSelection(input.platform, readDefaultSelectionFacts(input.platform, { environment: input.environment, runtimeRoot })).launchSelection?.provider; }
    catch { provider = undefined; }
  }
  const id = input.gpuSpace ? optionForSelection({ mode: input.mode === 'cpu_only' ? 'cpu_only' : 'gpu', gpuSpace: input.gpuSpace,
    ...(provider ? { provider } : {}) }, input.platform) : null;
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
    const joinOnly = brokerJoinOnly(input.environment);
    if (counts.mismatch) block.setup_action = 'Files at pinned paths differ from SAMS\'s pins (listed under mismatch). Moving them aside is the user\'s decision; SAMS never replaces them.';
    else if (counts.missing && !counts.unreadable) {
      // Only where an install can run: a join-only home never writes the model folder, and a broker-disabled home embeds nothing.
      block.setup_action = joinOnly ? 'This home joins another home\'s embedding service and never writes its model folder; files are installed from the home that owns it.'
        : input.brokerEnabled === false ? 'embedding_broker_enabled is false, so the shared OpenCode v2 service embeds nothing; installing files would not change that.'
          : 'Run sams_model_setup with check, discuss its options with the user, and install the one they choose.';
    }
  }
  const live = runningJob(modelsRoot);
  if (live) block.job = { id: live.id, option: live.option, state: 'running', phase: live.progress.phase,
    bytes_done: live.progress.bytesDone, bytes_total: live.progress.bytesTotal };
  else {
    const view = await currentJobView(modelsRoot);
    if (view) block.job = { id: view.job.id, option: view.job.option, state: view.display, ...(view.job.cause ? { cause: view.job.cause } : {}) };
  }
  return block;
}
