/** ACF per-user layout (SAMS 3.0.0): every default branch of the model root M and the broker runtime root R
 * sits under one platform-cased ACF folder (`ACF` on Windows, `acf` elsewhere); explicit roots are used as
 * given; the segments have one owner; and preparing R leaves the ACF folders' permissions as the OS gave them.
 * Expected paths are written out literally here, independent of the formula under test. */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import {
  embeddingRootOverride, resolveDefaultModelsRoot, resolveRuntimeDirectoryWithBranch, samsDefaultFolder, samsDefaultFolderSegments,
} from '../../src/embedding/broker/runtime-root.js';
import { runtimeDirectoryIdentity } from '../../src/embedding/broker/discovery.js';
import { setupRoots } from '../../src/embedding/setup/tool.js';
import { main as modelSetupMain } from '../../src/cli/model-setup.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const WIN_HOME = join('C:', 'Users', 'someone');
const POSIX_HOME = '/home/someone';

describe('default folders carry the ACF segment on every branch', () => {
  test('R: every default branch, Windows and elsewhere', () => {
    const local = join('C:', 'Users', 'someone', 'AppData', 'Local'), xdg = join('D:', 'xdg', 'state');
    for (const [env, platform, home, path, branch] of [
      [{ XDG_STATE_HOME: xdg }, 'win32', WIN_HOME, join(xdg, 'ACF', 'sams', 'broker'), 'xdg_state_home'],
      [{ LOCALAPPDATA: local }, 'win32', WIN_HOME, join(local, 'ACF', 'sams', 'broker'), 'localappdata'],
      [{ XDG_STATE_HOME: '', LOCALAPPDATA: local }, 'win32', WIN_HOME, join(local, 'ACF', 'sams', 'broker'), 'localappdata'],
      [{}, 'win32', WIN_HOME, join(WIN_HOME, 'AppData', 'Local', 'ACF', 'sams', 'broker'), 'home_appdata_local'],
      [{ LOCALAPPDATA: '' }, 'win32', WIN_HOME, join(WIN_HOME, 'AppData', 'Local', 'ACF', 'sams', 'broker'), 'home_appdata_local'],
      [{ XDG_STATE_HOME: '/srv/state' }, 'linux', POSIX_HOME, join('/srv/state', 'acf', 'sams', 'broker'), 'xdg_state_home'],
      [{}, 'linux', POSIX_HOME, join(POSIX_HOME, '.local', 'state', 'acf', 'sams', 'broker'), 'home_local_state'],
      [{ XDG_STATE_HOME: '' }, 'linux', POSIX_HOME, join(POSIX_HOME, '.local', 'state', 'acf', 'sams', 'broker'), 'home_local_state'],
      [{}, 'darwin', POSIX_HOME, join(POSIX_HOME, '.local', 'state', 'acf', 'sams', 'broker'), 'home_local_state'],
    ] as const) expect(resolveRuntimeDirectoryWithBranch(env, platform, home), `${platform} ${JSON.stringify(env)}`).toEqual({ path, branch });
  });

  test('M: every default branch, Windows and elsewhere; an empty value falls through rather than going relative', () => {
    const local = join('C:', 'Users', 'someone', 'AppData', 'Local'), xdg = join('D:', 'xdg', 'cache');
    for (const [env, platform, home, path] of [
      [{ XDG_CACHE_HOME: xdg }, 'win32', WIN_HOME, join(xdg, 'ACF', 'sams', 'models')],
      [{ XDG_CACHE_HOME: xdg, LOCALAPPDATA: local }, 'win32', WIN_HOME, join(xdg, 'ACF', 'sams', 'models')],
      [{ LOCALAPPDATA: local }, 'win32', WIN_HOME, join(local, 'ACF', 'sams', 'models')],
      [{ XDG_CACHE_HOME: '', LOCALAPPDATA: local }, 'win32', WIN_HOME, join(local, 'ACF', 'sams', 'models')],
      [{}, 'win32', WIN_HOME, join(WIN_HOME, 'AppData', 'Local', 'ACF', 'sams', 'models')],
      [{ LOCALAPPDATA: '' }, 'win32', WIN_HOME, join(WIN_HOME, 'AppData', 'Local', 'ACF', 'sams', 'models')],
      [{ XDG_CACHE_HOME: '/srv/cache' }, 'linux', POSIX_HOME, join('/srv/cache', 'acf', 'sams', 'models')],
      [{}, 'linux', POSIX_HOME, join(POSIX_HOME, '.cache', 'acf', 'sams', 'models')],
      [{ XDG_CACHE_HOME: '' }, 'linux', POSIX_HOME, join(POSIX_HOME, '.cache', 'acf', 'sams', 'models')],
      [{}, 'darwin', POSIX_HOME, join(POSIX_HOME, '.cache', 'acf', 'sams', 'models')],
    ] as const) expect(resolveDefaultModelsRoot(env, platform, home), `${platform} ${JSON.stringify(env)}`).toBe(path);
  });

  test('the segment helper is the one definition: ACF on Windows, acf elsewhere, sams, then the folder', () => {
    expect(samsDefaultFolderSegments('models', 'win32')).toEqual(['ACF', 'sams', 'models']);
    expect(samsDefaultFolderSegments('broker', 'win32')).toEqual(['ACF', 'sams', 'broker']);
    for (const platform of ['linux', 'darwin', 'freebsd']) {
      expect(samsDefaultFolderSegments('models', platform)).toEqual(['acf', 'sams', 'models']);
      expect(samsDefaultFolderSegments('broker', platform)).toEqual(['acf', 'sams', 'broker']);
    }
    expect(samsDefaultFolder(join('B', 'base'), 'broker', 'win32')).toBe(join('B', 'base', 'ACF', 'sams', 'broker'));
  });
});

