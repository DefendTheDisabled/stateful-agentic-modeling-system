/** CP-stm-121: Linux-only, model-free background measurement. Imported lazily after init. */
import { mkdir, mkdtemp, rename, rm, stat, writeFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { llamaBuildFor, llamaRuntimeArtifacts, llamaServerExecutable, verifyModelArtifactSubset, type ModelArtifact } from '../core/model-artifacts.js';
import { resolveModelsRoot } from './broker/constants.js';
import { resolveRuntimeDirectoryWithBranch } from './broker/discovery.js';
import { cuda0TotalMiB } from './broker/llama-native.js';
import { requiredLlamaTotalMiB } from './broker/llama-capacity.js';
import { runOwnedProbe, type OwnedProbeOptions, type OwnedProbeResult } from './broker/owned-probe.js';
import { GPU_DETECTION_SCHEMA, GPU_DETECTION_RECORD_FILE, GPU_DETECTION_CHECK_FILE, cuda0Device,
  encodeGpuDetectionLastCheck, encodeGpuDetectionRecord, readDefaultSelectionFacts,
  type DefaultSelectionFacts, type GpuCheckCause, type GpuDetectionLastCheck } from './default-selection.js';
export { readLinuxBootId, readLinuxMachineId } from './default-selection.js';

export interface LinuxGpuDetectionOptions {
  readonly runtimeRoot?: string;
  readonly modelsRoot?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Explicit setup measures again even after a successful check this boot. */
  readonly force?: boolean;
  readonly artifacts?: readonly ModelArtifact[];
  readonly executable?: string;
  readonly facts?: DefaultSelectionFacts;
  readonly receiptPath?: string;
  readonly systemConfigPath?: string;
  readonly probe?: (executable: string, args: readonly string[], options: OwnedProbeOptions) => Promise<OwnedProbeResult>;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}
async function publish(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { await writeFile(temporary, text, { flag: 'wx', mode: 0o600 }); await rename(temporary, path); }
  finally { await unlink(temporary).catch(() => {}); }
}
/** Presence gates only a first measurement, never a remembered capable selection. No receipt or GGUF required. */
export async function firstMeasurementEligible(root: string, artifacts: readonly ModelArtifact[]): Promise<boolean> {
  if (!artifacts.length) return false;
  for (const artifact of artifacts) {
    if (!(await stat(join(root, artifact.path)).catch(() => null))?.isFile()) return false;
  }
  return true;
}
export async function measureLinuxGpu(options: LinuxGpuDetectionOptions = {}): Promise<GpuDetectionLastCheck | null> {
  // Defense in depth: initialization on Windows never imports this module, and calling it does no work there.
  if (process.platform !== 'linux' || options.signal?.aborted) return null;
  const root = options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(options.environment).path;
  const facts = options.facts ?? readDefaultSelectionFacts('linux', { runtimeRoot: root })!;
  const previous = facts.record.state === 'ok' ? facts.record.value : null;
  if (!options.force && facts.bootId && previous?.measuredBootId === facts.bootId && cuda0Device(previous)) return null;
  const result = (outcome: GpuDetectionLastCheck['outcome'], cause?: GpuCheckCause): GpuDetectionLastCheck =>
    ({ bootId: facts.bootId, atMs: Date.now(), outcome, ...(cause ? { cause } : {}) });
  let check: GpuDetectionLastCheck = result('failed', 'probe_failed');
  let configRoot: string | undefined;
  try {
    if (!facts.machineId || !facts.bootId) { check = result('failed', 'identity_unavailable'); return check; }
    const modelsRoot = options.modelsRoot ?? resolveModelsRoot();
    const artifacts = options.artifacts ?? llamaRuntimeArtifacts('linux');
    const rememberedCapable = (cuda0Device(previous)?.totalMiB ?? 0) >= requiredLlamaTotalMiB(1, 'linux');
    if (!rememberedCapable && !await firstMeasurementEligible(modelsRoot, artifacts)) {
      check = result('ineligible', 'artifact'); return check;
    }
    // The contract version's empty closure must never grant permission, including with a prior capable record.
    if (!artifacts.length) { check = result('failed', 'artifact'); return check; }
    const verified = await verifyModelArtifactSubset(modelsRoot, artifacts, { receiptPath: options.receiptPath, signal: options.signal });
    if (!verified.ok) { check = result('failed', 'artifact'); return check; }
    options.signal?.throwIfAborted();
    let configAbsent = false;
    try { await stat(options.systemConfigPath ?? '/etc/llama.cpp/config.ini'); }
    catch (error) { configAbsent = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
    if (!configAbsent) { check = result('failed', 'system_config'); return check; }
    await mkdir(root, { recursive: true, mode: 0o700 });
    configRoot = await mkdtemp(join(root, 'llama-config-detect-'));
    await mkdir(join(configRoot, 'llama.cpp'));
    options.signal?.throwIfAborted();
    const executable = options.executable ?? llamaServerExecutable(modelsRoot, 'linux');
    const probe = await (options.probe ?? runOwnedProbe)(executable, ['--list-devices'], { cwd: dirname(executable),
      env: { HOME: configRoot, XDG_CONFIG_HOME: configRoot, LLAMA_API_KEY: crypto.randomUUID() },
      signal: options.signal, timeoutMs: options.timeoutMs ?? 10_000, maxOutputBytes: options.maxOutputBytes ?? 1_048_576 });
    if (probe.aborted) { check = result('aborted'); return check; }
    if (probe.timedOut) { check = result('timeout'); return check; }
    if (probe.overflow) { check = result('failed', 'output_overflow'); return check; }
    if (/using config file:/i.test(probe.text)) { check = result('failed', 'system_config'); return check; }
    if (/error while loading shared libraries|version [`'"](?:GLIBC_|GLIBCXX_)[^\n]*not found/i.test(probe.text)) {
      check = result('failed', 'runtime_library'); return check;
    }
    if (probe.exitCode !== 0) { check = result('failed', 'probe_failed'); return check; }
    const totalMiB = cuda0TotalMiB(probe.text);
    if (totalMiB === null) { check = result('no_cuda0', 'device'); return check; }
    options.signal?.throwIfAborted();
    const build = llamaBuildFor('linux');
    try {
      await publish(join(root, GPU_DETECTION_RECORD_FILE), encodeGpuDetectionRecord({ schema: GPU_DETECTION_SCHEMA,
        machineId: facts.machineId, measuredAtMs: Date.now(), measuredBootId: facts.bootId,
        measuredBuild: `${build.tag}-${build.commit}`, devices: [{ backend: 'CUDA', index: 0, name: null, vendor: null,
          deviceType: null, totalMiB }] }));
      check = result('measured');
    } catch { check = result('failed', 'record_unwritable'); }
    return check;
  } catch {
    check = options.signal?.aborted ? result('aborted') : result('failed', 'probe_failed');
    return check;
  } finally {
    if (configRoot) await rm(configRoot, { recursive: true, force: true }).catch(() => {});
    // Failures write only this file. A failed contender can never erase a successful measurement.
    await publish(join(root, GPU_DETECTION_CHECK_FILE), encodeGpuDetectionLastCheck(check)).catch(() => {});
  }
}
