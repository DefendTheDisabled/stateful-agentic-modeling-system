/** Real delivery driver/facades/client/framed worker/native code, with fake OS handles and fetch only.
 * The client transport is an in-memory U=1 bridge, not a real supervisor/socket. No native executable runs. */
import { plugin } from 'bun';
import ts from 'typescript';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
const mode = process.argv[2]!; assert(['good', 'sentinel', 'memory'].includes(mode));
function replaceBody(code: string, name: string, body: string) {
  const source = ts.createSourceFile('fixture.ts', code, ts.ScriptTarget.Latest, true);
  const matches = source.statements.filter(ts.isFunctionDeclaration).filter(fn => fn.name?.text === name);
  assert.equal(matches.length, 1); const original = matches[0]!.body!;
  return code.slice(0, original.getStart(source)) + body + code.slice(original.end);
}
plugin({ name: 'cp122-delivery-fake-os-only', setup(build) {
  build.onLoad({ filter: /[/\\]src[/\\](?:core[/\\]model-artifacts|embedding[/\\]broker[/\\]llama-native)\.ts$/ }, async args => {
    let code = await Bun.file(args.path).text();
    if (args.path.endsWith('model-artifacts.ts')) code = replaceBody(code, 'verifyModelArtifacts', '{ return { ok: true }; }');
    else code = replaceBody(code, 'freshPort', '{ return 32123; }');
    return { contents: code, loader: 'ts' };
  });
} });
const bytes = (text: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Buffer.from(text)); c.close(); } });
let alias = '', modelPath = '', key = '', sentinelCalls = 0, nativeSpawns = 0;
const selections = { provider: 'llamacpp-vulkan' as const, modelManifest: 'd20ddc71e8a5c4344f2343481e242233a997dc5eaff442427a945836c97b4deb',
  deviceIndex: 0, deviceName: 'AMD Radeon(TM) Graphics' };
