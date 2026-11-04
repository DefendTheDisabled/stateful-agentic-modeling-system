/** Actual candidate native path with fake spawn handles/fetch; never runs an executable or model. */
import { plugin } from 'bun';
import ts from 'typescript';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
const mode = process.argv[2]!; assert(['good', 'signal', 'sentinel', 'device', 'start-timeout', 'request-timeout', 'unobserved'].includes(mode));
plugin({ name: 'cp122-engine-fake-os', setup(build) {
  build.onLoad({ filter: /[/\\]src[/\\](?:core[/\\]model-artifacts|embedding[/\\]broker[/\\]llama-native)\.ts$/ }, async args => {
    let code = await Bun.file(args.path).text();
    if (mode === 'unobserved' && args.path.endsWith('llama-native.ts')) {
      const hook = "harness?.onProcess(child, [exe, ...args], probe ? 'probe' : 'server');";
      assert.equal(code.split(hook).length, 2); code = code.replace(hook, 'void 0;');
    }
    const name = args.path.endsWith('model-artifacts.ts') ? 'verifyModelArtifacts' : 'freshPort';
    const source = ts.createSourceFile(args.path, code, ts.ScriptTarget.Latest, true), matches = source.statements.filter(ts.isFunctionDeclaration).filter(f => f.name?.text === name);
    assert.equal(matches.length, 1); const body = matches[0]!.body!;
    return { contents: code.slice(0, body.getStart(source)) + (name === 'freshPort' ? '{ return 32123; }' : '{ return { ok: true }; }') + code.slice(body.end), loader: 'ts' };
  });
} });
const stream = (text: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(Buffer.from(text)); c.close(); } });
let alias = '', modelPath = '', key = '', checks = 0, calls = 0, killed = 0;
let server: { readonly exitCode: number | null; readonly signalCode: string | null; readonly exited: Promise<number> } | undefined;
let flags: readonly string[] = [], references = new Map<string, number[]>(); const inputs: string[] = [], budgets: number[] = [];
const timeout = AbortSignal.timeout; Object.defineProperty(AbortSignal, 'timeout', { value: (ms: number) => { budgets.push(ms); return timeout(ms); } });
Object.defineProperty(Bun, 'spawnSync', { value: () => { throw new Error('ENGINE_FORBIDS_NATIVE_EXECUTION'); } });
Object.defineProperty(Bun, 'spawn', { value: (argv: string[], options: any) => {
  assert.equal(basename(argv[0]!), 'llama-server.exe'); assert(argv[0]!.includes('b11811-win-vulkan-x64')); calls++;
  const probe = argv.includes('--help') || argv.includes('--list-devices');
  const listing = 'Vulkan0: AMD Radeon(TM) Graphics (33474 MiB, 31800 MiB free)\n';
  if (!probe) { alias = argv[argv.indexOf('--alias') + 1]!; modelPath = argv[argv.indexOf('--model') + 1]!; key = options.env.LLAMA_API_KEY;
    assert.equal(argv[argv.indexOf('--device') + 1], 'Vulkan0'); assert(!options.env.VK_DRIVER_FILES); assert(!options.env.VK_ICD_FILENAMES); }
  let exitCode: number | null = probe ? 0 : null, signalCode: string | null = null, resolved = probe, done!: (code: number) => void;
  const exited = probe ? Promise.resolve(0) : new Promise<number>(r => { done = r; });
  const child = { pid: 9000 + calls, stdout: stream(argv.includes('--help') ? flags.join(' ') + ' ' : listing + (probe ? ''
    : 'using device Vulkan0 (AMD Radeon(TM) Graphics) (unknown id) - 31800 MiB free\noffloaded 33/33 layers to GPU\n')),
    stderr: stream(''), get exitCode() { return exitCode; }, get signalCode() { return signalCode; }, exited,
    kill() { if (!resolved) { resolved = true; killed++;
      if (mode === 'signal') { signalCode = 'SIGTERM'; done(143); } else { exitCode = 0; done(0); }
    } } };
  if (!probe) server = child;
  return child;
} });
globalThis.fetch = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname, response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  if (path === '/health') return response({});
  if (path === '/v1/models') return (init.headers as any).Authorization === `Bearer ${key}` ? response({ data: [{ id: alias }] }) : response({}, 401);
  if (path === '/props') return response({ model_path: modelPath, total_slots: 1, default_generation_settings: { n_ctx: 4096 }, build_info: 'b11811-dfeea520', ui: false, endpoint_slots: false, endpoint_metrics: false });
  if (path === '/tokenize') return response({ tokens: [42, 151643] });
  assert.equal(path, '/v1/embeddings'); const input = JSON.parse(String(init.body)).input[0]; let vector = references.get(input);
  if (mode === 'start-timeout' || mode === 'request-timeout' && !vector) return new Promise((_r, reject) => {
    // A real pending socket keeps the loop alive. A bare fake Promise does not; model that I/O liveness too.
    const hold = setInterval(() => {}, 1000);
    const abort = () => { clearInterval(hold); reject(new Error('FAKE_HTTP_ABORT')); };
    if (init.signal?.aborted) abort(); else init.signal?.addEventListener('abort', abort, { once: true });
  });
  if (vector) { checks++; if (mode === 'sentinel' && checks === 8) vector = vector.map(x => -x); }
  else { inputs.push(input); vector = [1, ...Array(4095).fill(0)]; }
  return response({ data: [{ index: 0, embedding: vector }] });
}) as typeof fetch;
const { runEngineArm } = await import('./cp122-engine-arm.js');
const { LLAMA_REQUIRED_FLAGS } = await import('../../src/embedding/broker/llama-native.js'); flags = LLAMA_REQUIRED_FLAGS;
const { QWEN3_8B_CALIBRATION } = await import('../../src/embedding/space-calibration.js');
const { QI1_QUERY_INSTRUCTION } = await import('../../src/embedding/text-preparation.js');
references = new Map(QWEN3_8B_CALIBRATION.sentinels.map(s => [(s.kind === 'query' ? QI1_QUERY_INSTRUCTION : '') + s.text, [...s.vector, ...Array(3072).fill(0)]]));
const root = process.env.SAMS_TEST_ISOLATION_ROOT!, modelsRoot = join(root, 'M'), textsJson = join(root, 'texts.json'), output = join(root, 'out'); mkdirSync(modelsRoot);
const texts = { documents: ['public document', 'x'.repeat(2047) + '\ud800tail'], queries: ['public question'] }; writeFileSync(textsJson, JSON.stringify(texts));
const selection = { provider: 'llamacpp-vulkan' as const, modelManifest: 'd20ddc71e8a5c4344f2343481e242233a997dc5eaff442427a945836c97b4deb',
  deviceIndex: 0, deviceName: mode === 'device' ? 'Wrong GPU' : 'AMD Radeon(TM) Graphics' };
