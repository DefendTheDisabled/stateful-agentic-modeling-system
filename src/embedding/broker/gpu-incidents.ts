/** CP-stm-106: bounded, content-free GPU failure evidence. No raw stderr leaves the classifier. */
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { FATAL_CLASSES, GPU_INCIDENT_CLASSIFIER_CARRY_BYTES, GPU_INCIDENT_LOG_ROTATE_BYTES,
  GPU_RECOVERY_STABLE_MS, type FatalClass } from './constants.js';

export const GPU_INCIDENT_FILE = 'gpu-incidents.jsonl';
export const GPU_INCIDENT_CAUSES = ['gpu_out_of_memory', 'device_removed', 'device_hung',
  'driver_timeout', 'adapter_unavailable', 'other_gpu_runtime', 'none'] as const;
export type GpuIncidentCause = typeof GPU_INCIDENT_CAUSES[number];
export type GpuIncidentPhase = 'loading' | 'warmup' | 'serving' | 'idle' | 'retiring';
export type GpuIncidentExit = 'terminal_guard' | 'crash' | 'custody_deadline' | 'start_failed' | 'unverified';
export type GpuIncidentStep = 'retried' | 'service_failed';
export type GpuInFlight = { readonly kind: 'query' | 'document' | 'document_batch';
  readonly items: number; readonly longest: '0' | '1-512' | '513-1024' | '1025-2048' };
export interface GpuWorkerFailureFacts {
  readonly workerGeneration: string | null;
  readonly binding: 'webgpu/fp16';
  readonly phase: GpuIncidentPhase;
  readonly readyAtMs: number | null;
  readonly requestsServed: number;
  readonly inFlight: GpuInFlight | null;
  readonly exitCode: number | null;
  readonly fatalClass: FatalClass;
  readonly cause: GpuIncidentCause;
}
export interface GpuIncident {
  readonly at: number;
  readonly bootEpochMs: number;
  readonly workerGeneration: string | null;
  readonly generationsOpened: number;
  readonly binding: 'webgpu/fp16';
  readonly phase: GpuIncidentPhase;
  readonly sinceReady: '<1m' | '1-15m' | '15-60m' | '>60m';
  readonly servedStable: boolean;
  readonly requestsServed: '0' | '1-10' | '11-100' | '>100';
  readonly inFlight: GpuInFlight | null;
  readonly exitClass: GpuIncidentExit;
  readonly exitCode: number | null;
  readonly fatalClass: FatalClass;
  readonly freeMemory: '<1GiB' | '1-4GiB' | '4-16GiB' | '>16GiB';
  readonly cause: GpuIncidentCause;
  readonly step: GpuIncidentStep;
}

const PATTERNS: readonly [GpuIncidentCause, RegExp][] = [
  ['gpu_out_of_memory', /out of (?:gpu |device |video )?memory|gpu.*(?:allocation failed|oom)|e_outofmemory/i],
  ['device_removed', /device[_ ]removed|dxgi_error_device_removed|device (?:was |is )?lost/i],
  ['device_hung', /device[_ ]hung|dxgi_error_device_hung/i],
  ['driver_timeout', /driver (?:timeout|timed out)|timeout detection|\btdr\b|dxgi_error_device_reset/i],
  ['adapter_unavailable', /(?:no|unable to (?:find|create)|failed to (?:find|create)) .*adapter|adapter.*unavailable|requestadapter.*(?:fail|null)/i],
  ['other_gpu_runtime', /webgpu|dxgi|dxil|d3d12|gpu(?:device|validation|error)|cuda|cudnn/i],
];

