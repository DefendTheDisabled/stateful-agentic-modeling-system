/** CP-stm-122: finite per-card/model timing records. No probing, model execution or ambient runtime-root lookup. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { llamaBuildFor, llamaRuntimeArtifacts } from '../core/model-artifact-data.js';
import { bindingCostFor } from './binding-cost.js';
import { llamaModel, LLAMA_MODELS } from './llama-models.js';
import { validMachineId, type DetectionFileReader } from './gpu-identity.js';
import { publishGpuRecord } from './gpu-record-files.js';
import type { SpaceCalibration } from './space-calibration.js';
export type GpuBackend = 'CUDA' | 'Vulkan';
export const GPU_TIMING_SCHEMA = 'sams.embedding.gpu-timing/1';
export interface GpuTimingKey {
  readonly backend: GpuBackend; readonly binding: string; readonly modelManifest: string;
  readonly deviceName: string; readonly totalMiB: number; readonly build: string; readonly machineId: string;
}
export interface GpuTimingSamples { readonly queryMs: number; readonly documentMs: number }
export interface GpuTimingRecord extends GpuTimingKey, GpuTimingSamples {
  readonly schema: typeof GPU_TIMING_SCHEMA; readonly measuredAtMs: number;
  readonly documentBarMs: number; readonly queryBarMs: number; readonly verdict: 'fast_enough' | 'too_slow';
}
/** Runtime build = pinned engine revision AND the OS/backend server binary digest, not a mutable installation path. */
export function gpuTimingBuild(platform: string, backend: GpuBackend = 'CUDA'): string | null {
  if (backend === 'Vulkan' && platform !== 'win32') return null;
  const provider = backend === 'Vulkan' ? 'llamacpp-vulkan' : 'llamacpp-cuda';
  const build = llamaBuildFor(platform, provider), binary = llamaRuntimeArtifacts(platform, provider).find(file => /(?:^|[/\\])llama-server(?:\.exe)?$/.test(file.path));
  return binary ? `${build.tag}-${build.commit}:${binary.sha256}` : null;
}
export function gpuTimingFile(backend: GpuBackend, modelManifest: string): string {
  const model = llamaModel(modelManifest); if (!model) throw new RangeError('CP122_UNKNOWN_TIMING_MODEL');
  return `gpu-timing-${backend}-${model.modelName}.json`;
}
export function gpuTimingBars(binding: string, manifest: string): { documentBarMs: number; queryBarMs: number } | null {
  const row = bindingCostFor(binding, manifest);
  return row ? { documentBarMs: row.perItemMs, queryBarMs: Math.floor(100 + 0.5 * row.perItemMs) } : null;
}
const finiteTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const metadata = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);
export function parseGpuTimingRecord(value: unknown): GpuTimingRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = ['schema', 'backend', 'binding', 'modelManifest', 'deviceName', 'totalMiB', 'build', 'machineId',
    'queryMs', 'documentMs', 'measuredAtMs', 'documentBarMs', 'queryBarMs', 'verdict'];
  if (Object.keys(v).length !== keys.length || !keys.every(key => Object.hasOwn(v, key)) || v.schema !== GPU_TIMING_SCHEMA
    || !['CUDA', 'Vulkan'].includes(v.backend as string) || typeof v.binding !== 'string'
    || !(v.backend === 'CUDA' ? ['llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0'] : ['llamacpp-vulkan/q8_0']).includes(v.binding)
    || typeof v.modelManifest !== 'string' || !llamaModel(v.modelManifest) || !metadata(v.deviceName)
    || !Number.isSafeInteger(v.totalMiB) || (v.totalMiB as number) <= 0 || !validMachineId(v.machineId)
    || typeof v.build !== 'string' || !/^[a-zA-Z0-9._:-]{1,256}$/.test(v.build)
    || !finiteTime(v.queryMs) || !finiteTime(v.documentMs) || !finiteTime(v.documentBarMs) || !finiteTime(v.queryBarMs)
    || !Number.isSafeInteger(v.measuredAtMs) || (v.measuredAtMs as number) < 0
    || v.verdict !== (v.queryMs <= v.queryBarMs && v.documentMs <= v.documentBarMs ? 'fast_enough' : 'too_slow')) return null;
  return Object.freeze({ ...v }) as unknown as GpuTimingRecord;
}
export function readGpuTimingRecord(path: string, read: DetectionFileReader = path => readFileSync(path, 'utf8')): GpuTimingRecord | null {
  try { const text = read(path); return text.length <= 4096 ? parseGpuTimingRecord(JSON.parse(text)) : null; } catch { return null; }
}
export function timingMatches(record: GpuTimingRecord, key: GpuTimingKey): boolean {
  const bars = gpuTimingBars(key.binding, key.modelManifest);
  return !!bars && (['backend', 'binding', 'modelManifest', 'deviceName', 'totalMiB', 'build', 'machineId'] as const).every(field => record[field] === key[field])
    && record.queryBarMs === bars.queryBarMs && record.documentBarMs === bars.documentBarMs;
}
export function makeGpuTimingRecord(key: GpuTimingKey, samples: GpuTimingSamples, measuredAtMs = Date.now()): GpuTimingRecord {
  const bars = gpuTimingBars(key.binding, key.modelManifest); if (!bars) throw new RangeError('CP122_UNCOSTED_TIMING_PAIR');
  const parsed = parseGpuTimingRecord({ ...key, ...samples, ...bars, schema: GPU_TIMING_SCHEMA, measuredAtMs,
    verdict: samples.queryMs <= bars.queryBarMs && samples.documentMs <= bars.documentBarMs ? 'fast_enough' : 'too_slow' });
  if (!parsed) throw new RangeError('CP122_INVALID_TIMING_RECORD'); return parsed;
}
export async function writeGpuTimingRecord(root: string, record: GpuTimingRecord): Promise<boolean> {
  const path = join(root, gpuTimingFile(record.backend, record.modelManifest)), previous = readGpuTimingRecord(path);
  if (previous && timingMatches(previous, record)) return false;
  await publishGpuRecord(path, JSON.stringify(record) + '\n'); return true;
}
export function readGpuTimings(root: string, read?: DetectionFileReader, backends: readonly GpuBackend[] = ['CUDA', 'Vulkan']): readonly GpuTimingRecord[] {
  return Object.freeze(backends.flatMap(backend => Object.keys(LLAMA_MODELS).flatMap(manifest => {
    const record = readGpuTimingRecord(join(root, gpuTimingFile(backend, manifest)), read);
    return record?.backend === backend && record.modelManifest === manifest ? [record] : [];
  })));
}
export type SentinelCheckResult = { readonly passed: false } | { readonly passed: true; readonly timing: GpuTimingSamples | null };
/** Known-answer failure refuses the model. A missing/bad clock only loses timing evidence, never valid vectors. */
export async function runTimedSentinels<T>(sentinels: SpaceCalibration['sentinels'], run: (s: SpaceCalibration['sentinels'][number]) => Promise<T>,
  check: (result: T, s: SpaceCalibration['sentinels'][number]) => boolean, capture: boolean,
  clock: () => number = () => performance.now()): Promise<SentinelCheckResult> {
  const readClock = () => { try { return clock(); } catch { return Number.NaN; } };
  let queryMs: number | undefined, documentMs: number | undefined;
  for (const sentinel of sentinels) {
    const target = capture && sentinel.kind === 'document' && sentinel.text.length === 2048;
    const before = target ? readClock() : 0, result = await run(sentinel), elapsed = target ? readClock() - before : 0;
    if (!check(result, sentinel)) return { passed: false };
    if (target) documentMs = elapsed;
  }
  if (capture) {
    // The first q256 can pay lazy shape/pipeline setup. Retake it only after the complete known-answer grid is warm.
    const query = sentinels.find(s => s.kind === 'query' && s.text.length === 256);
    if (!query) return { passed: false };
    const before = readClock(), result = await run(query); queryMs = readClock() - before;
    if (!check(result, query)) return { passed: false };
  }
  return { passed: true, timing: capture && finiteTime(queryMs) && finiteTime(documentMs) ? { queryMs, documentMs } : null };
}
