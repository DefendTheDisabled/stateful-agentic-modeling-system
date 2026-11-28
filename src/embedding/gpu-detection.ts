/** CP-stm-121/122: model-free background measurement. Imported lazily after init on Windows/Linux. */
import { lstat, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bundleDirectoryHoldsOnlyPinned, llamaBuildFor, llamaRuntimeArtifacts, llamaServerExecutable, modelArtifactReceiptPath,
  verifyModelArtifactSubset, type ModelArtifact } from '../core/model-artifacts.js';
import { resolveModelsRoot } from './broker/constants.js';
import { resolveRuntimeDirectoryWithBranch } from './broker/runtime-root.js';
import { llamaEnvironment } from './broker/llama-environment.js';
import { cudaListedDevices, vulkanListedDevices } from './gpu-device-list.js';
import { requiredLlamaTotalMiB } from './broker/llama-capacity.js';
import { llamaBindingFor } from './broker/llama-selection.js';
import { bindingAdmitted } from './broker/binding-admissions.js';
import { LLAMA_MODELS, llamaModelEnabled } from './llama-models.js';
import { publishGpuRecord } from './gpu-record-files.js';
import { claimGpuProbe, prepareGpuRecordRoot, type GpuProbeClaim } from './gpu-detection-claim.js';
import { runOwnedProbe, type OwnedProbeOptions, type OwnedProbeResult } from './broker/owned-probe.js';
import { GPU_DETECTION_SCHEMA, GPU_DETECTION_RECORD_FILE, GPU_DETECTION_CHECK_FILE, GPU_DETECTION_VULKAN_RECORD_FILE,
  GPU_DETECTION_VULKAN_CHECK_FILE, cuda0Device,
  encodeGpuDetectionLastCheck, encodeGpuDetectionRecord, readDefaultSelectionFacts,
  readGpuDetectionRecord,
  type DefaultSelectionFacts, type GpuCheckCause, type GpuDetectionLastCheck, type GpuDetectionRecord } from './default-selection.js';
import type { GpuBackend } from './gpu-timing.js';
export { readLinuxBootId, readLinuxMachineId } from './default-selection.js';

