/** CP-stm-097 A: actual root handoff, fail-closed offline options and rollback preservation. */
import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseWorkerArguments } from '../../src/embedding/broker/worker.js';
import { buildCurrentIsolatedChildEnvironment, buildIsolatedProcessEnvironment,
  createIsolationLayout, getCurrentIsolationLayout } from '../isolation/harness.js';
import { defaultModelsUnder } from '../fixtures/acf-default-folders.js';
import { MODEL_CACHE_AVAILABLE, SOURCE_MODEL_CACHE, startWorker, stageModelCache, stageModelCacheInto,
  stageModelClosureInto, spawnWorkerForRefusal } from '../fixtures/embedding-broker/worker-fixture.js';
import { closureDigest, modelClosureFor } from '../../src/embedding/broker/execution-profile.js';

const entry = join(import.meta.dir, '../fixtures/embedding-model-root/mock-child.ts');
// Literal input, independent of the implementation export: these same gate tests
// also run against the named pre-A base to establish opposite results.
const WORKER_MODELS_ROOT_FLAG = '--models-root';
const root = () => join(getCurrentIsolationLayout().temp, 'canonical model root with spaces');
const args = () => ['--profile', 'cpu/q8', WORKER_MODELS_ROOT_FLAG, root()];

async function mockProbe(mode: string): Promise<any> {
  const child = Bun.spawn([process.execPath, '--no-env-file', entry, mode, root()], {
    env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim());
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) { child.kill(); await child.exited; }
  }
}

describe('CP-stm-097 A required model root', () => {
  test('accepts an absolute root with spaces in either flag order, without alteration', () => {
    for (const argv of [args(), [WORKER_MODELS_ROOT_FLAG, root(), '--profile', 'webgpu/fp16']]) {
      const parsed = parseWorkerArguments(argv);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.modelsRoot).toBe(root());
    }
  });
  test('missing, relative, missing-value, duplicate and NUL roots fail rather than re-derive', () => {
    for (const argv of [
      ['--profile', 'cpu/q8'], ['--profile', 'cpu/q8', WORKER_MODELS_ROOT_FLAG],
      ['--profile', 'cpu/q8', WORKER_MODELS_ROOT_FLAG, '--profile'],
      ['--profile', 'cpu/q8', WORKER_MODELS_ROOT_FLAG, 'relative/models'],
      [...args(), WORKER_MODELS_ROOT_FLAG, root()],
      ['--profile', 'cpu/q8', WORKER_MODELS_ROOT_FLAG, `${root()}\0tail`],
    ]) expect(parseWorkerArguments(argv).ok, JSON.stringify(argv)).toBe(false);
  });
  test('the production entry refuses a missing models-root before protocol release or model load', async () => {
    const missingArg = await spawnWorkerForRefusal(['--profile', 'cpu/q8'], 5_000);
    expect(missingArg.exitCode).toBe(76);
    expect(missingArg.stdoutBytes).toBe(0);
    expect(missingArg.stderr).toContain('--models-root');
  }, 15_000);
  test('broker factory uses only the absolute model path and read-back offline options', async () => {
    const r = await mockProbe('broker');
    expect(r.ok).toBe(true);
    expect(r.modelId).toBe('nomic-ai/nomic-embed-text-v1.5');
    expect(r.factory).toEqual([{
      task: 'feature-extraction', model: r.expectedAbsolute,
      options: { dtype: 'q8', device: 'cpu', local_files_only: true },
    }]);
    expect(r.env).toMatchObject({ allowLocalModels: true, allowRemoteModels: false,
      useFSCache: false, useBrowserCache: false, useCustomCache: false,
      experimental_useCrossOriginStorage: false });
    expect(r.loggingBound).toBe(true);
    expect(r.calls).toEqual([
      { text: 'search_document: warmup', opts: { pooling: 'mean', normalize: true } },
      { text: 'search_query: query-one', opts: { pooling: 'mean', normalize: true } },
    ]);
  });
  test('a setter that silently keeps cache substitution enabled binds no logging owner/factory', async () => {
    for (const mode of ['readback-failure', 'cross-origin-readback-failure']) {
      const r = await mockProbe(mode);
      expect(r.ok).toBe(false);
      expect(r.loggingBound).toBe(false);
      expect(r.factory).toEqual([]);
      expect(r.calls).toEqual([]);
    }
  });
  test('later offline-option drift fails closed before another invocation', async () => {
    for (const mode of ['drift', 'cross-origin-drift']) {
      const r = await mockProbe(mode);
      expect(r.ok).toBe(true);
      expect(r.afterNull).toBe(true);
      expect(r.calls.length).toBe(r.callsBeforeDrift);
    }
  });
  test('explicit in-process default keeps model ID, cache derivation and download options', async () => {
    const r = await mockProbe('legacy');
    expect(r.ok).toBe(true);
    expect(r.factory).toEqual([{ task: 'feature-extraction', model: 'nomic-ai/nomic-embed-text-v1.5',
      options: { dtype: 'q8', device: 'cpu' } }]);
    expect(r.env.allowRemoteModels).toBe(true);
    expect(r.env.useFSCache).toBe(true);
    expect(r.env.cacheDir).toBe(defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome));
  });
});

