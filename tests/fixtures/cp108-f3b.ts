/** CP-stm-108 G-F3B (8.2), one (mode, U) per process. Content-free output (timings, counts, lengths).
 * Development sets only (devvec units-dev.jsonl, queries.jsonl); never the sealed B3 sets.
 *
 *  --mode native : the engine alone (startLlamaNative at U, the worker's own native path), 64-item document batches:
 *                  the "native 64-item throughput" a broker U is compared with.
 *  --mode broker : the real broker chain (providerForSpace / spaceProviders on an isolated realm root).
 *                  Arm A: background flood (64-item length-ordered file parents alternating with 128-item session
 *                  parents of real lengths, two parents outstanding at all times) plus questions at seeded random
 *                  times. Arm B: Arm A plus one single-entry write (foreground document) every 10 s.
 *                  Arm C: questions while the flood is made of the longest dev units only (reported).
 *                  Arm X: nomic questions during the 8B flood; Arm Y: 8B questions during a nomic flood (cross-realm;
 *                  needs --nomic-models <abs copy of the nomic model cache> and XDG_STATE_HOME under --runtime-root).
 *
 * Usage: bun tests/fixtures/cp108-f3b.ts --mode native|broker --unit 1|2|4 --out <abs json> --models-root <abs>
 *          --receipt <abs> --devvec <abs> [--runtime-root <abs R>] [--arms A,B] [--duration-ms 180000]
 *          [--questions 200] [--seed 1] [--parents 12]
 */
import { isAbsolute, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { queryVector } from '../../src/embedding/query.js';
import { spaceHealth } from '../../src/embedding/space-health.js';
import { startLlamaNative } from '../../src/embedding/broker/llama-native.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { buildLlamaComparedCore, type LlamaUnitItems } from '../../src/embedding/broker/llama-profile.js';
import { prepareDocumentForSpace, QWEN_TEXT_PREPARATION_ID } from '../../src/embedding/text-preparation.js';
import type { EmbeddingProvider } from '../../src/types.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const mode = args.get('--mode'), out = args.get('--out'), modelsRoot = args.get('--models-root');
const receipt = args.get('--receipt'), devvec = args.get('--devvec');
if (!mode || !out || !modelsRoot || !receipt || !devvec || ![out, modelsRoot, receipt, devvec].every(isAbsolute)) throw new Error('CP108_F3B_ARGS');
const unit = Number(args.get('--unit') ?? '1') as LlamaUnitItems;
const durationMs = Number(args.get('--duration-ms') ?? '180000');
const questionCount = Number(args.get('--questions') ?? '200');
const seed = Number(args.get('--seed') ?? '1');
const arms = (args.get('--arms') ?? 'A,B').split(',');

// Seeded LCG, so arrival schedules are frozen per seed.
function rng(s: number): () => number { let x = s >>> 0; return () => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return x / 4294967296; }; }
const lines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean);
const units = lines(join(devvec, 'extract', 'units-dev.jsonl')).map(l => (JSON.parse(l) as { text: string }).text);
const queries = lines(join(devvec, 'extract', 'queries.jsonl')).map(l => (JSON.parse(l) as { query: string }).query);
const byLength = units.map((t, i) => ({ i, n: t.length })).sort((a, b) => b.n - a.n);
function fileParent(r: () => number): string[] {
  const start = Math.floor(r() * (byLength.length - 64));
  return byLength.slice(start, start + 64).map(x => units[x.i]!);
}
function sessionParent(r: () => number): string[] { return Array.from({ length: 128 }, () => units[Math.floor(r() * units.length)]!); }
function longestParent(r: () => number): string[] { return Array.from({ length: 64 }, () => units[byLength[Math.floor(r() * 256)]!.i]!); }
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]! : null; };
const result: Record<string, unknown> = { gate: 'G-F3B', mode, unit, seed, durationMs, questionCount, startedAt: new Date().toISOString() };
const save = () => writeFileSync(out, JSON.stringify(result, null, 1));

