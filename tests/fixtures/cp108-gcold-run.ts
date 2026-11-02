/** CP-stm-108 G-COLD (§8.3), one run in a fresh process: from plugin composition (registerSpaceContext), with the
 * 8B realm idle-retired, to the first usable question vector through providerForSpace + queryVector, including
 * host-side profile preparation (artifact receipt check in beforeEstablish). Each attempt re-asks providerForSpace,
 * as a search does. Optional worker-death arm: kill the llama worker after the first vector, then time to the next
 * usable vector (the replacement's READY included). Content-free output: timings, reasons, states, cosines.
 * Development query only (devvec queries.jsonl row 50); never the sealed B3 sets.
 * Usage: bun tests/fixtures/cp108-gcold-run.ts --out <abs json> --runtime-root <abs R> --models-root <abs>
 *          --receipt <abs> --devvec <abs> [--patience-ms 120000] [--idle-ms 5000] [--kill-worker 1] [--unit 1]
 */
import { isAbsolute, join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { providerForSpace, registerSpaceContext } from '../../src/embedding/space-query.js';
import { queryVector } from '../../src/embedding/query.js';
import { spaceHealth } from '../../src/embedding/space-health.js';
import { cosine } from '../../src/embedding/broker/llama-native.js';
import type { EmbeddingProvider } from '../../src/types.js';
import type { QueryEmbeddingKind } from '../../src/core/embedding-operational-log.js';

const t0 = performance.now();
const wall0 = Date.now();
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const out = args.get('--out'), runtimeRoot = args.get('--runtime-root'), modelsRoot = args.get('--models-root');
const receipt = args.get('--receipt'), devvec = args.get('--devvec');
if (!out || !runtimeRoot || !modelsRoot || !receipt || !devvec
  || ![out, runtimeRoot, modelsRoot, receipt, devvec].every(isAbsolute)) throw new Error('CP108_GCOLD_ARGS');
// 'cost' keeps the binding's own foreground patience (production); a number overrides it so one call can
// wait through the whole start and time it.
const patienceArg = args.get('--patience-ms') ?? '120000';
const patienceMs = patienceArg === 'cost' ? null : Number(patienceArg);
const idleMs = Number(args.get('--idle-ms') ?? '5000');
const unit = Number(args.get('--unit') ?? '1') as 1 | 2 | 4;
const killWorker = args.get('--kill-worker') === '1';
// The query kind. Since the per-kind 8B patience table (query.ts), a search or start call carries its own
// patience and --patience-ms no longer reaches it: time a whole start in one call with --kind audn (no table entry).
const kind = (args.get('--kind') ?? 'sams_search') as QueryEmbeddingKind;
const QI = 50;
const text = (JSON.parse(readFileSync(join(devvec, 'extract', 'queries.jsonl'), 'utf8').split('\n')[QI]!) as { query: string }).query;
const refBytes = readFileSync(join(devvec, 'delivery', 'queries-1024.f32'));
const ref = new Float32Array(refBytes.buffer.slice(refBytes.byteOffset + QI * 4096, refBytes.byteOffset + (QI + 1) * 4096));
const NO_LOG = { logMiss: () => {} };
const ms = () => Math.round(performance.now() - t0);

// "Plugin composition": the tool layer registers its space context; the 8B realm composes lazily on first ask.
const toolLayer = { embeddingMode: 'gpu', modelId: 'nomic-stand-in', dimensions: 768 } as unknown as EmbeddingProvider;
registerSpaceContext([toolLayer], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
  runtimeRoot, unitItems: unit, idleShutdownMs: idleMs, ...(patienceMs === null ? {} : { establishmentPatienceMs: patienceMs }) });

interface Attempt { atMs: number; callMs: number; provider: string; attempt: string | null; vector: boolean;
  skipped: string | null; unavailable: string | null; health: string; cosine: number | null }
