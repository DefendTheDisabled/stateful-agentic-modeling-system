/** CP-stm-108 W (12.9): production worker fidelity against the harness server's vectors (same pinned binary, same
 * server arguments). Content-free output: counts, cosines, indices.
 *  - G-PAR parity texts (200: 80 leads, 80 pieces, 40 queries) against the G-PAR grid vectors (4,096-d native, first
 *    1,024 renormalised) at this U's request shape (U texts per request, parity order; U=1 = scalar).
 *  - The 3,000-token probe: production cuts every input at 2,048 UTF-16 units (CP decision), so the probe is embedded
 *    by the worker's native layer uncut (startLlamaNative), against the grid's probe vector.
 *  - 856 development questions (809 + 47) through the query path (providerForSpace + queryVector) against devvec.
 *  - A seeded sample of development leads/pieces (units-dev) plus all of units-dev3 through the background path.
 * Bars: cosine >= 0.99999 per text where request composition matches; >= 0.999 where it differs (min reported).
 * Never the sealed B3 sets.
 * Usage: bun tests/fixtures/cp108-w-fidelity.ts --out <abs json> --runtime-root <abs R> --models-root <abs>
 *          --receipt <abs> --devvec <abs> --gpar <abs cp108-gpar-r1> --g1inputs <abs inputs.json> [--unit 1] [--sample 2000]
 */
import { isAbsolute, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import { registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { queryVector } from '../../src/embedding/query.js';
import { cosine, startLlamaNative } from '../../src/embedding/broker/llama-native.js';
import { buildLlamaComparedCore, type LlamaUnitItems } from '../../src/embedding/broker/llama-profile.js';
import { prepareDocumentForSpace, prepareQueryForSpace, QI1_QUERY_INSTRUCTION, QWEN_TEXT_PREPARATION_ID } from '../../src/embedding/text-preparation.js';
import type { EmbeddingProvider } from '../../src/types.js';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1]!);
const need = ['--out', '--runtime-root', '--models-root', '--receipt', '--devvec', '--gpar', '--g1inputs'].map(k => args.get(k));
if (need.some(v => !v || !isAbsolute(v))) throw new Error('CP108_W_ARGS');
const [out, runtimeRoot, modelsRoot, receipt, devvec, gpar, g1inputs] = need as string[];
const unit = Number(args.get('--unit') ?? '1') as LlamaUnitItems;
const sample = Number(args.get('--sample') ?? '2000');
const result: Record<string, unknown> = { gate: 'W', unit, startedAt: new Date().toISOString() };
const save = () => writeFileSync(out, JSON.stringify(result, null, 1));

function rows(file: string, width: number): Float32Array[] {
  const b = readFileSync(file), n = b.byteLength / (width * 4), outRows: Float32Array[] = [];
  for (let i = 0; i < n; i++) outRows.push(new Float32Array(b.buffer.slice(b.byteOffset + i * width * 4, b.byteOffset + (i + 1) * width * 4)));
  return outRows;
}
/** Stored form of a native harness vector: first 1,024 components, renormalised (the worker's own rule). */
function stored(v: Float32Array): Float32Array { const s = v.slice(0, 1024); let n = 0; for (const x of s) n += x * x; n = Math.sqrt(n); return s.map(x => x / n); }
const lines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean);
function summary(cos: number[], matched: boolean) {
  const finite = cos.filter(c => c > -2);
  return { n: cos.length, misses: cos.length - finite.length, composition: matched ? 'matches' : 'differs',
    bar: matched ? 0.99999 : 0.999, min: finite.length ? Math.min(...finite) : null,
    belowBar: finite.filter(c => c < (matched ? 0.99999 : 0.999)).length, below0_99999: finite.filter(c => c < 0.99999).length,
    worst: cos.map((c, i) => ({ i, c })).sort((a, b) => a.c - b.c).slice(0, 5) };
}

mkdirSync(runtimeRoot, { recursive: true });
const toolLayer = { embeddingMode: 'gpu', modelId: 'nomic-stand-in', dimensions: 768 } as unknown as EmbeddingProvider;
registerSpaceContext([toolLayer], { embeddingMode: 'gpu', realmShared: true, modelsRoot, artifactReceiptPath: receipt,
  runtimeRoot, unitItems: unit, idleShutdownMs: 45_000, establishmentPatienceMs: 120_000 });
const pair = spaceProviders(toolLayer, QWEN3_8B_SPACE.spaceId);
if (pair.foreground === null) { result.refused = pair.reason; save(); process.exit(2); }
const fg = pair.foreground;
const bg = pair.background as unknown as { embedDocumentBatchAttributed(t: string[]): Promise<{ vectors: (Float32Array | null)[] }> };
const NO_LOG = { logMiss: () => {} };
async function docs(texts: string[], per = 64): Promise<(Float32Array | null)[]> {
  const outv: (Float32Array | null)[] = [];
  for (let i = 0; i < texts.length; i += per) outv.push(...(await bg.embedDocumentBatchAttributed(texts.slice(i, i + per))).vectors);
  return outv;
}
// Warm-up through the start: a search call carries its own (per-kind) patience, so repeat until served.
for (let i = 0; i < 40 && !(await queryVector(fg, 'warm', 'sams_search', NO_LOG)).vector; i++) { /* the load continues between calls */ }

