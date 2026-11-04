/** Executed source mutants, isolated loader; no worktree writes or release bypass. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withoutCp121LinuxAdmission } from './cp121-linux-binding.js';
const mutation = process.argv[2] ?? 'control';
const mutations: Record<string, [string, string, string]> = {
  profile_os: ['llama-profile.ts', "os: platform === 'linux' ? 'linux' : 'windows'", "os: 'windows'"],
  windows_profile: ['llama-profile.ts', "batchSize: 2048, microBatchSize: 2048, os:", "batchSize: 1024, microBatchSize: 2048, os:"],
  windows_pins: ['model-artifacts.ts', '804f5312996f54cc0740cf0758a57e2ab13d8baaf5e1d473adcab521f8cbb727', '004f5312996f54cc0740cf0758a57e2ab13d8baaf5e1d473adcab521f8cbb727'],
  path_case: ['llama-native.ts', "profile.os === 'linux' ? resolve(value) : resolve(value).toLowerCase()", 'resolve(value).toLowerCase()'],
  env_leak: ['llama-native.ts', "return { HOME: configRoot, XDG_CONFIG_HOME: configRoot, LLAMA_API_KEY: key };", "return { HOME: configRoot, XDG_CONFIG_HOME: configRoot, LLAMA_API_KEY: key, PATH: source.PATH! };"],
  wire_admission: ['llama-native.ts', "!admittedBindings('gpu').includes('llamacpp-cuda-linux/q8_0')", "!admittedBindings('gpu').includes('llamacpp-cuda/q8_0')"],
  cause_missing: ['gpu-incidents.ts', "'runtime_library', 'binding_not_admitted'] as const", "'runtime_library'] as const"],
  config_ignored: ['llama-native.ts', "if (/using config file:/i.test(text)) return 'system_config';", "if (/using config file:/i.test(text)) return null;"],
  loader_ignored: ['llama-native.ts', ".test(text)) return 'runtime_library';", '.test(text)) return null;'],
  generation_ignored: ['protocol.ts', 'return go.workerGeneration === expected.workerGeneration && go.bootId === expected.bootId', 'return go.bootId === expected.bootId'],
  guard_count: ['protocol.ts', '(o.guards.seccompFilters as number) < 2', '(o.guards.seccompFilters as number) < 1'],
};
const change = mutations[mutation]; let installed = false;
assert(mutation === 'control' || change, 'known source mutant');
// wire_admission discriminates only against an unadmitted table: production admits the Linux row since G1,
// and the mutant's Windows label is admitted too. None of this actor's other invariants reads admission.
plugin({ name: 'cp121-a2-unadmitted-table', setup(build) { build.onLoad({ filter: /[/\\]binding-admissions\.ts$/ }, async args =>
  ({ contents: withoutCp121LinuxAdmission(await Bun.file(args.path).text()), loader: 'ts' })); } });
if (change) plugin({ name: `cp121-a2-${mutation}`, setup(build) {
  build.onLoad({ filter: new RegExp(change[0].replaceAll('.', '[.]') + '$') }, async args => {
    const source = await Bun.file(args.path).text(); assert.equal(source.split(change[1]).length, 2, 'unique mutation anchor');
    installed = true; return { contents: source.replace(change[1], change[2]), loader: 'ts' };
  });
} });
const profile = await import('../../src/embedding/broker/llama-profile.js');
const native = await import('../../src/embedding/broker/llama-native.js');
const artifacts = await import('../../src/core/model-artifacts.js');
const incident = await import('../../src/embedding/broker/gpu-incidents.js');
const protocol = await import('../../src/embedding/broker/protocol.js');
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
assert.equal(profile.buildLlamaComparedCore(1, 'linux').os, 'linux', 'profile_os');
assert.equal(hash([artifacts.LLAMA_CPP_BUILD, artifacts.LLAMA_CPP_ARCHIVES, artifacts.LLAMA_CPP_FILES, artifacts.QWEN3_8B_GGUF]),
  'a285b9977d7ae42354bdf0debc9a56e8c5e771e5d671655a1ed4755753c864c6', 'windows_pins');
assert.equal(hash(profile.buildLlamaComparedCore(1, 'win32')), '2c0d6807f23a3aad2cec4f898102684e77db14a536c0355ea813ae90a94174c4', 'windows_profile');
const props = { model_path: '/M/Model.gguf', total_slots: 1, default_generation_settings: { n_ctx: 4096 }, build_info: 'b11811-dfeea520',
  ui: false, endpoint_slots: false, endpoint_metrics: false };
assert.equal(native.llamaPropsMatch(props, '/M/model.gguf', profile.buildLlamaComparedCore(1, 'linux')), false, 'path_case');
assert.deepEqual(native.llamaEnvironment('/empty', 'key', { PATH: '/hostile' }, 'linux'), { HOME: '/empty', XDG_CONFIG_HOME: '/empty', LLAMA_API_KEY: 'key' }, 'env_leak');
assert.throws(() => native.requireLlamaBinding(profile.buildLlamaComparedCore(1, 'linux')), /model_setup_refused/, 'wire_admission');
assert(incident.LLAMA_SETUP_CAUSES.includes('binding_not_admitted'), 'cause_missing');
assert.equal(native.linuxLlamaSetupCause('using config file: /public/config.ini', 'linux'), 'system_config', 'config_ignored');
assert.equal(native.linuxLlamaSetupCause('error while loading shared libraries: libgomp.so.1', 'linux'), 'runtime_library', 'loader_ignored');
const go = { schema: protocol.LINUX_SERVER_RELEASE_SCHEMA, type: 'server_go' as const, workerGeneration: 'a'.repeat(32), uid: 1000,
  bootId: '12345678-1234-1234-1234-123456789abc', pidNamespace: { device: '4', inode: '42' },
  server: { pid: 20, startTicks: '30' }, worker: { pid: 10, startTicks: '20' } };
assert.equal(protocol.serverGoMatches({ ...go, workerGeneration: 'b'.repeat(32) }, go), false, 'generation_ignored');
assert.equal(protocol.parseServerGuarded(JSON.stringify({ ...go, schema: protocol.LINUX_SERVER_GUARDED_SCHEMA, type: 'server_guarded',
  guardPolicy: 'linux-x64-llama-server/1', guards: { parentDeathSignal: 9, noNewPrivileges: true, coreLimit: 1, seccompFilters: 1 } })), null, 'guard_count');
if (change) assert(installed, 'source mutant must actually load');
console.log(JSON.stringify({ mutation, verdict: 'all invariants held' }));
