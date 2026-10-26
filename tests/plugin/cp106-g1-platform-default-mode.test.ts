/**
 * CP-stm-106 G1 option 3 (Principal's ruling, 2026-10-26; H3 pending the Linux Principal): the default embedding
 * mode is a STATIC per-platform capability of this build, defined once (embedding/mode.ts GPU_EMBEDDING_PLATFORMS).
 * A platform with a GPU binding defaults to GPU-only; one without defaults to the explicit CPU-only space. Only
 * computer-level configuration changes it. CP-093 C1 flips Linux by adding it to the table.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { defaultEmbeddingBrokerExecutionProvider, resolveConfig } from '../../src/plugin/config.js';
import { GPU_EMBEDDING_PLATFORMS, buildHasGpuEmbedding, embeddingDeviceChain, platformDefaultEmbeddingMode, resolveEmbeddingMode } from '../../src/embedding/mode.js';
import { createEmbeddingProvider } from '../../src/write/embedding.js';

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

/**
 * CP-stm-106 G1 M2 (cross-family review, Associate-GPT ses_e87a0c25affe, relay 2026-10-26T08-51 Appendix B,
 * verbatim): on 1b10fda a project changing only `embedding_broker_enabled` made the resolver read the other
 * computer key and fall back to the platform default, turning a CPU-only computer into GPU mode. The control
 * (a project device key without a transport change) stayed CPU-only on both trees.
 */
test('reviewer option 3: a project transport override cannot change the computer embedding mode', () => {
  const r = rig();
  r.global({ embedding_broker_enabled: true, embedding_broker_execution_provider: 'cpu' });
  r.projectConfig({});
  const before = resolveConfig(r.project, r.env, 'win32');
  r.projectConfig({ embedding_broker_enabled: false });
  const after = resolveConfig(r.project, r.env, 'win32');
  console.log(JSON.stringify({ before: { mode: before.embedding_mode, source: before.embedding_mode_source },
    after: { mode: after.embedding_mode, source: after.embedding_mode_source, device: after.embedding_device } }));
  expect(before.embedding_mode).toBe('cpu_only');
  expect(after.embedding_mode).toBe(before.embedding_mode);
});
test('reviewer option 3 CONTROL: a project device setting without a transport override is ignored', () => {
  const r = rig();
  r.global({ embedding_broker_enabled: true, embedding_broker_execution_provider: 'cpu' });
  r.projectConfig({ embedding_device: 'webgpu' });
  expect(resolveConfig(r.project, r.env, 'win32').embedding_mode).toBe('cpu_only');
});

describe('CP-stm-106 G1 M2 - a project chooses its transport, never the mode', () => {
  test('the reverse cross-key case: a computer in-process CPU setting holds when a project re-enables the broker', () => {
    const r = rig();
    r.global({ embedding_broker_enabled: false, embedding_device: 'cpu' });
    r.customConfig({ embedding_broker_enabled: false });
    r.projectConfig({ embedding_broker_enabled: true });
    const config = resolveConfig(r.project, r.env, 'win32');
    expect([config.embedding_broker_enabled, config.embedding_mode, config.embedding_mode_source, config.embedding_broker_execution_provider])
      .toEqual([true, 'cpu_only', 'global', 'cpu']);
  });

  test('each transport runs in the computer mode: CPU computer -> in-process CPU; GPU computer -> in-process WebGPU (fp16)', () => {
    const cpu = rig();
    cpu.global({ embedding_broker_execution_provider: 'cpu' });
    cpu.projectConfig({ embedding_broker_enabled: false, embedding_device: 'webgpu' });
    const onCpu = resolveConfig(cpu.project, cpu.env, 'win32');
    expect([onCpu.embedding_broker_enabled, onCpu.embedding_mode, onCpu.embedding_device]).toEqual([false, 'cpu_only', 'cpu']);
    const cpuPair = createEmbeddingProvider(onCpu);
    expect(cpuPair.foreground.embeddingMode).toBe('cpu_only');
    expect(cpuPair.foreground.startRefusal).toBeUndefined();

    const gpu = rig();
    gpu.projectConfig({ embedding_broker_enabled: false, embedding_device: 'cpu' });
    const onGpu = resolveConfig(gpu.project, gpu.env, 'win32');
    expect([onGpu.embedding_broker_enabled, onGpu.embedding_mode, onGpu.embedding_device]).toEqual([false, 'gpu', 'webgpu']);
    // The project's own CPU request on the transport it selected is reported, not obeyed.
    expect(onGpu.embedding_mode_anomaly).toContain('computer setting');
    expect(embeddingDeviceChain(onGpu.embedding_mode)).toEqual(['webgpu']);
    expect(createEmbeddingProvider(onGpu).foreground.embeddingMode).toBe('gpu');
  });

  test('a transport that cannot honour the computer mode is refused with a named reason; the honoured control is not', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
    try {
      const refused = createEmbeddingProvider({ embedding_broker_enabled: false, embedding_device: 'webgpu', embedding_mode: 'gpu',
        embedding_mode_source: 'global' } as Parameters<typeof createEmbeddingProvider>[0]);
      expect(refused.foreground.startRefusal?.cause).toBe('gpu_unsupported_platform');
      expect((refused.foreground as { setup_action?: string }).setup_action).toContain('no qualified GPU embedding binding');
      expect(refused.foreground.embeddingMode).toBe('gpu');
      const honoured = createEmbeddingProvider({ embedding_broker_enabled: false, embedding_device: 'cpu', embedding_mode: 'cpu_only',
        embedding_mode_source: 'default' } as Parameters<typeof createEmbeddingProvider>[0]);
      expect(honoured.foreground.startRefusal).toBeUndefined();
      expect(honoured.foreground.embeddingMode).toBe('cpu_only');
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  });
});
/**
 * CP-stm-106 G1 M3 (cross-family confirmation, accepted): the gpu_unsupported_platform setup action names the key
 * that controls the mode in THIS configuration (resolveEmbeddingMode's key) and the value that selects CPU-only.
 * Following it literally must end CPU-only with no refusal whether the computer is broker- or device-controlled.
 * The in-process transport is used so the refusal is reached without starting a broker.
 */