// 1. G-PAR parity texts against the grid at this U's shape.
const parity = (JSON.parse(readFileSync(g1inputs, 'utf8')) as { parity_texts: { key: string; kind: string; text: string }[] }).parity_texts;
const shape = unit === 1 ? 'scalar' : `U${unit}`;
const grid = rows(join(gpar, 'grid', 'Q8_0', `${shape}.f32`), 4096).map(stored);
const docIdx = parity.map((p, i) => ({ p, i })).filter(x => x.p.kind !== 'query');
const docUnchanged = docIdx.every(x => prepareDocumentForSpace(x.p.text, QWEN_TEXT_PREPARATION_ID) === x.p.text);
// Parity order, U per request: the background path chunks a parent into U-item units in order, as the grid did.
const docVecs = await docs(docIdx.map(x => x.p.text), 64);
const docCos = docIdx.map((x, k) => docVecs[k] ? cosine(docVecs[k]!, grid[x.i]!) : -2);
const qIdx = parity.map((p, i) => ({ p, i })).filter(x => x.p.kind === 'query');
const qPrefixMatch = qIdx.every(x => x.p.text.startsWith(QI1_QUERY_INSTRUCTION));
const qCos: number[] = [];
for (const x of qIdx) {
  const raw = x.p.text.startsWith(QI1_QUERY_INSTRUCTION) ? x.p.text.slice(QI1_QUERY_INSTRUCTION.length) : x.p.text;
  const exact = QI1_QUERY_INSTRUCTION + prepareQueryForSpace(raw, QWEN_TEXT_PREPARATION_ID) === x.p.text;
  if (!exact) result.parityQueryCompositionDiffers = true;
  const r = await queryVector(fg, raw, 'sams_search', NO_LOG);
  qCos.push(r.vector ? cosine(r.vector, grid[x.i]!) : -2);
}
result.parity = { shape, documents: summary(docCos, docUnchanged), queries: summary(qCos, qPrefixMatch && !result.parityQueryCompositionDiffers),
  docPreparationIdentity: docUnchanged, queryPrefixMatch: qPrefixMatch };
save();

// 2. 856 development questions via the query path.
const qs = [
  ...lines(join(devvec, 'extract', 'queries.jsonl')).map(l => (JSON.parse(l) as { query: string }).query),
  ...lines(join(devvec, 'extract', 'queries-dev3.jsonl')).map(l => (JSON.parse(l) as { query: string }).query)];
const qRef = [...rows(join(devvec, 'delivery', 'queries-1024.f32'), 1024), ...rows(join(devvec, 'delivery', 'queries-dev3-1024.f32'), 1024)];
if (qs.length !== qRef.length) throw new Error('CP108_W_QUERY_ROWS');
const devQ: number[] = [];
for (let i = 0; i < qs.length; i++) { const r = await queryVector(fg, qs[i]!, 'sams_search', NO_LOG); devQ.push(r.vector ? cosine(r.vector, qRef[i]!) : -2); }
result.devQueries = summary(devQ, true);
save();

// 3. Development leads/pieces through the background path (devvec delivery used 4-text requests at p=4).
const units = lines(join(devvec, 'extract', 'units-dev.jsonl')).map(l => (JSON.parse(l) as { text: string }).text);
const uRef = rows(join(devvec, 'delivery', 'dev-1024.f32'), 1024);
let x = 20261031; const pick = new Set<number>();
while (pick.size < Math.min(sample, units.length)) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; pick.add(x % units.length); }
const ui = [...pick].sort((a, b) => a - b);
const uVec = await docs(ui.map(i => units[i]!));
const units3 = lines(join(devvec, 'extract', 'units-dev3.jsonl')).map(l => (JSON.parse(l) as { text: string }).text);
const u3Ref = rows(join(devvec, 'delivery', 'dev3-1024.f32'), 1024);
const u3Vec = await docs(units3);
const matched = unit === 4;
result.devDocuments = { sampled: summary(ui.map((i, k) => uVec[k] ? cosine(uVec[k]!, uRef[i]!) : -2), matched), sampleIndicesSeed: 20261031,
  dev3: summary(u3Vec.map((v, k) => v ? cosine(v, u3Ref[k]!) : -2), matched),
  note: 'devvec delivery used --parallel 4 and 4-text requests; composition matches only at U=4' };
save();

// 4. The 3,000-token probe through the worker's native layer, uncut (production cuts at 2,048 units).
const probe = (JSON.parse(readFileSync(join(gpar, 'long-probe.json'), 'utf8')) as { text: string }[] | { text: string });
const probeText = Array.isArray(probe) ? probe[0]!.text : probe.text;
const probeRef = stored(rows(join(gpar, 'grid', 'Q8_0', `${shape}-long.f32`), 4096)[0]!);
result.probeNote = 'realm retired before the native probe so two 8B servers never share the card';
save();
// Let the realm idle-retire (45 s window) so only one 8B server holds memory: wait until no llama-server remains.
for (let i = 0; i < 240; i++) {
  const n = Bun.spawnSync(['pwsh', '-NoProfile', '-Command', "@(Get-Process llama-server -ErrorAction SilentlyContinue).Count"], { stdout: 'pipe' }).stdout.toString().trim();
  if (n === '0') break;
  await Bun.sleep(1_000);
}
const scratch = mkdtempSync(join(runtimeRoot, 'w-native-'));
const native = await startLlamaNative({ modelsRoot, profile: buildLlamaComparedCore(unit), receiptPath: receipt, scratchRoot: scratch });
const pv = await native.embed('document', [probeText], 60_000);
await native.close(); rmSync(scratch, { recursive: true, force: true });
result.probe = pv === 'input_refused' ? { refused: true } : { cosine: cosine(pv[0]!, probeRef), units: probeText.length, bar: 0.99999 };
result.finishedAt = new Date().toISOString();
save();
process.exit(0);
