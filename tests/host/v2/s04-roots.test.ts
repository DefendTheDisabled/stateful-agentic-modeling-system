import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { resolveRuntimeDirectoryWithBranch, embeddingRootOverride, EmbeddingRootInvalidError } from '../../../src/embedding/broker/runtime-root.js';
import { buildCurrentIsolatedChildEnvironment, buildIsolatedProcessEnvironment, createIsolationLayout, getCurrentIsolationLayout, isProtectedEnvironmentKey } from '../../isolation/harness.js';
import { createIsolatedTestDir } from '../../fixtures/isolation-paths.js';

const keys = ['SAMS_BROKER_RUNTIME_DIR', 'SAMS_MODELS_ROOT'] as const;
const fixturePath = resolve(import.meta.dir, '../../fixtures/cp107-s04-root-child.ts');
function child(mode: string, roots: NodeJS.ProcessEnv = {}) {
  // Other files in the Full worker may have provisioned its shared cache. The
  // missing-model predicates require a genuinely fresh private R/M, not that cache.
  // Keep the formula/default-root cases on their original outer layout.
  const privateLayout = mode === 'missing'
    ? createIsolationLayout(createIsolatedTestDir('s04-missing-home')) : undefined;
  const env: NodeJS.ProcessEnv = { ...(privateLayout ? buildIsolatedProcessEnvironment(privateLayout) : buildCurrentIsolatedChildEnvironment()),
    ...roots, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' };
  if (privateLayout) {
    for (const key of keys) expect(env[key]).toBeUndefined();
    expect(existsSync(join(privateLayout.xdgCacheHome, 'sams', 'models'))).toBe(false);
    expect(existsSync(join(privateLayout.xdgStateHome, 'sams', 'broker'))).toBe(false);
  }
  const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', fixturePath, mode],
    { env, stdout: 'pipe', stderr: 'pipe', timeout: 30000 });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  if (privateLayout) {
    // No model is installed and no broker pair was launched by these predicates.
    // The existing isolation supervisor remains the owner of outer-root deletion.
    expect(existsSync(join(privateLayout.xdgCacheHome, 'sams', 'models'))).toBe(false);
    expect(existsSync(join(privateLayout.xdgStateHome, 'sams', 'broker'))).toBe(false);
  }
  const line = run.stdout.toString().split(/\r?\n/).find(line => line.startsWith('S04_RESULT '));
  expect(line, run.stdout.toString()).toBeDefined();
  return JSON.parse(line!.slice('S04_RESULT '.length));
}

test('S04 standalone result: fully writes a large tagged payload before host exit', () => {
  const result = child('serialize');
  expect(result.payload).toBe('S04_HEAD|' + 'x'.repeat(1 << 20) + '|S04_TAIL');
});

test('S04 standalone result: an exception stays nonzero and cannot emit a success tag', () => {
  const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', fixturePath, 'unknown-mode'],
    { env: buildCurrentIsolatedChildEnvironment(), stdout: 'pipe', stderr: 'pipe', timeout: 30000 });
  expect(run.exitCode).not.toBeNull(); expect(run.exitCode).not.toBe(0);
  expect(run.stderr.toString()).toContain('Unknown S04 fixture mode');
  expect(run.stdout.toString()).not.toContain('S04_RESULT ');
});

test('S04 roots: absent/empty preserve every legacy runtime branch; scratch overrides normalize and use supplied', () => {
  const root = createIsolatedTestDir('s04-formulas'), home = join(root, 'home');
  for (const [platform, env, branch, base] of [
    ['win32', { XDG_STATE_HOME: join(root, 'xdg') }, 'xdg_state_home', join(root, 'xdg')],
    ['win32', { LOCALAPPDATA: join(root, 'local') }, 'localappdata', join(root, 'local')],
    ['win32', {}, 'home_appdata_local', join(home, 'AppData', 'Local')],
    ['linux', {}, 'home_local_state', join(home, '.local', 'state')],
  ] as const) {
    for (const absent of [undefined, '']) {
      const read = () => resolveRuntimeDirectoryWithBranch({ ...env, SAMS_BROKER_RUNTIME_DIR: absent }, platform, home);
      expect(read).not.toThrow(); expect(read()).toEqual({ path: join(base, 'sams', 'broker'), branch });
    }
  }
  const runtime = join(root, 'r') + '/../scratch R', models = join(root, 'm') + '/../scratch M';
  expect(resolveRuntimeDirectoryWithBranch({ SAMS_BROKER_RUNTIME_DIR: runtime, XDG_STATE_HOME: 'ignored' })).toEqual({ path: resolve(runtime), branch: 'supplied' });
  const actual = child('formula', { SAMS_BROKER_RUNTIME_DIR: runtime, SAMS_MODELS_ROOT: models });
  expect(actual).toEqual({ runtime: { path: resolve(runtime), branch: 'supplied' }, models: resolve(models) });
  const absent = child('formula'), empty = child('formula', { SAMS_BROKER_RUNTIME_DIR: '', SAMS_MODELS_ROOT: '' });
  expect(empty).toEqual(absent);
  expect(absent.models).toBe(join(process.env.XDG_CACHE_HOME!, 'sams', 'models'));
});

