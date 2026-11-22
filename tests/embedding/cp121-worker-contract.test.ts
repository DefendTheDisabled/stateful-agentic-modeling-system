import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LLAMA_CPP_BUILD_LINUX, LLAMA_CPP_FILES_LINUX, llamaBuildFor, llamaRuntimeArtifacts, llamaServerExecutable } from '../../src/core/model-artifacts.js';
import { buildLlamaComparedCore, isLlamaComparedCore } from '../../src/embedding/broker/llama-profile.js';
import { LlamaFailure, llamaEnvironment, llamaPropsMatch, linuxLlamaSetupCause, checkLlamaSystemConfig,
  requireLlamaBinding, ServerOutput } from '../../src/embedding/broker/llama-native.js';
import { LLAMA_SETUP_CAUSES, parseLlamaFailureLine } from '../../src/embedding/broker/gpu-incidents.js';
import { writeSpaceRefusal, readSpaceRefusal } from '../../src/embedding/broker/space-refusal.js';
import { modelSetupRefusedText } from '../../src/embedding/visibility.js';
import { LINUX_SERVER_GUARDED_SCHEMA, LINUX_SERVER_RELEASE_SCHEMA, encodeServerGo, encodeServerGuarded,
  parseServerGo, parseServerGuarded, serverGoMatches, type LinuxServerGoFrame, type LinuxServerGuardedFrame } from '../../src/embedding/broker/protocol.js';

const root = mkdtempSync(join(tmpdir(), 'cp121-a2-contract-'));
const go: LinuxServerGoFrame = { schema: LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go', workerGeneration: 'a'.repeat(32),
  bootId: '12345678-1234-1234-1234-123456789abc', uid: 1000, pidNamespace: { device: '4', inode: '4026531836' },
  server: { pid: 20, startTicks: '12345' }, worker: { pid: 10, startTicks: '12340' } };
const guarded: LinuxServerGuardedFrame = { ...go, schema: LINUX_SERVER_GUARDED_SCHEMA, type: 'server_guarded',
  guardPolicy: 'linux-x64-llama-server/1', guards: { parentDeathSignal: 9, noNewPrivileges: true, coreLimit: 1, seccompFilters: 2 } };
