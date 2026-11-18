import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import data from '../../src/embedding/broker/llama-sentinels-data.json';
import { compileSentinelAsset, buildSentinelAsset } from '../fixtures/cp122-bundle-sentinels.js';
import { QWEN3_4B_GGUF, QWEN3_06B_GGUF } from '../../src/core/model-artifacts.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function packet(manifest: string) {
  const records = data.records.map((row, i) => { const bytes = Buffer.alloc(4096); bytes.writeFloatLE(1, i * 4); return { ...row, vectorBase64: [bytes.toString('base64')] }; });
  const raw = Buffer.from(JSON.stringify(records)), receipt: any = { status: 'ok', model: manifest === QWEN3_4B_GGUF.sha256 ? '4B' : '0.6B',
    model_sha256: manifest, unit: 1, backend: 'cpu', sentinels_sha256: sha(raw), server_exe_sha256: 'a'.repeat(64), harness_sha256: 'b'.repeat(64),
    finished_at: '2026-11-03T18:45:00-06:00', watchdog: { tripped: false }, controls: { pass: true, positive_min: 1, shifted_max: 0 },
    argv: ['llama-server.exe', '--model', '<model>', '--pooling', 'last', '--embd-normalize', '2', '--device', 'none', '--gpu-layers', '0',
      '--parallel', '1', '--ctx-size', '4096', '--batch-size', '2048', '--ubatch-size', '2048'] };
  return { records, raw, receipt, encode: () => Buffer.from(JSON.stringify(receipt)) };
}
test('builder accepts both pinned models and preserves source receipt/backend with valid controls; no asset installed by import', () => {
  for (const manifest of [QWEN3_4B_GGUF.sha256, QWEN3_06B_GGUF.sha256]) {
    const p = packet(manifest), asset = compileSentinelAsset(p.raw, p.encode(), manifest);
    expect(asset.modelSha256).toBe(manifest); expect(asset.sourceBackend).toBe('cpu'); expect(asset.sourceReceiptSha256).toBe(sha(p.encode())); expect(asset.records).toHaveLength(8);
    for (const changes of [{ model_sha256: 'f'.repeat(64) }, { unit: 4 }, { status: 'failed' }, { watchdog: { tripped: true } },
      { sentinels_sha256: 'f'.repeat(64) }, { controls: { pass: true, positive_min: 1, shifted_max: 1 } }])
      expect(() => compileSentinelAsset(p.raw, Buffer.from(JSON.stringify({ ...p.receipt, ...changes })), manifest)).toThrow();
    expect(() => compileSentinelAsset(p.raw, Buffer.from(JSON.stringify({ ...p.receipt, argv: p.receipt.argv.map((arg: string) => arg === '4096' ? '8192' : arg) })), manifest)).toThrow();
    const duplicate = Buffer.from(JSON.stringify(p.records.map(() => p.records[0])));
    expect(() => compileSentinelAsset(duplicate, Buffer.from(JSON.stringify({ ...p.receipt, sentinels_sha256: sha(duplicate) })), manifest)).toThrow();
    const sameVectors = Buffer.from(JSON.stringify(p.records.map(row => ({ ...row, vectorBase64: p.records[0]!.vectorBase64 }))));
    expect(() => compileSentinelAsset(sameVectors, Buffer.from(JSON.stringify({ ...p.receipt, sentinels_sha256: sha(sameVectors) })), manifest)).toThrow();
  }
});
test('builder writes only an explicit output, refuses overwrite, and can explicitly replace a null placeholder once', async () => {
  const root = createIsolatedTestDir('cp122-build-asset-'), p = packet(QWEN3_4B_GGUF.sha256), output = join(root, 'asset.json');
  writeFileSync(join(root, 'sentinels.json'), p.raw); writeFileSync(join(root, 'receipt.json'), p.encode());
  await buildSentinelAsset(root, '4B', output); const before = readFileSync(output, 'utf8');
  await expect(buildSentinelAsset(root, '4B', output)).rejects.toThrow();
  await expect(buildSentinelAsset(root, '4B', output, true)).rejects.toThrow(); expect(readFileSync(output, 'utf8')).toBe(before);
  writeFileSync(output, 'null\n'); await buildSentinelAsset(root, '4B', output, true); expect(JSON.parse(readFileSync(output, 'utf8')).modelSha256).toBe(QWEN3_4B_GGUF.sha256);
});