if (mode === 'native') {
  const scratch = mkdtempSync(join(args.get('--runtime-root') ?? join(out, '..'), 'native-'));
  const t0 = performance.now();
  const native = await startLlamaNative({ modelsRoot, profile: buildLlamaComparedCore(unit), receiptPath: receipt, scratchRoot: scratch });
  result.startMs = Math.round(performance.now() - t0);
  const r = rng(seed), parents = Number(args.get('--parents') ?? '12');
  const work = Array.from({ length: parents }, (_, k) => (k % 2 === 0 ? fileParent(r) : sessionParent(r).slice(0, 64)));
  await native.embed('document_batch', work[0]!.slice(0, 8).map(t => prepareDocumentForSpace(t, QWEN_TEXT_PREPARATION_ID)), 60_000); // warm
  const s = performance.now(); let items = 0; const per: number[] = [];
  for (const p of work) {
    const ps = performance.now();
    const v = await native.embed('document_batch', p.map(t => prepareDocumentForSpace(t, QWEN_TEXT_PREPARATION_ID)), 60_000);
    if (v === 'input_refused') throw new Error('unexpected input refusal in dev units');
    items += p.length; per.push(Math.round(performance.now() - ps));
  }
  const ms = performance.now() - s;
  result.native = { parents, items, ms: Math.round(ms), textsPerSecond: +(items / (ms / 1000)).toFixed(2), parentMs: per,
    meanChars: Math.round(work.flat().reduce((a, t) => a + t.length, 0) / items) };
  await native.close(); rmSync(scratch, { recursive: true, force: true });
  save(); process.exit(0);
}

// Broker chain.
const runtimeRoot = args.get('--runtime-root');
if (!runtimeRoot || !isAbsolute(runtimeRoot)) throw new Error('CP108_F3B_ARGS');
mkdirSync(runtimeRoot, { recursive: true });
const toolLayer = { embeddingMode: 'gpu', modelId: 'nomic-stand-in', dimensions: 768 } as unknown as EmbeddingProvider;
// --chunk-timeline 1: the arms fixtures (no faults) record each worker->server request's path, status and time,
// giving per-chunk server time under the flood. Descriptor at the runtime root, as the fixtures expect.
const timeline = args.get('--chunk-timeline') === '1';
if (timeline) writeFileSync(join(runtimeRoot, 'cp108-arms.json'), JSON.stringify({ owner: `f3b-${process.pid}`, runRoot: runtimeRoot }));
registerSpaceContext([toolLayer], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
  runtimeRoot, unitItems: unit, idleShutdownMs: 45_000, establishmentPatienceMs: 120_000,
  ...(timeline ? { supervisorEntry: join(import.meta.dir, 'cp108-arms-supervisor.ts'), workerEntry: join(import.meta.dir, 'cp108-fault-llama-worker.ts') } : {}) });
const pair = spaceProviders(toolLayer, QWEN3_8B_SPACE.spaceId);
if (pair.foreground === null) { result.refused = pair.reason; save(); process.exit(2); }
const fg = pair.foreground, bg = pair.background as unknown as { embedDocumentBatchAttributed(t: string[]): Promise<{ vectors: (Float32Array | null)[] }> };
const fgDoc = fg as unknown as { embedDocumentAttributed(t: string): Promise<{ vector: Float32Array | null }> };
const NO_LOG = { logMiss: () => {} };
// Warm-up through the start: a search call carries its own (per-kind) patience, so repeat until served.
let warm = await queryVector(fg, queries[0]!, 'sams_search', NO_LOG);
for (let i = 0; i < 40 && !warm.vector; i++) warm = await queryVector(fg, queries[0]!, 'sams_search', NO_LOG);
result.warm = { vector: !!warm.vector, health: spaceHealth(QWEN3_8B_SPACE.spaceId).state };
// Settle the realm with one background parent before timing.
await bg.embedDocumentBatchAttributed(sessionParent(rng(seed + 99)).slice(0, 16));

// Cross-realm arms (8.2): X = nomic questions during an 8B fill; Y = 8B questions during a nomic catch-up.
// Nomic is the production composition on an isolated realm: the driver sets XDG_STATE_HOME under the run root,
// and --nomic-models is a copy of the nomic model cache. Nomic questions call the broker facade directly
// (embedQueryAttributed: served = a vector), so a tool-layer admission rule cannot count as a broker loss.
type Batch = { embedDocumentBatchAttributed(t: string[]): Promise<{ vectors: (Float32Array | null)[] }> };
type Ask = (text: string) => Promise<{ vector: Float32Array | null; reason: string | null }>;
const ask8b: Ask = async (text) => { const q = await queryVector(fg, text, 'sams_search', NO_LOG);
  return { vector: q.vector, reason: q.vector ? null : (q.meaning_skipped?.detail as string | undefined) ?? q.semantic_unavailable?.reason ?? 'unknown' }; };
