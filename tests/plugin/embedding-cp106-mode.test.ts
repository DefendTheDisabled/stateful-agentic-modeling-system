import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { resolveConfig } from '../../src/plugin/config.js';
import { createEmbeddingProvider } from '../../src/write/embedding.js';

function rig() {
  const root = createIsolatedTestDir('cp106-mode');
  const project = join(root, 'project'), config = join(root, 'config'), custom = join(root, 'custom');
  for (const dir of [project, join(config, 'opencode'), custom]) mkdirSync(dir, { recursive: true });
  return { root, project, config, custom, env: { XDG_CONFIG_HOME: config, OPENCODE_CONFIG_DIR: custom, HOME: join(root, 'home') },
    global: (value: object) => writeFileSync(join(config, 'opencode', 'sams.json'), JSON.stringify(value)),
    projectConfig: (value: object) => writeFileSync(join(project, 'sams.json'), JSON.stringify(value)),
    customConfig: (value: object) => writeFileSync(join(custom, 'sams.json'), JSON.stringify(value)) };
}
test('CP106: Linux and Windows absence is GPU; project CPU is ignored with anomaly in actual merged configuration', () => {
  const r = rig(); r.projectConfig({ embedding_broker_execution_provider: 'cpu' });
  for (const platform of ['linux', 'win32']) {
    const config = resolveConfig(r.project, r.env, platform);
    expect(config.embedding_mode).toBe('gpu'); expect(config.embedding_broker_execution_provider).toBe('webgpu');
    expect(config.embedding_mode_source).toBe('default'); expect(config.embedding_mode_anomaly).toContain('computer setting');
  }
});
test('CP106: explicit global CPU wins over project GPU; custom GPU overrides global CPU', () => {
  const r = rig(); r.global({ embedding_broker_execution_provider: 'cpu' });
  r.projectConfig({ embedding_broker_execution_provider: 'webgpu' });
  const cpu = resolveConfig(r.project, r.env, 'linux');
  expect(cpu.embedding_mode).toBe('cpu_only'); expect(cpu.embedding_mode_source).toBe('global');
  expect(cpu.embedding_broker_execution_provider).toBe('cpu');
  r.customConfig({ embedding_broker_execution_provider: 'webgpu' });
  const gpu = resolveConfig(r.project, r.env, 'linux'); expect(gpu.embedding_mode).toBe('gpu'); expect(gpu.embedding_mode_source).toBe('custom');
});
test('CP106: rollback active device is resolved from computer layers and factory exposes the same immutable mode', () => {
  const r = rig(); r.global({ embedding_broker_enabled: false, embedding_device: 'cpu' });
  // The custom layer's existing generated broker-enabled default otherwise
  // overrides global false; explicitly select the rollback path in that layer.
  r.customConfig({ embedding_broker_enabled: false });
  r.projectConfig({ embedding_device: 'webgpu' });
  const config = resolveConfig(r.project, r.env, 'win32');
  expect(config.embedding_mode).toBe('cpu_only'); expect(config.embedding_device).toBe('cpu');
  const pair = createEmbeddingProvider(config);
  expect(pair.foreground).toBe(pair.background); expect(pair.foreground.embeddingMode).toBe('cpu_only');
  expect(pair.foreground.embeddingModeSource).toBe('global');
});
