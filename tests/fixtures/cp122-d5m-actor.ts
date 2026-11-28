/** D5m: execute the real framed worker/native path against a recording fetch-boundary fake server.
 * No executable is launched. Only artifact verification, random aliases/ports and process handles are substituted.
 * The fixture's inputs are public and synthetic: 20 neutral texts, and seeded unit vectors standing in for the native
 * server's output (D5m checks SAMS's own requests, server arguments, profile and stored vector bytes, not embedding
 * quality). Its recorded observation is read-only here; it was recorded once on Windows, and model paths in it are
 * relative to the models folder (`<models>/…`), which lies inside the working directory the caller gives the actor.
 */
import { plugin } from 'bun';
import ts from 'typescript';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const fixturePath = join(import.meta.dir, 'cp122-d5m.json');
const selectionMode = process.argv[2]?.startsWith('selection') === true, wrongName = process.argv[2] === 'selection-name';
const timingMode = process.argv[2]?.startsWith('timing-') === true || selectionMode, failSentinel = process.argv[2] === 'timing-fail';
const failWarm = process.argv[2] === 'timing-warm-fail';
const root = resolve(import.meta.dir, '../..');
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const source = JSON.parse(readFileSync(fixturePath, 'utf8'));
/** The native server's stand-in output: `rows` unit vectors of `dimensions` float32 values, from one mulberry32
 * stream seeded with `seed` (Box-Muller normals, scaled to unit length, then rounded to float32). */
function syntheticNativeRows({ seed, rows, dimensions }: { seed: number; rows: number; dimensions: number }): number[][] {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Array.from({ length: rows }, () => {
    const normal = Array.from({ length: dimensions }, () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()));
    const length = Math.sqrt(normal.reduce((sum, value) => sum + value * value, 0));
    return normal.map(value => Math.fround(value / length));
  });
}
const nativeRows = syntheticNativeRows(source.nativeVectors);
const raw = Buffer.alloc(20 * 4096 * 4); nativeRows.flat().forEach((value, index) => raw.writeFloatLE(value, index * 4));
assert.equal(nativeRows.length, 20); assert.equal(sha(raw), source.nativeVectors.sha256, 'synthetic native vectors');
/** The worker's models folder lies inside the caller's working directory, so recorded paths are relative to it. */
const modelsRoot = join(process.cwd(), 'models');
const portable = (arg: string) => arg.startsWith(modelsRoot) ? `<models>${arg.slice(modelsRoot.length).replaceAll('\\', '/')}` : arg;
const sourceHashes: Record<string, string> = {};
function replaceBody(code: string, name: string, body: string): string {
  const parsed = ts.createSourceFile('capture.ts', code, ts.ScriptTarget.Latest, true);
  const functions = parsed.statements.filter(ts.isFunctionDeclaration).filter(fn => fn.name?.text === name);
  assert.equal(functions.length, 1, `boundary substitution: ${name}`);
  const original = functions[0]!.body!;
  return code.slice(0, original.getStart(parsed)) + body + code.slice(original.end);
}
plugin({ name: 'cp122-d5m-only-boundaries', setup(build) {
  build.onLoad({ filter: /[/\\]embedding[/\\]gpu-timing\.ts$/ }, async args => {
    let code = await Bun.file(args.path).text();
    if (process.argv[2] === 'timing-clock-fail') {
      const needle = 'clock: () => number = () => performance.now()'; assert.equal(code.split(needle).length, 2);
      code = code.replace(needle, "clock: () => number = () => { throw new Error('synthetic clock fault'); }");
    } else if (timingMode) {
      const needle = 'clock: () => number = () => performance.now()'; assert.equal(code.split(needle).length, 2);
      // Fake server timing is not device qualification. Deterministic edge samples avoid host-contention noise.
      code = code.replace(needle, 'clock: () => number = (() => { const times = [0, 325, 1000, 1262]; return () => times.shift()!; })()');
    }
    return { contents: code, loader: 'ts' };
  });
  build.onLoad({ filter: /[/\\]src[/\\](?:core[/\\]model-artifacts|embedding[/\\]broker[/\\](?:llama-native|worker-llama))\.ts$/ }, async args => {
    let code = await Bun.file(args.path).text(); sourceHashes[basename(args.path)] = sha(code);
    if (args.path.endsWith('model-artifacts.ts')) code = replaceBody(code, 'verifyModelArtifacts', '{ return { ok: true }; }');
    if (args.path.endsWith('llama-native.ts')) {
      code = replaceBody(code, 'freshPort', '{ return 32123; }');
      assert.equal((code.match(/randomBytes\((16|32)\)/g) ?? []).length, 2);
      code = code.replace(/randomBytes\((16|32)\)/g, 'Buffer.alloc($1, 97)');
    }
    return { contents: code, loader: 'ts' };
  });
} });

