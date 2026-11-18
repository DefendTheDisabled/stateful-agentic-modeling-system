/** CP-stm-122 D3 ENGINE-path arm, not a broker/deadline qualification or product entry.
 * Parent creates/launches in createDeliveryEnvironment(root); the same owned-root checks apply.
 * bun --no-env-file cp122-engine-arm.ts <tree> <environment.json> <M> <space> <texts.json> <out> <selection.json> [--patience-ms N]
 * No ordinary import/test runs a native executable. Real use is the owner's explicit ISC-held action. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkDeliveryEnvironment, type DeliveryOptions } from './cp122-delivery-driver.js';
import { assertPathInsideIsolationRoot } from '../isolation/harness.js';
import type { LlamaNative, LlamaNativeHarness } from '../../src/embedding/broker/llama-native.js';

export interface EngineArmOptions extends Omit<DeliveryOptions, 'warmupAttempts' | 'warmupDelayMs' | 'selection'> {
  readonly selection: NonNullable<DeliveryOptions['selection']>; readonly patienceMs?: number;
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** Reports only closed metadata; input texts, keys, model paths and raw native stderr are never copied. */
export async function runEngineArm(options: EngineArmOptions, progress?: (event: object) => void) {
  const root = checkDeliveryEnvironment(options.environment), tree = resolve(options.tree);
  const output = assertPathInsideIsolationRoot(options.output, root), patienceMs = options.patienceMs ?? 300_000;
  if (!isAbsolute(options.modelsRoot) || !Number.isSafeInteger(patienceMs) || patienceMs < 1 || patienceMs > 2_147_483_647) throw new Error('CP122_ENGINE_ARGUMENTS');
  if (['documents.f32', 'queries.f32', 'arm.json'].some(file => existsSync(join(output, file)))) throw new Error('CP122_ENGINE_OUTPUT_EXISTS');
  const raw = readFileSync(options.textsJson), texts = JSON.parse(raw.toString('utf8'));
  if (!texts || !Array.isArray(texts.documents) || !Array.isArray(texts.queries) || ![...texts.documents, ...texts.queries].every(t => typeof t === 'string')) throw new Error('CP122_ENGINE_TEXTS');
  const moduleAt = (file: string) => import(pathToFileURL(join(tree, 'src', file)).href);
  const [spaces, choices, profiles, engine, preparation, runtime] = await Promise.all([
    moduleAt('embedding/vector-space.ts'), moduleAt('embedding/broker/llama-selection.ts'), moduleAt('embedding/broker/llama-profile.ts'),
    moduleAt('embedding/broker/llama-native.ts'), moduleAt('embedding/text-preparation.ts'), moduleAt('embedding/broker/runtime-root.ts')]);
  const space = spaces.LLAMA_SPACES.find((s: any) => s.label === options.spaceLabel), selection = options.selection;
  if (process.platform !== 'win32' || !space || !choices.isLlamaLaunchSelection(selection) || selection.provider !== 'llamacpp-vulkan'
    || !selection.deviceName.trim() || selection.modelManifest !== space.modelManifest) throw new Error('CP122_ENGINE_SELECTION');
  const profile = profiles.buildLlamaComparedCore(1, 'win32', selection), scratchRoot = mkdtempSync(join(root, 'engine-native-'));
  const rawRuntime = assertPathInsideIsolationRoot(runtime.resolveRuntimeDirectoryWithBranch(options.environment).path, root);
  const timingSnapshot = () => existsSync(rawRuntime) ? Object.fromEntries(readdirSync(rawRuntime).filter(f => f.startsWith('gpu-timing-'))
    .sort().map(file => [file, sha(readFileSync(join(rawRuntime, file)))])) : {};
  const beforeTiming = JSON.stringify(timingSnapshot()), started = performance.now();
  const report: any = { schema: 'cp122-engine-arm/1', path: 'startLlamaNative', space: space.label, dimensions: 1024,
    selection, profile, patienceMs, inputSha256: sha(raw), status: 'starting', loadMs: null, calls: [], argv: [],
    sentinels: { outcome: 'unobserved', checks: [] }, deviceChecks: {}, processes: [], timingRecordWritten: false };
  type Handle = Parameters<LlamaNativeHarness['onProcess']>[0];
  const handles: { child: Handle; role: string }[] = [], controller = new AbortController();
  let native: LlamaNative | null = null, interrupted = false;
  const killOwned = () => { for (const { child } of handles) if (child.exitCode === null) try { child.kill(); } catch { /* exited concurrently */ } };
  const interrupt = () => { interrupted = true; controller.abort(); killOwned(); };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const startupTimer = setTimeout(() => { controller.abort(); killOwned(); }, patienceMs);
  const docs: (Float32Array | null)[] = [], queries: (Float32Array | null)[] = [];
  try {
    progress?.({ phase: 'start', patienceMs });
    // Deliberately NO gpuTimingRoot: sentinel checks run, but no policy timing is captured/written.
    native = await engine.startLlamaNative({ modelsRoot: options.modelsRoot, scratchRoot, profile, selection, harness: {
      patienceMs, signal: controller.signal,
      onProcess(child: Handle, argv: readonly string[], role: string) {
        handles.push({ child, role });
        const safe = [basename(argv[0]!), ...argv.slice(1)];
        for (const flag of ['--model']) { const i = safe.indexOf(flag); if (i >= 0) safe[i + 1] = '<model>'; }
        report.argv.push({ role, argv: safe }); progress?.({ phase: role, pid: child.pid ?? null });
      },
      observe(event: Parameters<LlamaNativeHarness['observe']>[0]) {
        if (event.stage === 'sentinel') { report.sentinels.checks.push({ kind: event.kind, chars: event.chars, cosine: event.cosine, passed: event.passed });
          if (!event.passed) report.sentinels.outcome = 'failed'; }
        else { const { stage, ...checks } = event; Object.assign(report.deviceChecks, checks); }
        if (event.stage === 'ready') report.sentinels.outcome = 'passed';
      },
    } });
    clearTimeout(startupTimer); report.loadMs = performance.now() - started; report.status = 'ok'; progress?.({ phase: 'ready', ms: report.loadMs });
    for (const [kind, input, vectors] of [['document', texts.documents, docs], ['query', texts.queries, queries]] as const) {
      for (let index = 0; index < input.length; index++) {
        const prepared = kind === 'query' ? preparation.prepareQueryForSpace(input[index], 'tq1') : preparation.prepareDocumentForSpace(input[index], 'tq1');
        const at = performance.now();
        let result: Awaited<ReturnType<LlamaNative['embed']>>;
        try { result = await native!.embed(kind, [prepared], patienceMs); }
        catch (error) { report.calls.push({ kind, index, ms: performance.now() - at, outcome: 'failed' }); throw error; }
        const vector = result === 'input_refused' ? null : result[0] ?? null; vectors.push(vector);
        report.calls.push({ kind, index, ms: performance.now() - at, outcome: vector ? 'ok' : 'input_refused' });
        if (!vector) report.status = 'failed'; progress?.({ phase: kind, index, ms: performance.now() - at });
      }
    }
  } catch (error) {
    report.status = 'failed'; report.loadMs ??= performance.now() - started;
    report.failure = interrupted ? { kind: 'interrupted' } : controller.signal.aborted ? { kind: 'patience' }
      : error instanceof engine.LlamaFailure ? { kind: (error as any).kind, cause: (error as any).cause } : { kind: 'engine' };
  } finally {
    clearTimeout(startupTimer);
    try { await native?.close(); }
    catch { report.status = 'failed'; report.cleanup = 'failed'; }
    finally {
      killOwned();
      // Numeric PIDs are correlation only. Exit is proved through each exact owned handle, never by signalling a reused PID.
      await Promise.all(handles.map(async ({ child, role }) => {
        const code = await child.exited, signal = Reflect.get(child, 'signalCode') as unknown;
        // Bun leaves exitCode null after signal termination. The awaited exact-handle resolution proves exit.
        const signalCode = typeof signal === 'string' || typeof signal === 'number' && Number.isSafeInteger(signal) ? signal : null;
        report.processes.push({ pid: child.pid ?? null, role, exitCode: code, signalCode, exited: true });
      }));
      process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    }
  }
  // An older/wrong candidate could silently ignore the optional harness object. Empty observations prove nothing.
  report.ownedProcessesGone = report.processes.length > 0 && report.processes.every((p: any) => Number.isSafeInteger(p.pid) && p.pid > 0 && p.exited);
  report.observationComplete = report.processes.some((p: any) => p.role === 'server') && report.sentinels.outcome === 'passed'
    && report.sentinels.checks.length === 8 && report.deviceChecks.selectedDevice === true && report.deviceChecks.fullOffload === true;
  report.timingRecordWritten = JSON.stringify(timingSnapshot()) !== beforeTiming;
  if (!report.ownedProcessesGone || report.timingRecordWritten || report.status === 'ok' && !report.observationComplete) report.status = 'failed';
  while (docs.length < texts.documents.length) docs.push(null); while (queries.length < texts.queries.length) queries.push(null);
  const pack = (vectors: (Float32Array | null)[]) => { const bytes = Buffer.alloc(vectors.length * 4096);
    vectors.forEach((v, i) => { if (v && (v.length !== 1024 || !v.every(Number.isFinite))) throw new Error('CP122_ENGINE_VECTOR');
      for (let j = 0; j < 1024; j++) bytes.writeFloatLE(v?.[j] ?? NaN, i * 4096 + j * 4); }); return bytes; };
  mkdirSync(output, { recursive: true });
  for (const [file, vectors] of [['documents', docs], ['queries', queries]] as const) { const bytes = pack(vectors);
    writeFileSync(join(output, `${file}.f32`), bytes, { flag: 'wx' }); report[file] = { count: vectors.length, misses: vectors.flatMap((v, index) => v ? [] : [index]), sha256: sha(bytes) }; }
  report.totalMs = performance.now() - started;
  writeFileSync(join(output, 'arm.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }); return report;
}
if (import.meta.main) {
  const [tree, envFile, modelsRoot, spaceLabel, textsJson, output, selectionFile, flag, n] = process.argv.slice(2);
  if (!tree || !envFile || !modelsRoot || !spaceLabel || !textsJson || !output || !selectionFile
    || flag !== undefined && (flag !== '--patience-ms' || !n || !/^[1-9][0-9]*$/.test(n)) || process.argv.length > 11) throw new Error('CP122_ENGINE_ARGUMENTS');
  const report = await runEngineArm({ tree, environment: JSON.parse(readFileSync(envFile, 'utf8')), modelsRoot, spaceLabel, textsJson, output,
    selection: JSON.parse(readFileSync(selectionFile, 'utf8')), ...(n ? { patienceMs: Number(n) } : {}) }, event => process.stderr.write(JSON.stringify(event) + '\n'));
  console.log(JSON.stringify({ output, status: report.status, ownedProcessesGone: report.ownedProcessesGone, timingRecordWritten: report.timingRecordWritten }));
  if (report.status !== 'ok') process.exitCode = 1;
}