export interface GpuDetectionOptions {
  /** Test seam; production always uses process.platform. */
  readonly platform?: 'win32' | 'linux';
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
export function gpuDetectionFiles(backend: GpuBackend): { record: string; check: string } {
  return backend === 'CUDA' ? { record: GPU_DETECTION_RECORD_FILE, check: GPU_DETECTION_CHECK_FILE }
    : { record: GPU_DETECTION_VULKAN_RECORD_FILE, check: GPU_DETECTION_VULKAN_CHECK_FILE };
}
/** Distinct files, not a merge of snapshots read by two competing backend writers. */
export async function publishGpuDetection(root: string, backend: GpuBackend, record: GpuDetectionRecord): Promise<void> {
  if (record.devices.some(device => device.backend !== backend)) throw new Error('GPU_DETECTION_WRONG_BACKEND');
  await publishGpuRecord(join(root, gpuDetectionFiles(backend).record), encodeGpuDetectionRecord(record));
}
/** Presence gates only a first measurement, never a remembered capable selection. No receipt or GGUF required. */
export async function firstMeasurementEligible(root: string, artifacts: readonly ModelArtifact[]): Promise<boolean> {
  if (!artifacts.length) return false;
  for (const artifact of artifacts) {
    if (!(await stat(join(root, artifact.path)).catch(() => null))?.isFile()) return false;
  }
  return true;
}
/** Every tier's whole receipt covers the same provider runtime. Table order, no GGUF reads and no receipt writes. */
export function verifyGpuDetectionArtifacts(modelsRoot: string, artifacts: readonly ModelArtifact[], provider: 'llamacpp-cuda' | 'llamacpp-vulkan',
  options: Pick<GpuDetectionOptions, 'receiptPath' | 'signal'> = {}) {
  return verifyModelArtifactSubset(modelsRoot, artifacts, { ...options,
    receiptPaths: Object.keys(LLAMA_MODELS).map(manifest => modelArtifactReceiptPath(modelsRoot, manifest, provider)) });
}
async function measureGpu(backend: GpuBackend, options: GpuDetectionOptions): Promise<GpuDetectionLastCheck | null> {
  const platform = options.platform ?? process.platform;
  if (!['win32', 'linux'].includes(platform) || backend === 'Vulkan' && platform !== 'win32' || options.signal?.aborted) return null;
  const provider = backend === 'Vulkan' ? 'llamacpp-vulkan' : 'llamacpp-cuda';
  let root: string, modelsRoot: string;
  try { root = options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(options.environment, platform).path;
    modelsRoot = options.modelsRoot ?? resolveModelsRoot(); }
  catch { return null; } // No probe, facts, claim or failure-record write for an invalid address.
  const facts = options.facts ?? readDefaultSelectionFacts(platform, { runtimeRoot: root, environment: options.environment })!;
  if (backend === 'Vulkan' && platform === 'win32' && facts.bootId) {
    const fresh = readGpuDetectionRecord(join(root, GPU_DETECTION_RECORD_FILE), facts.machineId);
    if ([fresh, facts.record].some(r => r.state === 'ok' && r.value.measuredBootId === facts.bootId && cuda0Device(r.value))) return null;
  }
  const input = backend === 'Vulkan' ? facts.vulkanRecord : facts.record;
  const previous = input?.state === 'ok' ? input.value : null;
  const hasDevice = (record: GpuDetectionRecord) => backend === 'Vulkan' ? record.devices.length > 0 : !!cuda0Device(record);
  if (!options.force && facts.bootId && previous?.measuredBootId === facts.bootId && hasDevice(previous)) return null;
  const result = (outcome: GpuDetectionLastCheck['outcome'], cause?: GpuCheckCause): GpuDetectionLastCheck =>
    ({ bootId: facts.bootId, atMs: Date.now(), outcome, ...(cause ? { cause } : {}) });
  let check: GpuDetectionLastCheck = result('failed', 'probe_failed');
  let configRoot: string | undefined;
  let skipped = false;
  let claim: GpuProbeClaim | null = null, measuredDevice = false;
  // SAMS-01: every path below writes into R. Where none exists yet, create it as the broker does;
  // use an existing one only if it qualifies. Otherwise write nothing: neither an ordinary R the
  // broker would refuse, nor a record over a same-named file in someone else's folder.
  try { prepareGpuRecordRoot(root); } catch { return result('failed', 'record_unwritable'); }
  try {
    if (!facts.machineId || !facts.bootId) { check = result('failed', 'identity_unavailable'); return check; }
    const artifacts = options.artifacts ?? llamaRuntimeArtifacts(platform, provider);
    const binding = llamaBindingFor(platform, provider);
    const smallestNeed = Math.min(...Object.values(LLAMA_MODELS).filter(model => llamaModelEnabled(model) && bindingAdmitted(binding, model.label))
      .map(model => requiredLlamaTotalMiB(1, platform, model.artifact.sha256)));
    const rememberedCapable = (backend === 'CUDA' ? cuda0Device(previous)?.totalMiB ?? 0
      : Math.max(0, ...(previous?.devices.map(device => device.totalMiB) ?? []))) >= smallestNeed;
    if (!rememberedCapable && !await firstMeasurementEligible(modelsRoot, artifacts)) {
      check = result('ineligible', 'artifact'); return check;
    }
    // The contract version's empty closure must never grant permission, including with a prior capable record.
    if (!artifacts.length) { check = result('failed', 'artifact'); return check; }
    const verified = await verifyGpuDetectionArtifacts(modelsRoot, artifacts, provider, { receiptPath: options.receiptPath, signal: options.signal });
    if (!verified.ok) { check = result('failed', 'artifact'); return check; }
    // Release item B (#3): the probe loads every libggml-* beside the server, so stray files refuse like bad bytes.
    if (platform === 'linux' && !await bundleDirectoryHoldsOnlyPinned(modelsRoot, artifacts,
      options.executable ?? llamaServerExecutable(modelsRoot, platform))) { check = result('failed', 'artifact'); return check; }
    options.signal?.throwIfAborted();
    if (platform === 'linux') {
      let configAbsent = false;
      // lstat, as the worker's checkLlamaSystemConfig: a dangling link is a present entry, not confirmed absence.
      try { await lstat(options.systemConfigPath ?? '/etc/llama.cpp/config.ini'); }
      catch (error) { configAbsent = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
      if (!configAbsent) { check = result('failed', 'system_config'); return check; }
    }
    // CP121 Linux permits concurrent measurements and immediate retries, including after a killed process: no claim there.
    if (platform === 'win32') {
      const completed = (atMs: number) => {
        const record = readGpuDetectionRecord(join(root, gpuDetectionFiles(backend).record), facts.machineId);
        return record.state === 'ok' && record.value.measuredBootId === facts.bootId && record.value.measuredAtMs >= atMs && hasDevice(record.value);
      };
      claim = await claimGpuProbe(root, backend, facts.bootId, facts.machineId, completed, options.force);
      if (!claim) { skipped = true; return null; }
    }
    // Windows: R was made or checked by prepareGpuRecordRoot above and is never recreated here
    // (SAMS-01 round 2); if it has gone, mkdtemp fails and the check reports a failure.
    if (process.platform !== 'win32') await mkdir(root, { recursive: true, mode: 0o700 });
    configRoot = await mkdtemp(join(root, 'llama-config-detect-'));
    await mkdir(join(configRoot, 'llama.cpp'));
    options.signal?.throwIfAborted();
    const executable = options.executable ?? (backend === 'Vulkan'
      ? join(modelsRoot, llamaBuildFor(platform, provider).directory, 'llama-bench.exe') : llamaServerExecutable(modelsRoot, platform));
    const probe = await (options.probe ?? runOwnedProbe)(executable, ['--list-devices'], { cwd: dirname(executable),
      env: llamaEnvironment(configRoot, crypto.randomUUID(), options.environment, platform),
      signal: options.signal, timeoutMs: options.timeoutMs ?? 10_000, maxOutputBytes: options.maxOutputBytes ?? 1_048_576 });
    if (probe.aborted) { check = result('aborted'); return check; }
    if (probe.timedOut) { check = result('timeout'); return check; }
    if (probe.overflow) { check = result('failed', 'output_overflow'); return check; }
    if (/using config file:/i.test(probe.text)) { check = result('failed', 'system_config'); return check; }
    if (/error while loading shared libraries|version [`'"](?:GLIBC_|GLIBCXX_)[^\n]*not found/i.test(probe.text)) {
      check = result('failed', 'runtime_library'); return check;
    }
    if (probe.exitCode !== 0) { check = result('failed', 'probe_failed'); return check; }
    const devices = backend === 'Vulkan' ? vulkanListedDevices(probe.text) : cudaListedDevices(probe.text), device = devices?.find(device => device.index === 0);
    if (devices === null) { check = result('failed', 'probe_failed'); return check; }
    if (backend === 'CUDA' && !device) { check = result('no_cuda0', 'device'); return check; }
    options.signal?.throwIfAborted();
    const build = llamaBuildFor(platform, provider);
    try {
      await publishGpuDetection(root, backend, { schema: GPU_DETECTION_SCHEMA,
        machineId: facts.machineId, measuredAtMs: Date.now(), measuredBootId: facts.bootId,
        measuredBuild: `${build.tag}-${build.commit}`, devices: backend === 'Vulkan' ? devices! : [device!] });
      check = result('measured');
      measuredDevice = backend === 'Vulkan' ? devices!.length > 0 : !!device;
    } catch { check = result('failed', 'record_unwritable'); }
    return check;
  } catch {
    check = options.signal?.aborted ? result('aborted') : result('failed', 'probe_failed');
    return check;
  } finally {
    if (configRoot) await rm(configRoot, { recursive: true, force: true }).catch(() => {});
    // Failures write only this file. A failed contender can never erase a successful measurement.
    if (!skipped) await publishGpuRecord(join(root, gpuDetectionFiles(backend).check), encodeGpuDetectionLastCheck(check)).catch(() => {});
    // Known failures/no device do not consume the Windows boot. A crash before this update recovers within the claim grace.
    if (claim && (check.outcome !== 'measured' || !measuredDevice)) await claim.failed().catch(() => {});
  }
}
export function measureCudaGpu(options: GpuDetectionOptions = {}): Promise<GpuDetectionLastCheck | null> { return measureGpu('CUDA', options); }
export function measureVulkanGpu(options: GpuDetectionOptions = {}): Promise<GpuDetectionLastCheck | null> { return measureGpu('Vulkan', options); }
/** Linux compatibility entry: off-Linux calls still touch no injected input, filesystem or process seam. */
export async function measureLinuxGpu(options: GpuDetectionOptions = {}): Promise<GpuDetectionLastCheck | null> {
  return process.platform === 'linux' ? measureCudaGpu({ ...options, platform: 'linux' }) : null;
}
export type LinuxGpuDetectionOptions = GpuDetectionOptions;
