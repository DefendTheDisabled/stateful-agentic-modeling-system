/**
 * CP-stm-106 G1 option 3 (Principal's ruling, 2026-10-26; H3 pending the Linux Principal): the default embedding
 * mode is a STATIC per-platform capability of this build, defined once (embedding/mode.ts GPU_EMBEDDING_PLATFORMS).
 * A platform with a GPU binding defaults to GPU-only; one without defaults to the explicit CPU-only space. Only
 * computer-level configuration changes it. CP-093 C1 flips Linux by adding it to the table.
 */
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { defaultEmbeddingBrokerExecutionProvider, resolveConfig } from '../../src/plugin/config.js';
import { GPU_EMBEDDING_PLATFORMS, buildHasGpuEmbedding, platformDefaultEmbeddingMode, resolveEmbeddingMode } from '../../src/embedding/mode.js';

function rig() {
  const root = createIsolatedTestDir('cp106-g1-platform-mode');
  const project = join(root, 'project'), config = join(root, 'config'), custom = join(root, 'custom');
  for (const dir of [project, join(config, 'opencode'), custom]) mkdirSync(dir, { recursive: true });
  return { project, env: { XDG_CONFIG_HOME: config, OPENCODE_CONFIG_DIR: custom, HOME: join(root, 'home') },
    global: (value: object) => writeFileSync(join(config, 'opencode', 'sams.json'), JSON.stringify(value)),
    customConfig: (value: object) => writeFileSync(join(custom, 'sams.json'), JSON.stringify(value)),
    projectConfig: (value: object) => writeFileSync(join(project, 'sams.json'), JSON.stringify(value)) };
}

test('G1 option 3: a GPU-capable platform still defaults to GPU-only', () => {
  const r = rig();
  const config = resolveConfig(r.project, r.env, 'win32');
  expect(config.embedding_mode).toBe('gpu');
  expect(config.embedding_mode_source).toBe('default');
  expect(config.embedding_broker_execution_provider).toBe('webgpu');
});

test('G1 option 3: a platform without a GPU binding defaults to the explicit CPU-only space', () => {
  const r = rig();
  for (const platform of ['linux', 'darwin']) {
    const config = resolveConfig(r.project, r.env, platform);
    expect({ platform, mode: config.embedding_mode, source: config.embedding_mode_source, provider: config.embedding_broker_execution_provider })
      .toEqual({ platform, mode: 'cpu_only', source: 'default', provider: 'cpu' });
  }
});

test('G1 option 3: one table drives the capability, the default mode, the provider default and resolved configuration', () => {
  expect([...GPU_EMBEDDING_PLATFORMS]).toEqual(['win32']);
  expect(Object.isFrozen(GPU_EMBEDDING_PLATFORMS)).toBe(true);
  const r = rig();
  for (const platform of ['win32', 'linux', 'darwin', 'freebsd']) {
    const capable = GPU_EMBEDDING_PLATFORMS.includes(platform);
    expect(buildHasGpuEmbedding(platform)).toBe(capable);
    expect(platformDefaultEmbeddingMode(platform)).toBe(capable ? 'gpu' : 'cpu_only');
    expect(defaultEmbeddingBrokerExecutionProvider(platform)).toBe(capable ? 'webgpu' : 'cpu');
    expect(resolveConfig(r.project, r.env, platform).embedding_mode).toBe(platformDefaultEmbeddingMode(platform));
    expect(resolveEmbeddingMode({ platform }).mode).toBe(platformDefaultEmbeddingMode(platform));
  }
});

test('G1 option 3: the capability is static source, not a runtime probe, and composition reads the same table', () => {
  const mode = readFileSync(join(import.meta.dir, '..', '..', 'src', 'embedding', 'mode.ts'), 'utf8');
  // Only type imports: no device, broker, model or environment access can enter the decision.
  expect(mode.match(/^import .*$/gmu)?.every(line => line.startsWith('import type '))).toBe(true);
  expect(/process\.env|navigator|spawn|requestAdapter/u.test(mode)).toBe(false);
  const production = readFileSync(join(import.meta.dir, '..', '..', 'src', 'embedding', 'broker', 'production.ts'), 'utf8');
  expect(production).toContain("mode === 'gpu' && !buildHasGpuEmbedding(process.platform)");
  expect(production).not.toMatch(/process\.platform === 'linux' && mode === 'gpu'/u);
});

test('G1 option 3: computer-level settings override either default; a project layer does not', () => {
  const r = rig();
  r.global({ embedding_broker_execution_provider: 'webgpu' });
  const linuxGpu = resolveConfig(r.project, r.env, 'linux');
  expect([linuxGpu.embedding_mode, linuxGpu.embedding_mode_source]).toEqual(['gpu', 'global']);
  r.global({ embedding_broker_execution_provider: 'cpu' });
  const winCpu = resolveConfig(r.project, r.env, 'win32');
  expect([winCpu.embedding_mode, winCpu.embedding_mode_source]).toEqual(['cpu_only', 'global']);
  r.global({});
  r.projectConfig({ embedding_broker_execution_provider: 'webgpu' });
  expect(resolveConfig(r.project, r.env, 'linux').embedding_mode).toBe('cpu_only');
  r.projectConfig({ embedding_broker_execution_provider: 'cpu' });
  const winProjectCpu = resolveConfig(r.project, r.env, 'win32');
  expect(winProjectCpu.embedding_mode).toBe('gpu');
  expect(winProjectCpu.embedding_mode_anomaly).toContain('computer setting');
});

test('G1 option 3: the in-process rollback path follows the same platform default', () => {
  const r = rig();
  r.global({ embedding_broker_enabled: false });
  r.customConfig({ embedding_broker_enabled: false });
  const linux = resolveConfig(r.project, r.env, 'linux');
  expect([linux.embedding_mode, linux.embedding_device]).toEqual(['cpu_only', 'cpu']);
  const windows = resolveConfig(r.project, r.env, 'win32');
  expect([windows.embedding_mode, windows.embedding_device]).toEqual(['gpu', 'webgpu']);
});