test('S04 roots: invalid addresses are typed at the common boundary; explicit environment wins', () => {
  const root = createIsolatedTestDir('s04-invalid-values');
  for (const key of keys) for (const value of ['relative', ' ', join(root, 'bad\0path'), ...(process.platform === 'win32' ? ['C:relative'] : [])]) {
    let caught: unknown;
    try { embeddingRootOverride(key, { [key]: value }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(EmbeddingRootInvalidError);
    expect(caught).toMatchObject({ code: 'SAMS_EMBEDDING_ROOT_INVALID', key });
  }
  expect(embeddingRootOverride('SAMS_MODELS_ROOT', {})).toBeUndefined();
});

test('S04 isolation: inherited roots drop; metadata overrides including Windows casing are protected', () => {
  const layout = getCurrentIsolationLayout();
  const inherited = buildIsolatedProcessEnvironment(layout, { ...process.env,
    SAMS_BROKER_RUNTIME_DIR: join(layout.root, 'pretend-live-R'), SAMS_MODELS_ROOT: join(layout.root, 'pretend-live-M') });
  for (const key of keys) {
    expect(inherited[key]).toBeUndefined();
    expect(isProtectedEnvironmentKey(key.toLowerCase(), 'win32')).toBe(true);
    expect(() => buildCurrentIsolatedChildEnvironment({ [key]: join(layout.root, 'metadata') })).toThrow('Protected test environment override rejected');
  }
  // The standalone walk already builds a whitelist, rather than spreading ambient process.env.
  const walk = readFileSync(resolve(import.meta.dir, '../../../scripts/v2/walks/run.ts'), 'utf8');
  expect(walk).toContain('const env: Record<string, string> = {}');
  expect(walk).not.toMatch(/\.\.\.process\.env/);
});

test('S04 invalid roots: both compositions refuse before model/broker I/O; facts and GPU work remain absent', () => {
  for (const key of keys) {
    const result = child('invalid', { [key]: 'relative-address' });
    expect(result).toMatchObject({ production: { ok: false, reason: 'embedding_root_invalid' },
      space: { ok: false, reason: 'embedding_root_invalid' }, facts: null, detection: null, budget: null, nomicBudget: null,
      cause: 'embedding_root_invalid', modelWork: false, io: 0, probes: 0 });
    expect(result.action).toContain(key);
  }
});

test('S04 invalid join-only: v2 names the policy before artifact I/O and disables model work', () => {
  for (const value of ['0', 'false', 'true', ' ', '01']) {
    const result = child('invalid-policy', { SAMS_BROKER_JOIN_ONLY: value });
    expect(result).toMatchObject({ cause: 'broker_join_only_invalid', modelWork: false,
      modelId: 'unavailable', dimensions: 0, document: null, io: 0 });
    expect(result.action).toContain('SAMS_BROKER_JOIN_ONLY');
  }
});

test('S04 invalid join-only: keyword files work, vectors stay pending and one local warning names the key', () => {
  const result = child('setup', { SAMS_BROKER_JOIN_ONLY: 'false' });
  expect(result).toMatchObject({ modelWork: false, indexed: 'indexed', drained: 0, hits: 1,
    pending: [{ embedding_status: 'pending' }], embeddingService: { available: false, detail: 'broker_join_only_invalid' } });
  expect(result.warnings).toHaveLength(1); expect(result.warnings[0]).toContain('SAMS_BROKER_JOIN_ONLY');
  expect(result.current.outages[0].setupAction).toContain('SAMS_BROKER_JOIN_ONLY');
  for (const value of ['', '1']) {
    const valid = child('missing', { SAMS_BROKER_JOIN_ONLY: value });
    expect(valid).toMatchObject({ modelWork: false, hits: 1, embeddingService: { available: false, detail: 'model_artifacts_missing' } });
    expect(valid.warnings).toEqual([]);
  }
}, 120000);

test('S04 v2 refusal lanes keep keyword files usable, vectors pending, model work off and one named warning', () => {
  for (const key of keys) {
    const result = child('setup', { [key]: 'relative-address' });
    expect(result).toMatchObject({ modelWork: false, indexed: 'indexed', drained: 0, hits: 1,
      pending: [{ embedding_status: 'pending' }], embeddingService: { available: false, detail: 'embedding_root_invalid' } });
    expect(result.warnings).toHaveLength(1); expect(result.warnings[0]).toContain(key);
    expect(result.current.outages[0].setupAction).toContain(key);
  }
  const disabled = child('disabled');
  expect(disabled).toMatchObject({ modelWork: false, indexed: 'indexed', drained: 0, hits: 1,
    pending: [{ embedding_status: 'pending' }], embeddingService: { available: false, detail: 'in_process_embedding_unsupported' } });
  expect(disabled.warnings).toHaveLength(1); expect(disabled.warnings[0]).toContain('embedding_broker_enabled: false');
  const missing = child('missing');
  expect(missing).toMatchObject({ modelWork: false, hits: 1, embeddingService: { available: false, detail: 'model_artifacts_missing' } });
  expect(missing.warnings).toEqual([]);
}, 120000);
