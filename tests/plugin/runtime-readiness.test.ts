/**
 * CP-061 Partition C — process-local SAMS readiness registry spike.
 *
 * The producer lives in the SAMS plugin source tree. The consumer is copied from
 * the real installer-managed compaction template into a disposable deployed
 * location, proving that the independently loaded plugin shares only the
 * globalThis[Symbol.for(...)] contract and has no source-tree import dependency.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SAMS_RUNTIME_READINESS_SYMBOL_KEY,
  clearAllSamsRuntimeReadiness,
  clearSamsRuntimeReadiness,
  isSamsRuntimeReady,
  normalizeSamsRuntimeProjectRoot,
  publishSamsRuntimeReadiness,
} from '../../src/plugin/runtime-readiness.js';
import { shutdownPlugin } from '../../src/plugin/index.js';
import type { SAMSPluginState } from '../../src/plugin/index.js';

const NESTED_ROOT = resolve(import.meta.dir, '..', '..');
const COMPACTION_TEMPLATE = join(NESTED_ROOT, 'src', 'templates', 'plugin', 'acf-compaction.ts');
const disposableRoots: string[] = [];

interface DeployedCompactionModule {
  __testHasSamsRuntimeReadiness(
    directory: string | undefined,
    worktree: string | undefined,
  ): boolean;
}

function disposableRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `sams-readiness-${label}-`));
  disposableRoots.push(root);
  return root;
}

async function loadDeployedCompactionCopy(exposeReadinessConsumer = true): Promise<{
  module: DeployedCompactionModule | Record<string, unknown>;
  path: string;
  source: string;
}> {
  const root = disposableRoot('deployed-template');
  const path = join(root, 'acf-compaction.ts');
  const source = readFileSync(COMPACTION_TEMPLATE, 'utf8');
  const loadableSource = exposeReadinessConsumer
    ? `${source}\n// Disposable test-only export; never present in the installed template.\nexport { hasSamsRuntimeReadiness as __testHasSamsRuntimeReadiness };\n`
    : source;
  writeFileSync(path, loadableSource, 'utf8');

  const url = `${pathToFileURL(path).href}?spike=${Date.now()}-${Math.random()}`;
  const module = await import(url) as DeployedCompactionModule | Record<string, unknown>;
  return { module, path, source };
}

function shutdownState(projectPath: string): SAMSPluginState {
  return {
    projectPath,
    initialized: true,
    fileWatcher: null,
    db: null,
    readDb: null,
    internalDb: null,
    federationDb: null,
    sessionDb: null,
    sessionManager: {} as SAMSPluginState['sessionManager'],
  } as SAMSPluginState;
}

beforeEach(() => {
  clearAllSamsRuntimeReadiness();
});

afterEach(() => {
  clearAllSamsRuntimeReadiness();
  for (const root of disposableRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('CP-061 T-09 runtime readiness registry', () => {
  test('normalizes Windows drive/path case, separator, dot segments, and trailing separator', () => {
    const variants = [
      'C:\\WorkSpace\\State-Model\\sams\\..\\Project\\',
      'c:/workspace/state-model/./PROJECT',
      String.raw`c:\WORKSPACE\STATE-MODEL\nested\..\project`,
    ];

    const normalized = variants.map(path => normalizeSamsRuntimeProjectRoot(path, 'win32'));
    expect(new Set(normalized).size).toBe(1);
    expect(normalized[0]).toBe('c:/workspace/state-model/project');
  });

  test('preserves POSIX case sensitivity and treats backslash as a normal character', () => {
    expect(normalizeSamsRuntimeProjectRoot('/srv/Project/./nested/..', 'posix'))
      .toBe('/srv/Project');
    expect(normalizeSamsRuntimeProjectRoot('/srv/Project', 'posix'))
      .not.toBe(normalizeSamsRuntimeProjectRoot('/srv/project', 'posix'));
    expect(normalizeSamsRuntimeProjectRoot(String.raw`/srv/Project\child`, 'posix'))
      .toBe(String.raw`/srv/Project\child`);
  });

  test('publishes, checks, and clears one canonical root without affecting another', () => {
    const alphaPublished = 'C:\\Workspace\\Alpha\\project\\..\\project\\';
    const alphaChecked = 'c:/workspace/ALPHA/project';
    const beta = String.raw`C:\Workspace\Beta`;

    publishSamsRuntimeReadiness(alphaPublished, 'win32');
    publishSamsRuntimeReadiness(beta, 'win32');

    expect(isSamsRuntimeReady(alphaChecked, 'win32')).toBe(true);
    expect(isSamsRuntimeReady(beta, 'win32')).toBe(true);
    expect(isSamsRuntimeReady(String.raw`C:\Workspace\Gamma`, 'win32')).toBe(false);

    expect(clearSamsRuntimeReadiness(alphaChecked, 'win32')).toBe(true);
    expect(isSamsRuntimeReady(alphaPublished, 'win32')).toBe(false);
    expect(isSamsRuntimeReady(beta, 'win32')).toBe(true);
  });

  test('clear-all removes every project marker', () => {
    publishSamsRuntimeReadiness(String.raw`C:\Workspace\Alpha`, 'win32');
    publishSamsRuntimeReadiness(String.raw`C:\Workspace\Beta`, 'win32');

    clearAllSamsRuntimeReadiness();

    expect(isSamsRuntimeReady(String.raw`C:\Workspace\Alpha`, 'win32')).toBe(false);
    expect(isSamsRuntimeReady(String.raw`C:\Workspace\Beta`, 'win32')).toBe(false);
  });

  test('shutdown clears only its project root and preserves other live roots', () => {
    const alpha = process.platform === 'win32' ? String.raw`C:\Workspace\Alpha` : '/workspace/Alpha';
    const beta = process.platform === 'win32' ? String.raw`C:\Workspace\Beta` : '/workspace/Beta';
    publishSamsRuntimeReadiness(alpha);
    publishSamsRuntimeReadiness(beta);

    const state = shutdownState(alpha);
    shutdownPlugin(state);

    expect(state.initialized).toBe(false);
    expect(isSamsRuntimeReady(alpha)).toBe(false);
    expect(isSamsRuntimeReady(beta)).toBe(true);
  });

  test('the separately deployed compaction template consumes the same global contract', async () => {
    const { module, source } = await loadDeployedCompactionCopy();
    const consumer = module as DeployedCompactionModule;
    const project = process.platform === 'win32'
      ? String.raw`C:\Workspace\State-Model`
      : '/workspace/state-model';
    const equivalent = process.platform === 'win32'
      ? 'c:/WORKSPACE/state-model/./'
      : '/workspace/./state-model/';

    expect(source).not.toMatch(/from\s+['"][^'"]*runtime-readiness[^'"]*['"]/u);
    expect(consumer.__testHasSamsRuntimeReadiness(project, undefined)).toBe(false);

    publishSamsRuntimeReadiness(project);

    expect(consumer.__testHasSamsRuntimeReadiness(equivalent, undefined)).toBe(true);
    expect(consumer.__testHasSamsRuntimeReadiness('/another/project', undefined)).toBe(false);

    const contract = (globalThis as typeof globalThis & { [key: symbol]: unknown })[
      Symbol.for(SAMS_RUNTIME_READINESS_SYMBOL_KEY)
    ];
    expect(contract).toBeDefined();
  });

  test('the production template exposes only one unique legacy plugin function', async () => {
    const { module } = await loadDeployedCompactionCopy(false);
    expect(Object.keys(module).sort()).toEqual([
      'ACFCompactionPlugin',
      'default',
    ]);

    const functionExports = Object.entries(module)
      .filter(([, value]) => typeof value === 'function');

    expect(functionExports.map(([name]) => name).sort()).toEqual([
      'ACFCompactionPlugin',
      'default',
    ]);
    expect(new Set(functionExports.map(([, value]) => value)).size).toBe(1);
  });

  test('readiness is process-local and does not leak to a child process', async () => {
    const { path } = await loadDeployedCompactionCopy();
    const project = process.platform === 'win32'
      ? String.raw`C:\Workspace\State-Model`
      : '/workspace/state-model';
    publishSamsRuntimeReadiness(project);

    const script = [
      `const plugin = await import(${JSON.stringify(pathToFileURL(path).href)});`,
      `process.stdout.write(String(plugin.__testHasSamsRuntimeReadiness(${JSON.stringify(project)}, undefined)));`,
    ].join('\n');
    const result = Bun.spawnSync({
      cmd: [process.execPath, '-e', script],
      cwd: NESTED_ROOT,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });

    expect(result.exitCode).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toBe('false');
  });
});
