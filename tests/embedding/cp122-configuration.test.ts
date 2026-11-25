import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { resolveConfig } from '../../src/plugin/config.js';
import { shouldReadGpuFacts } from '../../src/embedding/mode.js';
import { GPU_DETECTION_SCHEMA, DEFAULT_ENGINE_GPU_SPACE, DEFAULT_NOMIC_GPU_SPACE } from '../../src/embedding/default-selection.js';
import { windowsMachineId } from '../../src/embedding/gpu-identity.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { reconcileVectorConsumers, wantedSelection } from '../../src/lifecycle/space-switch.js';
import { consumerSpaceReport } from '../../src/read/embedding-status.js';
import { getEligibleVector, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { addEntry, arrange, migratedDb, Q } from '../fixtures/cp108-families.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
test('T9 full Windows configuration: independent axes, explicit CPU suppression, integrated default and Linux explicit modes', () => {
  const root = createIsolatedTestDir('cp122-config-'), project = join(root, 'project'), conf = join(root, 'config', 'opencode', 'sams.json');
  const runtime = join(root, 'state', 'ACF', 'sams', 'broker');
  for (const dir of [project, dirname(conf), runtime]) mkdirSync(dir, { recursive: true });
  const env = { XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') };
  const record = (devices: any[]) => ({ schema: GPU_DETECTION_SCHEMA, machineId: windowsMachineId(), measuredAtMs: 1000,
    measuredBootId: '11111111-1111-1111-1111-111111111111', measuredBuild: 'b11811', devices });
  writeFileSync(join(runtime, 'gpu-detection.json'), JSON.stringify(record([{ backend: 'CUDA', index: 0, name: 'Public GPU', vendor: 'NVIDIA', deviceType: null, totalMiB: 16311 }])));
  for (const [input, mode, space, facts] of [
    [{ embedding_broker_execution_provider: 'webgpu' }, 'gpu', DEFAULT_ENGINE_GPU_SPACE, true],
    [{ embedding_broker_execution_provider: 'webgpu', embedding_gpu_space: DEFAULT_NOMIC_GPU_SPACE }, 'gpu', DEFAULT_NOMIC_GPU_SPACE, true],
    [{ embedding_broker_execution_provider: 'cpu' }, 'cpu_only', DEFAULT_NOMIC_GPU_SPACE, false],
    [{}, 'gpu', DEFAULT_ENGINE_GPU_SPACE, true],
    [{ embedding_broker_enabled: false, embedding_device: 'cpu' }, 'cpu_only', DEFAULT_NOMIC_GPU_SPACE, false],
  ] as const) {
    writeFileSync(conf, JSON.stringify(input)); const config = resolveConfig(project, env, 'win32');
    expect([config.embedding_mode, config.embedding_gpu_space, !!config.embedding_default_selection]).toEqual([mode, space, facts]);
    expect(shouldReadGpuFacts('win32', { mode: config.embedding_mode!, source: config.embedding_mode_source! })).toBe(facts);
  }
  unlinkSync(join(runtime, 'gpu-detection.json'));
  writeFileSync(join(runtime, 'gpu-detection-vulkan.json'), JSON.stringify(record([{ backend: 'Vulkan', index: 0, name: 'Public iGPU', vendor: 'AMD', deviceType: 'integrated', totalMiB: 32768 }])));
  writeFileSync(conf, '{}');
  const integrated = resolveConfig(project, env, 'win32');
  expect(integrated.embedding_mode).toBe('cpu_only'); expect(integrated.embedding_default_selection?.selection.basis.kind).toBe('integrated_only');
  expect(shouldReadGpuFacts('win32', { mode: integrated.embedding_mode!, source: integrated.embedding_mode_source! })).toBe(true);
  for (const mode of ['cpu', 'webgpu']) {
    writeFileSync(conf, JSON.stringify({ embedding_broker_execution_provider: mode })); const linux = resolveConfig(project, env, 'linux');
    expect(linux.embedding_default_selection).toBeUndefined();
    expect(shouldReadGpuFacts('linux', { mode: linux.embedding_mode!, source: linux.embedding_mode_source! })).toBe(false);
  }
});
test('delivery launch injection has no JSON setting: global/custom/project metadata and direct choices are discarded', () => {
  const root = createIsolatedTestDir('cp122-no-json-injection-'), project = join(root, 'project'), conf = join(root, 'config', 'opencode', 'sams.json');
  const custom = join(root, 'custom', 'sams.json'); mkdirSync(project); mkdirSync(dirname(conf), { recursive: true }); mkdirSync(dirname(custom));
  const injected = { provider: 'llamacpp-vulkan', modelManifest: 'b60ae5ce2dd6a0b77f82cadf21def1f310a3e10cde380ad0081b07a9d416949d', deviceIndex: 0, deviceName: 'Public injected iGPU' };
  const poison = { embedding_broker_execution_provider: 'webgpu', llamaSelection: injected, deliveryLaunchSelection: injected,
    embedding_default_selection: { selection: { mode: 'gpu', gpuSpace: 'Qwen3-Embedding-4B/q8_0/tq1', launchSelection: injected }, facts: {} } };
  for (const file of [conf, custom, join(project, 'sams.json')]) writeFileSync(file, JSON.stringify(poison));
  const env = { XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), OPENCODE_CONFIG_DIR: dirname(custom) };
  const win = resolveConfig(project, env, 'win32') as any;
  expect(win.llamaSelection).toBeUndefined(); expect(win.deliveryLaunchSelection).toBeUndefined();
  expect(win.embedding_default_selection.selection.launchSelection).toBeUndefined(); expect(win.embedding_gpu_space).toBe(DEFAULT_NOMIC_GPU_SPACE);
  const linux = resolveConfig(project, env, 'linux') as any; // explicit-mode path does not read/replace a facts snapshot
  expect(linux.embedding_default_selection).toBeUndefined(); expect(linux.llamaSelection).toBeUndefined();
});
test('R2-S3 T9 explicit GPU plus integrated-only or 4GB NVIDIA keeps nomic; old processor-space code fails', async () => {
  for (const mutation of ['control', 'old-cpu-space']) {
    const child = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp122-explicit-gpu-actor.ts', import.meta.url)), mutation], {
      cwd: createIsolatedTestDir('cp122-explicit-gpu-'), env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (mutation === 'control') { expect({ err, code }).toEqual({ err: '', code: 0 }); expect(JSON.parse(out)).toMatchObject({ explicitGpu: 'PASS', worlds: 2 }); }
    else { expect(code).toBe(1); expect(err).toContain('explicit GPU retains nomic'); expect(err).toContain('integrated_only, gpu_below_need'); }
  }
}, 10_000);
test('T9 the actual post-init code uses the same mode/source gate and retains shutdown guards (confusable always-false control)', () => {
  const path = fileURLToPath(new URL('../../src/plugin/index.ts', import.meta.url)), source = readFileSync(path, 'utf8');
  const count = (source: string) => {
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true); let gates = 0;
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node)) {
        const expression = node.expression;
        // N2's optional host guard suppresses functionless work; the field mode/source gate remains exact.
        const gate = ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          && expression.left.getText(tree).replace(/\s/g, '') === 'host?.modelWork!==false' ? expression.right : expression;
        if (ts.isCallExpression(gate) && ts.isIdentifier(gate.expression) && gate.expression.text === 'shouldReadGpuFacts') {
          expect(gate.arguments[0]?.getText(tree)).toBe('process.platform');
          expect(gate.arguments[1]?.getText(tree)).toContain('resolvedConfig.embedding_mode_source');
          expect(gate.arguments[1]?.getText(tree)).toContain('resolvedConfig.embedding_mode');
          expect(node.thenStatement.getText(tree).match(/backgroundAbort.signal.aborted/g)).toHaveLength(3);
          expect(node.thenStatement.getText(tree)).toContain("import('../embedding/gpu-detection.js')");
          expect(node.thenStatement.getText(tree)).toContain('await measureCudaGpu({ environment, signal: backgroundAbort.signal })'); gates++;
          expect(node.thenStatement.getText(tree)).toContain("if (process.platform === 'win32') await measureVulkanGpu({ environment, signal: backgroundAbort.signal })");
        }
      }
      ts.forEachChild(node, visit);
    }; visit(tree); return gates;
  };
  const fieldShape = source.replace('host?.modelWork !== false && ', '');
  expect(count(source)).toBe(1); expect(count(fieldShape)).toBe(1);
  expect(count(fieldShape.replace('if (shouldReadGpuFacts(', 'if (false && shouldReadGpuFacts('))).toBe(0);
  expect(count(fieldShape.replace('if (shouldReadGpuFacts(', 'if (host?.modelWork === false && shouldReadGpuFacts('))).toBe(0);
});
test.skipIf(process.platform !== 'win32')('T9 actual provider/context/client/elector transport retains selection and the explicit timing root', async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', fileURLToPath(new URL('../fixtures/cp122-config-actor.ts', import.meta.url))], {
    cwd: createIsolatedTestDir('cp122-config-transport-'), env: buildCurrentIsolatedChildEnvironment(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ err, code }).toEqual({ err: '', code: 0 }); expect(JSON.parse(out)).toMatchObject({ configurationTransport: 'PASS', mode: 'gpu', space: DEFAULT_NOMIC_GPU_SPACE });
}, 10_000);
test('T11 a new processor-mode home fills nomic CPU; GPU-active and pinned homes are not automatically retargeted', async () => {
  const db = migratedDb(), vector = new Float32Array(768); vector[0] = 1;
  const attribution = { binding: 'cpu/q8', modelArtifactManifest: 'public-fake-cpu-model', tokenizerArtifactManifest: 'public-fake-tokenizer' };
  const cpu: any = { modelId: 'nomic-ai/nomic-embed-text-v1.5', dimensions: 768, embeddingMode: 'cpu_only',
    embedDocument: async () => vector, embedQuery: async () => vector,
    embedDocumentBatchAttributed: async (texts: string[]) => ({ vectors: texts.map(() => vector), bindings: texts.map(() => 'cpu/q8'), attributions: texts.map(() => attribution) }) };
  try {
    const id = addEntry(db, 'Public CPU-only fill fixture.');
    expect(await backfillStateEntryEmbeddings(db, cpu)).toBe(1);
    expect(getEligibleVector(db, 'vec_state_entries', id, spaceFromAttribution(attribution)!, 'cpu_only')).toEqual(vector);
    const env = { mode: 'cpu_only' as const, selection: { gpuSpace: Q.label, retiredSpaces: [] }, canServe: () => false,
      vecLoaded: true, backstopFederation: { kind: 'none' as const } };
    reconcileVectorConsumers(db, env);
    expect((db.query("SELECT target_space FROM vector_consumers WHERE consumer='state'").get() as any).target_space).toBeNull();
    arrange(db, 'state', 'active');
    for (const pinned of [null, Q.spaceId]) {
      db.query("UPDATE vector_consumers SET pinned_space=?,pin_reason=CASE WHEN ? IS NULL THEN NULL ELSE 'public fixture' END,pinned_at=CASE WHEN ? IS NULL THEN NULL ELSE datetime('now') END WHERE consumer='state'").run(pinned, pinned, pinned);
      const before = db.query("SELECT active_space,active_table,pinned_space FROM vector_consumers WHERE consumer='state'").get();
      reconcileVectorConsumers(db, env);
      expect(db.query("SELECT active_space,active_table,pinned_space FROM vector_consumers WHERE consumer='state'").get()).toEqual(before);
      const lines = consumerSpaceReport(db, { local: true, provider: cpu, mode: 'cpu_only', brokerEnabled: true, selection: env.selection })!.consumers.entries.join('\n');
      expect(lines).toContain('CPU-only'); expect(lines).toContain('words'); expect(lines).toContain('Nothing is re-made automatically');
    }
    // T9's pin is a distinct axis, including when a GPU-mode computer's default names another space.
    const pinned = db.query("SELECT * FROM vector_consumers WHERE consumer='state'").get() as any;
    const gpuDefault = { mode: 'gpu' as const, selection: { gpuSpace: DEFAULT_NOMIC_GPU_SPACE, retiredSpaces: [] } };
    expect(wantedSelection(pinned, gpuDefault)).toBe(Q.spaceId);
    expect(wantedSelection({ ...pinned, pinned_space: null }, gpuDefault)).toBe(DEFAULT_NOMIC_GPU_SPACE);
  } finally { db.close(); }
});
