/** Boot-scoped, model-free probe claims. Immutable retry generations avoid unlink/replace races with a new owner. */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GpuBackend } from './gpu-timing.js';
import { publishGpuRecord } from './gpu-record-files.js';
// A probe is bounded at 10 s. Two minutes leaves 12x scheduling/publication margin, but recovers a crashed claimant.
export const GPU_PROBE_CLAIM_STALE_MS = 120_000;
const GPU_PROBE_CLAIM_SKEW_MS = 5_000;
export function gpuProbeClaimPath(root: string, backend: GpuBackend, bootId: string, machineId: string, generation = 0): string {
  if (!/^[0-9a-f-]{36}$/.test(bootId) || !/^[0-9a-f]{32}$/.test(machineId)) throw new Error('GPU_PROBE_CLAIM_IDENTITY');
  return join(root, `gpu-probe-${backend}-${machineId}-${bootId}-${generation}.claim.json`);
}
/**
 * SAMS-01: GPU detection runs before any broker and is often what first creates the broker
 * runtime folder R. On Windows a missing R is created as the broker creates it, private to the
 * user, so the broker that starts later can use it; an existing R is used only if it already
 * qualifies, and is never changed. Throws when R cannot be used, so the caller writes nothing
 * there (round 2: a record could otherwise replace a same-named file in a folder the broker
 * refuses). This module and `gpu-detection.ts` are not in a worker's or a client's import
 * closure, which is why the step lives here rather than in `gpu-record-files.ts`. Linux is
 * unchanged.
 */
export function prepareGpuRecordRoot(root: string): void {
  if (process.platform !== 'win32') return;
  // Lazy and string-literal: the adapter binds Windows DLLs when it loads.
  (require('./broker/adapter-win32.js') as typeof import('./broker/adapter-win32.js')).prepareRuntimeDirectoryForRecords(root);
}
export interface GpuProbeClaim { failed(): Promise<void> }
export async function claimGpuProbe(root: string, backend: GpuBackend, bootId: string, machineId: string,
  completed: (claimedAtMs: number) => boolean, force = false, nowMs?: number): Promise<GpuProbeClaim | null> {
  prepareGpuRecordRoot(root);
  // On Windows prepareGpuRecordRoot has made or checked R; a recursive mkdir here would recreate a
  // folder that has gone since as an ordinary one (SAMS-01 round 2). The claim then fails instead.
  if (process.platform !== 'win32') await mkdir(root, { recursive: true, mode: 0o700 });
  for (let generation = 0; ; generation++) {
    const path = gpuProbeClaimPath(root, backend, bootId, machineId, generation);
    const info = await stat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) {
      const owner = { bootId, machineId, atMs: nowMs ?? Date.now(), pid: process.pid };
      try {
        await writeFile(path, JSON.stringify(owner) + '\n', { flag: 'wx', mode: 0o600 });
        // Only this wx winner updates this generation. Keep it in place so a late owner cannot reopen an older slot.
        return { failed: () => publishGpuRecord(path, JSON.stringify({ ...owner, failed: true }) + '\n') };
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null; throw error; }
    }
    let atMs = info.mtimeMs, failed = false;
    try { const claim = JSON.parse(await readFile(path, 'utf8'));
      if (claim.bootId !== bootId || claim.machineId !== machineId) continue;
      if (Number.isSafeInteger(claim.atMs) && claim.atMs >= 0) atMs = claim.atMs;
      failed = claim.failed === true;
    } catch { /* A winning writer can still be filling its wx file; mtime gives that writer the same grace. */ }
    // Read after the asynchronous claim read, not at function entry. A later winner is not a stale owner.
    const now = nowMs ?? Date.now(), finished = completed(atMs);
    if (finished ? !force : !failed && atMs - now <= GPU_PROBE_CLAIM_SKEW_MS && now - atMs < GPU_PROBE_CLAIM_STALE_MS) return null;
    // Known failure retries immediately; an unobserved crash retains the grace. Both contend for ONE successor.
  }
}
