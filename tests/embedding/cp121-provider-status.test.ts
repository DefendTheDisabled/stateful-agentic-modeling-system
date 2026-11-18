import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { getEmbeddingAvailability, enterUnavailable, resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { createEmbeddingProvider, NomicGpuPlatformPlaceholder } from '../../src/write/embedding.js';
import { providerForSpace, spaceServableHere } from '../../src/embedding/space-query.js';
import { QWEN3_8B_SPACE, NOMIC_GPU_SPACE_LABEL } from '../../src/embedding/vector-space.js';
import { resetSpaceHealthForTests, setSpaceUnservable, spaceAvailabilityHooks } from '../../src/embedding/space-health.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { insufficientGpuMemoryText, modelSetupRefusedText, providerRecoveryView, semanticUnavailableFor } from '../../src/embedding/visibility.js';
import { engineServiceAvailability, gpuStatusSetupAction, spaceModelLines, consumerSpaceReport } from '../../src/read/embedding-status.js';
import { getStatus } from '../../src/read/status.js';
import { arrange, migratedDb, Q } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { defaultEmbeddingSelection } from '../../src/embedding/default-selection.js';
import { facts, record } from '../fixtures/cp121-selection.js';

async function platform<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: name });
  try { return await run(); } finally { Object.defineProperty(process, 'platform', descriptor); }
}
const config = { embedding_mode: 'gpu' as const, embedding_mode_source: 'detected', embedding_device: 'webgpu' as const,
  embedding_broker_enabled: true, embedding_broker_execution_provider: 'webgpu' as const, embedding_broker_idle_shutdown_ms: 300000 };
