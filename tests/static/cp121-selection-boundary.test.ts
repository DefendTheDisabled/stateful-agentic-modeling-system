import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeClosure, sourcePath, readFromDisk } from '../fixtures/import-closure.js';
import { LLAMA_CPP_BUILD, LLAMA_CPP_ARCHIVES, LLAMA_CPP_FILES, QWEN3_8B_GGUF } from '../../src/core/model-artifacts.js';
import { buildLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { resolveRuntimeDirectoryWithBranch as fromDiscovery } from '../../src/embedding/broker/discovery.js';
import { resolveRuntimeDirectoryWithBranch as fromLeaf } from '../../src/embedding/broker/runtime-root.js';
import { defaultEmbeddingSelection } from '../../src/embedding/default-selection.js';
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('CP121 configuration graph: pure selector has no probe/native/verification edge; seeded sibling import is caught', () => {
  const roots = [sourcePath('src', 'embedding', 'default-selection.ts')];
  const closure = computeClosure(roots, readFromDisk, { followDynamic: false });
  expect(closure.unresolvable).toEqual([]);
  expect(closure.files).toContain('src/embedding/broker/llama-capacity.ts');
  expect(closure.files).toContain('src/embedding/broker/runtime-root.ts');
  for (const forbidden of ['gpu-detection-linux.ts', 'llama-native.ts', 'model-artifacts.ts', 'owned-probe.ts']) {
    expect(closure.files.some(path => path.endsWith(forbidden))).toBe(false);
  }
  const seeded = computeClosure(roots, path => {
    const text = readFromDisk(path);
    return path.replaceAll('\\', '/').endsWith('/default-selection.ts') ? `import './gpu-detection-linux.js';\n${text}` : text;
  }, { followDynamic: false });
  expect(seeded.files).toContain('src/embedding/gpu-detection-linux.ts');
});
test('CP121 lazy measurement has one Linux-only post-init site and uses shutdown abort; eager-import mutant differs', () => {
  const config = readFileSync(sourcePath('src', 'plugin', 'config.ts'), 'utf8');
  expect(config).not.toContain('gpu-detection-linux');
  const entry = readFileSync(sourcePath('src', 'plugin', 'index.ts'), 'utf8');
  expect(entry.match(/import\('\.\.\/embedding\/gpu-detection-linux\.js'\)/g)).toHaveLength(1);
  expect(entry).toContain("process.platform === 'linux' && resolvedConfig.embedding_mode_source === 'detected'");
  expect(entry).toContain('signal: backgroundAbort.signal'); expect(entry).toContain('s.backgroundAbort?.abort()');
  const synchronous = computeClosure([sourcePath('src', 'plugin', 'config.ts')], readFromDisk, { followDynamic: false });
  expect(synchronous.files).not.toContain('src/embedding/gpu-detection-linux.ts');
});
test('CP121 Windows preservation: pins/profile byte identities, label/default tuple, pure root formula identical', () => {
  // N+1 34fe8b3d constants and profile bytes. Source diff confirms these definitions are untouched by B.
  const pins = [LLAMA_CPP_BUILD, LLAMA_CPP_ARCHIVES, LLAMA_CPP_FILES, QWEN3_8B_GGUF];
  expect(hash(pins)).toBe('a285b9977d7ae42354bdf0debc9a56e8c5e771e5d671655a1ed4755753c864c6');
  const windowsProfile = (buildLlamaComparedCore as (u?: 1, platform?: string) => unknown)(1, 'win32');
  expect(hash(windowsProfile)).toBe('2c0d6807f23a3aad2cec4f898102684e77db14a536c0355ea813ae90a94174c4');
  expect(hash({ ...(windowsProfile as object), os: 'linux' })).not.toBe(hash(windowsProfile)); // confusable profile mutant
  expect(defaultEmbeddingSelection('win32')).toEqual({ mode: 'gpu', gpuSpace: 'nomic-embed-text-v1.5/fp16/tp1', basis: { kind: 'platform' } });
  expect(fromDiscovery).toBe(fromLeaf);
  for (const [env, platform, expected, branch] of [
    [{ XDG_STATE_HOME: 'xdg' }, 'win32', join('xdg', 'sams', 'broker'), 'xdg_state_home'],
    [{ XDG_STATE_HOME: '', LOCALAPPDATA: 'local' }, 'win32', join('local', 'sams', 'broker'), 'localappdata'],
    [{}, 'win32', join('home', 'AppData', 'Local', 'sams', 'broker'), 'home_appdata_local'],
    [{}, 'linux', join('home', '.local', 'state', 'sams', 'broker'), 'home_local_state'],
  ] as const) expect(fromLeaf(env, platform, 'home')).toEqual({ path: expected, branch });
});
