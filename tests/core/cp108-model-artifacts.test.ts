import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { samsDebug } from '../../src/core/debug.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { LLAMA_CPP_FILES, QWEN3_8B_ARTIFACTS, QWEN3_8B_GGUF, prepareModelArtifacts, verifyModelArtifacts } from '../../src/core/model-artifacts.js';

function fixture() {
  const root = createIsolatedTestDir('cp108-artifacts-'), receiptPath = join(root, 'receipt.json');
  const contents = 'fixture model bytes';
  const path = join(root, 'fixture.gguf'); writeFileSync(path, contents);
  const artifacts = [{ path: 'fixture.gguf', bytes: Buffer.byteLength(contents), sha256: createHash('sha256').update(contents).digest('hex') }];
  return { root, path, options: { artifacts, receiptPath }, receiptPath };
}
describe('CP-108 artifact pins and preparation receipt', () => {
  test('the 8B plus all 56 extracted files are pinned; no Q5/0.6B acquisition is implied', () => {
    expect(LLAMA_CPP_FILES).toHaveLength(56); expect(QWEN3_8B_ARTIFACTS).toHaveLength(57);
    expect(new Set(QWEN3_8B_ARTIFACTS.map(a => a.path)).size).toBe(57);
    for (const a of QWEN3_8B_ARTIFACTS) { expect(a.sha256).toMatch(/^[0-9a-f]{64}$/); expect(a.bytes).toBeGreaterThan(0); }
    expect(QWEN3_8B_GGUF.bytes).toBe(8047105824);
    expect(LLAMA_CPP_FILES.find(f => f.path.endsWith('/llama-server.exe'))?.sha256)
      .toBe('804f5312996f54cc0740cf0758a57e2ab13d8baaf5e1d473adcab521f8cbb727');
    expect(QWEN3_8B_ARTIFACTS.some(a => /Q5|0\.6B/.test(a.path))).toBe(false);
  });
  test('preparation hashes once; unchanged size/mtime/receipt avoids hashing on both later checks', async () => {
    const { root, options, receiptPath } = fixture();
    expect(await prepareModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 1 });
    expect(JSON.parse(readFileSync(receiptPath, 'utf8')).files[0]).toMatchObject(options.artifacts[0]);
    for (let check = 0; check < 2; check++) expect(await verifyModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 0 });
    expect(await prepareModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 1 });
  });
  test('changed metadata rehashes identical bytes but rejects confusable same-size wrong bytes', async () => {
    const { root, path, options } = fixture();
    await prepareModelArtifacts(root, options);
    const changed = new Date(statSync(path).mtimeMs + 2000); utimesSync(path, changed, changed);
    expect(await verifyModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 1 });
    expect(await verifyModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 0 });
    writeFileSync(path, 'X'.repeat(options.artifacts[0].bytes));
    const later = new Date(changed.getTime() + 2000); utimesSync(path, later, later);
    expect(await verifyModelArtifacts(root, options)).toEqual({ ok: false, reason: 'artifact_hash', path: 'fixture.gguf' });
  });
  test('bad/malformed receipt cannot bless bytes; size mismatch refuses before a receipt is written', async () => {
    const { root, path, options, receiptPath } = fixture();
    await prepareModelArtifacts(root, options);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')); receipt.files[0].sha256 = 'foreign';
    writeFileSync(receiptPath, JSON.stringify(receipt));
    expect(await verifyModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 1 });
    writeFileSync(receiptPath, 'broken JSON');
    expect(await verifyModelArtifacts(root, options)).toMatchObject({ ok: true, rehashed: 1 });
    writeFileSync(path, 'short');
    expect(await verifyModelArtifacts(root, options)).toEqual({ ok: false, reason: 'artifact_size', path: 'fixture.gguf' });
  });
  test('verified bytes remain usable when the receipt cannot be written; later checks fully rehash and warn once', async () => {
    const { root, options, receiptPath } = fixture();
    mkdirSync(receiptPath); // portable, deterministic rename refusal, including on Windows without a chmod fiction
    const runtime = 'runtime bytes'; writeFileSync(join(root, 'runtime.bin'), runtime);
    const blocked = { ...options, artifacts: [...options.artifacts,
      { path: 'runtime.bin', bytes: Buffer.byteLength(runtime), sha256: createHash('sha256').update(runtime).digest('hex') }] };
    const warn = spyOn(samsDebug, 'warn').mockImplementation(() => {});
    try {
      expect(await prepareModelArtifacts(root, blocked)).toMatchObject({ ok: true, receiptPersisted: false, rehashed: 2 });
      for (let start = 0; start < 2; start++) {
        expect(await verifyModelArtifacts(root, blocked)).toMatchObject({ ok: true, receiptPersisted: false, rehashed: 2 });
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('model-artifacts', 'Verified artifacts have no new receipt; later starts will rehash', { reason: 'receipt_unwritable' });
      expect(readdirSync(root).sort()).toEqual(['fixture.gguf', 'receipt.json', 'runtime.bin']); // no temporary or new persisted marker
    } finally { warn.mockRestore(); }
  });
  test('control: an unwritable receipt cannot excuse a same-size hash mismatch', async () => {
    const { root, path, options, receiptPath } = fixture();
    mkdirSync(receiptPath);
    writeFileSync(path, 'X'.repeat(options.artifacts[0].bytes));
    const warn = spyOn(samsDebug, 'warn').mockImplementation(() => {});
    try {
      expect(await verifyModelArtifacts(root, options)).toEqual({ ok: false, reason: 'artifact_hash', path: 'fixture.gguf' });
      expect(warn).not.toHaveBeenCalled(); // verification failed before receipt persistence was attempted
    } finally { warn.mockRestore(); }
  });
  test('control: an absent artifact still refuses', async () => {
    const { root, path, options } = fixture(); unlinkSync(path);
    expect(await verifyModelArtifacts(root, options)).toEqual({ ok: false, reason: 'artifact_absent', path: 'fixture.gguf' });
  });
  test('control: relative-path escape is still refused before any artifact is read', async () => {
    const { root, options } = fixture();
    await expect(verifyModelArtifacts(root, { ...options, artifacts: [{ ...options.artifacts[0], path: '../escape.gguf' }] }))
      .rejects.toThrow('CP108_INVALID_ARTIFACT_PATH');
  });
});
