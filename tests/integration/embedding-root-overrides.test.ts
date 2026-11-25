/** CP-stm-107 S04a shared member; deliberately runs unchanged on the 47085def v1 base. */
import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { resolveRuntimeDirectoryWithBranch, embeddingRootOverride, EmbeddingRootInvalidError } from '../../src/embedding/broker/runtime-root.js';
import { buildCurrentIsolatedChildEnvironment, buildIsolatedProcessEnvironment, getCurrentIsolationLayout, isProtectedEnvironmentKey } from '../isolation/harness.js';
import { acfFolderFor, defaultModelsUnder } from '../fixtures/acf-default-folders.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const keys = ['SAMS_BROKER_RUNTIME_DIR', 'SAMS_MODELS_ROOT'] as const;
function child(extra: NodeJS.ProcessEnv = {}) {
  const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', resolve(import.meta.dir, '../fixtures/embedding-root-overrides.ts')],
    { env: { ...buildCurrentIsolatedChildEnvironment(), ...extra }, stdout: 'pipe', stderr: 'pipe' });
  return { exit: run.exitCode, value: JSON.parse(run.stdout.toString()) };
}
test('shared S04 roots: absent/empty preserve every v1 runtime branch and model-root bytes', () => {
  const root = createIsolatedTestDir('shared-root-default'), home = join(root, 'home');
  for (const [platform, env, branch, base] of [
    ['win32', { XDG_STATE_HOME: join(root, 'xdg') }, 'xdg_state_home', join(root, 'xdg')],
    ['win32', { LOCALAPPDATA: join(root, 'local') }, 'localappdata', join(root, 'local')],
    ['win32', {}, 'home_appdata_local', join(home, 'AppData', 'Local')],
    ['linux', {}, 'home_local_state', join(home, '.local', 'state')],
  ] as const) for (const absent of [undefined, '']) {
    const read = () => resolveRuntimeDirectoryWithBranch({ ...env, SAMS_BROKER_RUNTIME_DIR: absent }, platform, home);
    expect(read).not.toThrow(); expect(read()).toEqual({ path: join(base, acfFolderFor(platform), 'sams', 'broker'), branch });
  }
  const absent = child(), empty = child({ SAMS_BROKER_RUNTIME_DIR: '', SAMS_MODELS_ROOT: '' });
  expect(absent.exit).toBe(0); expect(empty).toEqual(absent);
  expect(absent.value.models).toBe(defaultModelsUnder(process.env.XDG_CACHE_HOME!));
});
test('shared S04 roots: explicit scratch addresses normalize, take precedence and record supplied', () => {
  const root = createIsolatedTestDir('shared-root-explicit'), runtime = join(root, 'r') + '/../runtime', models = join(root, 'm') + '/../models';
  const actual = child({ SAMS_BROKER_RUNTIME_DIR: runtime, SAMS_MODELS_ROOT: models });
  expect(actual).toEqual({ exit: 0, value: { runtime: { path: resolve(runtime), branch: 'supplied' }, models: resolve(models) } });
  expect(embeddingRootOverride('SAMS_MODELS_ROOT', {})).toBeUndefined();
});
test('shared S04 roots: invalid explicit values throw typed refusals, without ambient fallback', () => {
  const root = createIsolatedTestDir('shared-root-invalid');
  for (const key of keys) {
    for (const value of ['relative', ' ', join(root, 'bad\0path'), ...(process.platform === 'win32' ? ['C:relative'] : [])]) {
      let caught: unknown; try { embeddingRootOverride(key, { [key]: value }); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(EmbeddingRootInvalidError); expect(caught).toMatchObject({ code: 'SAMS_EMBEDDING_ROOT_INVALID', key });
    }
    expect(child({ [key]: 'relative' })).toEqual({ exit: 2, value: { code: 'SAMS_EMBEDDING_ROOT_INVALID', key } });
  }
});
test('shared S04 roots: inheritance filters all three keys and metadata cannot reinsert them', () => {
  const layout = getCurrentIsolationLayout(), env = buildIsolatedProcessEnvironment(layout, { ...process.env,
    SAMS_BROKER_RUNTIME_DIR: join(layout.root, 'pretend-live-R'), SAMS_MODELS_ROOT: join(layout.root, 'pretend-live-M'), SAMS_BROKER_JOIN_ONLY: '1' });
  for (const key of [...keys, 'SAMS_BROKER_JOIN_ONLY']) {
    expect(env[key]).toBeUndefined(); expect(isProtectedEnvironmentKey(key.toLowerCase(), 'win32')).toBe(true);
    expect(() => buildCurrentIsolatedChildEnvironment({ [key]: join(layout.root, 'metadata') })).toThrow('Protected test environment override rejected');
  }
});
test('shared S04 roots: v1 config/factories remain total and invalid roots reach no fallback I/O', () => {
  for (const key of keys) {
    const root = createIsolatedTestDir('shared-root-consumers');
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', resolve(import.meta.dir, '../fixtures/embedding-root-consumers.ts'), root],
      { env: { ...buildCurrentIsolatedChildEnvironment(), [key]: 'relative' }, stdout: 'pipe', stderr: 'pipe' });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const line = run.stdout.toString().split(/\r?\n/).find(value => value.startsWith('ROOT_CONSUMERS '));
    expect(line).toBeDefined();
    expect(JSON.parse(line!.slice('ROOT_CONSUMERS '.length))).toEqual({ production: { ok: false, reason: 'embedding_root_invalid' },
      space: { ok: false, reason: 'embedding_root_invalid' }, facts: null, gpu: null, budget: null, nomicBudget: null,
      cause: 'embedding_root_invalid', io: 0, probes: 0, configResolved: true, hasFacts: false });
  }
});
test('shared S04 join-only: invalid mode reaches typed factory refusals before fallback I/O', () => {
  const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', resolve(import.meta.dir, '../fixtures/embedding-join-only-consumers.ts')],
    { env: { ...buildCurrentIsolatedChildEnvironment(), SAMS_BROKER_JOIN_ONLY: 'false' }, stdout: 'pipe', stderr: 'pipe' });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const line = run.stdout.toString().split(/\r?\n/).find(value => value.startsWith('JOIN_ONLY_CONSUMERS '));
  expect(line).toBeDefined();
  expect(JSON.parse(line!.slice('JOIN_ONLY_CONSUMERS '.length))).toEqual({ production: { ok: false, reason: 'broker_join_only_invalid' },
    space: { ok: false, reason: 'broker_join_only_invalid' }, cause: 'broker_join_only_invalid', io: 0 });
});
