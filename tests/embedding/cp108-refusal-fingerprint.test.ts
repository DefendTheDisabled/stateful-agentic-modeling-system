/** R-01: real host artifact refusals, without any possible model/process launch (wrong-size synthetic GGUF). */
import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { QWEN3_8B_ARTIFACTS, QWEN3_8B_GGUF, modelArtifactReceiptPath } from '../../src/core/model-artifacts.js';
import { readSpaceRefusal, refusalBinds, writeSpaceRefusal, type SpaceRefusal } from '../../src/embedding/broker/space-refusal.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceHealth } from '../../src/embedding/space-health.js';
import { registerSpaceContext, spaceProviders, spaceServableHere } from '../../src/embedding/space-query.js';
import { QWEN3_8B_SPACE as Q } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

afterEach(() => { resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

async function fixture(future = false) {
  const root = createIsolatedTestDir('cp108-refusal-fingerprint-'), modelsRoot = join(root, 'models');
  const model = join(modelsRoot, QWEN3_8B_GGUF.path);
  fs.mkdirSync(dirname(model), { recursive: true });
  fs.writeFileSync(model, 'synthetic wrong-size model');
  const stamp = new Date(Date.now() + (future ? 86_400_000 : -60_000));
  fs.utimesSync(model, stamp, stamp);
  await Bun.sleep(10);
  const tool = { embeddingMode: 'gpu', modelId: 'nomic', dimensions: 768 } as EmbeddingProvider;
  registerSpaceContext([tool], { embeddingMode: 'gpu', realmShared: true, runtimeRoot: join(root, 'R'), modelsRoot });
  const files = [...QWEN3_8B_ARTIFACTS.map(a => join(modelsRoot, a.path)), modelArtifactReceiptPath(modelsRoot)];
  return { root, model, tool, files };
}

// Adapted from the re-auditor's unchanged-artifacts pair in boundaries.test.ts; assert the desired behavior, not the bug.
for (const future of [false, true]) test.skipIf(process.platform !== 'win32')(`R-01: unchanged host-refused files admit once then withhold, future mtime=${future}`, async () => {
  const { tool } = await fixture(future), admitted: boolean[] = [];
  for (let n = 0; n < 3; n++) {
    const pair = spaceProviders(tool, Q.spaceId);
    admitted.push(pair.foreground !== null);
    if (pair.foreground) expect(await pair.foreground.embedQuery('model-free refusal probe')).toBeNull();
    expect(spaceHealth(Q.spaceId)).toMatchObject({ state: 'unservable', reason: 'model_setup_refused' });
    await Bun.sleep(10);
  }
  expect(admitted).toEqual([true, false, false]);
});

test.skipIf(process.platform !== 'win32')('R-01: an ordinary replacement with an older mtime lifts once and a fresh host refusal re-latches', async () => {
  const { tool, model } = await fixture();
  expect(await spaceProviders(tool, Q.spaceId).foreground!.embedQuery('first refusal')).toBeNull();
  expect(spaceProviders(tool, Q.spaceId).foreground).toBeNull();
  const refusedAt = spaceHealth(Q.spaceId).refusedAtMs!;
  fs.writeFileSync(model, 'replacement, still the wrong pinned size');
  const old = new Date(refusedAt - 3_600_000); fs.utimesSync(model, old, old);
  expect(fs.statSync(model).mtimeMs).toBeLessThan(refusedAt);
  const next = spaceProviders(tool, Q.spaceId);
  expect(next.foreground).not.toBeNull();
  expect(await next.foreground!.embedQuery('replacement refusal')).toBeNull();
  expect(spaceProviders(tool, Q.spaceId).foreground).toBeNull();
});

test('R-01: a replaced file lifts even when all its times precede a future refusal clock', () => {
  const root = createIsolatedTestDir('cp108-refusal-clock-'), file = join(root, 'model.gguf');
  fs.writeFileSync(file, 'old');
  const at = Date.now() + 86_400_000;
  const refusal: SpaceRefusal = { kind: 'model_setup_refused', cause: 'artifact', totalMiB: null, needMiB: null };
  writeSpaceRefusal(root, refusal, at, [file]);
  const record = readSpaceRefusal(root)!;
  expect(refusalBinds(record, [file], at - 1)).not.toBeNull();
  fs.writeFileSync(file, 'changed bytes');
  const old = new Date(at - 2 * 86_400_000); fs.utimesSync(file, old, old);
  expect(Math.max(fs.statSync(file).mtimeMs, fs.statSync(file).ctimeMs)).toBeLessThan(at);
  expect(refusalBinds(record, [file], at - 1)).toBeNull();
});

test.skipIf(process.platform !== 'win32')('R-01: provider lookups use at most 58 watched stats only while setup-refused; capacity is sticky', async () => {
  const { tool, files } = await fixture(), watched = new Set(files);
  expect(files).toHaveLength(58);
  const stats = spyOn(fs, 'statSync');
  const watchedCalls = () => stats.mock.calls.filter(([path]) => watched.has(String(path))).length;
  try {
    const first = spaceProviders(tool, Q.spaceId);
    expect(first.foreground).not.toBeNull();
    expect(watchedCalls()).toBe(0);
    expect(await first.foreground!.embedQuery('establish refusal')).toBeNull();
    stats.mockClear();
    for (let i = 0; i < 3; i++) {
      expect(spaceServableHere(tool, Q.spaceId)).toEqual({ servable: false, reason: 'model_setup_refused' });
      expect(watchedCalls()).toBe((i + 1) * 58);
    }
    setSpaceUnservable(Q.spaceId, 'insufficient_gpu_memory');
    fs.writeFileSync(files[0]!, 'changed again');
    stats.mockClear();
    expect(spaceProviders(tool, Q.spaceId).foreground).toBeNull();
    expect(watchedCalls()).toBe(0);
  } finally { stats.mockRestore(); }
});
