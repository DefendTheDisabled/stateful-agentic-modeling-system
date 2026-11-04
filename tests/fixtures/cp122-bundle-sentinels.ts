/** CP-stm-122 P3: data-only builder. No model/runtime execution; output is explicit, never installed on import.
 * bun --no-env-file tests/fixtures/cp122-bundle-sentinels.ts <run-root> <4B|0.6B|model-sha> <output.json> [--replace-null]
 * --replace-null may replace a literal null placeholder, never an existing reference packet.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { QWEN3_4B_GGUF, QWEN3_06B_GGUF } from '../../src/core/model-artifacts.js';
import incumbent from '../../src/embedding/broker/llama-sentinels-data.json';
import { decodeLlamaSentinels } from '../../src/embedding/broker/llama-sentinels.js';

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
export function sentinelModelManifest(model: string): string {
  const manifest = model === '4B' ? QWEN3_4B_GGUF.sha256 : model === '0.6B' ? QWEN3_06B_GGUF.sha256 : model;
  if (![QWEN3_4B_GGUF.sha256, QWEN3_06B_GGUF.sha256].includes(manifest)) throw new Error('CP122_SENTINEL_MODEL');
  return manifest;
}
export function compileSentinelAsset(raw: Uint8Array, receiptBytes: Uint8Array, model: string) {
  const manifest = sentinelModelManifest(model), receipt = JSON.parse(Buffer.from(receiptBytes).toString('utf8'));
  const sourceSha256 = sha(raw), records = JSON.parse(Buffer.from(raw).toString('utf8'));
  const hash = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
  if (receipt.status !== 'ok' || receipt.model_sha256 !== manifest || receipt.model !== (manifest === QWEN3_4B_GGUF.sha256 ? '4B' : '0.6B')
    || receipt.unit !== 1 || !['cpu', 'cuda', 'vulkan'].includes(receipt.backend) || receipt.sentinels_sha256 !== sourceSha256
    || !hash(receipt.server_exe_sha256) || !hash(receipt.harness_sha256) || receipt.watchdog?.tripped !== false
    || typeof receipt.finished_at !== 'string' || !Number.isFinite(Date.parse(receipt.finished_at))) throw new Error('CP122_SENTINEL_RECEIPT');
  if (!Array.isArray(records) || records.length !== 8) throw new Error('CP122_SENTINEL_COUNT');
  const argv: unknown = receipt.argv;
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string') || argv[0] !== 'llama-server.exe') throw new Error('CP122_SENTINEL_SHAPE');
  const option = (flag: string) => argv.filter(arg => arg === flag).length === 1 ? argv[argv.indexOf(flag) + 1] : undefined;
  for (const [flag, value] of [['--parallel', '1'], ['--ctx-size', '4096'], ['--batch-size', '2048'], ['--ubatch-size', '2048'],
    ['--pooling', 'last'], ['--embd-normalize', '2']]) if (option(flag!) !== value) throw new Error('CP122_SENTINEL_SHAPE');
  if (option('--gpu-layers') !== (receipt.backend === 'cpu' ? '0' : '999')
    || !(receipt.backend === 'cpu' ? option('--device') === 'none' : new RegExp(`^${receipt.backend === 'cuda' ? 'CUDA' : 'Vulkan'}\\d+$`).test(option('--device') ?? '')))
    throw new Error('CP122_SENTINEL_SHAPE');
  for (const row of records) {
    if (!row || typeof row !== 'object') throw new Error('CP122_SENTINEL_RECIPE');
    const recipe = incumbent.records.find(item => item.kind === row.kind && item.length === row.length);
    if (Object.keys(row).sort().join(',') !== 'kind,length,seed,tokens,vectorBase64' || !recipe || row.seed !== recipe.seed
      || !Number.isSafeInteger(row.tokens) || row.tokens < 1 || row.tokens > 4095
      || !Array.isArray(row.vectorBase64) || !row.vectorBase64.every((part: unknown) => typeof part === 'string')) throw new Error('CP122_SENTINEL_RECIPE');
    const encoded = row.vectorBase64.join(''), decoded = Buffer.from(encoded, 'base64');
    if (decoded.length !== 4096 || decoded.toString('base64') !== encoded) throw new Error('CP122_SENTINEL_ENCODING');
  }
  const asset = { schema: 1, modelSha256: manifest, queryPreparation: 'qi1', referenceUnit: 1, sourceSha256,
    capturedAt: receipt.finished_at as string, sourceBackend: receipt.backend as string,
    sourceReceiptSha256: sha(receiptBytes), sourceServerSha256: receipt.server_exe_sha256 as string,
    sourceHarnessSha256: receipt.harness_sha256 as string, records };
  const decoded = decodeLlamaSentinels(asset, manifest, sourceSha256);
  // Recompute the instrument, not merely trust controls.pass. The predecessor is np.roll(A,1,axis=0).
  const cosine = (a: readonly number[], b: readonly number[]) => {
    let dot = 0, aa = 0, bb = 0; for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; aa += a[i]! ** 2; bb += b[i]! ** 2; }
    return dot / Math.sqrt(aa * bb);
  };
  const positive = Math.min(...decoded.map(s => cosine(s.vector, s.vector)));
  const shifted = Math.max(...decoded.map((s, i) => cosine(s.vector, decoded[(i + 7) % 8]!.vector)));
  const controls = receipt.controls;
  if (controls?.pass !== true || !Number.isFinite(controls.positive_min) || !Number.isFinite(controls.shifted_max)
    || positive < 0.99999 || shifted >= 0.999 || Math.abs(controls.positive_min - positive) > 1e-6
    || Math.abs(controls.shifted_max - shifted) > 1e-6) throw new Error('CP122_SENTINEL_CONTROLS');
  return asset;
}
export async function buildSentinelAsset(runRoot: string, model: string, output: string, replaceNull = false): Promise<void> {
  const asset = compileSentinelAsset(await readFile(join(runRoot, 'sentinels.json')), await readFile(join(runRoot, 'receipt.json')), model);
  if (!replaceNull) { await writeFile(output, JSON.stringify(asset) + '\n', { flag: 'wx' }); return; }
  // Only the director's explicit replacement of a placeholder is permitted, not overwriting a frozen asset.
  if (JSON.parse(await readFile(output, 'utf8')) !== null) throw new Error('CP122_SENTINEL_ALREADY_INSTALLED');
  const temporary = `${output}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(asset) + '\n', { flag: 'wx' });
    if (JSON.parse(await readFile(output, 'utf8')) !== null) throw new Error('CP122_SENTINEL_ALREADY_INSTALLED');
    await rename(temporary, output);
  } finally { await unlink(temporary).catch(() => {}); }
}
if (import.meta.main) {
  const [root, model, output, replace] = process.argv.slice(2);
  if (!root || !model || !output || replace !== undefined && replace !== '--replace-null' || process.argv.length > 6) throw new Error('CP122_SENTINEL_ARGUMENTS');
  await buildSentinelAsset(root, model, output, replace === '--replace-null');
  console.log(JSON.stringify({ output, modelManifest: sentinelModelManifest(model), nativeProcesses: 0 }));
}
