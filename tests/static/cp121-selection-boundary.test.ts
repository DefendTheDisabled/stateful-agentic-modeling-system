import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { computeClosure, sourcePath, readFromDisk } from '../fixtures/import-closure.js';
import { LLAMA_CPP_BUILD, LLAMA_CPP_ARCHIVES, LLAMA_CPP_FILES, QWEN3_8B_GGUF } from '../../src/core/model-artifacts.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { resolveRuntimeDirectoryWithBranch as fromDiscovery } from '../../src/embedding/broker/discovery.js';
import { resolveRuntimeDirectoryWithBranch as fromLeaf } from '../../src/embedding/broker/runtime-root.js';
import { defaultEmbeddingSelection } from '../../src/embedding/default-selection.js';
import { shouldReadGpuFacts } from '../../src/embedding/mode.js';
import * as purePins from '../../src/core/model-artifact-data.js';
import * as artifactApi from '../../src/core/model-artifacts.js';
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('CP121 configuration graph: pure selector has no probe/native/verification edge; seeded sibling import is caught', () => {
  const roots = [sourcePath('src', 'embedding', 'default-selection.ts')];
  const closure = computeClosure(roots, readFromDisk, { followDynamic: false });
  expect(closure.unresolvable).toEqual([]);
  expect(closure.files).toContain('src/embedding/broker/llama-capacity.ts');
  expect(closure.files).toContain('src/embedding/broker/runtime-root.ts');
  expect(closure.files).toContain('src/core/model-artifact-data.ts');
  for (const forbidden of ['gpu-detection-linux.ts', 'llama-native.ts', 'model-artifacts.ts', 'owned-probe.ts']) {
    expect(closure.files.some(path => path.endsWith(forbidden))).toBe(false);
  }
  const seeded = computeClosure(roots, path => {
    const text = readFromDisk(path);
    return path.replaceAll('\\', '/').endsWith('/default-selection.ts') ? `import './gpu-detection-linux.js';\n${text}` : text;
  }, { followDynamic: false });
  expect(seeded.files).toContain('src/embedding/gpu-detection-linux.ts');
});
test('CP121/122 measurement is lazy at the exact Linux/Windows post-init guards; abort and eager-import discrimination hold', () => {
  const config = readFileSync(sourcePath('src', 'plugin', 'config.ts'), 'utf8');
  expect(config).not.toContain('gpu-detection');
  const entry = readFileSync(sourcePath('src', 'plugin', 'index.ts'), 'utf8');
  const tree = ts.createSourceFile('index.ts', entry, ts.ScriptTarget.Latest, true);
  const gates: { node: ts.IfStatement; call: ts.CallExpression }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node)) {
      const expression = node.expression;
      const gate = ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        && expression.left.getText(tree).replace(/\s/g, '') === 'host?.modelWork!==false' ? expression.right : expression;
      if (ts.isCallExpression(gate) && gate.expression.getText(tree) === 'shouldReadGpuFacts') gates.push({ node, call: gate });
    }
    ts.forEachChild(node, visit);
  }; visit(tree);
  expect(gates).toHaveLength(1);
  expect(gates[0]!.call.getText(tree)).toBe("shouldReadGpuFacts(process.platform, { mode: resolvedConfig.embedding_mode ?? 'gpu', source: resolvedConfig.embedding_mode_source ?? 'default' })");
  const body = gates[0]!.node.thenStatement.getText(tree);
  expect(body.includes('void Promise.resolve().then(async () =>')
    || body.includes("void (host ? runOwned('gpu-detection', measure) : Promise.resolve().then(measure))")).toBe(true);
  expect(body.match(/import\('\.\.\/embedding\/gpu-detection\.js'\)/g)).toHaveLength(1);
  expect(body.match(/backgroundAbort.signal.aborted/g)).toHaveLength(3);
  expect(body).toContain('await measureCudaGpu({ environment, signal: backgroundAbort.signal })');
  expect(body).toContain("if (process.platform === 'win32') await measureVulkanGpu({ environment, signal: backgroundAbort.signal })");
  expect(entry).toContain('s.backgroundAbort?.abort()');
  for (const source of ['default', 'global', 'custom', 'detected'] as const) for (const mode of ['gpu', 'cpu_only'] as const) {
    expect(shouldReadGpuFacts('linux', { source, mode })).toBe(source === 'detected');
    expect(shouldReadGpuFacts('win32', { source, mode })).toBe(!(mode === 'cpu_only' && (source === 'global' || source === 'custom')));
    expect(shouldReadGpuFacts('darwin', { source, mode })).toBe(false);
  }
  const synchronous = computeClosure([sourcePath('src', 'plugin', 'config.ts')], readFromDisk, { followDynamic: false });
  expect(synchronous.files).not.toContain('src/embedding/gpu-detection-linux.ts');
  expect(synchronous.files).not.toContain('src/embedding/gpu-detection.ts');
  const roots = [sourcePath('src', 'plugin', 'index.ts')];
  expect(computeClosure(roots, readFromDisk, { followDynamic: false }).files).not.toContain('src/embedding/gpu-detection.ts');
  const eager = computeClosure(roots, path => path === roots[0] ? `import '../embedding/gpu-detection.js';\n${readFromDisk(path)}` : readFromDisk(path), { followDynamic: false });
  expect(eager.files).toContain('src/embedding/gpu-detection.ts');
});
test('pure supply exports are the same objects/functions re-exported by the existing artifact API', () => {
  for (const [key, value] of Object.entries(purePins)) expect((artifactApi as Record<string, unknown>)[key], key).toBe(value);
  const closure = computeClosure([sourcePath('src', 'core', 'model-artifact-data.ts')], readFromDisk, { followDynamic: true });
  expect(closure.unresolvable).toEqual([]); expect(closure.files).toEqual(['src/core/model-artifact-data.ts']);
});
test('CP121 Windows preservation: pins/profile byte identities, label/default tuple, pure root formula identical', () => {
  // N+1 34fe8b3d constants and profile bytes. Source diff confirms these definitions are untouched by B.
  const pins = [LLAMA_CPP_BUILD, LLAMA_CPP_ARCHIVES, LLAMA_CPP_FILES, QWEN3_8B_GGUF];
  expect(hash(pins)).toBe('a285b9977d7ae42354bdf0debc9a56e8c5e771e5d671655a1ed4755753c864c6');
  const windowsProfile = (buildLlamaComparedCore as (u?: 1, platform?: string) => unknown)(1, 'win32');
  expect(hash(windowsProfile)).toBe('2c0d6807f23a3aad2cec4f898102684e77db14a536c0355ea813ae90a94174c4');
  expect(hash({ ...(windowsProfile as object), os: 'linux' })).not.toBe(hash(windowsProfile)); // confusable profile mutant
  const windows = defaultEmbeddingSelection('win32');
  expect([windows.mode, windows.gpuSpace]).toEqual(['gpu', 'nomic-embed-text-v1.5/fp16/tp1']);
  expect(windows.basis).toEqual({ kind: 'no_measurement', needMiB: 11676 });
  expect(fromDiscovery).toBe(fromLeaf);
  for (const [env, platform, expected, branch] of [
    [{ XDG_STATE_HOME: 'xdg' }, 'win32', join('xdg', 'sams', 'broker'), 'xdg_state_home'],
    [{ XDG_STATE_HOME: '', LOCALAPPDATA: 'local' }, 'win32', join('local', 'sams', 'broker'), 'localappdata'],
    [{}, 'win32', join('home', 'AppData', 'Local', 'sams', 'broker'), 'home_appdata_local'],
    [{}, 'linux', join('home', '.local', 'state', 'sams', 'broker'), 'home_local_state'],
  ] as const) expect(fromLeaf(env, platform, 'home')).toEqual({ path: expected, branch });
});
