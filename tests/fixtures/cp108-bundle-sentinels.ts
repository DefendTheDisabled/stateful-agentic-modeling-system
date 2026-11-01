/** Build the small, compiled admission asset from the measured PUBLIC reference packet.
 * This is data generation, not another embedding path. Refuses changed input or an existing asset.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { QWEN3_8B_GGUF } from '../../src/core/model-artifacts.js';
const root = process.argv[2];
if (!root) throw new Error('CP108_REFERENCE_RUN_REQUIRED');
const raw = await readFile(join(root, 'sentinels.json'));
const sourceSha256 = createHash('sha256').update(raw).digest('hex');
if (sourceSha256 !== 'e349e979063883379d2d13e96441cec02a2f06f73693c6e16df6ab1fd0e05e23') throw new Error('CP108_REFERENCE_CHANGED');
const receipt = JSON.parse(await readFile(join(root, 'receipt.json'), 'utf8'));
if (receipt.status !== 'ok' || receipt.sentinels_sha256 !== sourceSha256 || receipt.controls?.pass !== true) throw new Error('CP108_REFERENCE_NOT_ADMITTED');
const records = JSON.parse(raw.toString('utf8'));
if (!Array.isArray(records) || records.length !== 8) throw new Error('CP108_REFERENCE_COUNT');
for (const row of records) {
  const bytes = Buffer.from(row.vectorBase64.join(''), 'base64');
  if (bytes.length !== 4096 || !['query', 'document'].includes(row.kind)
    || ![64, 256, 1024, 2048].includes(row.length) || typeof row.seed !== 'string' || !row.seed) throw new Error('CP108_REFERENCE_SHAPE');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let norm2 = 0;
  for (let i = 0; i < 1024; i++) { const x = view.getFloat32(i * 4, true); if (!Number.isFinite(x)) throw new Error('CP108_REFERENCE_NONFINITE'); norm2 += x * x; }
  if (Math.abs(Math.sqrt(norm2) - 1) > 1e-3) throw new Error('CP108_REFERENCE_NORM');
}
const asset = { schema: 1, modelSha256: QWEN3_8B_GGUF.sha256, queryPreparation: 'qi1', referenceUnit: 1,
  sourceSha256, capturedAt: receipt.finished_at, records };
const out = join(import.meta.dir, '..', '..', 'src', 'embedding', 'broker', 'llama-sentinels-data.json');
if (process.argv[3] === '--verify') {
  const bundled = JSON.parse(await readFile(out, 'utf8'));
  const canonical = (rows: typeof records) => JSON.stringify(rows.map((row: any) => [row.kind, row.length, row.seed, row.tokens, row.vectorBase64.join('')]));
  if (canonical(records) !== canonical(bundled.records)) throw new Error('CP108_BUNDLED_REFERENCE_CHANGED');
  console.log(JSON.stringify({ ok: true, sourceSha256, canonicalSha256: createHash('sha256').update(canonical(records)).digest('hex'), records: records.length }));
  process.exit(0);
}
await writeFile(out, JSON.stringify(asset) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ out, sourceSha256, records: records.length, nativeProcesses: 0 }));