describe('unset XDG resolves to the same folder as XDG set to the platform default (one broker, not two)', () => {
  test('Linux: unset equals XDG_STATE_HOME=~/.local/state and XDG_CACHE_HOME=~/.cache, with or without a trailing slash', () => {
    const unsetR = resolveRuntimeDirectoryWithBranch({}, 'linux', POSIX_HOME).path;
    const unsetM = resolveDefaultModelsRoot({}, 'linux', POSIX_HOME);
    for (const suffix of ['', '/']) {
      const explicitR = resolveRuntimeDirectoryWithBranch({ XDG_STATE_HOME: `${POSIX_HOME}/.local/state${suffix}` }, 'linux', POSIX_HOME).path;
      const explicitM = resolveDefaultModelsRoot({ XDG_CACHE_HOME: `${POSIX_HOME}/.cache${suffix}` }, 'linux', POSIX_HOME);
      expect(explicitR).toBe(unsetR);
      expect(runtimeDirectoryIdentity(explicitR, 'linux')).toBe(runtimeDirectoryIdentity(unsetR, 'linux'));
      expect(explicitM).toBe(unsetM);
    }
    // Control: a different XDG base is a different folder, so the equality above is not vacuous.
    expect(resolveRuntimeDirectoryWithBranch({ XDG_STATE_HOME: `${POSIX_HOME}/.state` }, 'linux', POSIX_HOME).path).not.toBe(unsetR);
  });

  test('Windows: unset equals XDG set to LOCALAPPDATA', () => {
    const local = join(WIN_HOME, 'AppData', 'Local');
    const unsetR = resolveRuntimeDirectoryWithBranch({ LOCALAPPDATA: local }, 'win32', WIN_HOME).path;
    expect(resolveRuntimeDirectoryWithBranch({ XDG_STATE_HOME: local, LOCALAPPDATA: local }, 'win32', WIN_HOME).path).toBe(unsetR);
    expect(resolveDefaultModelsRoot({ XDG_CACHE_HOME: local, LOCALAPPDATA: local }, 'win32', WIN_HOME))
      .toBe(resolveDefaultModelsRoot({ LOCALAPPDATA: local }, 'win32', WIN_HOME));
  });
});

