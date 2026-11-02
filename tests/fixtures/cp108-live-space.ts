/** CP-stm-108 stream A live harness: real 8B vectors through providerForSpace on an isolated realm root.
 * Content-free output (indices, cosines, timings). Never the sealed B3 sets; development sets only.
 * Usage: bun tests/fixtures/cp108-live-space.ts --run-root <abs> --models-root <abs M> --receipt <abs owned receipt>
 *          [--unit 1|2|4] [--devvec <abs cp108-devvec-r1>] [--samples 8] [--idle-ms N] [--hold-ms N]
 * The realm root R is <run-root>/R; nothing is written under the live runtime directory or into M.
 */
import { isAbsolute, join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { providerForSpace, registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { queryVector } from '../../src/embedding/query.js';
import { spaceHealth } from '../../src/embedding/space-health.js';
import { cosine } from '../../src/embedding/broker/llama-native.js';
import type { EmbeddingProvider } from '../../src/types.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const runRoot = args.get('--run-root'), modelsRoot = args.get('--models-root'), receipt = args.get('--receipt');
if (!runRoot || !modelsRoot || !receipt || ![runRoot, modelsRoot, receipt].every(isAbsolute)) throw new Error('CP108_LIVE_ARGS');
const unit = Number(args.get('--unit') ?? '1') as 1 | 2 | 4;
const samples = Number(args.get('--samples') ?? '8');
const devvec = args.get('--devvec');
const out = join(runRoot, 'live-space-result.json');
mkdirSync(join(runRoot, 'R'), { recursive: true });

// A stand-in for the tool layer's nomic provider: only its composition context matters to providerForSpace.
const toolLayer = { embeddingMode: 'gpu', modelId: 'nomic-stand-in', dimensions: 768 } as unknown as EmbeddingProvider;
registerSpaceContext([toolLayer], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
  runtimeRoot: join(runRoot, 'R'), unitItems: unit,
  ...(args.has('--idle-ms') ? { idleShutdownMs: Number(args.get('--idle-ms')) } : {}),
  ...(args.has('--patience-ms') ? { establishmentPatienceMs: Number(args.get('--patience-ms')) } : {}) });

function rows(file: string, indices: number[]): Float32Array[] {
  const bytes = readFileSync(file);
  return indices.map(i => new Float32Array(bytes.buffer.slice(bytes.byteOffset + i * 4096, bytes.byteOffset + (i + 1) * 4096)));
}
function lines(file: string): string[] { return readFileSync(file, 'utf8').split('\n').filter(Boolean); }
function pick(n: number, count: number, seed: number): number[] {
  const set = new Set<number>(); let x = seed;
  while (set.size < Math.min(n, count)) { x = (x * 1103515245 + 12345) % 2147483648; set.add(x % count); }
  return [...set].sort((a, b) => a - b);
}

// Never write the live operational log from a harness: misses are recorded in this run's result instead.
const NO_LOG = { logMiss: () => {} };
const result: Record<string, unknown> = { space: QWEN3_8B_SPACE.spaceId, unit, startedAt: new Date().toISOString() };
const t0 = performance.now();
const chosen = providerForSpace(toolLayer, QWEN3_8B_SPACE.spaceId);
if (chosen.provider === null) { result.providerForSpace = { provider: null, reason: chosen.reason }; writeFileSync(out, JSON.stringify(result, null, 1)); process.exit(2); }
const provider = chosen.provider;
result.providerForSpace = { provider: 'ok', modelId: provider.modelId, dimensions: provider.dimensions };

// 1. First query (cold): time to first usable vector through queryVector, then repeated until one arrives.
const attempts: unknown[] = [];
let first: Awaited<ReturnType<typeof queryVector>> | null = null;
for (let i = 0; i < 40 && !first?.vector; i++) {
  const s = performance.now();
  const r = await queryVector(provider, 'what decided the embedding model for SAMS', 'sams_search', NO_LOG);
  attempts.push({ ms: Math.round(performance.now() - s), vector: !!r.vector, skipped: r.meaning_skipped ?? null,
    unavailable: r.semantic_unavailable?.reason ?? null, health: spaceHealth(QWEN3_8B_SPACE.spaceId).state });
  first = r;
  if (!r.vector) await Bun.sleep(500);
}
result.firstVectorMs = Math.round(performance.now() - t0);
result.firstAttempts = attempts;
result.firstSpace = first?.space?.spaceId ?? null;

// 2. Fidelity spot-check against the harness reference vectors (development sets only).
if (devvec && first?.vector) {
  const qText = lines(join(devvec, 'extract', 'queries.jsonl')).map(l => JSON.parse(l).query as string);
  const qi = pick(samples, qText.length, 7);
  const qRef = rows(join(devvec, 'delivery', 'queries-1024.f32'), qi);
  const queries: number[] = [];
  for (let k = 0; k < qi.length; k++) {
    const r = await queryVector(provider, qText[qi[k]!]!, 'sams_search', NO_LOG);
    queries.push(r.vector ? cosine(r.vector, qRef[k]!) : -2);
  }
  const unitsAll = lines(join(devvec, 'extract', 'units-dev.jsonl'));
  const di = pick(samples, unitsAll.length, 11);
  const docs = di.map(i => JSON.parse(unitsAll[i]!).text as string);
  const dRef = rows(join(devvec, 'delivery', 'dev-1024.f32'), di);
  const pair = spaceProviders(toolLayer, QWEN3_8B_SPACE.spaceId);
  const background = pair.background!;
  const s = performance.now();
  const batch = await (background as unknown as { embedDocumentBatchAttributed(t: string[]): Promise<{ vectors: (Float32Array | null)[] }> })
    .embedDocumentBatchAttributed(docs);
  const documentsMs = Math.round(performance.now() - s);
  const documents = batch.vectors.map((v, k) => v ? cosine(v, dRef[k]!) : -2);
  result.fidelity = { queryIndices: qi, queries, documentIndices: di, documents, documentsMs,
    docLengths: docs.map(d => d.length), minQuery: Math.min(...queries), minDocument: Math.min(...documents) };
}

// 3. Optional hold to observe idle retirement (G-COLD/idle arms run separately).
if (args.has('--hold-ms')) await Bun.sleep(Number(args.get('--hold-ms')));
result.health = spaceHealth(QWEN3_8B_SPACE.spaceId);
result.finishedAt = new Date().toISOString();
writeFileSync(out, JSON.stringify(result, null, 1));
process.exit(0);
