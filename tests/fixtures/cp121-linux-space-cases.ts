/** Real Linux cases, loaded only after the optional tests-only mutation loader. */
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createEmbeddingProvider } from '../../src/write/embedding.js';
import { registerSpaceContext, providerForSpace, spaceProviders, spaceServableHere } from '../../src/embedding/space-query.js';
import { requestSpaceFor } from '../../src/embedding/space-readers.js';
import { QWEN3_8B_SPACE, NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { composeSpaceBroker, bindingSpaceRefusal, spaceBrokerPrecondition, spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { spaceModelFiles, writeSpaceRefusal, watchedFilesFingerprint } from '../../src/embedding/broker/space-refusal.js';
import { resolveRuntimeDirectoryWithBranch } from '../../src/embedding/broker/discovery.js';
import { initialGenerations, writeGenerations, initialGpuRecovery, writeGpuRecovery, machineBootEpochMs } from '../../src/embedding/broker/failure-record.js';
import { spaceAvailabilityHooks, resetSpaceHealthForTests } from '../../src/embedding/space-health.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { engineServiceAvailability, consumerSpaceReport, spaceModelLines } from '../../src/read/embedding-status.js';
import { getStatus } from '../../src/read/status.js';
import { arrange, migratedDb } from '../fixtures/cp108-families.js';
import { QWEN3_8B_GGUF, llamaRuntimeArtifacts, QWEN3_8B_ARTIFACTS } from '../../src/core/model-artifacts.js';

const linux = process.platform === 'linux';
const cfg = { embedding_mode: 'gpu' as const, embedding_mode_source: 'global', embedding_device: 'webgpu' as const,
  embedding_broker_enabled: true, embedding_broker_execution_provider: 'webgpu' as const, embedding_broker_idle_shutdown_ms: 300000 };
afterEach(() => { resetEmbeddingHealthForTests(); resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cp121-space-')), modelsRoot = join(root, 'models');
  const pair = createEmbeddingProvider(cfg, { modelsRoot });
  const options = { embeddingMode: 'gpu' as const, modelsRoot, runtimeRoot: join(root, 'R') };
  registerSpaceContext([pair.foreground, pair.background], options);
  return { root, pair, options, dir: spaceRuntimeDirectory(options.runtimeRoot, QWEN3_8B_SPACE) };
}
test.skipIf(!linux)('CP121 real Linux composition admits x64 only, uses Linux profile/cost and both placeholder contexts without nomic files', async () => {
  const s = setup();
  expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, s.options)).toBeNull();
  expect(spaceBrokerPrecondition(QWEN3_8B_SPACE, s.options, { os: 'linux', arch: 'arm64' })).toBe('space_unavailable_here');
  expect(s.dir).toMatch(/\/spaces\/[0-9a-f]{8}\/linux\/[^/]+\/\d+-\d+$/);
  const made = composeSpaceBroker(QWEN3_8B_SPACE, s.options); expect(made.ok).toBe(true);
  if (!made.ok) throw new Error('Linux composition refused');
  expect(made.composition.runtimeDirectory).toBe(s.dir); expect(made.composition.binding).toBe('llamacpp-cuda-linux/q8_0');
  const client = made.composition.client as any;
  expect(client.config.expectedProfile.os).toBe('linux');
  const foreground = providerForSpace(s.pair.foreground, QWEN3_8B_SPACE.spaceId), background = providerForSpace(s.pair.background, QWEN3_8B_SPACE.spaceId);
  expect(foreground.provider).not.toBeNull(); expect(background.provider).not.toBeNull();
  expect(s.pair.foreground.brokerRuntimeDirectory).toBeUndefined();
  expect(await s.pair.foreground.embedDocument('public nomic placeholder')).toBeNull();
  await made.composition.client.close();
});
test.skipIf(!linux)('CP121 Linux refusal reads qualified record and Linux watch list; raw-root/Windows files are confusable controls', () => {
  const s = setup(), linuxFiles = spaceModelFiles(s.options.modelsRoot), windowsFiles = spaceModelFiles(s.options.modelsRoot, undefined, 'win32');
  expect(linuxFiles.slice(0, -1)).toEqual([QWEN3_8B_GGUF, ...llamaRuntimeArtifacts('linux')].map(a => join(s.options.modelsRoot, a.path)));
  expect(windowsFiles.slice(0, -1)).toEqual(QWEN3_8B_ARTIFACTS.map(a => join(s.options.modelsRoot, a.path)));
  const lib = linuxFiles.find(f => f.endsWith('/libggml-cuda.so'))!; mkdirSync(dirname(lib), { recursive: true }); writeFileSync(lib, 'public fixture bytes');
  const refusal = { kind: 'model_setup_refused' as const, cause: 'runtime_library' as const, totalMiB: null, needMiB: null };
  writeSpaceRefusal(dirname(dirname(dirname(s.dir))), { ...refusal, cause: 'device' }, Date.now(), windowsFiles);
  writeSpaceRefusal(s.dir, refusal, Date.now(), linuxFiles);
  expect(bindingSpaceRefusal(QWEN3_8B_SPACE, s.options)?.cause).toBe('runtime_library');
  spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
  expect(providerForSpace(s.pair.foreground, QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'model_setup_refused' });
  const oldLinux = watchedFilesFingerprint(linuxFiles), oldWindows = watchedFilesFingerprint(windowsFiles);
  writeFileSync(lib, 'replaced public fixture bytes');
  expect(watchedFilesFingerprint(linuxFiles)).not.toBe(oldLinux); expect(watchedFilesFingerprint(windowsFiles)).toBe(oldWindows);
  expect(providerForSpace(s.pair.foreground, QWEN3_8B_SPACE.spaceId).provider).not.toBeNull();
});
test.skipIf(!linux)('CP121 Linux query recovery reads qualified schedule, not absent raw-root record; due call alone retries', () => {
  const s = setup(), now = Date.now(), due = now + 30000;
  writeGenerations(s.dir, { ...initialGenerations(), generationsOpened: 1, generationsClosed: 1 });
  writeGpuRecovery(s.dir, { ...initialGpuRecovery(machineBootEpochMs()), consecutiveFailures: 1, countedGeneration: 1,
    incidentStartedAtMs: now, lastFailureAtMs: now, nextAttemptAtMs: due });
  spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).enterUnavailable('broker_unavailable', 1, 1);
  expect(spaceProviders(s.pair.foreground, QWEN3_8B_SPACE.spaceId, due - 1)).toEqual({ foreground: null, background: null, reason: 'gpu_recovering' });
  expect(spaceProviders(s.pair.foreground, QWEN3_8B_SPACE.spaceId, due)).toMatchObject({ attempt: 'recovery' });
});
test.skipIf(!linux)('CP121 Linux healthy/faulted status uses 8B directory without nomic realm; mixed-home nomic call stays words-only', async () => {
  const pair = createEmbeddingProvider(cfg, { modelsRoot: mkdtempSync(join(tmpdir(), 'cp121-status-models-')) });
  const root = resolveRuntimeDirectoryWithBranch().path, dir = spaceRuntimeDirectory(root, QWEN3_8B_SPACE);
  const db = migratedDb(), other = migratedDb();
  try {
    arrange(db, 'state', 'active');
    const ctx = { local: true, provider: pair.foreground, mode: 'gpu' as const, brokerEnabled: true,
      selection: { gpuSpace: QWEN3_8B_SPACE.label, retiredSpaces: [] } };
    spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId).produced?.();
    expect(engineServiceAvailability(ctx)).toEqual({ available: true });
    const healthy = await getStatus({ readDb: db, federationDb: null, projectPath: 'cp121-linux-status', embeddingProvider: pair.foreground,
      resolvedConfig: { embedding_gpu_space: QWEN3_8B_SPACE.label, embedding_mode: 'gpu', embedding_broker_enabled: true } }, {});
    const report = healthy.projects[0]!; if ('error' in report) throw new Error(report.error);
    expect((report.embedding_service as any).available).toBe(true); expect(report.anomalies.join('\n')).not.toContain('Local embedding service unavailable');
    expect(requestSpaceFor([db], 'state')).toBe('qwen3-8b'); expect(requestSpaceFor([db, other], 'state')).toBe('nomic');
    expect(spaceServableHere(pair.foreground, `${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`)).toEqual({ servable: false, reason: 'space_unavailable_here' });
    expect(consumerSpaceReport(db, ctx)!.consumers.files.join('\n')).toContain('words only');
    const now = Date.now(); writeGenerations(dir, { ...initialGenerations(), generationsOpened: 1, generationsClosed: 1 });
    writeGpuRecovery(dir, { ...initialGpuRecovery(machineBootEpochMs()), consecutiveFailures: 4, countedGeneration: 1,
      incidentStartedAtMs: now, lastFailureAtMs: now, nextAttemptAtMs: now + 600000 });
    expect(engineServiceAvailability(ctx)).toEqual({ available: false, reason: 'broker_unavailable' });
    const anomalies: string[] = [], lines = spaceModelLines(db, ctx, anomalies)!.join('\n');
    expect(lines).toContain('needs attention'); expect(lines).toContain('failed 4 times'); expect(lines).not.toContain('Windows System log');
    expect(anomalies.join('\n')).toContain('Qwen3-8B');
  } finally { db.close(); other.close(); for (const name of ['gpu-recovery', 'generations']) { try { unlinkSync(join(dir, name)); } catch {} } }
});
