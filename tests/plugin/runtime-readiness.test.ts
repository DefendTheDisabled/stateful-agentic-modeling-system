/**
 * CP-061 Partition C - process-local SAMS readiness registry spike.
 *
 * The producer lives in the SAMS plugin source tree. The consumer is an independently loaded copy of the registry
 * module in a disposable location, proving that separately loaded code shares only the
 * globalThis[Symbol.for(...)] contract and has no source-tree import dependency.
 *
 * Until release E1-B the consumer was the installer-managed v1 compaction template
 * (src/templates/plugin/acf-compaction.ts). That template and its disk deployment are retired; the property it
 * demonstrated is not: the v2 co-tenancy probe (src/host/v2/cotenancy-probe.ts) still observes this registry through
 * the same contract. The retired "template exposes one unique plugin function" arm has no counterpart.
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
const REGISTRY_SOURCE = join(NESTED_ROOT, 'src', 'plugin', 'runtime-readiness.ts');
const disposableRoots: string[] = [];

interface RegistryCopy {
  isSamsRuntimeReady(projectRoot: string): boolean;
  publishSamsRuntimeReadiness(projectRoot: string): string;
}

function disposableRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `sams-readiness-${label}-`));
  disposableRoots.push(root);
  return root;
}

/** A physically separate copy of the registry module: its own module instance over the same process-global contract. */
async function loadRegistryCopy(): Promise<{
  module: RegistryCopy;
  path: string;
  source: string;
}> {
  const root = disposableRoot('registry-copy');
  const path = join(root, 'readiness-consumer.ts');
  const source = readFileSync(REGISTRY_SOURCE, 'utf8');
  writeFileSync(path, source, 'utf8');

  const url = `${pathToFileURL(path).href}?spike=${Date.now()}-${Math.random()}`;
  const module = await import(url) as RegistryCopy;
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

  test('a separately loaded copy of the registry module shares the same global contract in both directions', async () => {
    const { module: copy, source } = await loadRegistryCopy();
    const project = process.platform === 'win32'
      ? String.raw`C:\Workspace\State-Model`
      : '/workspace/state-model';
    const equivalent = process.platform === 'win32'
      ? 'c:/WORKSPACE/state-model/./'
      : '/workspace/./state-model/';
    const copyPublished = process.platform === 'win32'
      ? String.raw`C:\Workspace\Copy-Published`
      : '/workspace/copy-published';

    // No source-tree dependency: the copy imports node built-ins only.
    expect(source).not.toMatch(/from\s+['"]\.{1,2}\//u);
    // A distinct module instance: what it shares with this file is the process-global slot, not module state.
    expect(copy.isSamsRuntimeReady).not.toBe(isSamsRuntimeReady);
    expect(copy.isSamsRuntimeReady(project)).toBe(false);

    publishSamsRuntimeReadiness(project);

    expect(copy.isSamsRuntimeReady(equivalent)).toBe(true);
    expect(copy.isSamsRuntimeReady('/another/project')).toBe(false);

    // And the other way: a publication from the copy is visible to this module.
    expect(isSamsRuntimeReady(copyPublished)).toBe(false);
    copy.publishSamsRuntimeReadiness(copyPublished);
    expect(isSamsRuntimeReady(copyPublished)).toBe(true);

    const contract = (globalThis as typeof globalThis & { [key: symbol]: unknown })[
      Symbol.for(SAMS_RUNTIME_READINESS_SYMBOL_KEY)
    ];
    expect(contract).toBeDefined();
  });

  test('readiness is process-local and does not leak to a child process', async () => {
    const { path } = await loadRegistryCopy();
    const project = process.platform === 'win32'
      ? String.raw`C:\Workspace\State-Model`
      : '/workspace/state-model';
    publishSamsRuntimeReadiness(project);

    const script = [
      `const registry = await import(${JSON.stringify(pathToFileURL(path).href)});`,
      `process.stdout.write(String(registry.isSamsRuntimeReady(${JSON.stringify(project)})));`,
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