describe('explicit roots are used exactly as given, with no segment added', () => {
  test('SAMS_BROKER_RUNTIME_DIR and SAMS_MODELS_ROOT win over XDG and are only normalized', () => {
    const root = createIsolatedTestDir('acf-explicit-'), runtime = join(root, '.sams', 'embedding', 'broker'), models = join(root, '.sams', 'embedding', 'models');
    for (const platform of ['win32', 'linux']) {
      expect(resolveRuntimeDirectoryWithBranch({ SAMS_BROKER_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, 'xdg') }, platform, WIN_HOME))
        .toEqual({ path: resolve(runtime), branch: 'supplied' });
    }
    expect(embeddingRootOverride('SAMS_MODELS_ROOT', { SAMS_MODELS_ROOT: models })).toBe(resolve(models));
    // The production resolvers in a fresh process, as a launcher sets them (both keys, XDG also set).
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', resolve(import.meta.dir, '../fixtures/embedding-root-overrides.ts')],
      { env: { ...buildCurrentIsolatedChildEnvironment(), SAMS_BROKER_RUNTIME_DIR: runtime, SAMS_MODELS_ROOT: models }, stdout: 'pipe', stderr: 'pipe' });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const value = JSON.parse(run.stdout.toString());
    expect(value).toEqual({ runtime: { path: resolve(runtime), branch: 'supplied' }, models: resolve(models) });
    for (const path of [value.runtime.path, value.models]) expect(path.split(sep)).not.toContain(process.platform === 'win32' ? 'ACF' : 'acf');
  });

  test('the command line\'s --models-root and --runtime-root are used exactly as given', async () => {
    const root = createIsolatedTestDir('acf-cli-'), models = join(root, 'given models'), runtime = join(root, 'given runtime');
    const roots = setupRoots({ platform: process.platform, arch: process.arch, environment: { XDG_STATE_HOME: join(root, 'xdg') }, modelsRoot: models, runtimeRoot: runtime });
    expect(roots).toEqual({ modelsRoot: models, runtimeRoot: runtime });
    const lines: string[] = [];
    expect(await modelSetupMain(['status', '--models-root', models, '--runtime-root', runtime], text => lines.push(text))).toBe(0);
    expect(lines).toContain(`Model folder (M): ${models}`);
    expect(lines).toContain(`Broker runtime (R): ${runtime}`);
    expect(existsSync(join(models, 'ACF'))).toBe(false); expect(existsSync(join(models, 'acf'))).toBe(false);
  });
});

/* -------------------------------------------------------------------------------------------------------- */
/* One owner: no other code composes `sams/models` or `sams/broker` beneath a base by itself                 */
/* -------------------------------------------------------------------------------------------------------- */

/** Each place a source spells a SAMS embedding folder itself: adjacent `'sams'`, `'models'|'broker'` literals in
 * a call's arguments or an array, or a string/template piece containing `sams/models`, `sams\broker` and so on.
 * Scope, deliberately narrow: those literal forms, which are how every earlier site composed the folders. A
 * split composition such as `join(join(base, 'sams'), 'models')` or one built from variables is not detected. */
function selfComposedFolders(source: string): string[] {
  const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const literal = (node: ts.Node | undefined): string | undefined => (node && ts.isStringLiteralLike(node) ? node.text : undefined);
  const visit = (node: ts.Node): void => {
    const sequence = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.arguments
      : ts.isArrayLiteralExpression(node) ? node.elements : undefined;
    if (sequence) for (let i = 0; i + 1 < sequence.length; i++) {
      if (literal(sequence[i])?.toLowerCase() === 'sams' && /^(models|broker)$/i.test(literal(sequence[i + 1]) ?? '')) {
        hits.push(node.getText(file).slice(0, 120));
      }
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
      && /sams[\\/]+(models|broker)(?![\w-])/i.test(node.text)) hits.push(node.getText(file).slice(0, 120));
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

const PACKAGE_ROOT = resolve(import.meta.dir, '..', '..');
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (name !== 'node_modules' && name !== 'templates') walk(path); }
      else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) out.push(path);
    }
  };
  walk(join(PACKAGE_ROOT, 'src')); walk(join(PACKAGE_ROOT, 'scripts'));
  for (const name of readdirSync(PACKAGE_ROOT)) if (/\.ts$/.test(name)) out.push(join(PACKAGE_ROOT, name));
  return out;
}