/** Fixed-size work windows even for a no-newline burst; only 256 bytes survive a feed. */
export class GpuStderrClassifier {
  private carry = new Uint8Array(0);
  private classified: GpuIncidentCause = 'none';
  private fatal: FatalClass = 'unknown';
  private phase: 'loading' | 'warmup' = 'loading';
  feed(bytes: Uint8Array): void {
    for (let offset = 0; offset < bytes.length; offset += 1024) {
      const part = bytes.subarray(offset, offset + 1024);
      const window = new Uint8Array(this.carry.length + part.length);
      window.set(this.carry); window.set(part, this.carry.length);
      // ASCII patterns need no persistent decoder or Unicode payload.
      const text = Buffer.from(window).toString('latin1');
      for (const [cause, pattern] of PATTERNS) {
        if (pattern.test(text) && (this.classified === 'none' || this.classified === 'other_gpu_runtime')) {
          this.classified = cause;
          break;
        }
      }
      for (const candidate of FATAL_CLASSES) {
        if (candidate !== 'unknown' && text.includes(`worker: fatal: ${candidate}`)) this.fatal = candidate;
      }
      if (text.includes('worker: gpu_phase=warmup')) this.phase = 'warmup';
      this.carry = window.slice(-GPU_INCIDENT_CLASSIFIER_CARRY_BYTES);
    }
  }
  snapshot(): { readonly cause: GpuIncidentCause; readonly fatalClass: FatalClass } {
    return { cause: this.classified, fatalClass: this.fatal };
  }
  get retainedBytes(): number { return this.carry.length; }
  startupPhase(): 'loading' | 'warmup' { return this.phase; }
}

export function inFlightSummary(kind: GpuInFlight['kind'], texts: readonly string[]): GpuInFlight {
  const length = Math.min(2048, Math.max(0, ...texts.map(text => text.length)));
  return { kind, items: Math.min(128, texts.length), longest: length === 0 ? '0'
    : length <= 512 ? '1-512' : length <= 1024 ? '513-1024' : '1025-2048' };
}

export function makeGpuIncident(facts: GpuWorkerFailureFacts, options: {
  readonly at: number; readonly bootEpochMs: number; readonly generationsOpened: number;
  readonly exitClass: GpuIncidentExit; readonly step: GpuIncidentStep; readonly freeBytes?: number;
}): GpuIncident {
  const elapsed = facts.readyAtMs === null ? 0 : Math.max(0, options.at - facts.readyAtMs);
  const free = options.freeBytes ?? freemem();
  return { at: options.at, bootEpochMs: options.bootEpochMs,
    workerGeneration: facts.workerGeneration, generationsOpened: options.generationsOpened,
    binding: facts.binding, phase: facts.phase,
    sinceReady: elapsed < 60_000 ? '<1m' : elapsed < 900_000 ? '1-15m' : elapsed <= 3_600_000 ? '15-60m' : '>60m',
    servedStable: facts.readyAtMs !== null && elapsed >= GPU_RECOVERY_STABLE_MS && facts.requestsServed > 0,
    requestsServed: facts.requestsServed === 0 ? '0' : facts.requestsServed <= 10 ? '1-10'
      : facts.requestsServed <= 100 ? '11-100' : '>100',
    inFlight: facts.inFlight, exitClass: options.exitClass, exitCode: facts.exitCode,
    fatalClass: facts.fatalClass, freeMemory: free < 2 ** 30 ? '<1GiB' : free < 4 * 2 ** 30 ? '1-4GiB'
      : free < 16 * 2 ** 30 ? '4-16GiB' : '>16GiB', cause: facts.cause, step: options.step };
}

const KEYS = ['at', 'bootEpochMs', 'workerGeneration', 'generationsOpened', 'binding', 'phase', 'sinceReady',
  'servedStable', 'requestsServed', 'inFlight', 'exitClass', 'exitCode', 'fatalClass', 'freeMemory', 'cause', 'step'];
export function parseGpuIncident(value: unknown): GpuIncident | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const o = value as GpuIncident;
  const keys = Object.keys(o);
  if (keys.length !== KEYS.length || keys.some(key => !KEYS.includes(key))
    || !Number.isFinite(o.at) || o.at < 0 || !Number.isFinite(o.bootEpochMs) || o.bootEpochMs < 0
    || !Number.isSafeInteger(o.generationsOpened) || o.generationsOpened < 1
    || !(o.workerGeneration === null || /^[a-f0-9]{32}$/.test(o.workerGeneration))
    || o.binding !== 'webgpu/fp16' || !['loading', 'warmup', 'serving', 'idle', 'retiring'].includes(o.phase)
    || !['<1m', '1-15m', '15-60m', '>60m'].includes(o.sinceReady) || typeof o.servedStable !== 'boolean'
    || !['0', '1-10', '11-100', '>100'].includes(o.requestsServed)
    || !['terminal_guard', 'crash', 'custody_deadline', 'start_failed', 'unverified'].includes(o.exitClass)
    || !(o.exitCode === null || Number.isSafeInteger(o.exitCode)) || !FATAL_CLASSES.includes(o.fatalClass)
    || !['<1GiB', '1-4GiB', '4-16GiB', '>16GiB'].includes(o.freeMemory)
    || !GPU_INCIDENT_CAUSES.includes(o.cause) || !['retried', 'service_failed'].includes(o.step)) return null;
  if (o.servedStable && (o.requestsServed === '0' || o.sinceReady === '<1m' || o.sinceReady === '1-15m')) return null;
  if (o.inFlight !== null) {
    const f = o.inFlight;
    if (!f || typeof f !== 'object' || Object.keys(f).sort().join(',') !== 'items,kind,longest'
      || !['query', 'document', 'document_batch'].includes(f.kind)
      || !Number.isInteger(f.items) || f.items < 1 || f.items > 128
      || !['0', '1-512', '513-1024', '1025-2048'].includes(f.longest)) return null;
  }
  return o;
}