let askNomic: Ask | null = null, nomicBg: Batch | null = null;
if (arms.some(a => a === 'X' || a === 'Y')) {
  const nomicModels = args.get('--nomic-models');
  if (!nomicModels || !isAbsolute(nomicModels) || !process.env.XDG_STATE_HOME?.startsWith(runtimeRoot)) throw new Error('CP108_F3B_NOMIC_ARGS');
  const composed = composeProductionBroker({ executionProvider: 'webgpu', embeddingMode: 'gpu', idleShutdownMs: 45_000,
    realmShared: false, modelsRoot: nomicModels });
  if (!composed.ok) { result.nomicRefused = 'reason' in composed ? composed.reason : 'conflict_or_startup'; save(); process.exit(3); }
  const nf = composed.composition.providers.foreground as unknown as { embedQueryAttributed(t: string): Promise<{ vector: Float32Array | null; miss?: string }> };
  nomicBg = composed.composition.providers.background as unknown as Batch;
  askNomic = async (text) => { const q = await nf.embedQueryAttributed(text); return { vector: q.vector, reason: q.vector ? null : q.miss ?? 'unknown' }; };
  let w = await askNomic(queries[0]!);
  for (let i = 0; i < 40 && !w.vector; i++) { await Bun.sleep(1_000); w = await askNomic(queries[0]!); }
  result.nomicWarm = { vector: !!w.vector };
  await nomicBg.embedDocumentBatchAttributed(sessionParent(rng(seed + 98)).slice(0, 16));
}

async function arm(name: 'A' | 'B' | 'C' | 'X' | 'Y'): Promise<Record<string, unknown>> {
  const r = rng(seed * 1000 + name.charCodeAt(0));
  const qSchedule = Array.from({ length: questionCount }, () => Math.floor(r() * durationMs)).sort((a, b) => a - b);
  const qText = qSchedule.map(() => queries[Math.floor(r() * queries.length)]!);
  const t0 = performance.now(), now = () => performance.now() - t0;
  let stop = false; const parentsDone: { atMs: number; items: number; nulls: number; ms: number; kind: string }[] = [];
  let k = 0;
  const floodTarget: Batch = name === 'Y' ? nomicBg! : bg;
  const asker: Ask = name === 'X' ? askNomic! : ask8b;
  const flood = async (): Promise<void> => {
    while (!stop) {
      const kind = name === 'C' ? 'longest' : (k++ % 2 === 0 ? 'file' : 'session');
      const texts = kind === 'longest' ? longestParent(r) : kind === 'file' ? fileParent(r) : sessionParent(r);
      const s = now();
      const res = await floodTarget.embedDocumentBatchAttributed(texts);
      parentsDone.push({ atMs: Math.round(now()), items: texts.length, nulls: res.vectors.filter(v => v === null).length, ms: Math.round(now() - s), kind });
    }
  };
  const floods = [flood(), flood()];
  const latencies: number[] = []; let lost = 0; const lostReasons: Record<string, number> = {};
  const questions = qSchedule.map(async (at, i) => {
    await Bun.sleep(Math.max(0, at - now()));
    const s = performance.now();
    const q = await asker(qText[i]!);
    latencies.push(performance.now() - s);
    if (!q.vector) { lost++; lostReasons[q.reason ?? 'unknown'] = (lostReasons[q.reason ?? 'unknown'] ?? 0) + 1; }
  });
  const writes: number[] = []; let writesLost = 0;
  const writer = name === 'B' ? (async () => {
    const wr = rng(seed * 7 + 3);
    for (let at = 5_000; at < durationMs; at += 10_000) {
      await Bun.sleep(Math.max(0, at - now()));
      const s = performance.now();
      const w = await fgDoc.embedDocumentAttributed(units[Math.floor(wr() * units.length)]!);
      writes.push(performance.now() - s); if (!w.vector) writesLost++;
    }
  })() : Promise.resolve();
  await Promise.all(questions); await writer;
  const windowEnd = now();
  stop = true; await Promise.all(floods);
  const inWindow = parentsDone.filter(p => p.atMs <= windowEnd);
  const bgItems = inWindow.reduce((a, p) => a + p.items, 0);
  return {
    questions: latencies.length, lost, lostReasons, questionsTo: name === 'X' ? 'nomic' : '8b', floodOn: name === 'Y' ? 'nomic' : '8b',
    p50: pct(latencies, 0.5), p95: pct(latencies, 0.95), p99: pct(latencies, 0.99),
    max: Math.max(...latencies), windowMs: Math.round(windowEnd), backgroundItems: bgItems,
    backgroundTextsPerSecond: +(bgItems / (windowEnd / 1000)).toFixed(2), backgroundNulls: inWindow.reduce((a, p) => a + p.nulls, 0),
    parents: parentsDone.map(p => ({ kind: p.kind, items: p.items, ms: p.ms })),
    ...(name === 'B' ? { writes: writes.length, writesLost, writeP95: pct(writes, 0.95), writeMax: Math.max(...writes) } : {}),
    health: spaceHealth(QWEN3_8B_SPACE.spaceId).state,
  };
}
for (const a of arms) { result[`arm${a}`] = await arm(a as 'A' | 'B' | 'C' | 'X' | 'Y'); save(); }
result.finishedAt = new Date().toISOString();
save();
process.exit(0);
