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
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicReplace } from './failure-record.js';
import { GPU_INCIDENT_CAUSES, LLAMA_SETUP_CAUSES, type GpuIncidentCause, type LlamaSetupCause } from './gpu-incidents.js';

export const SPACE_REFUSAL_FILE = 'space-refusal';
export const SPACE_REFUSAL_SCHEMA = 'sams.broker.space-refusal/1';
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
}

const KEYS = ['schema', 'kind', 'cause', 'totalMiB', 'needMiB', 'atMs'];
const mib = (v: unknown): boolean => v === null || (Number.isSafeInteger(v) && (v as number) >= 0);

export function writeSpaceRefusal(dir: string, refusal: SpaceRefusal, atMs: number): void {
  const record: SpaceRefusalRecord = { schema: SPACE_REFUSAL_SCHEMA, kind: refusal.kind, cause: refusal.cause,
    totalMiB: refusal.totalMiB, needMiB: refusal.needMiB, atMs };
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
      || !mib(o.totalMiB) || !mib(o.needMiB) || !Number.isFinite(o.atMs) || (o.atMs as number) < 0) return null;
    return o as unknown as SpaceRefusalRecord;
  } catch { return null; }
}

/** This JavaScript process's start, the boundary a plugin restart crosses. */
export const PROCESS_STARTED_AT_MS = Math.floor(performance.timeOrigin);

/**
 * Does the record bind a client in this process? Only a refusal written since this process
 * started, with no model file modified after it.
 */
/**
 * Whether any file changed after `sinceMs`: its modified time or its change time is later. The change time is what
 * catches a copy that keeps the source's modified time (Explorer, robocopy /COPY:DAT): creating a file or setting its
 * times sets it to now. A missing file is no signal; the artifact check refuses it. Stops at the first changed file.
 */
export function watchedFileChangedSince(files: readonly string[], sinceMs: number): boolean {
  for (const file of files) {
    try { const s = statSync(file); if (Math.max(s.mtimeMs, s.ctimeMs) > sinceMs) return true; } catch { /* missing */ }
  }
  return false;
}

/** The record that binds this process, or null. A setup refusal stops binding once a watched model file changes after
 * it; a capacity refusal binds for the whole process (the card's total memory cannot change), so only a restart retries. */
export function refusalBinds(record: SpaceRefusalRecord | null, modelFiles: readonly string[],
  processStartedAtMs: number = PROCESS_STARTED_AT_MS): SpaceRefusalRecord | null {
  if (record === null || record.atMs < processStartedAtMs) return null;
  if (record.kind === 'model_setup_refused' && watchedFileChangedSince(modelFiles, record.atMs)) return null;
  return record;
}