describe('the ACF/sams segments have one owner', () => {
  test('CALIBRATION: the detector flags each self-composed form and passes confusable neighbours', () => {
    for (const positive of [
      "join(base, 'sams', 'models');", "join(base, 'sams', 'broker', name);", "path.join(b, 'SAMS', 'Models');",
      "export const SEGMENTS = ['sams', 'broker'] as const;", 'const m = `${home}/cache/sams/models`;',
      "const r = 'C:\\\\LocalApp\\\\sams\\\\broker';", "const t = '<launcher home>/state/sams/broker and more';",
    ]) expect(selfComposedFolders(positive), positive).not.toEqual([]);
    for (const negative of [
      "join(base, 'logs', 'sams');", "join(root, '.state', 'sams.db');", "join(models, '.sams-setup', 'staging');",
      "samsDefaultFolder(base, 'models');", "join(base, 'sams', 'v2');", "// join(base, 'sams', 'models')",
      "const id = { producer: 'sams', key };", "[acf, 'sams', folder]", "const s = 'samsmodels';",
      "const n = 'see sams/broker-notes';", "const k = 'sams/models_v2';",
    ]) expect(selfComposedFolders(negative), negative).toEqual([]);
  });

  test('no file in src, scripts or the package root composes these folders itself', () => {
    const files = sourceFiles();
    // Non-vacuity: the scan reaches the owner and the former composition sites.
    const names = files.map(file => relative(PACKAGE_ROOT, file).replaceAll('\\', '/'));
    for (const expected of ['src/embedding/broker/runtime-root.ts', 'src/embedding/broker/constants.ts', 'src/write/embedding-core.ts', 'src/cli/model-setup.ts']) {
      expect(names).toContain(expected);
    }
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap(file => selfComposedFolders(readFileSync(file, 'utf8')).map(hit => `${relative(PACKAGE_ROOT, file)}: ${hit}`));
    expect(found).toEqual([]);
  });
});

/* -------------------------------------------------------------------------------------------------------- */
/* Windows: SAMS protects only R; the ACF folders keep the ACL the OS gives them                             */
/* -------------------------------------------------------------------------------------------------------- */

describe('Windows: preparing R leaves ACF and ACF\\sams as the OS made them', () => {
  test.skipIf(process.platform !== 'win32')('new ACF folders inherit exactly as plain folders do; an existing ACF is not touched', async () => {
    // Loaded only here: the FFI module binds Windows DLLs when imported.
    const { createWindowsChannelAdapter, daclIsInheritanceBlocked, daclIsWhollyInherited, splitSddlSections } = await import('../../src/embedding/broker/adapter-win32.js');
    const { applyProtectedDaclToPath, readPathSecurity } = await import('../../src/embedding/broker/ffi-win32.js');
    const adapter = createWindowsChannelAdapter(), sid = adapter.currentUserSid();
    expect(sid).not.toBeNull();
    const sddl = (path: string): string => { const read = readPathSecurity(path); expect(read.rc, path).toBe(0); return read.sddl!; };
    const dacl = (path: string): string => JSON.stringify(splitSddlSections(sddl(path)).dacl);

    // A base that, like LOCALAPPDATA, passes inheritable ACEs to new folders.
    const base = createIsolatedTestDir('acf-acl-');
    expect(daclIsWhollyInherited(sddl(base)) || splitSddlSections(sddl(base)).dacl!.aces.some(ace => /^[^;]*;[^;]*(OI|CI)/.test(ace))).toBe(true);
    const control = join(base, 'control'), controlChild = join(control, 'child');
    mkdirSync(controlChild, { recursive: true });

    const runtime = samsDefaultFolder(base, 'broker', 'win32');
    const ensured = await adapter.ensureRuntimeDirectory(runtime, []);
    expect(ensured.ok, (ensured as { reason?: string }).reason).toBe(true);
    const acf = join(base, 'ACF'), sams = join(acf, 'sams');
    expect(daclIsWhollyInherited(sddl(acf))).toBe(true);
    expect(daclIsWhollyInherited(sddl(sams))).toBe(true);
    expect(dacl(acf)).toBe(dacl(control));
    expect(dacl(sams)).toBe(dacl(controlChild));
    // R itself is SAMS's protected, inheritance-blocked folder.
    expect(daclIsInheritanceBlocked(sddl(runtime))).toBe(true);

    // CALIBRATION: a protected DACL like R's reads as not inherited, so the ACF arms above can fail.
    const shaped = join(base, 'shaped'); mkdirSync(shaped);
    expect(applyProtectedDaclToPath(shaped, `D:P(A;OICI;FA;;;${sid})`).rc).toBe(0);
    expect(daclIsWhollyInherited(sddl(shaped))).toBe(false);
    expect(dacl(shaped)).not.toBe(dacl(control));

    // An ACF folder that already exists with its own ACL keeps it byte for byte.
    const other = createIsolatedTestDir('acf-acl-existing-'), existing = join(other, 'ACF');
    mkdirSync(existing);
    expect(applyProtectedDaclToPath(existing, `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`).rc).toBe(0);
    const before = sddl(existing);
    const again = await adapter.ensureRuntimeDirectory(samsDefaultFolder(other, 'broker', 'win32'), []);
    expect(again.ok, (again as { reason?: string }).reason).toBe(true);
    expect(sddl(existing)).toBe(before);
  });
});
