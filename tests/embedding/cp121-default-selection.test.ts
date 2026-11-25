import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultEmbeddingSelection, readDefaultSelectionFacts, readGpuDetectionRecord, parseGpuDetectionRecord,
  parseGpuDetectionLastCheck, encodeGpuDetectionRecord, encodeGpuDetectionLastCheck, GPU_DETECTION_RECORD_FILE,
  DEFAULT_ENGINE_GPU_SPACE, DEFAULT_NOMIC_GPU_SPACE } from '../../src/embedding/default-selection.js';
import { buildHasEngineGpu, buildHasNomicGpu, resolveEmbeddingMode } from '../../src/embedding/mode.js';
import { resolveEmbeddingSpaceSelection } from '../../src/embedding/space-selection.js';
import { defaultSelectionStatusText } from '../../src/embedding/visibility.js';
import { resolveConfig } from '../../src/plugin/config.js';
import { reconcileVectorConsumers } from '../../src/lifecycle/space-switch.js';
import { arrange, migratedDb, Q } from '../fixtures/cp108-families.js';
import { BOOT, MACHINE, device, facts, record } from '../fixtures/cp121-selection.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

test('CP121 decision table: CUDA0 at need, one MiB below, missing, foreign and damaged are distinct', () => {
  const need = 9836, q4 = 'Qwen3-Embedding-4B/q8_0/tq1', q06 = 'Qwen3-Embedding-0.6B/q8_0/tq1';
  for (const [input, mode, space, basis] of [
    [facts({ record: { state: 'ok', value: record({ devices: [device(need)] }) } }), 'gpu', DEFAULT_ENGINE_GPU_SPACE, 'detected_gpu'],
    // Release item B (CP-122 D4): the Linux 4B and 0.6B rows are admitted, so below the 8B need the 4B serves from
    // its 6,274 MiB need, the 0.6B from 2,330, and only below that does the processor apply (gpu_below_need).
    [facts({ record: { state: 'ok', value: record({ devices: [device(need - 1)] }) } }), 'gpu', q4, 'detected_gpu'],
    [facts({ record: { state: 'ok', value: record({ devices: [device(6274)] }) } }), 'gpu', q4, 'detected_gpu'],
    [facts({ record: { state: 'ok', value: record({ devices: [device(6273)] }) } }), 'gpu', q06, 'detected_gpu'],
    [facts({ record: { state: 'ok', value: record({ devices: [device(2330)] }) } }), 'gpu', q06, 'detected_gpu'],
    [facts({ record: { state: 'ok', value: record({ devices: [device(2329)] }) } }), 'cpu_only', DEFAULT_ENGINE_GPU_SPACE, 'gpu_below_need'],
    [facts(), 'cpu_only', DEFAULT_ENGINE_GPU_SPACE, 'no_measurement'],
    [facts({ record: readGpuDetectionRecord('fixture', MACHINE, () => encodeGpuDetectionRecord(record({ machineId: '2'.repeat(32) }))) }), 'cpu_only', DEFAULT_ENGINE_GPU_SPACE, 'no_measurement'],
    [facts({ record: readGpuDetectionRecord('fixture', MACHINE, () => '{') }), 'gpu', DEFAULT_ENGINE_GPU_SPACE, 'record_unreadable'],
    [facts({ record: readGpuDetectionRecord('fixture', MACHINE, () => { throw Object.assign(new Error(), { code: 'EACCES' }); }) }), 'gpu', DEFAULT_ENGINE_GPU_SPACE, 'record_unreadable'],
  ] as const) {
    const result = defaultEmbeddingSelection('linux', input);
    expect([result.mode, result.gpuSpace, result.basis.kind]).toEqual([mode, space, basis]);
  }
  expect(readGpuDetectionRecord('fixture', MACHINE, () => { throw Object.assign(new Error(), { code: 'ENOENT' }); })).toEqual({ state: 'no_measurement' });
});
test('CP121 CUDA0 lookup: not Vulkan shared memory, largest memory or first array entry', () => {
  // Below every admitted Linux tier (0.6B: 2,330 MiB), so only a wrongly chosen larger device could give GPU mode.
  for (const devices of [[{ ...device(33474, 'Vulkan'), deviceType: 'integrated' as const }],
    [device(33474, 'Vulkan'), device(2329)], [device(65536, 'CUDA', 1), device(2329)]]) {
    expect(defaultEmbeddingSelection('linux', facts({ record: { state: 'ok', value: record({ devices }) } })).mode).toBe('cpu_only');
  }
  expect(defaultEmbeddingSelection('linux', facts({ record: { state: 'ok', value: record({ devices: [device(1, 'CUDA', 1), device(9836)] }) } })).basis)
    .toMatchObject({ kind: 'detected_gpu', totalMiB: 9836 });
});
test('CP121 codecs: exact, immutable, honest null metadata and independent last-check grammar', () => {
  const r = parseGpuDetectionRecord(JSON.parse(encodeGpuDetectionRecord(record())))!;
  expect(Object.isFrozen(r)).toBe(true); expect(Object.isFrozen(r.devices[0])).toBe(true);
  expect(r.devices[0]).toMatchObject({ name: null, vendor: null, deviceType: null });
  for (const bad of [{ ...r, machineId: '' }, { ...r, measuredBootId: 'host boot time' }, { ...r, extra: true },
    { ...r, devices: [device(-1)] }, { ...r, devices: [device(), device()] },
    { ...r, devices: [{ ...device(), deviceType: 'NVIDIA' }] }]) expect(parseGpuDetectionRecord(bad)).toBeNull();
  const check = { bootId: BOOT, atMs: 1001, outcome: 'no_cuda0' as const, cause: 'device' as const };
  expect(parseGpuDetectionLastCheck(JSON.parse(encodeGpuDetectionLastCheck(check)))).toEqual(check);
  expect(parseGpuDetectionLastCheck({ ...check, outcome: 'anything' })).toBeNull();
  expect(parseGpuDetectionLastCheck({ ...check, cause: 'raw loader text' })).toBeNull();
});
test('CP121 sticky selection: no last-check outcome or installation-file condition supplies a mode', () => {
  const capable = record();
  for (const outcome of ['no_cuda0', 'failed', 'timeout', 'aborted', 'ineligible'] as const) {
    const input = facts({ record: { state: 'ok', value: capable }, lastCheck: { bootId: BOOT, atMs: 1100, outcome } });
    expect(defaultEmbeddingSelection('linux', input)).toMatchObject({ mode: 'gpu', basis: { kind: 'detected_gpu', totalMiB: 16384 } });
  }
  // No installation paths occur in the policy's input: deleting runtime/GGUF/receipt cannot undo it.
  expect(defaultEmbeddingSelection('linux', facts({ record: { state: 'ok', value: record({ devices: [device(2329)] }) } })).mode).toBe('cpu_only');
});
test('CP122 extends Windows facts; unsupported platforms still do zero detection reads', () => {
  let reads = 0;
  expect(readDefaultSelectionFacts('win32', { read: () => { reads++; throw Object.assign(new Error(), { code: 'ENOENT' }); } })?.record.state).toBe('no_measurement');
  expect(reads).toBe(10);
  expect(readDefaultSelectionFacts('darwin', { read: () => { throw new Error('must not read'); } })).toBeUndefined();
  expect(defaultEmbeddingSelection('win32')).toMatchObject({ mode: 'gpu', gpuSpace: DEFAULT_NOMIC_GPU_SPACE, basis: { kind: 'no_measurement' } });
  expect(defaultEmbeddingSelection('darwin').mode).toBe('cpu_only');
  expect([buildHasNomicGpu('win32'), buildHasNomicGpu('linux'), buildHasEngineGpu('win32'), buildHasEngineGpu('linux')]).toEqual([true, false, true, true]);
});
test('CP121 mode and space use one selection; explicit computer keys win; project keys cannot', () => {
  const selected = defaultEmbeddingSelection('linux', facts({ record: { state: 'ok', value: record() } }));
  expect(resolveEmbeddingMode({ platform: 'linux', defaultSelection: selected, project: { embedding_broker_execution_provider: 'cpu' } }))
    .toMatchObject({ mode: 'gpu', source: 'detected' });
  expect(resolveEmbeddingMode({ platform: 'linux', defaultSelection: selected, global: { embedding_broker_execution_provider: 'cpu' } }))
    .toMatchObject({ mode: 'cpu_only', source: 'global' });
  expect(resolveEmbeddingMode({ platform: 'linux', global: { embedding_broker_execution_provider: 'webgpu' } }))
    .toMatchObject({ mode: 'gpu', source: 'global' });
  expect(resolveEmbeddingMode({ platform: 'linux', defaultSelection: selected, global: { embedding_broker_enabled: false, embedding_device: 'cpu' } }))
    .toMatchObject({ mode: 'cpu_only', key: 'embedding_device' });
  expect(resolveEmbeddingSpaceSelection({ global: { embedding_gpu_space: DEFAULT_NOMIC_GPU_SPACE } }, 'linux', selected).gpuSpace).toBe(DEFAULT_ENGINE_GPU_SPACE);
  expect(resolveEmbeddingSpaceSelection({ global: { embedding_gpu_space: DEFAULT_NOMIC_GPU_SPACE } }, 'win32').gpuSpace).toBe(DEFAULT_NOMIC_GPU_SPACE);
});
test('CP121 config: one running snapshot, later records only affect later resolutions, explicit modes suppress facts', () => {
  const root = createIsolatedTestDir('cp121-config-'), project = join(root, 'project'), global = join(root, 'config', 'opencode');
  mkdirSync(project, { recursive: true }); mkdirSync(global, { recursive: true });
  const env = { XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state') };
  writeFileSync(join(global, 'sams.json'), '{}');
  const first = resolveConfig(project, env, 'linux');
  expect(first.embedding_mode).toBe('cpu_only');
  const r = first.embedding_default_selection!;
  expect(r.facts.recordPath).toBe(join(env.XDG_STATE_HOME, 'acf', 'sams', 'broker', GPU_DETECTION_RECORD_FILE));
  // An unreadable record keeps GPU/8B and never infers processor mode, on either test platform.
  mkdirSync(join(env.XDG_STATE_HOME, 'acf', 'sams', 'broker'), { recursive: true }); writeFileSync(r.facts.recordPath, '{');
  const next = resolveConfig(project, env, 'linux');
  expect(next.embedding_mode).toBe('gpu'); expect(next.embedding_gpu_space).toBe(DEFAULT_ENGINE_GPU_SPACE);
  expect(next.embedding_default_selection!.selection.basis.kind).toBe('record_unreadable');
  expect(first.embedding_mode).toBe('cpu_only'); expect(r.selection.basis.kind).toBe('no_measurement');
  writeFileSync(join(global, 'sams.json'), JSON.stringify({ embedding_broker_execution_provider: 'cpu' }));
  const explicit = resolveConfig(project, env, 'linux'); expect(explicit.embedding_mode).toBe('cpu_only'); expect(explicit.embedding_default_selection).toBeUndefined();
  expect(readFileSync(join(global, 'sams.json'), 'utf8')).not.toContain('embedding_default_selection');
});
test('CP121 status: every basis, last-known capability, stale check suppression and pending next-start change', () => {
  for (const input of [facts(), facts({ record: { state: 'record_unreadable' } }),
    facts({ record: { state: 'ok', value: record({ devices: [device(8192)] }) } }), facts({ record: { state: 'ok', value: record() } })]) {
    const text = defaultSelectionStatusText({ facts: input, selection: defaultEmbeddingSelection('linux', input) });
    if (input.record.state === 'record_unreadable') {
      expect(text).toContain(input.recordPath); expect(text).toContain('has not inferred processor mode'); expect(text).toContain('resets detection');
    } else expect(text).toMatch(/no CUDA0 measurement yet|below the smallest enabled tier|no fitting GPU tier is enabled and admitted|against a need/);
  }
  const gpu = facts({ record: { state: 'ok', value: record() } });
  // Render a previously selected GPU snapshot.
  const snapshot = { facts: gpu, selection: { mode: 'gpu' as const, gpuSpace: DEFAULT_ENGINE_GPU_SPACE,
    basis: { kind: 'detected_gpu' as const, totalMiB: 16384, needMiB: 9836, measuredAtMs: 1000 } } };
  expect(defaultSelectionStatusText(snapshot, { ...gpu, lastCheck: { bootId: BOOT, atMs: 1100, outcome: 'no_cuda0', cause: 'device' } })).toContain('Last known capable; not currently observed');
  expect(defaultSelectionStatusText(snapshot, { ...gpu, lastCheck: { bootId: BOOT, atMs: 999, outcome: 'failed' } })).not.toContain('not currently observed');
  const cpu = facts();
  expect(defaultSelectionStatusText(snapshot, cpu)).toContain('takes effect at the next start');
});
test('CP121 mixed processes: the older unpinned CPU process does not roll an active 8B family back', () => {
  const db = migratedDb();
  try {
    arrange(db, 'state', 'active');
    const row = db.query("SELECT active_table,active_space FROM vector_consumers WHERE consumer='state'").get();
    const env = { mode: 'cpu_only' as const, selection: { gpuSpace: DEFAULT_ENGINE_GPU_SPACE, retiredSpaces: [] }, canServe: () => false,
      vecLoaded: true, backstopFederation: { kind: 'none' as const } };
    reconcileVectorConsumers(db, env);
    expect(db.query("SELECT active_table,active_space FROM vector_consumers WHERE consumer='state'").get()).toEqual(row);
    expect((row as any).active_space).toBe(Q.spaceId);
  } finally { db.close(); }
});