let flags: readonly string[] = [], references = new Map<string, number[]>();
Object.defineProperty(Bun, 'spawnSync', { value: () => { throw new Error('DELIVERY_FORBIDS_NATIVE_PROCESS'); } });
Object.defineProperty(Bun, 'spawn', { value: (argv: string[], options: any) => {
  assert.equal(basename(argv[0]!), 'llama-server.exe'); assert(argv[0]!.includes('b11811-win-vulkan-x64')); nativeSpawns++;
  const help = argv.includes('--help'), listing = argv.includes('--list-devices');
  const memory = `Vulkan0: ${selections.deviceName} (33474 MiB, ${mode === 'memory' ? 1 : 31800} MiB free)\n`;
  const output = help ? flags.join(' ') + ' ' : listing ? memory
    : memory + `using device Vulkan0 (${selections.deviceName}) (unknown id) - 31800 MiB free\noffloaded 33/33 layers to GPU\n`;
  if (!help && !listing) {
    assert.equal(argv[argv.indexOf('--device') + 1], 'Vulkan0'); alias = argv[argv.indexOf('--alias') + 1]!;
    modelPath = argv[argv.indexOf('--model') + 1]!; key = options.env.LLAMA_API_KEY;
    assert(!Object.hasOwn(options.env, 'VK_DRIVER_FILES')); assert(!Object.hasOwn(options.env, 'VK_ICD_FILENAMES'));
  }
  let exitCode: number | null = help || listing ? 0 : null, done!: (code: number) => void;
  const exited = exitCode === 0 ? Promise.resolve(0) : new Promise<number>(resolve => { done = resolve; });
  return { stdout: bytes(output), stderr: bytes(''), get exitCode() { return exitCode; }, exited,
    kill() { if (exitCode === null) { exitCode = 0; done(0); } } };
} });
globalThis.fetch = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname, response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  if (path === '/health') return response({});
  if (path === '/v1/models') return (init.headers as any).Authorization === `Bearer ${key}` ? response({ data: [{ id: alias }] }) : response({}, 401);
  if (path === '/props') return response({ model_path: modelPath, total_slots: 1, default_generation_settings: { n_ctx: 4096 },
    build_info: 'b11811-dfeea520', ui: false, endpoint_slots: false, endpoint_metrics: false });
  if (path === '/tokenize') return response({ tokens: [42, 151643] });
  assert.equal(path, '/v1/embeddings'); const input = JSON.parse(String(init.body)).input;
  assert.equal(input.length, 1); let vector = references.get(input[0]);
  if (vector) { sentinelCalls++; if (mode === 'sentinel' && sentinelCalls === 8) vector = vector.map(x => -x); }
  else vector = [1, ...Array(4095).fill(0)];
  return response({ data: [{ index: 0, embedding: vector }] });
}) as typeof fetch;
const { runDelivery } = await import('./cp122-delivery-driver.js');
const { runDeliveryWorker } = await import('./cp122-delivery-worker.js');
const { FrameReader, encodeRequestFrame } = await import('../../src/embedding/broker/framing.js');
const { encodeEmbeddingRequest, encodeWorkerRelease, decodeVectorPayload } = await import('../../src/embedding/broker/protocol.js');
const { buildLlamaComparedCore } = await import('../../src/embedding/broker/llama-profile.js');
const { QWEN3_8B_CALIBRATION } = await import('../../src/embedding/space-calibration.js');
({ LLAMA_REQUIRED_FLAGS: flags } = await import('../../src/embedding/broker/llama-native.js'));
const profile = buildLlamaComparedCore(1, 'win32', selections);
references = new Map(QWEN3_8B_CALIBRATION.sentinels.map(s => [(s.kind === 'query' ? profile.queryPrefix : '') + s.text, [...s.vector, ...Array(3072).fill(0)]]));
const frames: any[] = [], reader = new FrameReader('response'), realWrite = process.stdout.write.bind(process.stdout);
Object.defineProperty(process.stdout, 'write', { configurable: true, writable: true, value: (chunk: Uint8Array) => { reader.push(chunk); frames.push(...reader.drain()); return true; } });
const input = Object.assign(new EventEmitter(), { pause() {} }); Object.defineProperty(process, 'stdin', { value: input });
const wait = async () => { for (let i = 0; !frames.length && i < 1000; i++) await Bun.sleep(1); assert(frames.length); return frames.shift()!; };
const root = process.env.SAMS_TEST_ISOLATION_ROOT!, modelsRoot = join(root, 'M'), output = join(root, 'out'); mkdirSync(modelsRoot);
const textsJson = join(root, 'texts.json'), texts = { documents: ['public document alpha', 'public document beta'], queries: ['public query alpha', 'public query beta'] };
writeFileSync(textsJson, JSON.stringify(texts));
const calls: any[] = []; let running: Promise<void> | undefined, established: Promise<any> | undefined;
try {
  const report = await runDelivery({ tree: resolve(import.meta.dir, '../..'), environment: { ...process.env }, modelsRoot,
    spaceLabel: 'Qwen3-Embedding-8B/q8_0/tq1', selection: selections, textsJson, output, warmupAttempts: 1, warmupDelayMs: 0 }, composition => {
    const client = composition.client as any;
    assert.deepEqual(client.deps.autoStart.llamaSelection, selections); const gpuTimingRoot = client.deps.autoStart.gpuTimingRoot;
    assert(gpuTimingRoot.startsWith(process.env.XDG_STATE_HOME));
    Object.defineProperty(client, 'ensureConnected', { value: () => established ??= (async () => {
      assert.equal(await client.deps.beforeEstablish(), true);
      running = runDeliveryWorker({ modelsRoot, unitItems: 1, llamaSelection: selections, gpuTimingRoot }); running.catch(() => {});
      input.emit('data', encodeRequestFrame(encodeWorkerRelease('a'.repeat(32))));
      if (mode !== 'good') { await assert.rejects(running); return null; }
      const ready = JSON.parse((await wait()).json); assert.equal(ready.status, 'ready'); assert.deepEqual(ready.executionProfile, profile);
      return { servedProfile: ready.executionProfile, seenRequestIds: new Set() };
    })() });
    Object.defineProperty(client, 'exchange', { value: async (_connection: any, _id: string, json: string) => {
      const request = JSON.parse(json); calls.push({ kind: request.kind, serviceClass: request.serviceClass, items: request.texts.length });
      const vectors: Float32Array[] = [];
      // Fake the supervisor's U=1 transport; worker framing, preparation, native guards and inference are real code.
      for (let i = 0; i < request.texts.length; i++) {
        input.emit('data', encodeRequestFrame(encodeEmbeddingRequest({ ...request, requestId: `${request.requestId}-${i}`, texts: [request.texts[i]] })));
        const frame = await wait(), header = JSON.parse(frame.json); assert.equal(header.status, 'ok');
        const decoded = decodeVectorPayload(frame.payload, 1, 1024); assert(decoded.ok); vectors.push(decoded.value[0]!);
      }
      return { kind: 'ok', vectors };
    } });
  });
  const json = readFileSync(join(output, 'arm.json'), 'utf8');
  for (const text of [...texts.documents, ...texts.queries]) assert(!json.includes(text));
  assert.equal(report.starts.length, 1);
  if (mode === 'good') {
    assert.equal(report.documents.misses.length + report.queries.misses.length, 0); assert.equal(sentinelCalls, 9); // eight checks plus warmed q256 for the new verdict
    assert.equal(readFileSync(join(output, 'documents.f32')).length, 2 * 1024 * 4); assert.equal(readFileSync(join(output, 'queries.f32')).readFloatLE(0), 1);
    assert.equal(report.starts[0].sentinels, 'passed'); assert.equal(report.timingVerdict.backend, 'Vulkan');
    assert(calls.some(call => call.kind === 'document_batch' && call.serviceClass === 'background' && call.items === 2));
    assert(calls.some(call => call.kind === 'query' && call.serviceClass === 'foreground'));
    // Staging does not change readiness: the caller's real P4-enabled 4B now composes lazily, without a second native start.
    const { QWEN3_4B_GGUF } = await import('../../src/core/model-artifacts.js');
    const { LLAMA_MODELS, llamaModelEnabled } = await import('../../src/embedding/llama-models.js');
    const four = LLAMA_MODELS[QWEN3_4B_GGUF.sha256]!; assert.equal(llamaModelEnabled(four), true);
    const staged = join(modelsRoot, QWEN3_4B_GGUF.path); mkdirSync(dirname(staged), { recursive: true }); writeFileSync(staged, 'FAKE STAGED MODEL BYTES');
    assert.equal(llamaModelEnabled(four), true);
    const emptyTexts = join(root, 'empty-texts.json'); writeFileSync(emptyTexts, JSON.stringify({ documents: [], queries: [] }));
    const fourSelection = { ...selections, modelManifest: QWEN3_4B_GGUF.sha256 }; let composedFour = false;
    const readyFour = await runDelivery({ tree: resolve(import.meta.dir, '../..'), environment: { ...process.env }, modelsRoot,
      spaceLabel: four.label, selection: fourSelection, textsJson: emptyTexts, output: join(root, 'ready4b'), warmupAttempts: 0 }, composition => {
        composedFour = true; assert.deepEqual((composition.client as any).deps.autoStart.llamaSelection, fourSelection);
      });
    assert.equal(composedFour, true); assert.equal(readyFour.composition, 'ready_to_establish'); assert.equal(readyFour.starts.length, 0);
    await assert.rejects(runDelivery({ tree: resolve(import.meta.dir, '../..'), environment: { ...process.env }, modelsRoot,
      spaceLabel: 'Qwen3-Embedding-8B/q8_0/tq1', selection: { ...selections, modelManifest: QWEN3_4B_GGUF.sha256 }, textsJson, output: join(root, 'mismatch') }), /DELIVERY_SELECTION/);
    await assert.rejects(runDelivery({ tree: resolve(import.meta.dir, '../..'), environment: { ...process.env }, modelsRoot,
      spaceLabel: 'Qwen3-Embedding-8B/q8_0/tq1', selection: { ...selections, deviceName: '' }, textsJson, output: join(root, 'nameless') }), /DELIVERY_SELECTION/);
    await assert.rejects(runDelivery({ tree: resolve(import.meta.dir, '../..'), environment: { ...process.env }, modelsRoot,
      spaceLabel: 'Qwen3-Embedding-8B/q8_0/tq1', selection: selections, textsJson, output }), /OUTPUT_EXISTS/);
  } else {
    assert.equal(report.documents.misses.length + report.queries.misses.length, 4); assert.equal(report.timingVerdict, null);
    assert.equal(report.starts[0].sentinels, mode === 'sentinel' ? 'failed' : 'unobserved');
    assert.equal(report.starts[0].failure.cause, mode === 'sentinel' ? 'sentinel' : 'gpu_out_of_memory');
  }
  assert.equal(nativeSpawns, 3);
  realWrite(JSON.stringify({ delivery: 'PASS', mode, nativeProcesses: 0, sentinelCalls, startupRecords: report.starts.length }) + '\n');
} finally { input.emit('end'); await running?.catch(() => {}); }