describe('CP-stm-106 G1 M3 - the CPU-only setup action names the key that controls the mode', () => {
  const advice = (action: string | undefined): { key: string; value: string } => {
    const match = /set (\w+) to (\w+) in global configuration/u.exec(action ?? '');
    expect(match).not.toBeNull();
    return { key: match![1]!, value: match![2]! };
  };
  const onLinux = <T>(run: () => T): T => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
    try { return run(); } finally { Object.defineProperty(process, 'platform', descriptor); }
  };
  const arms = [
    { name: 'broker-controlled', global: { embedding_broker_execution_provider: 'webgpu' }, custom: {}, key: 'embedding_broker_execution_provider' },
    { name: 'device-controlled', global: { embedding_broker_enabled: false, embedding_device: 'webgpu' }, custom: { embedding_broker_enabled: false }, key: 'embedding_device' },
  ] as const;
  for (const arm of arms) {
    test(`${arm.name}: following the advice literally ends CPU-only with no refusal`, () => {
      const r = rig();
      r.global(arm.global); r.customConfig(arm.custom); r.projectConfig({ embedding_broker_enabled: false });
      onLinux(() => {
        const before = resolveConfig(r.project, r.env, 'linux');
        expect(before.embedding_mode).toBe('gpu');
        const refused = createEmbeddingProvider(before).foreground;
        expect(refused.startRefusal?.cause).toBe('gpu_unsupported_platform');
        const { key, value } = advice((refused as { setup_action?: string }).setup_action);
        expect([key, value]).toEqual([arm.key, 'cpu']);
        r.global({ ...arm.global, [key]: value });
        const after = resolveConfig(r.project, r.env, 'linux');
        expect([after.embedding_mode, after.embedding_mode_source]).toEqual(['cpu_only', 'global']);
        expect(createEmbeddingProvider(after).foreground.startRefusal).toBeUndefined();
      });
    });
  }
  test('control: the former fixed advice (the broker key) changes nothing on a device-controlled computer', () => {
    const r = rig();
    const global = { embedding_broker_enabled: false, embedding_device: 'webgpu' };
    r.global(global); r.customConfig({ embedding_broker_enabled: false }); r.projectConfig({ embedding_broker_enabled: false });
    onLinux(() => {
      r.global({ ...global, embedding_broker_execution_provider: 'cpu' });
      const after = resolveConfig(r.project, r.env, 'linux');
      expect(after.embedding_mode).toBe('gpu');
      expect(createEmbeddingProvider(after).foreground.startRefusal?.cause).toBe('gpu_unsupported_platform');
    });
  });
});