const realEntry = join(import.meta.dir, '../fixtures/embedding-model-root/real-child.ts');
const model = 'nomic-ai/nomic-embed-text-v1.5';
const actualGate = process.env.CP063_GPU === '1' && MODEL_CACHE_AVAILABLE;

function requireGpuHeadroom(label: string): void {
  // Preserve the existing CP-063 GPU-test rule: opt-in is not a substitute for an
  // immediately preceding measured >=4,736 MiB of free device memory.
  const result = Bun.spawnSync([
    join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'nvidia-smi.exe'),
    '--query-gpu=memory.free', '--format=csv,noheader,nounits',
  ], { stdout: 'pipe', stderr: 'pipe' });
  const values = result.stdout.toString().trim().split(/\r?\n/).map(s => Number(s.trim()));
  expect(result.exitCode, `${label}: GPU headroom must be measured`).toBe(0);
  expect(values.length > 0 && values.every(n => Number.isFinite(n) && n > 0)).toBe(true);
  const freeMiB = Math.min(...values);
  console.warn(`[A-G1] ${label}: free=${freeMiB}MiB minimum=4736MiB`);
  expect(freeMiB, `${label}: model-loading spawn requires the existing GPU headroom`).toBeGreaterThanOrEqual(4736);
}

async function realProbe(mode: string, device: 'cpu' | 'webgpu', modelsRoot: string,
  poisonRoot = modelsRoot, childEnvironment = buildCurrentIsolatedChildEnvironment()): Promise<any> {
  if (device === 'webgpu') requireGpuHeadroom(`${mode}/webgpu`);
  const child = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser', realEntry,
    mode, device, modelsRoot, poisonRoot], {
    env: childEnvironment, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill(), 120_000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim());
    // Synthetic inputs only. Preserve the actual paths/options/digests and raw
    // vectors in the captured test stderr before the supervised scratch cleanup.
    console.warn(`[A-G1 probe] ${JSON.stringify({ modelsRoot, ...result })}`);
    return result;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) { child.kill(); await child.exited; }
  }
}