const launches: string[][] = [], requests: any[] = [];
let alias = '', modelPath = '', key = '', canned = 0, sentinelCalls = 0, warmedAt: number | null = null;
const deviceName = selectionMode ? 'NVIDIA GeForce RTX 5060 Ti' : 'Public D5m GPU';
const closedStream = (text: string) => new ReadableStream<Uint8Array>({ start(c) { if (text) c.enqueue(Buffer.from(text)); c.close(); } });
Object.defineProperty(Bun, 'spawnSync', { value: () => { throw new Error('D5M_FORBIDS_PROCESS_EXECUTION'); } });
Object.defineProperty(Bun, 'spawn', { value: (argv: string[], options: any) => {
  assert.equal(basename(argv[0]!).toLowerCase(), 'llama-server.exe');
  launches.push([...argv]);
  const help = argv.includes('--help'), listing = argv.includes('--list-devices');
  const memory = selectionMode ? '16310 MiB, 15172 MiB free' : '16311 MiB, 16000 MiB free';
  const output = help ? flags.join(' ') + ' ' : listing ? `CUDA0: ${deviceName} (${memory})\n`
    : selectionMode ? `common_param:   - CUDA0   : ${deviceName} (${memory})\nllama_prepare_model_devices: using device CUDA0 (${deviceName}) (0000:01:00.0) - 15172 MiB free\noffloaded 33/33 layers to GPU\n`
      : 'CUDA0: Public D5m GPU (16311 MiB, 16000 MiB free)\nusing device CUDA0 (Public D5m GPU)\noffloaded 33/33 layers to GPU\n';
  if (!help && !listing) { alias = argv[argv.indexOf('--alias') + 1]!; modelPath = argv[argv.indexOf('--model') + 1]!; key = options.env.LLAMA_API_KEY; }
  let exitCode: number | null = help || listing ? 0 : null, ended!: (code: number) => void;
  const exited = exitCode === 0 ? Promise.resolve(0) : new Promise<number>(r => { ended = r; });
  return { stdout: closedStream(output), stderr: closedStream(''), get exitCode() { return exitCode; }, exited,
    kill() { if (exitCode === null) { exitCode = 0; ended(0); } } };
} });
let sentinels = new Map<string, number[]>();
globalThis.fetch = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname, body = init.body === undefined ? undefined : String(init.body);
  const headers = Object.entries(init.headers as Record<string, string>);
  requests.push({ method: init.method, path, headers, bodyBase64: body === undefined ? null : Buffer.from(body).toString('base64') });
  const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  if (path === '/health') return response({ status: 'ok' });
  if (path === '/v1/models') return headers.some(([name, value]) => name === 'Authorization' && value === `Bearer ${key}`)
    ? response({ data: [{ id: alias }] }) : response({}, 401);
  if (path === '/props') return response({ model_path: modelPath, total_slots: 1, default_generation_settings: { n_ctx: 4096 },
    build_info: 'b11811-dfeea520', ui: false, endpoint_slots: false, endpoint_metrics: false });
  if (path === '/tokenize') { assert.equal(JSON.parse(body!).add_special, true); return response({ tokens: [42, 151643] }); }
  assert.equal(path, '/v1/embeddings');
  const parsed = JSON.parse(body!); assert.equal(parsed.input.length, 1);
  let vector = sentinels.get(parsed.input[0]);
  if (vector) { sentinelCalls++;
    if (sentinelCalls === 9) { warmedAt = requests.length - 2; assert(parsed.input[0] === profile.queryPrefix + QWEN3_8B_CALIBRATION.sentinels.find((s: any) => s.kind === 'query' && s.text.length === 256).text); }
    if (failSentinel && sentinelCalls === 8 || failWarm && sentinelCalls === 9) vector = vector.map(value => -value);
  }
  else vector = nativeRows[canned++];
  assert(vector);
  return response({ data: [{ index: 0, embedding: vector }] });
}) as typeof fetch;

