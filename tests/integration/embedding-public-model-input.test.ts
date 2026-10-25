/** CP-stm-093: calibration of cache isolation BEFORE any model/profile/Full run. */
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { locatePublicTestModelCache, PUBLIC_MODELS_MARKER, PUBLIC_MODELS_ROOT_ENV } from '../fixtures/public-model-cache.js';

function decoyModel(root: string, marked: boolean): void {
  const q8 = join(root, 'nomic-ai', 'nomic-embed-text-v1.5', 'onnx', 'model_quantized.onnx');
  mkdirSync(dirname(q8), { recursive: true });
  writeFileSync(q8, 'not a real model; discovery control only');
  if (marked) writeFileSync(join(root, PUBLIC_MODELS_MARKER), JSON.stringify({
    schema: 'sams.test-model-input/1', kind: 'owned-public-copy', owner_session: 'negative-control',
  }));
}
function formerAncestorLookup(start: string): string | null {
  let dir = start;
  for (let hop = 0; hop < 10; hop++) {
    const root = join(dir, 'test-home', 'cache', 'sams', 'models');
    if (existsSync(join(root, 'nomic-ai', 'nomic-embed-text-v1.5', 'onnx', 'model_quantized.onnx'))) return root;
    const parent = dirname(dir); if (parent === dir) break; dir = parent;
  }
  return null;
}
test('former ancestor path reaches the decoy production root; current fixture does not, even with private XDG', () => {
  const root = createIsolatedTestDir('cache-leak-control-');
  const decoy = join(root, 'test-home', 'cache', 'sams', 'models');
  const checkout = join(root, '_agent-worktrees', 'task', 'worktree');
  mkdirSync(checkout, { recursive: true }); decoyModel(decoy, false);
  expect(formerAncestorLookup(checkout)).toBe(decoy); // proves this control actually exposed the old defect
  expect(locatePublicTestModelCache({ XDG_CACHE_HOME: join(root, 'private-xdg'), HOME: root })).toBeNull();
  // Even an explicit unmarked path is not a public test input; no fallback is possible.
  expect(() => locatePublicTestModelCache({ [PUBLIC_MODELS_ROOT_ENV]: decoy })).toThrow('public model input rejected');
  const owned = join(root, 'owned-public-input'); decoyModel(owned, true);
  expect(locatePublicTestModelCache({ [PUBLIC_MODELS_ROOT_ENV]: owned })).toBe(owned);
  expect(() => locatePublicTestModelCache({ [PUBLIC_MODELS_ROOT_ENV]: 'relative/input' })).toThrow('public model input rejected');
});
test('marked root and onnx junctions are rejected, while the genuine copy still resolves', () => {
  const root=createIsolatedTestDir('model-junction-control-'), plain=join(root,'plain'), decoy=join(root,'decoy');
  decoyModel(plain,true); decoyModel(decoy,false);
  const rootLink=join(root,'root-link'); symlinkSync(plain,rootLink,process.platform==='win32'?'junction':'dir');
  expect(() => locatePublicTestModelCache({[PUBLIC_MODELS_ROOT_ENV]:rootLink})).toThrow('public model input rejected');
  expect(locatePublicTestModelCache({[PUBLIC_MODELS_ROOT_ENV]:plain})).toBe(plain);
  const onnx=join(plain,'nomic-ai','nomic-embed-text-v1.5','onnx');
  renameSync(onnx,`${onnx}-original`);
  symlinkSync(join(decoy,'nomic-ai','nomic-embed-text-v1.5','onnx'),onnx,process.platform==='win32'?'junction':'dir');
  expect(() => locatePublicTestModelCache({[PUBLIC_MODELS_ROOT_ENV]:plain})).toThrow('public model input rejected');
});
test('all former ancestor readers use the same explicit input resolver', () => {
  const packageRoot = join(import.meta.dir, '..', '..');
  for (const relative of ['tests/fixtures/embedding-broker/worker-fixture.ts',
    'tests/integration/embedding-broker-execution-profile.test.ts', 'tests/integration/embedding-native-child.test.ts',
    'tests/integration/embedding-cpu-heartbeat.test.ts', 'tests/integration/embedding-broker-transport.test.ts']) {
    const source = readFileSync(join(packageRoot, relative), 'utf8');
    expect(source).toContain('locatePublicTestModelCache');
    expect(source).not.toContain('hop < 10');
    expect(source).not.toContain("join(dir, 'test-home', 'cache', 'sams', 'models')");
  }
});
