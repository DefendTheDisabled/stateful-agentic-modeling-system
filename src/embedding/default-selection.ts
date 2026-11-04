/** CP-stm-121: immutable selection facts and pure policy. No probing, native or verification imports. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EmbeddingMode } from '../types.js';
import { requiredLlamaTotalMiB } from './broker/llama-capacity.js';
import { admittedBindings } from './broker/binding-admissions.js';
import { resolveRuntimeDirectoryWithBranch } from './broker/runtime-root.js';

export const DEFAULT_NOMIC_GPU_SPACE = 'nomic-embed-text-v1.5/fp16/tp1';
export const DEFAULT_ENGINE_GPU_SPACE = 'Qwen3-Embedding-8B/q8_0/tq1';
export const GPU_DETECTION_SCHEMA = 'sams.embedding.gpu-detection/1';
export const GPU_DETECTION_RECORD_FILE = 'gpu-detection.json';
export const GPU_DETECTION_CHECK_FILE = 'gpu-detection-last-check.json';
export const LINUX_MACHINE_ID_FILE = '/etc/machine-id';
export const LINUX_BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';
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
  readonly recordPath: string;
  readonly machineId: string | null;
  readonly bootId: string | null;
  readonly record: DetectionRecordRead;
  readonly lastCheck: GpuDetectionLastCheck | null;
}
export type DefaultSelectionBasis =
  | { readonly kind: 'platform' }
  | { readonly kind: 'no_measurement'; readonly needMiB: number }
  | { readonly kind: 'record_unreadable'; readonly needMiB: number; readonly path: string }
  | { readonly kind: 'gpu_unadmitted'; readonly needMiB: number; readonly totalMiB?: number; readonly measuredAtMs?: number }
  | { readonly kind: 'detected_gpu' | 'gpu_below_need'; readonly needMiB: number; readonly totalMiB: number; readonly measuredAtMs: number };
export interface DefaultEmbeddingSelection {
  readonly mode: EmbeddingMode;
  readonly gpuSpace: string;
  readonly basis: DefaultSelectionBasis;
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
const metadata = (v: unknown) => v === null || typeof v === 'string' && v.length <= 256 && !/[\x00-\x1f]/.test(v);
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
/** Kernel IDs only; these readers perform no native calls and are never called off Linux. */
export function readLinuxMachineId(read: DetectionFileReader = readText): string | null {
  try { const id = read(LINUX_MACHINE_ID_FILE).trim(); return machine(id) ? id : null; } catch { return null; }
}
export function readLinuxBootId(read: DetectionFileReader = readText): string | null {
  try { const id = read(LINUX_BOOT_ID_FILE).trim(); return uuid(id) ? id : null; } catch { return null; }
}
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
/** A single synchronous snapshot per config resolution. Windows takes this branch before any read or root lookup. */
export function readDefaultSelectionFacts(platform: string = process.platform, options: {
  readonly environment?: NodeJS.ProcessEnv; readonly runtimeRoot?: string; readonly read?: DetectionFileReader;
} = {}): DefaultSelectionFacts | undefined {
  if (platform !== 'linux') return undefined;
  const read = options.read ?? readText;
  const root = options.runtimeRoot ?? resolveRuntimeDirectoryWithBranch(options.environment, platform).path;
  const machineId = readLinuxMachineId(read), bootId = readLinuxBootId(read);
  return Object.freeze({ recordPath: join(root, GPU_DETECTION_RECORD_FILE), machineId, bootId,
    record: Object.freeze(readGpuDetectionRecord(join(root, GPU_DETECTION_RECORD_FILE), machineId, read)),
    lastCheck: readGpuDetectionLastCheck(join(root, GPU_DETECTION_CHECK_FILE), read) });
}
export function cuda0Device(record: GpuDetectionRecord | null | undefined): DetectedGpuDevice | undefined {
  return record?.devices.find(d => d.backend === 'CUDA' && d.index === 0);
}
export function defaultEmbeddingSelection(platform: string = process.platform, facts?: DefaultSelectionFacts): DefaultEmbeddingSelection {
  if (platform !== 'linux') return Object.freeze({ mode: platform === 'win32' ? 'gpu' : 'cpu_only',
    gpuSpace: DEFAULT_NOMIC_GPU_SPACE, basis: Object.freeze({ kind: 'platform' }) });
  const needMiB = requiredLlamaTotalMiB(1, 'linux');
  let basis: DefaultSelectionBasis;
  if (facts?.record.state === 'record_unreadable') basis = { kind: 'record_unreadable', path: facts.recordPath, needMiB };
  else {
    const record = facts?.record.state === 'ok' ? facts.record.value : null, device = cuda0Device(record);
    basis = device && record ? { kind: device.totalMiB >= needMiB ? 'detected_gpu' : 'gpu_below_need',
      totalMiB: device.totalMiB, needMiB, measuredAtMs: record.measuredAtMs } : { kind: 'no_measurement', needMiB };
  }
  if ((basis.kind === 'detected_gpu' || basis.kind === 'record_unreadable')
    && !admittedBindings('gpu').includes('llamacpp-cuda-linux/q8_0')) {
    basis = { kind: 'gpu_unadmitted', needMiB, ...(basis.kind === 'detected_gpu'
      ? { totalMiB: basis.totalMiB, measuredAtMs: basis.measuredAtMs } : {}) };
  }
  return Object.freeze({ mode: basis.kind === 'detected_gpu' || basis.kind === 'record_unreadable' ? 'gpu' : 'cpu_only', gpuSpace: DEFAULT_ENGINE_GPU_SPACE,
    basis: Object.freeze(basis) });
}
