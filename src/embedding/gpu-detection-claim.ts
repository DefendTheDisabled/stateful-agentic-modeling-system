/** Boot-scoped, model-free probe claims. Immutable retry generations avoid unlink/replace races with a new owner. */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GpuBackend } from './gpu-timing.js';
// A probe is bounded at 10 s. Two minutes leaves 12x scheduling/publication margin, but recovers a crashed claimant.
export const GPU_PROBE_CLAIM_STALE_MS = 120_000;
export function gpuProbeClaimPath(root: string, backend: GpuBackend, bootId: string, machineId: string, generation = 0): string {
  if (!/^[0-9a-f-]{36}$/.test(bootId) || !/^[0-9a-f]{32}$/.test(machineId)) throw new Error('GPU_PROBE_CLAIM_IDENTITY');
  return join(root, `gpu-probe-${backend}-${machineId}-${bootId}-${generation}.claim.json`);
}
export async function claimGpuProbe(root: string, backend: GpuBackend, bootId: string, machineId: string,
  completed: (claimedAtMs: number) => boolean, force = false, nowMs = Date.now()): Promise<boolean> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (let generation = 0; ; generation++) {
    const path = gpuProbeClaimPath(root, backend, bootId, machineId, generation);
    const info = await stat(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!info) {
      try { await writeFile(path, JSON.stringify({ bootId, machineId, atMs: nowMs, pid: process.pid }) + '\n', { flag: 'wx', mode: 0o600 }); return true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
    }
    let atMs = info.mtimeMs;
    try { const claim = JSON.parse(await readFile(path, 'utf8'));
      if (claim.bootId !== bootId || claim.machineId !== machineId) continue;
      if (Number.isSafeInteger(claim.atMs) && claim.atMs >= 0) atMs = claim.atMs;
    } catch { /* A winning writer can still be filling its wx file; mtime gives that writer the same grace. */ }
    const finished = completed(atMs);
    if (finished ? !force : nowMs >= atMs && nowMs - atMs < GPU_PROBE_CLAIM_STALE_MS) return false;
    // Completed explicit setup, or a crashed/timed-out owner: contend for ONE immutable successor, never unlink its claim.
  }
}
