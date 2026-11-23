/** CP-stm-121/122: immutable device facts and pure tier policy. No probing or native execution. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EmbeddingMode } from '../types.js';
import { requiredLlamaTotalMiB } from './broker/llama-capacity.js';
import { bindingAdmitted } from './broker/binding-admissions.js';
import { embeddingRootOverride, resolveRuntimeDirectoryWithBranch } from './broker/runtime-root.js';
import { LLAMA_MODELS, llamaModelEnabled, type LlamaModel } from './llama-models.js';
import { gpuTimingBuild, readGpuTimings, timingMatches, type GpuBackend, type GpuTimingRecord } from './gpu-timing.js';
import { readLinuxMachineId, readLinuxBootId, windowsMachineId, windowsBootId } from './gpu-identity.js';
import type { LlamaLaunchSelection } from './broker/llama-selection.js';
export { readLinuxMachineId, readLinuxBootId, LINUX_MACHINE_ID_FILE, LINUX_BOOT_ID_FILE } from './gpu-identity.js';

export const DEFAULT_NOMIC_GPU_SPACE = 'nomic-embed-text-v1.5/fp16/tp1';
export const DEFAULT_ENGINE_GPU_SPACE = 'Qwen3-Embedding-8B/q8_0/tq1';
export const GPU_DETECTION_SCHEMA = 'sams.embedding.gpu-detection/1';
export const GPU_DETECTION_RECORD_FILE = 'gpu-detection.json';
export const GPU_DETECTION_CHECK_FILE = 'gpu-detection-last-check.json';
export const GPU_DETECTION_VULKAN_RECORD_FILE = 'gpu-detection-vulkan.json';
export const GPU_DETECTION_VULKAN_CHECK_FILE = 'gpu-detection-vulkan-last-check.json';
export interface DetectedGpuDevice {
  readonly backend: string;
  readonly index: number;
  readonly name: string | null;
  readonly vendor: string | null;
  readonly deviceType: 'discrete' | 'integrated' | null;
  readonly totalMiB: number;
}
export interface GpuDetectionRecord {
  readonly schema: typeof GPU_DETECTION_SCHEMA;
  readonly machineId: string;
  readonly devices: readonly DetectedGpuDevice[];
  readonly measuredAtMs: number;
  readonly measuredBootId: string;
  readonly measuredBuild: string;
}
export const GPU_CHECK_OUTCOMES = ['measured', 'no_cuda0', 'failed', 'timeout', 'aborted', 'ineligible'] as const;
export const GPU_CHECK_CAUSES = ['artifact', 'system_config', 'runtime_library', 'device', 'probe_failed',
  'output_overflow', 'identity_unavailable', 'record_unwritable'] as const;
export type GpuCheckCause = typeof GPU_CHECK_CAUSES[number];
export interface GpuDetectionLastCheck {
  readonly bootId: string | null;
  readonly atMs: number;
  readonly outcome: typeof GPU_CHECK_OUTCOMES[number];
  readonly cause?: GpuCheckCause;
}
export type DetectionRecordRead = { readonly state: 'ok'; readonly value: GpuDetectionRecord }
  | { readonly state: 'no_measurement' | 'record_unreadable' };
export interface DefaultSelectionFacts {
  readonly platform?: 'win32' | 'linux';
  readonly recordPath: string;
  readonly machineId: string | null;
  readonly bootId: string | null;
  readonly record: DetectionRecordRead;
  readonly lastCheck: GpuDetectionLastCheck | null;
  readonly vulkanRecordPath?: string;
  readonly vulkanRecord?: DetectionRecordRead;
  readonly vulkanLastCheck?: GpuDetectionLastCheck | null;
  readonly timings?: readonly GpuTimingRecord[];
}
export interface ExcludedGpuTier { readonly model: string; readonly reason: 'disabled' | 'unadmitted' }
export type DefaultSelectionBasis =
  | { readonly kind: 'platform' }
  | { readonly kind: 'no_measurement'; readonly needMiB: number }
  | { readonly kind: 'record_unreadable'; readonly needMiB: number; readonly path: string }
  | { readonly kind: 'gpu_unadmitted'; readonly needMiB: number; readonly totalMiB?: number; readonly measuredAtMs?: number; readonly models?: readonly ExcludedGpuTier[] }
  | { readonly kind: 'gpu_below_need'; readonly needMiB: number; readonly totalMiB: number; readonly measuredAtMs: number }
  | { readonly kind: 'integrated_only'; readonly measuredAtMs: number }
  | { readonly kind: 'detected_gpu'; readonly needMiB: number; readonly totalMiB: number; readonly measuredAtMs: number;
      readonly tier?: string; readonly backend?: GpuBackend; readonly deviceIndex?: number; readonly deviceName?: string | null;
      readonly lowered?: readonly string[]; readonly slow?: true };
export interface DefaultEmbeddingSelection {
  readonly mode: EmbeddingMode;
  readonly gpuSpace: string;
  readonly basis: DefaultSelectionBasis;
  /** Optional internal launch data; a project pin retargets only its model manifest. */
  readonly launchSelection?: LlamaLaunchSelection;
}
export interface DefaultSelectionSnapshot {
  readonly selection: DefaultEmbeddingSelection;
  readonly facts: DefaultSelectionFacts;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const time = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const machine = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
const metadata = (v: unknown) => v === null || typeof v === 'string' && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);
export function parseGpuDetectionRecord(v: unknown): GpuDetectionRecord | null {
  if (!object(v) || !exact(v, ['schema', 'machineId', 'devices', 'measuredAtMs', 'measuredBootId', 'measuredBuild'])
    || v.schema !== GPU_DETECTION_SCHEMA || !machine(v.machineId) || !time(v.measuredAtMs) || !uuid(v.measuredBootId)
    || typeof v.measuredBuild !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(v.measuredBuild)
    || !Array.isArray(v.devices) || v.devices.length > 32) return null;
  const seen = new Set<string>();
  for (const d of v.devices) {
    if (!object(d) || !exact(d, ['backend', 'index', 'name', 'vendor', 'deviceType', 'totalMiB'])
      || typeof d.backend !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(d.backend)
      || !time(d.index) || !time(d.totalMiB) || d.totalMiB === 0 || !metadata(d.name) || !metadata(d.vendor)
      || !(d.deviceType === null || d.deviceType === 'discrete' || d.deviceType === 'integrated')) return null;
    const key = `${d.backend}:${d.index}`;
    if (seen.has(key)) return null;
    seen.add(key);
  }
  return Object.freeze({ ...v, devices: Object.freeze(v.devices.map(d => Object.freeze({ ...d }))) }) as unknown as GpuDetectionRecord;
}
export function parseGpuDetectionLastCheck(v: unknown): GpuDetectionLastCheck | null {
  if (!object(v) || !exact(v, ['bootId', 'atMs', 'outcome', ...(Object.hasOwn(v, 'cause') ? ['cause'] : [])])
    || !(v.bootId === null || uuid(v.bootId)) || !time(v.atMs)
    || !(GPU_CHECK_OUTCOMES as readonly unknown[]).includes(v.outcome)
    || (Object.hasOwn(v, 'cause') && !(GPU_CHECK_CAUSES as readonly unknown[]).includes(v.cause))) return null;
  return Object.freeze({ ...v }) as unknown as GpuDetectionLastCheck;
}
export function encodeGpuDetectionRecord(v: GpuDetectionRecord): string {
  const parsed = parseGpuDetectionRecord(v); if (!parsed) throw new Error('INVALID_GPU_DETECTION_RECORD');
  return JSON.stringify(parsed) + '\n';
}
export function encodeGpuDetectionLastCheck(v: GpuDetectionLastCheck): string {
  const parsed = parseGpuDetectionLastCheck(v); if (!parsed) throw new Error('INVALID_GPU_DETECTION_CHECK');
  return JSON.stringify(parsed) + '\n';
}
export type DetectionFileReader = (path: string) => string;
const readText: DetectionFileReader = path => readFileSync(path, 'utf8');
export function readGpuDetectionRecord(path: string, machineId: string | null, read: DetectionFileReader = readText): DetectionRecordRead {
  try {
    const text = read(path), value = text.length <= 65_536 ? parseGpuDetectionRecord(JSON.parse(text)) : null;
    if (!value || !machineId) return { state: 'record_unreadable' };
    return value.machineId === machineId ? { state: 'ok', value } : { state: 'no_measurement' };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no_measurement' : 'record_unreadable' };
  }
}
export function readGpuDetectionLastCheck(path: string, read: DetectionFileReader = readText): GpuDetectionLastCheck | null {
  try { const text = read(path); return text.length <= 4096 ? parseGpuDetectionLastCheck(JSON.parse(text)) : null; } catch { return null; }
}
/** A single synchronous model-free snapshot per config resolution. Unsupported platforms do no reads. */
export function readDefaultSelectionFacts(platform: string = process.platform, options: {
  readonly environment?: NodeJS.ProcessEnv; readonly runtimeRoot?: string; readonly read?: DetectionFileReader;
  readonly hostname?: string; readonly nowMs?: number; readonly uptimeSeconds?: number;
} = {}): DefaultSelectionFacts | undefined {
  if (platform !== 'linux' && platform !== 'win32') return undefined;
  const read = options.read ?? readText;
  let root: string;
  try { embeddingRootOverride('SAMS_MODELS_ROOT', options.environment);
    root = options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(options.environment, platform).path; }
  catch { return undefined; } // An invalid explicit root supplies no machine facts, never fallback I/O.
  const machineId = platform === 'linux' ? readLinuxMachineId(read) : windowsMachineId(options.hostname);
  const bootId = platform === 'linux' ? readLinuxBootId(read) : windowsBootId(options.nowMs, options.uptimeSeconds);
  return Object.freeze({ platform, recordPath: join(root, GPU_DETECTION_RECORD_FILE), machineId, bootId,
    record: Object.freeze(readGpuDetectionRecord(join(root, GPU_DETECTION_RECORD_FILE), machineId, read)),
    lastCheck: readGpuDetectionLastCheck(join(root, GPU_DETECTION_CHECK_FILE), read),
    ...(platform === 'win32' ? { vulkanRecordPath: join(root, GPU_DETECTION_VULKAN_RECORD_FILE),
      vulkanRecord: Object.freeze(readGpuDetectionRecord(join(root, GPU_DETECTION_VULKAN_RECORD_FILE), machineId, read)),
      vulkanLastCheck: readGpuDetectionLastCheck(join(root, GPU_DETECTION_VULKAN_CHECK_FILE), read) } : {}),
    timings: readGpuTimings(root, read, platform === 'linux' ? ['CUDA'] : ['CUDA', 'Vulkan']) });
}
export function cuda0Device(record: GpuDetectionRecord | null | undefined): DetectedGpuDevice | undefined {
  return record?.devices.find(d => d.backend === 'CUDA' && d.index === 0);
}
export function timingForGpuTier(platform: string, facts: DefaultSelectionFacts, device: DetectedGpuDevice, modelManifest: string): GpuTimingRecord | null {
  const backend = device.backend as GpuBackend, build = gpuTimingBuild(platform, backend);
  if (!build || !facts.machineId || !device.name) return null;
  const binding = backend === 'CUDA' ? platform === 'linux' ? 'llamacpp-cuda-linux/q8_0' : 'llamacpp-cuda/q8_0' : 'llamacpp-vulkan/q8_0';
  return facts.timings?.find(record => timingMatches(record, { backend, binding, modelManifest, deviceName: device.name!,
    totalMiB: device.totalMiB, build, machineId: facts.machineId! })) ?? null;
}
export function defaultEmbeddingSelection(platform: string = process.platform, facts?: DefaultSelectionFacts): DefaultEmbeddingSelection {
  if (platform !== 'linux' && platform !== 'win32') return Object.freeze({ mode: 'cpu_only',
    gpuSpace: DEFAULT_NOMIC_GPU_SPACE, basis: Object.freeze({ kind: 'platform' }) });
  const needMiB = requiredLlamaTotalMiB(1, platform);
  const tiers = Object.values(LLAMA_MODELS).sort((a, b) => b.bytes - a.bytes);
  const cuda = facts?.record.state === 'ok' ? facts.record.value : null;
  const vulkanInput = facts?.vulkanRecord?.state === 'ok' ? facts.vulkanRecord.value : null;
  const invalidVulkan = !!vulkanInput?.devices.some(d => d.backend !== 'Vulkan');
  const vulkan = invalidVulkan ? null : vulkanInput;
  const cuda0 = cuda0Device(cuda);
  const vulkanDevices = vulkan?.devices.filter(d => d.backend === 'Vulkan') ?? [];
  const nvidia = vulkanDevices.some(d => /nvidia/i.test(`${d.vendor ?? ''} ${d.name ?? ''}`));
  const unreadable = facts?.record.state === 'record_unreadable' ? facts.recordPath
    : facts?.vulkanRecord?.state === 'record_unreadable' || invalidVulkan ? facts!.vulkanRecordPath ?? facts!.recordPath : null;
  const unknownWindows = (kind: 'no_measurement' | 'record_unreadable' = unreadable ? 'record_unreadable' : 'no_measurement',
    device?: DetectedGpuDevice): DefaultEmbeddingSelection => selected('gpu', DEFAULT_NOMIC_GPU_SPACE, kind === 'record_unreadable'
      ? { kind, needMiB, path: unreadable ?? facts?.recordPath ?? '' } : { kind, needMiB }, device, tiers[0]!.artifact.sha256);
  const selected = (mode: EmbeddingMode, gpuSpace: string, basis: DefaultSelectionBasis,
    device?: DetectedGpuDevice, manifest?: string): DefaultEmbeddingSelection => Object.freeze({ mode, gpuSpace,
      basis: Object.freeze(basis), ...(device && (device.backend === 'CUDA' || device.backend === 'Vulkan' && platform === 'win32') && manifest ? { launchSelection: Object.freeze({
        provider: device.backend === 'Vulkan' ? 'llamacpp-vulkan' as const : 'llamacpp-cuda' as const, modelManifest: manifest, deviceIndex: device.index, deviceName: device.name ?? '',
      }) } : {}) });
  const cpu = (basis: DefaultSelectionBasis, device?: DetectedGpuDevice): DefaultEmbeddingSelection =>
    platform === 'win32' && (unreadable || !cuda0 && nvidia) ? unknownWindows(undefined, device)
      : selected('cpu_only', platform === 'win32' ? DEFAULT_NOMIC_GPU_SPACE : DEFAULT_ENGINE_GPU_SPACE, basis, device, tiers[0]!.artifact.sha256);
  if (platform === 'linux' && facts?.record.state === 'record_unreadable') {
    return bindingAdmitted('llamacpp-cuda-linux/q8_0', DEFAULT_ENGINE_GPU_SPACE)
      ? selected('gpu', DEFAULT_ENGINE_GPU_SPACE, { kind: 'record_unreadable', path: facts.recordPath, needMiB })
      : cpu({ kind: 'gpu_unadmitted', needMiB });
  }
  // Integrated GPUs are never a Qwen candidate, because of two failures seen on the integrated GPU tested (CP-stm-122):
  // Vulkan reports its shared system memory as its total (2 GB in Windows, listed as 33,474 MiB), so the memory rule
  // below would pick the largest model; and the speed check can only lower the model, never move a machine to the
  // processor, while that GPU was too slow for every model (0.6B 779 ms per text, against nomic on the processor at
  // 40 ms per document). A machine with only integrated graphics therefore gets the processor default.
  const candidate = cuda0 ?? (platform === 'win32' ? [...vulkanDevices]
    .filter(d => d.deviceType !== 'integrated' && !/nvidia/i.test(`${d.vendor ?? ''} ${d.name ?? ''}`))
    .sort((a, b) => b.totalMiB - a.totalMiB || a.index - b.index)[0] : undefined);
  if (!candidate) {
    if (platform === 'linux') return cpu({ kind: 'no_measurement', needMiB });
    if (unreadable || nvidia || !vulkan) return unknownWindows();
    return cpu(vulkanDevices.length ? { kind: 'integrated_only', measuredAtMs: vulkan.measuredAtMs }
      : { kind: 'gpu_below_need', totalMiB: 0, needMiB, measuredAtMs: vulkan.measuredAtMs });
  }
  const backend = candidate.backend as GpuBackend, record = backend === 'CUDA' ? cuda! : vulkan!;
  const binding = backend === 'CUDA' ? platform === 'linux' ? 'llamacpp-cuda-linux/q8_0' : 'llamacpp-cuda/q8_0' : 'llamacpp-vulkan/q8_0';
  const fitting = tiers.filter(model => requiredLlamaTotalMiB(1, platform, model.artifact.sha256) <= candidate.totalMiB);
  const eligible = fitting.filter(model => llamaModelEnabled(model) && bindingAdmitted(binding, model.label));
  if (!eligible.length) {
    if (!fitting.length) return cpu({ kind: 'gpu_below_need', totalMiB: candidate.totalMiB,
      needMiB: requiredLlamaTotalMiB(1, platform, (tiers.filter(llamaModelEnabled).at(-1) ?? tiers.at(-1)!).artifact.sha256),
      measuredAtMs: record.measuredAtMs }, candidate);
    return cpu({ kind: 'gpu_unadmitted', needMiB: requiredLlamaTotalMiB(1, platform, fitting[0]!.artifact.sha256),
      totalMiB: candidate.totalMiB, measuredAtMs: record.measuredAtMs,
      models: Object.freeze(fitting.map(model => Object.freeze({ model: model.label,
        reason: llamaModelEnabled(model) ? 'unadmitted' as const : 'disabled' as const }))) }, candidate);
  }
  const tooSlow = (model: LlamaModel) => {
    return !!facts && timingForGpuTier(platform, facts, candidate, model.artifact.sha256)?.verdict === 'too_slow';
  };
  const fast = eligible.find(model => !tooSlow(model)), model = fast ?? eligible.at(-1)!;
  const skipped = eligible.slice(0, eligible.indexOf(model)).map(model => model.modelName.slice('Qwen3-Embedding-'.length));
  return selected('gpu', model.label, { kind: 'detected_gpu', tier: model.modelName.slice('Qwen3-Embedding-'.length), backend,
    deviceIndex: candidate.index, deviceName: candidate.name, totalMiB: candidate.totalMiB,
    needMiB: requiredLlamaTotalMiB(1, platform, model.artifact.sha256), measuredAtMs: record.measuredAtMs,
    ...(skipped.length ? { lowered: Object.freeze(skipped) } : {}), ...(!fast ? { slow: true as const } : {}) }, candidate, model.artifact.sha256);
}
