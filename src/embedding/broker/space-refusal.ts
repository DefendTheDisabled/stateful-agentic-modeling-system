/**
 * CP-stm-108 2.2.5: a realm's last setup or capacity refusal. Neither is a GPU incident, so
 * neither reaches CP-106's recovery record: no count toward "needs attention", no scheduled
 * retry. The realm's supervisor writes this closed-vocabulary record before it publishes the
 * unavailable condition and exits with a clean marker; the realm's clients read it at their
 * next establishment and stop electing toward the space for the life of their process.
 *
 * Retry rule (2.2.5): only a model file change, a plugin restart or a user act retries. A
 * client honours the record only when it was written during the client's own process lifetime
 * and, for a setup refusal, no watched model file (the 57 pinned files and the receipt) has
 * changed since; so a restart or a replaced file retries once. A capacity refusal holds until a
 * restart: the card's total memory cannot change within a process.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { QWEN3_8B_GGUF, llamaModelBundleArtifacts, modelArtifactReceiptPath, type LlamaProvider } from '../../core/model-artifacts.js';
import { atomicReplace } from './failure-record.js';
import { GPU_INCIDENT_CAUSES, LLAMA_SETUP_CAUSES, type GpuIncidentCause, type LlamaSetupCause } from './gpu-incidents.js';

export const SPACE_REFUSAL_FILE = 'space-refusal';
export const SPACE_REFUSAL_SCHEMA = 'sams.broker.space-refusal/2';
export const SPACE_REFUSAL_KINDS = ['model_setup_refused', 'insufficient_gpu_memory'] as const;
export type SpaceRefusalKind = typeof SPACE_REFUSAL_KINDS[number];

export interface SpaceRefusal {
  readonly kind: SpaceRefusalKind;
  readonly cause: LlamaSetupCause | GpuIncidentCause;
  readonly totalMiB: number | null;
  readonly needMiB: number | null;
}
export interface SpaceRefusalRecord extends SpaceRefusal {
  readonly schema: typeof SPACE_REFUSAL_SCHEMA;
  readonly atMs: number;
  /** Metadata-only digest of the watched paths at refusal; null for a capacity refusal. */
  readonly filesFingerprint: string | null;
}

const KEYS = ['schema', 'kind', 'cause', 'totalMiB', 'needMiB', 'atMs', 'filesFingerprint'];
const mib = (v: unknown): boolean => v === null || (Number.isSafeInteger(v) && (v as number) >= 0);

export function writeSpaceRefusal(dir: string, refusal: SpaceRefusal, atMs: number, modelFiles: readonly string[]): void {
  const record: SpaceRefusalRecord = { schema: SPACE_REFUSAL_SCHEMA, kind: refusal.kind, cause: refusal.cause,
    totalMiB: refusal.totalMiB, needMiB: refusal.needMiB, atMs,
    filesFingerprint: refusal.kind === 'model_setup_refused' ? watchedFilesFingerprint(modelFiles) : null };
  atomicReplace(dir, SPACE_REFUSAL_FILE, JSON.stringify(record));
}

/** Absent, oversized or malformed reads as null: a refusal is never invented from a bad record. */
export function readSpaceRefusal(dir: string): SpaceRefusalRecord | null {
  try {
    const path = join(dir, SPACE_REFUSAL_FILE);
    if (statSync(path).size > 1024) return null;
    const o = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).length !== KEYS.length
      || KEYS.some(key => !Object.hasOwn(o, key)) || o.schema !== SPACE_REFUSAL_SCHEMA
      || !(SPACE_REFUSAL_KINDS as readonly unknown[]).includes(o.kind)
      || !((LLAMA_SETUP_CAUSES as readonly unknown[]).includes(o.cause) || (GPU_INCIDENT_CAUSES as readonly unknown[]).includes(o.cause))
      || !mib(o.totalMiB) || !mib(o.needMiB) || !Number.isFinite(o.atMs) || (o.atMs as number) < 0
      || (o.kind === 'model_setup_refused'
        ? typeof o.filesFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(o.filesFingerprint)
        : o.filesFingerprint !== null)) return null;
    return o as unknown as SpaceRefusalRecord;
  } catch { return null; }
}

/** This JavaScript process's start, the boundary a plugin restart crosses. */
export const PROCESS_STARTED_AT_MS = Math.floor(performance.timeOrigin);

/** The same platform closure and receipt are watched by host and supervisor; no directory scan. */
export function spaceModelFiles(modelsRoot: string, receiptPath?: string,
  platform: string = process.platform, manifest: string = QWEN3_8B_GGUF.sha256, provider: LlamaProvider = 'llamacpp-cuda'): readonly string[] {
  const artifacts = llamaModelBundleArtifacts(manifest, platform, provider);
  return [...artifacts.map(artifact => join(modelsRoot, artifact.path)), receiptPath ?? modelArtifactReceiptPath(modelsRoot, manifest, provider)];
}

/** Hash stat tuples, never model bytes. One stat per watched path (58 in the binding), only at/while a setup refusal.
 * Compare observations, not wall clocks: unchanged future times bind; a replacement with older times lifts.
 * Missing/unreadable paths have a stable null observation, so appearance/disappearance is a change too. */
export function watchedFilesFingerprint(files: readonly string[]): string {
  const hash = createHash('sha256');
  for (const file of files) {
    let tuple: readonly string[] | null = null;
    try {
      const s = statSync(file, { bigint: true });
      tuple = [s.size.toString(), s.mtimeNs.toString(), s.ctimeNs.toString()];
    } catch { /* unavailable is an observation, not evidence of a change by itself */ }
    hash.update(JSON.stringify([file, tuple]) + '\n');
  }
  return hash.digest('hex');
}

/** A setup refusal binds while its captured metadata still matches. The timestamp only scopes it to this process;
 * a capacity refusal binds for the whole process, irrespective of files. */
export function refusalBinds(record: SpaceRefusalRecord | null, modelFiles: readonly string[],
  processStartedAtMs: number = PROCESS_STARTED_AT_MS): SpaceRefusalRecord | null {
  if (record === null || record.atMs < processStartedAtMs) return null;
  if (record.kind === 'model_setup_refused' && watchedFilesFingerprint(modelFiles) !== record.filesFingerprint) return null;
  return record;
}
