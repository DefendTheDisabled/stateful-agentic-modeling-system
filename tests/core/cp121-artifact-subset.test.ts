import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { modelArtifactReceiptPath, prepareModelArtifacts, verifyModelArtifactSubset, type ModelArtifact } from '../../src/core/model-artifacts.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
const artifact = (path: string, text: string): ModelArtifact => ({ path, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
test('CP121 subset bootstrap: receipt optional, only executed closure verified, no new or shortened receipt', async () => {
  const root = createIsolatedTestDir('cp121-subset-'), exe = artifact('server', 'server'), lib = artifact('lib', 'library'), gguf = artifact('large.gguf', 'not-runtime');
  writeFileSync(join(root, exe.path), 'server'); writeFileSync(join(root, lib.path), 'library');
  const receipt = join(root, 'receipt');
  expect(await verifyModelArtifactSubset(root, [exe, lib], { receiptPath: receipt })).toMatchObject({ ok: true, rehashed: 2, receiptPersisted: false });
  expect(existsSync(receipt)).toBe(false); expect(existsSync(join(root, gguf.path))).toBe(false);
  writeFileSync(join(root, gguf.path), 'not-runtime');
  expect((await prepareModelArtifacts(root, { artifacts: [exe, lib, gguf], receiptPath: receipt })).ok).toBe(true);
  const full = readFileSync(receipt, 'utf8');
  expect(await verifyModelArtifactSubset(root, [exe, lib], { receiptPath: receipt })).toMatchObject({ ok: true, rehashed: 0, receiptPersisted: true });
  expect(readFileSync(receipt, 'utf8')).toBe(full);
});
test('CP121 subset refuses missing, same-size wrong bytes, wrong size and cancellation', async () => {
  const root = createIsolatedTestDir('cp121-subset-bad-'), pin = artifact('server', 'right');
  expect(await verifyModelArtifactSubset(root, [pin])).toMatchObject({ ok: false, reason: 'artifact_absent' });
  writeFileSync(join(root, pin.path), 'wrong');
  expect(await verifyModelArtifactSubset(root, [pin])).toMatchObject({ ok: false, reason: 'artifact_hash' });
  writeFileSync(join(root, pin.path), 'shorter');
  expect(await verifyModelArtifactSubset(root, [pin])).toMatchObject({ ok: false, reason: 'artifact_size' });
  const abort = new AbortController(); abort.abort();
  await expect(verifyModelArtifactSubset(root, [pin], { signal: abort.signal })).rejects.toThrow();
});