afterEach(() => { resetEmbeddingHealthForTests(); resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

test('CP121 Linux GPU factory: distinct local placeholders, no nomic files, no global fault on calls, mode/source/basis preserved', async () => {
  const modelsRoot = join(createIsolatedTestDir('cp121-no-models-'), 'absent');
  const f = facts({ record: { state: 'ok', value: record() } }), snapshot = { facts: f, selection: defaultEmbeddingSelection('linux', f) };
  await platform('linux', async () => {
    const pair = createEmbeddingProvider({ ...config, embedding_default_selection: snapshot }, { modelsRoot });
    expect(pair.foreground).toBeInstanceOf(NomicGpuPlatformPlaceholder); expect(pair.foreground).not.toBe(pair.background);
    for (const provider of [pair.foreground, pair.background]) {
      expect(provider.platformUnavailable).toBe('nomic has no GPU build on this platform');
      expect(provider.startRefusal).toBeUndefined(); expect(provider.localUnavailable).toBeUndefined();
      expect(provider.brokerRuntimeDirectory).toBeUndefined(); // no owned nomic realm/recovery subscription
      expect([provider.embeddingMode, provider.embeddingModeSource, provider.embeddingDefaultSelection]).toEqual(['gpu', 'detected', snapshot]);
      expect(await provider.embedDocument('public fixture')).toBeNull();
      expect(await provider.embedDocumentBatch!(['one', 'two'])).toEqual([null, null]);
      expect(spaceServableHere(provider, `${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`)).toEqual({ servable: false, reason: 'space_unavailable_here' });
      expect(providerRecoveryView(provider).state).toBe('not_applicable'); expect(semanticUnavailableFor(provider)).toBeUndefined();
    }
    expect(getEmbeddingAvailability().available).toBe(true);
    // Current part-A precondition is Windows-only in this B worktree. Cross that seam with a Windows
    // platform fixture to prove both placeholders retained the real 8B composition context, without model work.
    await platform('win32', () => {
      for (const provider of [pair.foreground, pair.background]) expect(providerForSpace(provider, QWEN3_8B_SPACE.spaceId).provider).not.toBeNull();
    });
  });
});
test('CP121 Linux broker-disabled GPU stays refused; CPU mode and the missing-field fallback stay CPU-only', async () => {
  await platform('linux', () => {
    const refused = createEmbeddingProvider({ ...config, embedding_broker_enabled: false });
    expect(refused.foreground.startRefusal?.cause).toBe('gpu_unsupported_platform'); expect(refused.foreground.embeddingMode).toBe('gpu');
    const cpu = createEmbeddingProvider({ ...config, embedding_mode: 'cpu_only', embedding_broker_enabled: false, embedding_device: 'cpu' });
    expect(cpu.foreground.startRefusal).toBeUndefined(); expect(cpu.foreground.embeddingMode).toBe('cpu_only');
    const { embedding_mode: _, ...without } = config;
    const fallback = createEmbeddingProvider({ ...without, embedding_broker_enabled: false, embedding_device: 'cpu' });
    expect(fallback.foreground.embeddingMode).toBe('cpu_only');
  });
});
test('CP121 Linux wording: no nomic fallback/allocation or Windows System-log promise; Windows wording unchanged', async () => {
  const windows = await platform('win32', () => ({ capacity: insufficientGpuMemoryText('Qwen3-8B', 8192, 11676),
    setup: modelSetupRefusedText('Qwen3-8B', 'artifact'), incident: gpuStatusSetupAction({}) }));
  expect(windows.capacity).toContain('with nomic loaded beside it'); expect(windows.setup).toContain('Projects still on nomic are unaffected');
  expect(windows.incident).toContain('Windows System log');
  await platform('linux', () => {
    const capacity = insufficientGpuMemoryText('Qwen3-8B', 8192, 9836);
    expect(capacity).not.toContain('with nomic loaded beside it'); expect(capacity).toContain('provisional Linux estimate');
    expect(capacity).toContain('no nomic GPU fallback');
    for (const cause of ['system_config', 'runtime_library', 'device']) {
      const line = modelSetupRefusedText('Qwen3-8B', cause);
      expect(line).not.toContain('Projects still on nomic are unaffected'); expect(line).toContain('no nomic GPU fallback');
    }
    expect(modelSetupRefusedText('Qwen3-8B', 'system_config')).toContain('/etc/llama.cpp/config.ini');
    expect(modelSetupRefusedText('Qwen3-8B', 'runtime_library')).toContain('GLIBCXX_3.4.32');
    expect(modelSetupRefusedText('Qwen3-8B', 'device')).toContain('sudo nvidia-modprobe -u -c=0');
    expect(gpuStatusSetupAction({})).toContain('kernel journal'); expect(gpuStatusSetupAction({})).not.toContain('Windows System log');
  });
});
test('CP121 platform placeholder does not mask a real engine fault or create an outage while healthy (composition seam)', async () => {
  const pair = await platform('linux', () => createEmbeddingProvider(config, { modelsRoot: createIsolatedTestDir('cp121-status-models-') }));
  const db = migratedDb();
  try {
    arrange(db, 'state', 'active');
    const ctx = { local: true, provider: pair.foreground, mode: 'gpu' as const, brokerEnabled: true,
      selection: { gpuSpace: Q.label, retiredSpaces: [] } };
    // The fixture crosses B's static composition seam only. Native Linux admission remains part A + G1.
    await platform('win32', async () => {
      const hooks = spaceAvailabilityHooks(Q.spaceId);
      hooks.produced?.();
      expect(engineServiceAvailability(ctx)).toEqual({ available: true });
      const healthy = await getStatus({ readDb: db, federationDb: null, projectPath: 'cp121-status', embeddingProvider: pair.foreground,
        resolvedConfig: { embedding_gpu_space: Q.label, embedding_mode: 'gpu', embedding_broker_enabled: true } }, {});
      const report = healthy.projects[0]!;
      if ('error' in report) throw new Error(report.error);
      expect((report.embedding_service as any).available).toBe(true);
      expect(report.anomalies.join('\n')).not.toContain('Local embedding service unavailable');
      const pinnedNomic = consumerSpaceReport(db, ctx)!.consumers.files.join('\n');
      expect(pinnedNomic).toContain('words only'); // files still on nomic, despite healthy 8B
      expect(pinnedNomic).not.toContain('meaning search: available');
      setSpaceUnservable(Q.spaceId, 'model_setup_refused', { cause: 'artifact', totalMiB: null, needMiB: null });
      expect(engineServiceAvailability(ctx)).toEqual({ available: false, reason: 'model_setup_refused' });
      const anomalies: string[] = [];
      expect(spaceModelLines(db, ctx, anomalies)?.join('\n')).toContain('refused'); expect(anomalies.join('\n')).toContain('Qwen3-8B embedding service refused');
    });
    await platform('linux', () => {
      const lines = consumerSpaceReport(db, ctx)!.consumers.entries.join('\n');
      expect(lines).not.toContain("through this project's nomic vectors");
      expect(lines).toContain('words only'); expect(lines).toContain('not filled here (nomic has no GPU build on this platform)');
    });
  } finally { db.close(); }
});
