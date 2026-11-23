/** Actual client/election/supervisor/worker/shim/HTTP route with PUBLIC FIXTURE bytes. NOT G1. */
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { installComposedSource, type ComposedFixture } from './cp121-composed-source.js';
import { QI1_QUERY_INSTRUCTION } from '../../src/embedding/text-preparation.js';
import { buildCurrentIsolatedChildEnvironment } from '../isolation/harness.js';
const mode = process.argv[2] ?? 'serve';
assert(['serve', 'unadmitted', 'system_config', 'config_output', 'runtime_library', 'libgomp', 'device', 'nomic', 'stop_start', 'stray_library',
  'native-timeout', 'native-null', 'native-early', 'native-packet', 'native-xattr-probe', 'native-xattr-server',
  'native-wsl-short', 'native-wsl-enough', 'native-wsl-unreadable', 'native-wsl-native'].includes(mode));
const root = mkdtempSync(join(tmpdir(), `cp121-composed-${mode}-`)), modelsRoot = join(root, 'models');
writeFileSync(join(root, 'OWNER'), 'CP121 A3 model-free fixture; NOT real model, CUDA execution or admission evidence\n');
const build = 'llama.cpp/b11811-ubuntu-cuda-13.4-x64', ggufPath = 'Qwen/Qwen3-Embedding-8B-GGUF/Qwen3-Embedding-8B-Q8_0.gguf';
const exe = join(modelsRoot, build, 'llama-server'), model = join(modelsRoot, ggufPath);
mkdirSync(dirname(exe), { recursive: true, mode: 0o700 }); mkdirSync(dirname(model), { recursive: true, mode: 0o700 });
writeFileSync(model, 'CP121 PUBLIC MODEL-FREE GGUF FIXTURE\n');
const stamp = (path: string) => ({ path, bytes: statSync(join(modelsRoot, path)).size,
  sha256: createHash('sha256').update(readFileSync(join(modelsRoot, path))).digest('hex') });
if (mode === 'device' || mode === 'libgomp') {
  assert(process.env.SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE, 'explicit CPU-only bundle required');
  cpSync(process.env.SAMS_TEST_LLAMA_LINUX_CPU_BUNDLE!, dirname(exe), { recursive: true, dereference: true });
  // Scope the no-system-libgomp distro fixture to this COPY. Present-copy/device
  // is the positive loader control; the libgomp case differs only by removing it.
  const lib = join(dirname(exe), 'libggml-base.so.0'), bytes = readFileSync(lib);
  const phoff = Number(bytes.readBigUInt64LE(32)), phsize = bytes.readUInt16LE(54), phnum = bytes.readUInt16LE(56);
  let changed = false;
  for (let i = 0; i < phnum; i++) { const ph = phoff + i * phsize; if (bytes.readUInt32LE(ph) !== 2) continue;
    const off = Number(bytes.readBigUInt64LE(ph + 8)), size = Number(bytes.readBigUInt64LE(ph + 32));
    for (let d = off; d < off + size; d += 16) if (bytes.readBigUInt64LE(d) === 0x6ffffff9n) {
      bytes.writeBigUInt64LE(0x6ffffffbn, d); bytes.writeBigUInt64LE(0x800n, d + 8); changed = true;
    }
  }
  assert(changed); writeFileSync(lib, bytes);
  if (mode === 'libgomp') unlinkSync(join(dirname(exe), 'libgomp.so.1'));
} else {
  copyFileSync(join(import.meta.dir, 'embedding-broker/cp121-fixture-server.py'), exe);
  if (mode === 'config_output' || mode === 'runtime_library') {
    const line = mode === 'config_output' ? 'using config file: /PUBLIC-FIXTURE/config.ini' : "version 'GLIBCXX_3.4.32' not found";
    writeFileSync(exe, `#!/usr/bin/python3\nimport sys\nprint(${JSON.stringify(line)}, file=sys.stderr)\nsys.exit(1)\n`);
  }
  chmodSync(exe, 0o755);
}
// Release item B (#3): the server's folder must hold exactly its pinned names, so this copy's bundle-local
// libgomp is pinned too; the libgomp case still removes it before stamping.
const fixture: ComposedFixture = { admission: mode !== 'unadmitted', mutant: process.argv[3], gguf: stamp(ggufPath), runtime:
  readdirSync(dirname(exe)).filter(name => name === 'llama-server' || /\.so(?:\.|$)/.test(name))
    .map(name => stamp(`${build}/${name}`)), systemConfigPath: join(root, 'system-config.ini') };