const options = { tree: resolve(import.meta.dir, '../..'), environment: { ...process.env }, modelsRoot, textsJson, output,
  spaceLabel: 'Qwen3-Embedding-8B/q8_0/tq1', selection, patienceMs: mode.includes('timeout') ? 1000 : 125_000 };
const report = await runEngineArm(options);
assert.equal(report.timingRecordWritten, false); assert.equal(report.ownedProcessesGone, mode !== 'unobserved');
assert(report.processes.every((p: any) => p.pid >= 9001 && p.exited)); assert.equal(report.processes.length, mode === 'unobserved' ? 0 : calls);
assert.equal(calls, mode === 'device' ? 2 : 3); assert.equal(killed, mode === 'device' ? 0 : 1);
const json = readFileSync(join(output, 'arm.json'), 'utf8');
assert(!json.includes(modelsRoot)); assert(!json.includes(key) || !key); for (const text of texts.queries) assert(!json.includes(text));
assert(!JSON.stringify(report.argv).includes(modelsRoot)); assert(Number.isFinite(report.loadMs));
if (mode === 'good' || mode === 'signal') {
  assert.equal(report.status, 'ok'); assert.equal(report.sentinels.outcome, 'passed'); assert.equal(checks, 8);
  assert(report.sentinels.checks.every((s: any) => s.cosine >= .999)); assert.equal(report.deviceChecks.selectedDevice, true); assert.equal(report.deviceChecks.fullOffload, true);
  assert.equal(readFileSync(join(output, 'documents.f32')).length, 8192); assert.equal(readFileSync(join(output, 'queries.f32')).readFloatLE(0), 1);
  assert.deepEqual(inputs, ['public document', 'x'.repeat(2047), QI1_QUERY_INSTRUCTION + 'public question']);
  assert(budgets.filter(ms => ms > 60_000).length >= 22, 'harness overrides both sentinel and request 60 s caps');
  if (mode === 'signal') {
    assert.equal(server!.exitCode, null); assert.equal(server!.signalCode, 'SIGTERM'); assert.equal(await server!.exited, 143);
    assert.deepEqual(report.processes.find((p: any) => p.role === 'server'),
      { pid: 9003, role: 'server', exitCode: 143, signalCode: 'SIGTERM', exited: true });
  } else assert(report.processes.every((p: any) => p.signalCode === null));
} else { assert.equal(report.status, 'failed');
  if (mode === 'unobserved') { assert.equal(report.sentinels.outcome, 'passed'); assert.equal(report.observationComplete, false); }
  if (mode === 'sentinel') { assert.equal(report.sentinels.outcome, 'failed'); assert.equal(report.sentinels.checks.length, 8); assert.equal(report.failure.cause, 'sentinel'); }
  if (mode === 'device') { assert.equal(report.sentinels.outcome, 'unobserved'); assert.equal(report.failure.cause, 'device'); }
  if (mode === 'request-timeout') { assert.equal(report.sentinels.outcome, 'passed'); assert.equal(report.calls[0].outcome, 'failed'); assert(report.calls[0].ms >= 900); }
}
await assert.rejects(runEngineArm(options), /OUTPUT_EXISTS/); assert.equal(calls, mode === 'device' ? 2 : 3);
console.log(JSON.stringify({ engine: 'PASS', mode, ownedProcessesGone: report.ownedProcessesGone, nativeProcesses: 0 }));
