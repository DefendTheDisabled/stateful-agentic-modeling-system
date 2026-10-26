/** CP-stm-093 B: injected pure controls, not Linux model/compiled acceptance.
 * Adapted from Assistant-Sonnet's reviewed defaults/runtime preparation.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { defaultEmbeddingBrokerExecutionProvider, resolveConfig, createDefaultSamsConfig, backfillConfigDefaults } from '../../src/plugin/config.js';
import { readHostLogicalProcessors, readHostLogicalProcessorsFor, resolveLoadedNativeInferenceBuild,
  type LoadedNativeView, type NativeInferenceBuild } from '../../src/embedding/broker/execution-profile.js';

describe('CP-stm-093 B pure runtime observations', () => {
  test('Windows keeps the exact environment reader; Linux enumerates and never invents that variable', () => {
    let calls = 0;
    for (const env of [{}, { NUMBER_OF_PROCESSORS: '8' }, { NUMBER_OF_PROCESSORS: '8cores' }, { NUMBER_OF_PROCESSORS: '0' }]) {
      expect(readHostLogicalProcessorsFor('windows', env, () => { calls++; return 99; })).toBe(readHostLogicalProcessors(env));
    }
    expect(calls).toBe(0);
    expect(readHostLogicalProcessorsFor('linux', {}, () => 12)).toBe(12);
    expect(readHostLogicalProcessorsFor('linux', { NUMBER_OF_PROCESSORS: '3' }, () => 12)).toBe(12);
    for (const bad of [0, -1, 2.5, NaN, Infinity]) expect(readHostLogicalProcessorsFor('linux', { NUMBER_OF_PROCESSORS: '3' }, () => bad)).toBeNull();
    expect(readHostLogicalProcessorsFor('linux', {}, () => { throw new Error(); })).toBeNull();
  });
  const root = '/srv/x/node_modules/onnxruntime-node/bin/napi-v6/linux/x64';
  const manifest: NativeInferenceBuild = { resolution: 'manifest_resolved', package: 'onnxruntime-node',
    packageVersion: '1.24.3', artifactRelativePath: 'bin/napi-v6/linux/x64/onnxruntime_binding.node', os: 'linux', arch: 'x64', abi: 6 };
  const unavailable = { resolution: 'not_applicable', reason: 'loader_view_unavailable' } as const;
  const view = (sharedObjects: readonly string[] | null, over: LoadedNativeView = {}): LoadedNativeView =>
    ({ platform: 'linux', arch: 'x64', sharedObjects, fileBytes: () => 123, ...over });
  test('Linux exact SONAME/case/path and ambiguity controls discriminate the old matcher', () => {
    const binding = `${root}/onnxruntime_binding.node`, library = `${root}/libonnxruntime.so.1`;
    expect(resolveLoadedNativeInferenceBuild(manifest, view([binding, binding, library]))).toMatchObject({ resolution: 'load_resolved', manifestAgrees: true });
    for (const wrong of [`${root}/libonnxruntime.so`, `${root}/LIBONNXRUNTIME.SO.1`, `${root}/onnxruntime.dll`]) {
      expect(resolveLoadedNativeInferenceBuild(manifest, view([binding, wrong]))).toEqual(unavailable);
    }
    expect(resolveLoadedNativeInferenceBuild(manifest, view([binding, library, `${root}/LIBONNXRUNTIME.SO.1`])).resolution).toBe('load_resolved');
    expect(resolveLoadedNativeInferenceBuild(manifest, view([binding, library, `/other/node_modules/onnxruntime-node/libonnxruntime.so.1`]))).toEqual(unavailable);
    expect(resolveLoadedNativeInferenceBuild(manifest, view([binding.replace('node_modules', 'Node_Modules'), library.replace('node_modules', 'Node_Modules')]))).toEqual(unavailable);
  });
  test('Windows matching remains case-insensitive/backslash-aware; unavailable is not relabelled', () => {
    const win = 'C:\\w\\node_modules\\onnxruntime-node\\bin\\napi-v6\\win32\\x64';
    const mapped = [`${win}\\onnxruntime_binding.node`, `${win}\\ONNXRUNTIME.DLL`];
    const winManifest: NativeInferenceBuild = { ...manifest, os: 'windows', artifactRelativePath: 'bin/napi-v6/win32/x64/onnxruntime_binding.node' };
    expect(resolveLoadedNativeInferenceBuild(winManifest, view(mapped, { platform: 'win32' }))).toMatchObject({ resolution: 'load_resolved', manifestAgrees: true });
    expect(resolveLoadedNativeInferenceBuild(winManifest, view(mapped.map(p => p.replaceAll('\\', '/')), { platform: 'win32' })).resolution).toBe('load_resolved');
    expect(resolveLoadedNativeInferenceBuild(manifest, view(null))).toEqual(unavailable);
    expect(resolveLoadedNativeInferenceBuild(manifest, view([`${root}/onnxruntime_binding.node`, `${root}/libonnxruntime.so.1`], { fileBytes: () => null }))).toEqual(unavailable);
  });
});

describe('CP-stm-093 B provider defaults are resolved, never generated', () => {
  function layout() {
    const root = createIsolatedTestDir('cp093-default-');
    const configHome = join(root, 'config'), project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    const global = join(configHome, 'opencode', 'sams.json');
    const read = (platform: string, extra: Record<string, string> = {}) => resolveConfig(project,
      { XDG_CONFIG_HOME: configHome, HOME: join(root, 'home'), ...extra }, platform).embedding_broker_execution_provider;
    return { root, global, project, read };
  }
  test('one generated/backfilled file yields Linux CPU and Windows WebGPU without a stored pin', () => {
    // CP-stm-106 G1 option 3 (Principal's ruling): the default follows this build's static platform capability
    // (embedding/mode.ts). Linux (until CP-093 C1) and macOS have no GPU binding, so their default is the explicit
    // CPU-only space; Windows has one, so GPU-only. macOS changes from webgpu to cpu under that rule.
    expect(defaultEmbeddingBrokerExecutionProvider('linux')).toBe('cpu');
    expect(defaultEmbeddingBrokerExecutionProvider('win32')).toBe('webgpu');
    expect(defaultEmbeddingBrokerExecutionProvider('darwin')).toBe('cpu');
    const l = layout();
    expect(l.read('linux')).toBe('cpu');
    expect(l.read('win32')).toBe('webgpu');
    const generated = JSON.parse(readFileSync(l.global, 'utf8'));
    expect(generated.embedding_broker_enabled).toBe(true);
    expect(generated.embedding_broker_idle_shutdown_ms).toBe(300000);
    expect(generated).not.toHaveProperty('embedding_broker_execution_provider');
    const fresh = join(l.root, 'fresh.json');
    createDefaultSamsConfig(fresh);
    const pinned = { ...JSON.parse(readFileSync(fresh, 'utf8')), embedding_broker_execution_provider: 'webgpu' };
    writeFileSync(fresh, JSON.stringify(pinned));
    const before = readFileSync(fresh);
    backfillConfigDefaults(fresh);
    expect(readFileSync(fresh).equals(before)).toBe(true);
  });
  test('historical pins, precedence and malformed protections stay; typos fall back to each OS default', () => {
    const l = layout();
    l.read('linux');
    writeFileSync(l.global, JSON.stringify({ embedding_broker_execution_provider: 'webgpu' }));
    expect(l.read('linux')).toBe('webgpu');
    const custom = join(l.root, 'custom'); mkdirSync(custom);
    writeFileSync(join(custom, 'sams.json'), JSON.stringify({ embedding_broker_execution_provider: 'cpu' }));
    expect(l.read('linux', { OPENCODE_CONFIG_DIR: custom })).toBe('cpu');
    // CP-stm-106 P1: embedding mode is a computer setting; a project layer no longer overrides the custom layer.
    writeFileSync(join(l.project, 'sams.json'), JSON.stringify({ embedding_broker_execution_provider: 'webgpu' }));
    expect(l.read('linux', { OPENCODE_CONFIG_DIR: custom })).toBe('cpu');
    writeFileSync(l.global, '{}');
    writeFileSync(join(l.project, 'sams.json'), '{"embedding_broker_execution_provider":"auto"}');
    expect(l.read('linux')).toBe('cpu'); expect(l.read('win32')).toBe('webgpu');
    writeFileSync(join(l.project, 'sams.json'), '{malformed');
    expect(l.read('linux')).toBe('cpu');
    expect(readFileSync(join(l.project, 'sams.json'), 'utf8')).toBe('{malformed');
  });
});