describe('CP-stm-097 A-G1 actual CPU/WebGPU root and output preservation (opt-in CP063_GPU=1)', () => {
  test.skipIf(!actualGate)('real legacy/offline/worker: bitwise scalar/batch, same core and actual ONNX root', async () => {
    // One owned test lifetime; sequential native children, no production broker or cache.
    const modelsRoot = join(getCurrentIsolationLayout().temp, 'A-G1 actual models with spaces');
    stageModelCacheInto(modelsRoot);
    stageModelClosureInto(modelsRoot, { executionProvider: 'webgpu', dtype: 'fp16' });
    expect(existsSync(defaultModelsUnder(modelsRoot))).toBe(false);
    // The legacy oracle gets its OWN populated default root. The actual worker's
    // child XDG root has no model, so ignoring --models-root cannot pass on equal bytes.
    const legacyLayout = createIsolationLayout(join(getCurrentIsolationLayout().temp, 'A-G1 legacy child'));
    const legacyRoot = defaultModelsUnder(legacyLayout.xdgCacheHome);
    stageModelCacheInto(legacyRoot);
    stageModelClosureInto(legacyRoot, { executionProvider: 'webgpu', dtype: 'fp16' });
    expect(existsSync(join(defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome), model))).toBe(false);
    for (const device of ['cpu', 'webgpu'] as const) {
      const legacy = await realProbe('legacy', device, legacyRoot, legacyRoot,
        buildIsolatedProcessEnvironment(legacyLayout));
      const offline = await realProbe('offline', device, modelsRoot);
      expect(legacy.document).not.toBeNull();
      expect(offline.activeDevice).toBe(device);
      expect(offline.document).toBe(legacy.document);
      expect(offline.query).toBe(legacy.query);
      expect(offline.batch).toEqual(legacy.batch);
      expect(offline.digests).toEqual(legacy.digests);
      expect(offline.fetchAttempts).toBe(0);
      expect(legacy.fetchAttempts).toBe(0);
      expect(offline.flags).toEqual({ allowLocalModels: true, allowRemoteModels: false,
        useFSCache: false, useBrowserCache: false, useCustomCache: false,
        experimental_useCrossOriginStorage: false });
      expect(offline.sessions.length).toBeGreaterThan(0);
      const expectedWeight = join(modelsRoot, model, 'onnx', device === 'cpu' ? 'model_quantized.onnx' : 'model_fp16.onnx');
      expect(offline.sessions.every((s: any) => typeof s.modelPath === 'string'
        && resolve(s.modelPath) === resolve(expectedWeight))).toBe(true);
      expect(offline.calls.map((c: any) => c.input)).toContain('search_query: root-preservation question');
      for (const n of offline.norms) expect(Math.abs(n - 1)).toBeLessThan(0.0001);
      if (device === 'webgpu') requireGpuHeadroom('production-worker/webgpu');
      const worker = await startWorker({ modelsRoot, profileArgs: ['--profile', `${device}/${device === 'cpu' ? 'q8' : 'fp16'}`] });
      try {
        const core = worker.ready.executionProfile;
        expect(core.modelArtifactManifest).toBe(closureDigest(join(modelsRoot, model), modelClosureFor(core)));
        expect(core.tokenizerArtifactManifest).toBe(closureDigest(join(modelsRoot, model), ['tokenizer.json', 'tokenizer_config.json']));
        expect(core).toMatchObject({ executionProvider: device, model, dimensions: 768,
          queryPrefix: 'search_query: ', documentPrefix: 'search_document: ', pooling: 'mean', normalize: true });
        console.warn(`[A-G1 worker] ${JSON.stringify({ modelsRoot, executionProfile: core })}`);
        for (const [kind, texts, expected] of [
          ['document', ['root-preservation document'], [offline.document]],
          ['query', ['root-preservation question'], [offline.query]],
          ['document_batch', ['root-preservation document', 'second document'], offline.batch],
        ] as const) {
          const result = await worker.embed(kind, texts);
          expect(result.status).toBe('ok');
          if (result.status === 'ok') expect(result.vectors.map(v =>
            Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64'))).toEqual(expected);
        }
      } finally { await worker.close(); }
    }
    const cpuReference = await realProbe('legacy', 'cpu', legacyRoot, legacyRoot,
      buildIsolatedProcessEnvironment(legacyLayout));
    const fallback = await realProbe('fallback', 'webgpu', modelsRoot);
    expect(fallback.activeDevice).toBe('cpu');
    expect(fallback.document).toBe(cpuReference.document);
    expect(fallback.query).toBe(cpuReference.query);
    expect(fallback.batch).toEqual(cpuReference.batch);
    expect(fallback.fetchAttempts).toBe(0);
    expect(fallback.sessions.some((s: any) => typeof s.modelPath === 'string'
      && resolve(s.modelPath) === resolve(join(modelsRoot, model, 'onnx/model_quantized.onnx')))).toBe(true);
  }, 600_000);

  test.skipIf(!actualGate)('wrong/missing root cannot substitute cache/default/nested or call mutable main', async () => {
    const complete = defaultModelsUnder(getCurrentIsolationLayout().xdgCacheHome);
    stageModelCache();
    const absent = join(getCurrentIsolationLayout().temp, 'wrong root with spaces');
    const offline = await realProbe('poison', 'cpu', absent, complete);
    expect(offline.document).toBeNull();
    expect(offline.cacheAttempts).toBe(0);
    expect(offline.fetchAttempts).toBe(0);
    expect(offline.sessions).toEqual([]);
    // Confusable opposite: the unchanged in-process loader really attempts remote main
    // when its own canonical cache is empty. The injected fetch refuses before any network.
    // Poison mode's custom cache is independently disabled above, not an HTTP-status oracle.
    const control = await realProbe('network-control', 'cpu', absent);
    // The control disables its eligible local/cache routes before the unchanged legacy
    // provider runs, so a populated sibling canonical root cannot mask the fetch branch.
    expect(control.fetchAttempts).toBeGreaterThan(0);
  }, 180_000);

  test.skipIf(!actualGate)('GPU-only required files serve GPU but missing CPU/configured member fails offline', async () => {
    const gpuRoot = join(getCurrentIsolationLayout().temp, 'gpu only models');
    const members = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_fp16.onnx'];
    mkdirSync(join(gpuRoot, model, 'onnx'), { recursive: true });
    for (const member of members) copyFileSync(join(SOURCE_MODEL_CACHE!, model, member), join(gpuRoot, model, member));
    const gpu = await realProbe('offline', 'webgpu', gpuRoot);
    expect(gpu.activeDevice).toBe('webgpu');
    expect(gpu.document).not.toBeNull();
    expect(gpu.fetchAttempts).toBe(0);
    const cpu = await realProbe('offline', 'cpu', gpuRoot);
    expect(cpu.document).toBeNull();
    expect(cpu.fetchAttempts).toBe(0);
    expect(cpu.sessions).toEqual([]);
    // Same-size-independent source checks: our public input fixture stayed byte-identical.
    for (const member of members) expect(createHash('sha256').update(readFileSync(join(gpuRoot, model, member))).digest('hex'))
      .toBe(createHash('sha256').update(readFileSync(join(SOURCE_MODEL_CACHE!, model, member))).digest('hex'));
  }, 300_000);
});