/** Sole caller is the diagnostics-claim-owning supervisor. Diagnostic I/O never blocks recovery. */
export function appendGpuIncident(dir: string, incident: GpuIncident): boolean {
  if (parseGpuIncident(incident) === null) return false;
  const path = join(dir, GPU_INCIDENT_FILE);
  const line = JSON.stringify(incident) + '\n';
  try {
    let size = 0;
    try { size = statSync(path).size; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (size + Buffer.byteLength(line) > GPU_INCIDENT_LOG_ROTATE_BYTES) renameSync(path, path + '.1');
    const fd = openSync(path, 'a', 0o600);
    try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    return true;
  } catch { return false; }
}

export function readGpuIncidents(dir: string): { readonly incidents: readonly GpuIncident[];
  readonly unreadable: boolean; readonly invalidLines: number; readonly coveredFromMs: number | null;
  readonly coveredThroughMs: number | null; readonly earlierHistory: 'not_retained' } {
  const incidents: GpuIncident[] = [];
  let unreadable = false, invalidLines = 0;
  for (const file of [GPU_INCIDENT_FILE + '.1', GPU_INCIDENT_FILE]) {
    try {
      const path = join(dir, file);
      if (statSync(path).size > GPU_INCIDENT_LOG_ROTATE_BYTES) { unreadable = true; continue; }
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line) continue;
        try { const value = parseGpuIncident(JSON.parse(line));
          if (value) incidents.push(value); else invalidLines++; } catch { invalidLines++; }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true; }
  }
  incidents.sort((a, b) => a.at - b.at);
  return { incidents, unreadable, invalidLines, coveredFromMs: incidents[0]?.at ?? null,
    coveredThroughMs: incidents.at(-1)?.at ?? null, earlierHistory: 'not_retained' };
}

export function failedGenerationIncident(dir: string, generation: number): GpuIncident | null {
  const read = readGpuIncidents(dir);
  if (read.unreadable) return null;
  const lines = read.incidents.filter(line => line.generationsOpened === generation);
  const failed = [...lines].reverse().find(line => line.step === 'service_failed');
  // A stable worker followed by failed replacement starts still establishes
  // actual stable service by this supervisor, not merely a long idle schedule.
  return failed ? [...lines].reverse().find(line => line.servedStable) ?? failed : null;
}
export function summarizeGpuIncidents(dir: string, nowMs = Date.now()) {
  const read = readGpuIncidents(dir);
  const summarize = (duration: number) => {
    const causes: Partial<Record<GpuIncidentCause, number>> = {};
    const phases: Partial<Record<GpuIncidentPhase, number>> = {};
    for (const line of read.incidents) if (line.at >= nowMs - duration && line.at <= nowMs) {
      causes[line.cause] = (causes[line.cause] ?? 0) + 1;
      phases[line.phase] = (phases[line.phase] ?? 0) + 1;
    }
    return { causes, phases };
  };
  const { incidents, ...coverage } = read;
  const last = incidents.at(-1);
  return { ...coverage, logPath: join(dir, GPU_INCIDENT_FILE), countsComplete: !read.unreadable && read.invalidLines === 0,
    lastFailure: last ? { at: last.at, cause: last.cause, phase: last.phase, step: last.step,
      generationsOpened: last.generationsOpened } : null, last24Hours: summarize(86_400_000),
    last7Days: summarize(7 * 86_400_000) };
}
