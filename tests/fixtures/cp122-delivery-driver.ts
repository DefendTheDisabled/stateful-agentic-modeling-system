/** CP-stm-122 D1/D3: explicit, isolated delivery arm. NEVER run by an ordinary test/import.
 * Parent first creates an environment with createDeliveryEnvironment(root), writes it to JSON, then starts:
 * bun --no-env-file cp122-delivery-driver.ts <sams-tree> <environment.json> <models-root> <space-label> <texts.json> <out> [selection.json]
 * The parent must launch Bun IN that same environment. This script cross-checks it before any SAMS import.
 * Only internal constructor seams are used; nothing is added to SamsConfig or its JSON allowlists.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertSafeIsolationRoot, assertPathInsideIsolationRoot, createIsolationLayout, describeIsolationLayout,
  buildIsolatedProcessEnvironment } from '../isolation/harness.js';
import type { LlamaLaunchSelection } from '../../src/embedding/broker/llama-selection.js';
import type { BrokerComposition } from '../../src/embedding/broker/production.js';

const OWNER = 'cp122-delivery-owner.json';
const PATH_KEYS = ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'OPENCODE_DB', 'OPENCODE_CONFIG_DIR', 'SAMS_WORKSPACE_ROOT'] as const;
/** Parent-owned root, no child launch or SAMS import. Reusing an existing ownership marker refuses. */
export function createDeliveryEnvironment(root: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const layout = createIsolationLayout(root), environment = buildIsolatedProcessEnvironment(layout, base);
  writeFileSync(join(layout.root, OWNER), JSON.stringify({ schema: 'cp122-delivery-owner/1', root: layout.root, ownerPid: process.pid }) + '\n', { flag: 'wx' });
  return environment;
}
export function checkDeliveryEnvironment(environment: NodeJS.ProcessEnv): string {
  if (!environment.SAMS_TEST_ISOLATION_ROOT || !isAbsolute(environment.SAMS_TEST_ISOLATION_ROOT)) throw new Error('CP122_DELIVERY_ISOLATION_REQUIRED');
  const root = assertSafeIsolationRoot(environment.SAMS_TEST_ISOLATION_ROOT);
  const owner = JSON.parse(readFileSync(join(root, OWNER), 'utf8'));
  if (owner.schema !== 'cp122-delivery-owner/1' || owner.root !== root || !Number.isSafeInteger(owner.ownerPid)) throw new Error('CP122_DELIVERY_OWNER');
  const expected = buildIsolatedProcessEnvironment(describeIsolationLayout(root));
  for (const key of PATH_KEYS) if (environment[key] !== expected[key] || process.env[key] !== environment[key]) throw new Error(`CP122_DELIVERY_ENVIRONMENT_${key}`);
  if (process.env.SAMS_TEST_ISOLATION_ROOT !== root || process.env.SAMS_DTD_ROOT !== '') throw new Error('CP122_DELIVERY_ENVIRONMENT_ROOT');
  return root;
}
export interface DeliveryOptions {
  readonly tree: string; readonly environment: NodeJS.ProcessEnv; readonly modelsRoot: string;
  readonly spaceLabel: string; readonly textsJson: string; readonly output: string; readonly selection?: LlamaLaunchSelection;
  /** Harness patience, not a product setting. No extra model load is used for warmup. */
  readonly warmupAttempts?: number; readonly warmupDelayMs?: number;
}
/** afterComposition is a code-only fake-transport seam. CLI/config JSON cannot supply a function. */
export async function runDelivery(options: DeliveryOptions, afterComposition?: (composition: BrokerComposition) => void | Promise<void>) {
  const root = checkDeliveryEnvironment(options.environment), tree = resolve(options.tree), output = assertPathInsideIsolationRoot(options.output, root);
  if (!isAbsolute(options.modelsRoot)) throw new Error('CP122_DELIVERY_MODELS_ROOT');
  if (['documents.f32', 'queries.f32', 'arm.json'].some(file => existsSync(join(output, file)))) throw new Error('CP122_DELIVERY_OUTPUT_EXISTS');
  const raw = readFileSync(options.textsJson), texts = JSON.parse(raw.toString('utf8'));
  if (!texts || !Array.isArray(texts.documents) || !Array.isArray(texts.queries)
    || ![...texts.documents, ...texts.queries].every(text => typeof text === 'string')) throw new Error('CP122_DELIVERY_TEXTS');
  const moduleAt = (file: string) => import(pathToFileURL(join(tree, 'src', file)).href);
  const [spaces, broker, selectionModule, timing, constants, incidents] = await Promise.all([
    moduleAt('embedding/vector-space.ts'), moduleAt('embedding/broker/space-broker.ts'), moduleAt('embedding/broker/llama-selection.ts'),
    moduleAt('embedding/gpu-timing.ts'), moduleAt('constants.ts'), moduleAt('embedding/broker/gpu-incidents.ts')]);
  const space = spaces.LLAMA_SPACES.find((space: any) => space.label === options.spaceLabel);
  if (!space) throw new Error('CP122_DELIVERY_SPACE');
  if (options.selection && (!selectionModule.isLlamaLaunchSelection(options.selection) || !options.selection.deviceName.trim()
    || options.selection.modelManifest !== space.modelManifest)) throw new Error('CP122_DELIVERY_SELECTION');
  const runtime = await moduleAt('embedding/broker/runtime-root.ts');
  const rawRuntime = runtime.resolveRuntimeDirectoryWithBranch(options.environment).path;
  assertPathInsideIsolationRoot(rawRuntime, root);
  // No existing supervisor, not even one left by an earlier arm: this arm owns a fresh realm.
  if (existsSync(join(rawRuntime, 'spaces', broker.spaceRealmKey(space)))) throw new Error('CP122_DELIVERY_REALM_NOT_FRESH');
  const composed = broker.composeSpaceBroker(space, { modelsRoot: options.modelsRoot, runtimeRoot: rawRuntime, gpuTimingRoot: rawRuntime,
    embeddingMode: 'gpu', realmShared: false, llamaSelection: options.selection, idleShutdownMs: constants.EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS,
    workerEntry: join(tree, 'tests', 'fixtures', 'cp122-delivery-worker.ts') });
  const started = performance.now(), elapsed = () => Math.round(performance.now() - started);
  const report: any = { schema: 'cp122-delivery/1', tree, modelsRoot: options.modelsRoot, space: space.label,
    inputSha256: createHash('sha256').update(raw).digest('hex'), dimensions: space.dimensions, selection: options.selection ?? null,
    composition: composed.ok ? 'ready_to_establish' : composed.reason, idleShutdownMs: constants.EMBEDDING_BROKER_IDLE_SHUTDOWN_MIN_MS,
    runtimeDirectory: composed.ok ? composed.composition.runtimeDirectory : null, firstVectorMs: null };
  const docs: (Float32Array | null)[] = [], queries: (Float32Array | null)[] = [], docAttrs: unknown[] = [], queryAttrs: unknown[] = [];
  const docMisses: unknown[] = [], queryMisses: unknown[] = [], callTimings: unknown[] = [];
  try {
    if (composed.ok) {
      await afterComposition?.(composed.composition);
      const { foreground, background } = composed.composition.providers;
      for (let i = 0; i < (options.warmupAttempts ?? 120); i++) {
        const result = await foreground.embedQueryAttributed('public delivery startup check');
        if (result.vector) { report.firstVectorMs = elapsed(); break; }
        if (i + 1 < (options.warmupAttempts ?? 120)) await Bun.sleep(options.warmupDelayMs ?? 2000);
      }
      for (let i = 0; i < texts.documents.length; i += 16) {
        const t = performance.now(), result = await background.embedDocumentBatchAttributed(texts.documents.slice(i, i + 16));
        callTimings.push({ kind: 'document_batch', serviceClass: 'background', index: i, items: result.vectors.length, ms: performance.now() - t });
        result.vectors.forEach((vector: Float32Array | null, j: number) => { docs.push(vector); docAttrs.push(result.attributions?.[j] ?? null);
          if (!vector) docMisses.push({ index: i + j, failureClass: result.failureClass ?? null }); });
      }
      for (let i = 0; i < texts.queries.length; i++) {
        const t = performance.now(), result = await foreground.embedQueryAttributed(texts.queries[i]); queries.push(result.vector); queryAttrs.push(result.attribution ?? null);
        callTimings.push({ kind: 'query', serviceClass: 'foreground', index: i, ms: performance.now() - t });
        if (!result.vector) queryMisses.push({ index: i, miss: result.miss ?? null });
      }
    } else {
      for (let i = 0; i < texts.documents.length; i++) { docs.push(null); docMisses.push({ index: i, failureClass: composed.reason }); }
      for (let i = 0; i < texts.queries.length; i++) { queries.push(null); queryMisses.push({ index: i, miss: composed.reason }); }
    }
  } finally { if (composed.ok) await composed.composition.client.close(); }
  const pack = (vectors: (Float32Array | null)[]) => {
    const bytes = Buffer.alloc(vectors.length * space.dimensions * 4);
    vectors.forEach((vector, i) => {
      if (vector && (vector.length !== space.dimensions || !vector.every(Number.isFinite))) throw new Error('CP122_DELIVERY_VECTOR');
      for (let j = 0; j < space.dimensions; j++) bytes.writeFloatLE(vector?.[j] ?? NaN, (i * space.dimensions + j) * 4);
    }); return bytes;
  };
  mkdirSync(output, { recursive: true });
  const documentBytes = pack(docs), queryBytes = pack(queries);
  writeFileSync(join(output, 'documents.f32'), documentBytes, { flag: 'wx' }); writeFileSync(join(output, 'queries.f32'), queryBytes, { flag: 'wx' });
  const unique = (values: unknown[]) => [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
  report.documents = { count: docs.length, misses: docMisses, attributions: unique(docAttrs), sha256: createHash('sha256').update(documentBytes).digest('hex') };
  report.queries = { count: queries.length, misses: queryMisses, attributions: unique(queryAttrs), sha256: createHash('sha256').update(queryBytes).digest('hex') };
  report.calls = callTimings; report.totalMs = elapsed();
  const backend = options.selection?.provider === 'llamacpp-vulkan' ? 'Vulkan' : 'CUDA';
  report.timingVerdict = timing.readGpuTimingRecord(join(rawRuntime, timing.gpuTimingFile(backend, space.modelManifest)));
  const starts = join(rawRuntime, 'cp122-delivery-starts'); report.starts = []; report.invalidStartRecords = 0;
  if (existsSync(starts)) for (const file of readdirSync(starts).filter(file => file.endsWith('.json'))) {
    try {
      const start = JSON.parse(readFileSync(join(starts, file), 'utf8'));
      if (start.schema !== 'cp122-delivery-start/1') throw new Error('record');
      if (start.modelManifest !== space.modelManifest) continue; // another arm in this owned environment
      if (start.provider !== (options.selection?.provider ?? 'llamacpp-cuda') || start.unitItems !== 1
        || !Number.isSafeInteger(start.workerPid) || start.workerPid <= 0 || !Number.isSafeInteger(start.atMs) || start.atMs <= 0
        || !['starting', 'ready', 'failed'].includes(start.outcome) || !['passed', 'failed', 'unobserved'].includes(start.sentinels)) throw new Error('record');
      if (start.failure && !(start.failure.kind === 'protocol' && start.failure.cause === 'unknown')
        && (!incidents.LLAMA_FAILURE_KINDS.includes(start.failure.kind)
          || ![...incidents.LLAMA_SETUP_CAUSES, ...incidents.GPU_INCIDENT_CAUSES].includes(start.failure.cause))) throw new Error('record');
      // Copy only the telemetry schema, never arbitrary fields from an unexpected JSON file.
      report.starts.push({ schema: start.schema, workerPid: start.workerPid, modelManifest: start.modelManifest, provider: start.provider,
        unitItems: start.unitItems, atMs: start.atMs, outcome: start.outcome, sentinels: start.sentinels,
        ...(start.failure ? { failure: { kind: start.failure.kind, cause: start.failure.cause } } : {}) });
    } catch { report.invalidStartRecords++; }
  }
  writeFileSync(join(output, 'arm.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  return report;
}
if (import.meta.main) {
  const [tree, environmentFile, modelsRoot, spaceLabel, textsJson, output, selectionFile] = process.argv.slice(2);
  if (!tree || !environmentFile || !modelsRoot || !spaceLabel || !textsJson || !output || process.argv.length > 9) throw new Error('CP122_DELIVERY_ARGUMENTS');
  const report = await runDelivery({ tree, environment: JSON.parse(readFileSync(environmentFile, 'utf8')), modelsRoot, spaceLabel, textsJson, output,
    ...(selectionFile ? { selection: JSON.parse(readFileSync(selectionFile, 'utf8')) } : {}) });
  console.log(JSON.stringify({ output, documents: report.documents.count, queries: report.queries.count,
    misses: report.documents.misses.length + report.queries.misses.length, starts: report.starts.length }));
  if (report.composition !== 'ready_to_establish' || report.firstVectorMs === null || report.documents.misses.length || report.queries.misses.length) process.exitCode = 1;
}
