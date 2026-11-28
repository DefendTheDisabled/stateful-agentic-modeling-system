/** Windows T9: actual factory/context/client/elector data path; fake ONNX bytes and custody handles, no model execution. */
import { plugin } from 'bun';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
plugin({ name: 'cp122-expose-existing-client-projection', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]broker[/\\]client\.ts$/ }, async args => {
    const code = await Bun.file(args.path).text(); assert.equal(code.split('function supervisorSpawnConfig(').length, 2);
    return { contents: code + '\nexport { supervisorSpawnConfig as cp122TestSpawnConfig };\n', loader: 'ts' };
  });
} });
for (const name of ['spawn', 'spawnSync']) Object.defineProperty(Bun, name, { value: () => { throw new Error('CONFIG_FORBIDS_PROCESS_EXECUTION'); } });
const { createEmbeddingProvider } = await import('../../src/write/embedding.js');
const { resolveConfig } = await import('../../src/plugin/config.js');
const { GPU_DETECTION_SCHEMA } = await import('../../src/embedding/default-selection.js');
const { windowsMachineId } = await import('../../src/embedding/gpu-identity.js');
const { QWEN3_8B_SPACE, NOMIC_GPU_SPACE_LABEL } = await import('../../src/embedding/vector-space.js');
const { providerForSpace } = await import('../../src/embedding/space-query.js');
const { composeSpaceBroker } = await import('../../src/embedding/broker/space-broker.js');
const { MODEL_CLOSURE_FOR_BINDING } = await import('../../src/embedding/broker/execution-profile.js');
const { qualifyBrokerInterpreter } = await import('../../src/embedding/broker/launch.js');
const { createSupervisorSpawn } = await import('../../src/embedding/broker/election.js');
const { parseSupervisorArguments } = await import('../../src/embedding/broker/supervisor.js');
const { cp122TestSpawnConfig } = await import('../../src/embedding/broker/client.js') as any;
const root = process.cwd(), project = join(root, 'project'), configDir = join(root, 'config', 'opencode'), runtime = join(root, 'state', 'ACF', 'sams', 'broker');
for (const path of [project, configDir, runtime]) mkdirSync(path, { recursive: true });
writeFileSync(join(configDir, 'sams.json'), JSON.stringify({ embedding_broker_execution_provider: 'webgpu', embedding_gpu_space: NOMIC_GPU_SPACE_LABEL }));
writeFileSync(join(runtime, 'gpu-detection.json'), JSON.stringify({ schema: GPU_DETECTION_SCHEMA, machineId: windowsMachineId(),
  measuredAtMs: 1000, measuredBootId: '11111111-1111-1111-1111-111111111111', measuredBuild: 'b11811',
  devices: [{ backend: 'CUDA', index: 0, name: 'Public configured GPU', vendor: 'NVIDIA', deviceType: null, totalMiB: 16311 }] }));
const config = resolveConfig(project, { XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') }, 'win32');
assert.equal(config.embedding_gpu_space, NOMIC_GPU_SPACE_LABEL); // the runbook override wins, while pins still receive the device
const modelsRoot = join(root, 'fake-models');
const files = new Set(['tokenizer.json', 'tokenizer_config.json', ...[...MODEL_CLOSURE_FOR_BINDING.values()].flat()]);
for (const file of files) {
  const path = join(modelsRoot, 'nomic-ai', 'nomic-embed-text-v1.5', file); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `FAKE MODEL-FREE CLOSURE FILE: ${file}`);
}
const pair = createEmbeddingProvider(config, { modelsRoot });
assert.equal(pair.foreground.embeddingDefaultSelection, config.embedding_default_selection);
const contexts = (globalThis as any)[Symbol.for('dtd.sams.embedding-space-contexts')] as WeakMap<object, any>;
const options = contexts.get(pair.foreground); assert(options); assert.equal(contexts.get(pair.background), options);
assert.equal(options.gpuTimingRoot, runtime); assert.equal(options.llamaSelection.deviceName, 'Public configured GPU');
assert(Object.isFrozen(options.llamaSelection));
assert(providerForSpace(pair.foreground, QWEN3_8B_SPACE.spaceId).provider);
const engine = composeSpaceBroker(QWEN3_8B_SPACE, options); assert(engine.ok);
const autoStart = (engine.composition.client as any).deps.autoStart;
assert.equal(autoStart.gpuTimingRoot, runtime); assert.equal(autoStart.llamaSelection.deviceName, 'Public configured GPU');
const stream = (value = '') => new ReadableStream<Uint8Array>({ start(c) { if (value) c.enqueue(Buffer.from(value)); c.close(); } });
const proof = await qualifyBrokerInterpreter({ buildIdentity: autoStart.buildIdentity, spawn: request => ({
  stdout: stream(JSON.stringify({ schema: 'sams.broker.interpreter/1', challenge: request.commandLine.at(-1), bun: Bun.version,
    platform: process.platform, arch: process.arch, mode: 'bun-script', conditions: ['browser'] })), stderr: stream(), exited: Promise.resolve(0),
  kill() { throw new Error('no real child exists'); },
}) });
assert(proof.ok);
const spawnConfig = cp122TestSpawnConfig(autoStart, proof.proof); assert.equal(spawnConfig.gpuTimingRoot, runtime);
let captured: readonly string[] | null = null;
const fakeCustody: any = { platform: 'win32', deriveTreeAddress: async () => ({ ok: true, value: null }),
  spawnCustodiedSupervisor: async (spec: any) => { captured = spec.arguments; return { ok: true, value: { dispose: async () => {} } }; } };
// SAMS-01: an election spawns only into a runtime folder it has qualified, so the folder exists; the launch makes R\run without recursion.
mkdirSync(join(root, 'fake-elector'));
await createSupervisorSpawn(spawnConfig, fakeCustody)({ endpoint: 'public-fake-endpoint', runtimeDirectory: join(root, 'fake-elector'), executionProvider: 'llamacpp-cuda' });
assert(captured); const args = captured as readonly string[];
const supervisor = parseSupervisorArguments(args.slice(args.indexOf('--runtime-dir'))); assert(supervisor.ok);
assert.equal(supervisor.value.gpuTimingRoot, runtime); assert.deepEqual(supervisor.value.llamaSelection, autoStart.llamaSelection);
console.log(JSON.stringify({ configurationTransport: 'PASS', mode: config.embedding_mode, space: config.embedding_gpu_space }));