if (mode === 'system_config') writeFileSync(fixture.systemConfigPath!, 'PUBLIC FIXTURE ONLY\n');
// Release item B (#3): an unpinned backend beside the server, written after the pins are stamped.
if (mode === 'stray_library') writeFileSync(join(dirname(exe), 'libggml-vulkan.so'), 'PUBLIC STRAY FIXTURE\n');
if (mode.startsWith('native-')) fixture.nativeAudit = mode;
if (mode === 'stop_start') fixture.mutant = 'stop-on-guarded';
writeFileSync(join(modelsRoot, 'cp121-fixture.json'), JSON.stringify(fixture));
const data = JSON.parse(readFileSync(join(import.meta.dir, '../../src/embedding/broker/llama-sentinels-data.json'), 'utf8'));
const sentinels: Record<string, number[]> = {};
for (const row of data.records) {
  const seed = row.seed + ' ', text = seed.repeat(Math.ceil(row.length / seed.length)).slice(0, row.length), bytes = Buffer.from(row.vectorBase64.join(''), 'base64');
  sentinels[(row.kind === 'query' ? QI1_QUERY_INSTRUCTION : '') + text] = Array.from({ length: 1024 }, (_, i) => bytes.readFloatLE(i * 4));
}
writeFileSync(join(dirname(model), 'cp121-sentinels.json'), JSON.stringify(sentinels));
if (mode === 'native-timeout') writeFileSync(join(dirname(model), 'cp121-trap-term'), root);
if (mode.startsWith('native-')) {
  const c = Bun.spawn([process.execPath, '--no-env-file', '--conditions=browser',
    join(import.meta.dir, 'embedding-broker/cp121-native-audit-parent.ts'), modelsRoot, root, mode, fixture.mutant ?? 'control'],
    { cwd: root, env: buildCurrentIsolatedChildEnvironment({ BUN_BE_BUN: '1' }), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
  assert.equal(code, 0, err + out); process.stdout.write(out); process.exit(0);
}
installComposedSource(modelsRoot);
const { composeSpaceBroker, spaceBrokerPrecondition } = await import('../../src/embedding/broker/space-broker.js');
const { QWEN3_8B_SPACE } = await import('../../src/embedding/vector-space.js');
const { LinuxCustody, LinuxChannel } = await import('../../src/embedding/broker/adapter-linux.js');
const { LinuxProcessReference } = await import('../../src/embedding/broker/linux-ownership.js');
const { readSpaceRefusal } = await import('../../src/embedding/broker/space-refusal.js');
const { embedDocumentAttributed, embedDocumentBatchAttributed } = await import('../../src/write/embedding.js');
if (mode === 'unadmitted') assert.equal(spaceBrokerPrecondition(QWEN3_8B_SPACE, { embeddingMode: 'gpu', modelsRoot }),
  'binding_not_admitted', 'CP122 early admission refusal; transport fixture separately tests the native guard');
const made = composeSpaceBroker(QWEN3_8B_SPACE, { embeddingMode: 'gpu', modelsRoot, runtimeRoot: join(root, 'R'),
  establishmentPatienceMs: 8000, idleShutdownMs: 15000,
  supervisorEntry: join(import.meta.dir, 'embedding-broker/cp121-composed-supervisor.ts'),
  workerEntry: join(import.meta.dir, 'embedding-broker/cp121-composed-worker.ts') });
assert(made.ok, 'actual Linux composition');
const { client, providers, runtimeDirectory } = made.composition, custody = new LinuxCustody(runtimeDirectory, 'llama');
const events: unknown[] = [];
(client as any).config.onDiagnostic = (event: unknown) => { events.push(event); };
const wait = async <T>(read: () => T | null, ms = 10000): Promise<T> => { const end = performance.now() + ms;
  while (performance.now() < end) { const value = read(); if (value !== null) return value; await Bun.sleep(5); } assert.fail(`FIXTURE expected record/death within bound: ${mode}`); };
try {
  if (mode === 'nomic') {
    const { qualifyLinuxRuntime } = await import('../../src/embedding/broker/linux-ownership.js');
    const { createSupervisorSpawn } = await import('../../src/embedding/broker/election.js');
    const { executingInterpreterProof } = await import('../../src/embedding/broker/launch.js');
    const dir = qualifyLinuxRuntime(join(root, 'nomic-R')).runtimeDirectory, cpu = new LinuxCustody(dir, 'cpu'), buildIdentity = 'cp121-fixture-nomic';
    const spawn = createSupervisorSpawn({ supervisorEntry: join(import.meta.dir, 'embedding-broker/cp121-composed-supervisor.ts'),
      workerEntry: join(import.meta.dir, 'embedding-broker/cp121-composed-worker.ts'), cacheRoot: modelsRoot,
      interpreterProof: executingInterpreterProof(import.meta.path, buildIdentity), buildIdentity, idleShutdownMs: 1000 }, cpu);
    try {
      await assert.rejects(() => spawn({ endpoint: new LinuxChannel(cpu, {}, '/tmp').freshEndpointName(), runtimeDirectory: dir, executionProvider: 'webgpu', supervisorGeneration: 1 }), /linux_provider_unqualified/);
      assert.equal(existsSync(join(dir, 'linux-ownership')), false, 'FIXTURE refused nomic before supervisor publication');
      console.log(JSON.stringify({ fixture: true, mode, refused: 'linux_provider_unqualified' }));
    } finally {
      const lock = cpu.acquireLease(); assert(lock.status === 'held');
      try { assert(await cpu.repair(3000)); } finally { lock.release(); }
    }
  } else {
  const scalar = await embedDocumentAttributed(providers.foreground, 'public state fixture');
  if (mode === 'stop_start') {
    assert.equal(scalar.vector, null); assert.equal(readSpaceRefusal(runtimeDirectory), null, 'stopped_start_not_sticky');
    const error = await wait(() => { const path = join(modelsRoot, 'cp121-worker-error'); return existsSync(path) ? readFileSync(path, 'utf8') : null; });
    assert(error.includes('gpu_incident') && !error.includes('model_setup_refused'), 'stopped_start_is_transient');
    console.log(JSON.stringify({ fixture: true, mode, classification: 'gpu_incident', setupRefusal: false }));
  } else {
  if (mode !== 'serve') {
    assert.equal(scalar.vector, null, 'FIXTURE refused before service');
    const refused = await wait(() => readSpaceRefusal(runtimeDirectory));
    assert.equal(refused.kind, 'model_setup_refused', 'FIXTURE setup refusal, not GPU incident');
    assert.equal(refused.cause, mode === 'unadmitted' ? 'binding_not_admitted' : mode === 'system_config' || mode === 'config_output' ? 'system_config'
      : mode === 'device' ? 'device' : mode === 'stray_library' ? 'artifact' : 'runtime_library', 'FIXTURE composed refusal cause');
    const firstRefusal = readFileSync(join(runtimeDirectory, 'space-refusal'), 'utf8');
    assert.equal((await embedDocumentAttributed(providers.foreground, 'same deterministic refusal')).vector, null);
    assert.equal(readFileSync(join(runtimeDirectory, 'space-refusal'), 'utf8'), firstRefusal, 'deterministic_refusal_stays_sticky');
    const { modelSetupRefusedText } = await import('../../src/embedding/visibility.js');
    const linuxText = modelSetupRefusedText('Qwen3-8B', refused.cause);
    assert(!linuxText.includes('Windows System log'), 'FIXTURE Linux composed wording');
    if (mode === 'unadmitted') assert(linuxText.includes('set embedding mode to processor'), 'FIXTURE explicit mode has a processor exit');
    // CP-stm-097 B 8.2: an artifact refusal is this computer's setup, worded on every platform as missing or different
    // files or another entry in the engine folder, with model setup as the action.
    else if (refused.cause === 'artifact') assert(linuxText.includes('its engine folder holds another entry')
      && linuxText.includes('sams_model_setup'), 'FIXTURE actionable closed Linux text');
    else {
      assert(linuxText.includes('no nomic GPU fallback'), 'FIXTURE no outage downgrade');
      assert(linuxText.includes(refused.cause === 'system_config' ? '/etc/llama.cpp/config.ini'
        : refused.cause === 'device' ? '/dev/dxg' : 'GLIBCXX_3.4.32'), 'FIXTURE actionable closed Linux text');
    }
    console.log(JSON.stringify({ fixture: true, mode, refusal: refused.cause, linuxText, schema: custody.readOwnership().status, runtimeDirectory }));
  } else {
    assert(scalar.vector, 'FIXTURE real startup returned vector');
    const batch = await embedDocumentBatchAttributed(providers.foreground, ['public file fixture', 'public session fixture', 'ordered third fixture']);
    assert.deepEqual(batch.bindings, ['llamacpp-cuda-linux/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-cuda-linux/q8_0']);
    for (const [i, text] of ['public file fixture', 'public session fixture', 'ordered third fixture'].entries()) {
      const at = createHash('sha256').update(text).digest().readUInt16LE() % 1024;
      assert.equal(batch.vectors[i]?.[at], 1, 'FIXTURE ordered batch association');
    }
    await (await import('./cp121-fixture-provenance.js')).fixtureProvenance(scalar, batch, client.expectedProfile().model);
    const owner = custody.readOwnership(); assert(owner.status === 'ok' && owner.record.server, 'FIXTURE /2 serving owner');
    assert.equal(owner.record.phase, 'serving');
    const sup = LinuxProcessReference.capture(custody.scope, owner.record.supervisor); assert(sup.status === 'live');
    try { assert(await sup.reference.terminate(2000)); } finally { sup.reference.close(); }
    // Real next client recovery/election must prove all three dead and issue a
    // later generation. No fake exchange, connection, monitor or worker result.
    await wait(() => { const c = LinuxProcessReference.capture(custody.scope, owner.record.server!);
      if (c.status === 'live') c.reference.close(); return c.status === 'dead' ? true : null; });
    let next: any = null;
    const end = performance.now() + 15000;
    do { next = await embedDocumentAttributed(providers.foreground, 'after fixture supervisor death'); if (!next.vector) await Bun.sleep(20); }
    while (!next.vector && performance.now() < end);
    assert(next.vector, 'FIXTURE recovery successor serves');
    const successor = custody.readOwnership(); assert(successor.status === 'ok');
    assert(successor.record.supervisorGeneration > owner.record.supervisorGeneration, 'FIXTURE later election');
    console.log(JSON.stringify({ fixture: true, mode, provenance: ['state', 'files', 'sessions'], nativeSentinels: 'fixture replay only',
      owner: owner.record, successor: successor.record, repairTrace: client.lastRepairTrace(), runtimeDirectory }));
  }
  }
  }
} catch (error) {
  const metadata: Record<string, unknown> = {};
  for (const name of ['diagnostics', 'linux-startup', 'space-refusal', 'cp121-supervisor-error']) {
    try { const text = readFileSync(join(runtimeDirectory, name), 'utf8');
      try { metadata[name] = JSON.parse(text); } catch { metadata[name] = text.split('\n'); }
    } catch { /* absent */ }
  }
  try { metadata.workerError = readFileSync(join(modelsRoot, 'cp121-worker-error'), 'utf8').split('\n'); } catch { /* absent */ }
  console.error(JSON.stringify({ fixture: true, mode, owner: custody.readOwnership(), events, metadata,
    interpreter: client.lastInterpreterPreflight(), startup: client.startup_detail, runtimeDirectory }, null, 2));
  throw error;
} finally {
  await client.close();
  const lease = await wait(() => { const lock = custody.acquireLease(); return lock.status === 'held' ? lock : null; }, 6000);
  try { assert.equal(await custody.repair(3000), true, 'FIXTURE final S/W/server death proof'); } finally { lease.release(); }
}