test('Linux server frames: exact finite schemas, round trips, uint64 limits and identity correlation', () => {
  expect(parseServerGo(encodeServerGo(go))).toEqual(go);
  expect(parseServerGuarded(encodeServerGuarded(guarded))).toEqual(guarded);
  expect(parseServerGo(encodeServerGuarded(guarded))).toBeNull();
  for (const change of [{ workerGeneration: 'B'.repeat(32) }, { uid: -1 }, { worker: { pid: 0, startTicks: '1' } },
    { server: { pid: 20, startTicks: '18446744073709551616' } }, { pidNamespace: { device: '4', inode: '0' } }, { extra: true }]) {
    expect(parseServerGo(JSON.stringify({ ...go, ...change }))).toBeNull();
    expect(parseServerGuarded(JSON.stringify({ ...guarded, ...change }))).toBeNull();
  }
  expect(parseServerGo(JSON.stringify(go).replace('"type":', '"uid":1000,"type":'))).toBeNull();
  expect(parseServerGuarded(JSON.stringify({ ...guarded, guards: { ...guarded.guards, seccompFilters: 1 } }))).toBeNull();
  expect(parseServerGuarded(JSON.stringify({ ...guarded, guardPolicy: 'linux-x64-worker/1' }))).toBeNull();
  expect(serverGoMatches(go, guarded)).toBe(true);
  for (const change of [{ workerGeneration: 'b'.repeat(32) }, { bootId: '22345678-1234-1234-1234-123456789abc' }, { uid: 1001 },
    { pidNamespace: { ...go.pidNamespace, inode: '4026531837' } }, { server: { ...go.server, startTicks: '12346' } },
    { worker: { ...go.worker, startTicks: '12341' } }]) expect(serverGoMatches({ ...go, ...change }, guarded)).toBe(false);
});
test('Linux pins/selectors and exact local profiles; Windows profile bytes stay at 34fe8b3d', () => {
  expect(llamaBuildFor('linux')).toBe(LLAMA_CPP_BUILD_LINUX);
  expect(LLAMA_CPP_BUILD_LINUX.directory).toBe('llama.cpp/b11811-ubuntu-cuda-13.4-x64');
  expect(llamaRuntimeArtifacts('linux')).toBe(LLAMA_CPP_FILES_LINUX);
  expect(LLAMA_CPP_FILES_LINUX).toHaveLength(36); // 35 provisional + libggml-rpc.so measured by G1 R3
  expect(new Set(LLAMA_CPP_FILES_LINUX.map(f => f.path)).size).toBe(36);
  expect(llamaServerExecutable(root, 'linux')).toEndWith('llama-server');
  for (const unit of [1, 2, 4, 8] as const) {
    const windows = buildLlamaComparedCore(unit, 'win32'), linux = buildLlamaComparedCore(unit, 'linux');
    expect(isLlamaComparedCore(windows, 'win32')).toBe(true); expect(isLlamaComparedCore(linux, 'linux')).toBe(true);
    expect(isLlamaComparedCore(windows, 'linux')).toBe(false); expect(isLlamaComparedCore(linux, 'win32')).toBe(false);
    expect(isLlamaComparedCore({ ...linux, engineBinarySha256: windows.engineBinarySha256 }, 'linux')).toBe(false);
  }
  expect(createHash('sha256').update(JSON.stringify(buildLlamaComparedCore(1, 'win32'))).digest('hex'))
    .toBe('2c0d6807f23a3aad2cec4f898102684e77db14a536c0355ea813ae90a94174c4');
});
test('Linux environment is exact, props paths case-sensitive; incumbent Windows folds case', () => {
  expect(llamaEnvironment('/empty', 'key', { PATH: '/hostile', LD_PRELOAD: '/hostile', CUDA_VISIBLE_DEVICES: '1' }, 'linux'))
    .toEqual({ HOME: '/empty', XDG_CONFIG_HOME: '/empty', LLAMA_API_KEY: 'key' });
  const props = { model_path: '/M/Model.gguf', total_slots: 1, default_generation_settings: { n_ctx: 4096 },
    build_info: 'b11811-dfeea520', ui: false, endpoint_slots: false, endpoint_metrics: false };
  expect(llamaPropsMatch(props, '/M/Model.gguf', buildLlamaComparedCore(1, 'linux'))).toBe(true);
  expect(llamaPropsMatch(props, '/M/model.gguf', buildLlamaComparedCore(1, 'linux'))).toBe(false);
  expect(llamaPropsMatch(props, '/M/model.gguf', buildLlamaComparedCore(1, 'win32'))).toBe(true);
});
test('Closed setup refusal vocabulary round-trips, never GPU incidents or free-text status', async () => {
  for (const cause of ['system_config', 'runtime_library', 'binding_not_admitted'] as const) {
    expect(LLAMA_SETUP_CAUSES).toContain(cause);
    const failure = new LlamaFailure('model_setup_refused', cause);
    expect(parseLlamaFailureLine(failure.stderrLine())?.kind).toBe('model_setup_refused');
    writeSpaceRefusal(root, { kind: 'model_setup_refused', cause, totalMiB: null, needMiB: null }, Date.now(), []);
    expect(readSpaceRefusal(root)?.cause).toBe(cause);
  }
  expect(parseLlamaFailureLine('worker: llama_failure=model_setup_refused cause=raw_secret\n')).toBeNull();
  // Admitted since G1; the unadmitted refusal is exercised on an unadmitted loader (a2 actor wire_admission,
  // composed actor 'unadmitted').
  expect(() => requireLlamaBinding(buildLlamaComparedCore(1, 'linux'))).not.toThrow();
  expect(() => requireLlamaBinding(buildLlamaComparedCore(1, 'win32'))).not.toThrow();
  expect(modelSetupRefusedText('Qwen3-8B', 'binding_not_admitted')).toBe('This SAMS build has not admitted an 8B binding for this computer. Meaning search with the 8B is unavailable on this computer until an update admits it; set embedding mode to processor to use meaning search meanwhile.');
  await checkLlamaSystemConfig(join(root, 'absent'));
  writeFileSync(join(root, 'config.ini'), 'public fixture');
  for (const path of [join(root, 'config.ini'), `${root}\0uncheckable`]) {
    const error = await checkLlamaSystemConfig(path).catch(e => e);
    expect(error).toBeInstanceOf(LlamaFailure); expect(error.cause).toBe('system_config');
  }
});
test('Linux loader and system-config classifiers discriminate ordinary output and preserve Windows classification', () => {
  for (const text of ["loader: error while loading shared libraries: libgomp.so.1: not found",
    "version `GLIBC_2.38' not found", "version 'GLIBCXX_3.4.32' not found"]) {
    expect(linuxLlamaSetupCause(text, 'linux')).toBe('runtime_library');
    expect(linuxLlamaSetupCause(text, 'win32')).toBeNull();
    const output = new ServerOutput(1, 'linux');
    expect(() => output.feed(Buffer.from(text))).toThrow('model_setup_refused');
  }
  expect(linuxLlamaSetupCause('using config file: /public/config.ini', 'linux')).toBe('system_config');
  expect(linuxLlamaSetupCause('CUDA0: public GPU (16000 MiB, 12000 MiB free)', 'linux')).toBeNull();
});
test.skipIf(process.platform !== 'win32')('Windows executed launch seam preserves argv, environment, stdio and zero Linux loads', async () => {
  const c = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/cp121-windows-launch-actor.ts')],
    { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BUN_BE_BUN: '1' } });
  const output = new Response(c.stdout).text(), error = new Response(c.stderr).text(); expect(await c.exited, await error).toBe(0);
  expect(await output).toContain('windows launch seam unchanged; zero Linux native loads');
});