const moduleAt = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
const { FrameReader, encodeRequestFrame } = await moduleAt('embedding/broker/framing.ts');
const { encodeEmbeddingRequest, encodeWorkerRelease } = await moduleAt('embedding/broker/protocol.ts');
const { buildLlamaComparedCore } = await moduleAt('embedding/broker/llama-profile.ts');
const { QWEN3_8B_CALIBRATION } = await moduleAt('embedding/space-calibration.ts');
const { LLAMA_REQUIRED_FLAGS: flags } = await moduleAt('embedding/broker/llama-native.ts');
const { runLlamaWorker } = await moduleAt('embedding/broker/worker-llama.ts');
const profile = buildLlamaComparedCore(1, 'win32');
sentinels = new Map(QWEN3_8B_CALIBRATION.sentinels.map((s: any) => [
  (s.kind === 'query' ? profile.queryPrefix : '') + s.text, [...s.vector, ...Array(3072).fill(0)],
]));
const frameReader = new FrameReader('response'), frames: any[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
Object.defineProperty(process.stdout, 'write', { configurable: true, writable: true, value: (bytes: Uint8Array) => {
  frameReader.push(bytes); frames.push(...frameReader.drain()); return true;
} });
const input = Object.assign(new EventEmitter(), { pause() {} }); Object.defineProperty(process, 'stdin', { value: input });
const gpuTimingRoot = join(process.cwd(), 'gpu-facts');
// SAMS-01: production's timing root is R, which holds the detection record and so exists; the writer never creates it.
if (timingMode) mkdirSync(gpuTimingRoot, { recursive: true });
const llamaSelection = { provider: 'llamacpp-cuda' as const, modelManifest: profile.modelArtifactManifest,
  deviceIndex: 0, deviceName: wrongName ? 'NVIDIA GeForce RTX 5060' : deviceName };
const running = runLlamaWorker({ modelsRoot, unitItems: 1,
  ...(timingMode ? { gpuTimingRoot } : {}), ...(selectionMode ? { llamaSelection } : {}) });
running.catch(() => {});
input.emit('data', encodeRequestFrame(encodeWorkerRelease('a'.repeat(32))));
const wait = async () => { for (let i = 0; !frames.length && i < 1000; i++) await Bun.sleep(2); assert(frames.length, 'worker frame must arrive'); return frames.shift()!; };
try {
  if (failSentinel || failWarm || wrongName) {
    await assert.rejects(running, (error: any) => error.kind === 'model_setup_refused' && error.cause === (wrongName ? 'device' : 'sentinel'));
    assert.equal(sentinelCalls, wrongName ? 0 : failWarm ? 9 : 8); assert.equal(frames.length, 0, 'refused before READY');
    assert.equal(existsSync(join(gpuTimingRoot, 'gpu-timing-CUDA-Qwen3-Embedding-8B.json')), false);
    realWrite(JSON.stringify({ timing: 'FAILURE_GUARDED', sentinelCalls, cause: wrongName ? 'device' : 'sentinel' }) + '\n');
  } else {
  const ready = JSON.parse((await wait()).json); assert.equal(ready.status, 'ready'); assert.deepEqual(ready.executionProfile, profile);
  const vectors: string[] = [];
  for (let i = 0; i < source.texts.length; i++) {
    input.emit('data', encodeRequestFrame(encodeEmbeddingRequest({ protocolVersion: '1.0', requestId: `d5m-${i}`,
      executionProfile: profile, kind: ['query', 'document', 'document_batch'][i % 3], serviceClass: 'foreground',
      remainingBudgetMs: 60_000, texts: [source.texts[i]] })));
    const frame = await wait(), header = JSON.parse(frame.json); assert.equal(header.status, 'ok'); assert.equal(header.requestId, `d5m-${i}`);
    vectors.push(Buffer.from(frame.payload).toString('base64'));
  }
  assert.equal(canned, 20); assert.equal(launches.length, 3); assert.equal(vectors.length, 20);
  input.emit('end'); await running;
   const originalRequests = [...requests];
   if (warmedAt !== null) {
     const extra = originalRequests.splice(warmedAt, 2);
     // The only intentional new traffic is the warmed q256 tokenize/inference pair, byte-identical to its first call.
     assert.deepEqual(extra, source.capture.requests.slice(7, 9));
     assert.equal(sentinelCalls, 9);
   } else assert.equal(sentinelCalls, 8);
   const serverArgv = launches[2]!.map(portable);
   assert(serverArgv.every(arg => !arg.includes(process.cwd())), 'no machine path in the recorded server arguments');
   const observed = { profile: ready.executionProfile, serverArgv, requests: originalRequests, storedVectorsBase64: vectors };
   assert.equal(sha(JSON.stringify(source.capture)), source.captureSha256); assert.deepEqual(observed, source.capture);
   if (selectionMode) {
     const timing = JSON.parse(readFileSync(join(gpuTimingRoot, 'gpu-timing-CUDA-Qwen3-Embedding-8B.json'), 'utf8'));
     assert.equal(timing.documentBarMs, 325); assert.equal(timing.queryBarMs, 262); assert.equal(timing.backend, 'CUDA');
     assert.equal(timing.deviceName, deviceName); assert.equal(timing.verdict, 'fast_enough');
   }
    realWrite(JSON.stringify({ d5m: 'PASS', texts: canned, httpRequests: requests.length, addedWarmRequests: requests.length - originalRequests.length, sourceHashes }) + '\n');
  }
} finally { input.emit('end'); await running.catch((error: unknown) => { if (!failSentinel && !failWarm && !wrongName) throw error; }); }