async function untilVector(deadlineMs: number): Promise<{ attempts: Attempt[]; vectorAtMs: number | null }> {
  const attempts: Attempt[] = [];
  while (ms() < deadlineMs) {
    const at = ms();
    const chosen = providerForSpace(toolLayer, QWEN3_8B_SPACE.spaceId);
    if (chosen.provider === null) {
      attempts.push({ atMs: at, callMs: 0, provider: 'null', attempt: null, vector: false, skipped: chosen.reason,
        unavailable: null, health: spaceHealth(QWEN3_8B_SPACE.spaceId).state, cosine: null });
      await Bun.sleep(250); continue;
    }
    const s = performance.now();
    const r = await queryVector(chosen.provider, text, kind, NO_LOG);
    attempts.push({ atMs: at, callMs: Math.round(performance.now() - s), provider: 'ok', attempt: chosen.attempt ?? null,
      vector: !!r.vector, skipped: r.meaning_skipped ? `${r.meaning_skipped.reason}${r.meaning_skipped.detail ? `/${JSON.stringify(r.meaning_skipped.detail)}` : ''}` : null, unavailable: r.semantic_unavailable?.reason ?? null,
      health: spaceHealth(QWEN3_8B_SPACE.spaceId).state, cosine: r.vector ? cosine(r.vector, ref) : null });
    if (r.vector) return { attempts, vectorAtMs: ms() };
    // Content-free realm records at the first failed call, before a later election overwrites them.
    if (!result.firstFailureRecords) {
      const realm = join(runtimeRoot!, 'spaces', QWEN3_8B_SPACE.spaceId.split('@')[1]!.slice(0, 8));
      const read = (name: string) => { try { return JSON.parse(readFileSync(join(realm, name), 'utf8')); } catch { return null; } };
      result.firstFailureRecords = { atMs: ms(), diagnostics: read('diagnostics'), generations: read('generations'),
        supervisorExit: read('supervisor-exit') };
    }
    await Bun.sleep(250);
  }
  return { attempts, vectorAtMs: null };
}

function pwsh(script: string): string {
  const p = Bun.spawnSync(['pwsh', '-NoProfile', '-NonInteractive', '-Command', script], { stdout: 'pipe', stderr: 'pipe' });
  return p.stdout.toString().trim();
}
const receiptLeaf = receipt.replace(/'/g, "''");
function realmPids(): { worker: number[]; server: number[] } {
  // The worker is the llama-server's parent (the supervisor's command line also names the worker entry and
  // the receipt, so a command-line match alone finds two processes).
  const raw = pwsh(`$s = @(Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'");`
    + ` $w = @($s | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)" } | Where-Object { $_.CommandLine -like '*worker-llama*' -and $_.CommandLine -like '*${receiptLeaf}*' });`
    + ` $s = @($s | Where-Object { ($w | ForEach-Object ProcessId) -contains $_.ParentProcessId });`
    + ` @{ worker = @($w | ForEach-Object ProcessId); server = @($s | ForEach-Object ProcessId) } | ConvertTo-Json -Compress`);
  try { const j = JSON.parse(raw); return { worker: [j.worker ?? []].flat(), server: [j.server ?? []].flat() }; }
  catch { return { worker: [], server: [] }; }
}

const result: Record<string, unknown> = { gate: 'G-COLD', space: QWEN3_8B_SPACE.spaceId, unit, patienceMs, idleMs,
  startedAt: new Date(wall0).toISOString() };
const first = await untilVector(180_000);
result.firstVectorMs = first.vectorAtMs;
result.firstAttempts = first.attempts;

if (killWorker && first.vectorAtMs !== null) {
  const before = realmPids();
  result.killTargets = { workers: before.worker.length, servers: before.server.length };
  if (before.worker.length === 1) {
    const killAt = ms();
    pwsh(`Stop-Process -Id ${before.worker[0]} -Force`);
    // The worker's llama-server is in the worker's inner job: the host's disposal must end it too.
    let serverGoneMs: number | null = null;
    for (let i = 0; i < 100; i++) {
      const alive = pwsh(`@(Get-Process -Id ${before.server.join(',') || 0} -ErrorAction SilentlyContinue).Count`);
      if (alive === '0') { serverGoneMs = ms() - killAt; break; }
      await Bun.sleep(100);
    }
    const after = await untilVector(killAt + 180_000);
    result.death = { serverGoneMs, vectorAfterKillMs: after.vectorAtMs === null ? null : after.vectorAtMs - killAt,
      attempts: after.attempts.map(a => ({ ...a, atMs: a.atMs - killAt })) };
    const replaced = realmPids();
    result.replacement = { workers: replaced.worker.length, servers: replaced.server.length,
      newWorker: replaced.worker.length === 1 && replaced.worker[0] !== before.worker[0] };
  }
}
result.health = spaceHealth(QWEN3_8B_SPACE.spaceId);
result.finishedMs = ms();
writeFileSync(out, JSON.stringify(result, null, 1));
process.exit(0);
