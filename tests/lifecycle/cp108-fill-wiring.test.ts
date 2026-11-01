/** CP-stm-108 stream F item 1 and owner follow-ups: canServeHere (reconciliation's servability) and the switch's log cause.
 * Item 1: the production resolver the family drain and the pre-switch integrity sample use.
 * Drains are background work (ISC 14014): they must get the space's BACKGROUND provider, never the foreground one
 * questions use. Nomic's path is unchanged (the tool-layer provider itself). Model-free: composition is lazy.
 * Calibration: the foreground provider of the same composition is the confusable negative; the test fails if the
 * resolver returns it (as the earlier providerForSpace wiring did).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSpaceProviderResolver, drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { canServeHere, createSpaceSwitchSupervisor, followSelection, pinSpace, reconcileVectorConsumers, rollbackSpace, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import { createEmbeddingRecoveryRuntime } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { seedReadyFiles, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { addEntry, fake8b, longText, migratedDb, resolverFor } from '../fixtures/cp108-families.js';
import { providerForSpace, registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, setSpaceUnservable } from '../../src/embedding/space-health.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { NOMIC_GPU_SPACE_LABEL, QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const root = () => { const r = join(createIsolatedTestDir('cp108-fill-wiring'), 'R'); mkdirSync(r, { recursive: true }); return r; };
const tool = (mode: 'gpu' | 'cpu_only' = 'gpu') => ({ embeddingMode: mode, modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider);
afterEach(() => { resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

describe('CP108 F1: drains use the background provider', () => {
  test.skipIf(process.platform !== 'win32')('the 8B: background provider of the shared composition, not the foreground', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root(), realmShared: true });
    const pair = spaceProviders(t, QWEN3_8B_SPACE.spaceId);
    expect(pair.background).not.toBeNull(); expect(pair.foreground).not.toBeNull();
    expect(pair.background).not.toBe(pair.foreground);
    const got = defaultSpaceProviderResolver(t)(QWEN3_8B_SPACE.spaceId);
    expect(got.provider).toBe(pair.background!);
    // The confusable negative: the query path's provider is the foreground one, which the drain must not get.
    expect(providerForSpace(t, QWEN3_8B_SPACE.spaceId).provider).toBe(pair.foreground!);
    expect(got.provider).not.toBe(providerForSpace(t, QWEN3_8B_SPACE.spaceId).provider);
    expect(got.provider!.dimensions).toBe(1024);
  });
  test.skipIf(process.platform !== 'win32')('the same background provider whichever nomic provider of the pair the caller holds', () => {
    const fg = tool(), bg = tool(); registerSpaceContext([fg, bg], { embeddingMode: 'gpu', runtimeRoot: root(), realmShared: true });
    const a = defaultSpaceProviderResolver(fg)(QWEN3_8B_SPACE.spaceId).provider;
    const b = defaultSpaceProviderResolver(bg)(QWEN3_8B_SPACE.spaceId).provider;
    expect(a).not.toBeNull(); expect(a).toBe(b);
  });
  test('nomic: unchanged, the tool-layer provider itself in its own mode; CPU-only refuses the GPU label', () => {
    const t = tool();
    expect(defaultSpaceProviderResolver(t)(`${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`).provider).toBe(t);
    expect(defaultSpaceProviderResolver(tool('cpu_only'))(`${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`))
      .toEqual({ provider: null, reason: 'space_unavailable_here' });
  });
  test('reasons pass through: no context, unservable, no base provider', () => {
    expect(defaultSpaceProviderResolver(tool())(QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'space_unavailable_here' });
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root() });
    setSpaceUnservable(QWEN3_8B_SPACE.spaceId, 'insufficient_gpu_memory');
    expect(defaultSpaceProviderResolver(t)(QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'insufficient_gpu_memory' });
    expect(defaultSpaceProviderResolver(null)(QWEN3_8B_SPACE.spaceId)).toEqual({ provider: null, reason: 'binding_not_admitted' });
  });
});

// ─── canServe: production servability for reconciliation (item 1, ISC 14068 / owner D1) ─────────────────────────
describe('CP108 F1: canServeHere', () => {
  const ID8 = QWEN3_8B_SPACE.spaceId;
  test('nomic legacy labels and IDs as before, with or without a provider', () => {
    for (const base of [null, tool(), tool('cpu_only')]) {
      expect(canServeHere(base)(NOMIC_GPU_SPACE_LABEL)).toBe(true);
      expect(canServeHere(base)(`${NOMIC_GPU_SPACE_LABEL}@0123456789abcdef`)).toBe(true);
    }
  });
  test.skipIf(process.platform !== 'win32')('the 8B: servable with this database\'s broker context; not without one, unservable, CPU-only or another digest', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root(), realmShared: true });
    expect(canServeHere(t)(ID8)).toBe(true);
    // Confusable negatives through the same function: the same ID without a context, without a provider, CPU-only.
    expect(canServeHere(tool())(ID8)).toBe(false);
    expect(canServeHere(null)(ID8)).toBe(false);
    expect(canServeHere(tool('cpu_only'))(ID8)).toBe(false);
    expect(canServeHere(t)(`${QWEN3_8B_SPACE.label}@ffffffffffffffff`)).toBe(false);
    setSpaceUnservable(ID8, 'insufficient_gpu_memory');
    expect(canServeHere(t)(ID8)).toBe(false);
  });
  test.skipIf(process.platform !== 'win32')('reconciliation: a pin to the 8B creates a target under canServeHere; with no provider it parks (the previous production behaviour)', () => {
    const t = tool(); registerSpaceContext([t], { embeddingMode: 'gpu', runtimeRoot: root(), realmShared: true });
    for (const [base, created] of [[t, true], [null, false]] as const) {
      const db = migratedDb(); addEntry(db, 'entry');
      const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: canServeHere(base), vecLoaded: true };
      const pin = pinSpace(db, QWEN3_8B_SPACE.spaceId, 'canServe test', e, ['state'])[0]!;
      if (!pin.ok) throw new Error(`pin refused: ${pin.reason}`);
      expect(pin.changed.includes('create_target')).toBe(created);
      expect(readVectorConsumer(db, 'state')!.target_table !== null).toBe(created);
      db.close();
    }
  });
});

// ─── The switch's log cause (owner item (1)) ─────────────────────────────────────────────────────────────────────
describe('CP108 F: the switched line names what wanted the space', () => {
  let oplog: Record<string, unknown>[] = [];
  beforeEach(() => {
    oplog = [];
    __setEmbeddingOplogSeamsForTests({ append: (_p, data) => { for (const l of data.split('\n').filter(Boolean)) oplog.push(JSON.parse(l)); },
      ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
  });
  afterEach(() => { __setEmbeddingOplogSeamsForTests(null); });
  async function switchVia(how: 'pin' | 'selection') {
    const db = migratedDb(); addEntry(db, 'alpha'); addEntry(db, longText('beta'));
    const e: SpaceSwitchEnvironment = { selection: { gpuSpace: how === 'selection' ? QWEN3_8B_SPACE.spaceId : NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] },
      mode: 'gpu', canServe: () => true, vecLoaded: true };
    if (how === 'pin') pinSpace(db, QWEN3_8B_SPACE.spaceId, 'cause test', e, ['state']); else reconcileVectorConsumers(db, e);
    const p = fake8b();
    await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] });
    const out = await createSpaceSwitchSupervisor(db, e, resolverFor(p)).advance();
    expect(out.switched).toContain('state');
    db.close();
    return oplog.filter(l => l.action === 'switched' && l.consumer === 'state');
  }
  test('a pin-caused switch logs cause pin', async () => {
    expect((await switchVia('pin')).map(l => l.cause)).toEqual(['pin']);
  });
  test('control: a switch the computer selection wanted logs cause selection', async () => {
    expect((await switchVia('selection')).map(l => l.cause)).toEqual(['selection']);
  });
});

// ─── Command reasons in the operational log (owner item, stream C P6; 12.5 S3) ───────────────────────────────────
describe('CP108 F: pin, follow and rollback record their --reason in the log line', () => {
  let oplog: Record<string, unknown>[] = [];
  beforeEach(() => {
    oplog = [];
    __setEmbeddingOplogSeamsForTests({ append: (_p, data) => { for (const l of data.split('\n').filter(Boolean)) oplog.push(JSON.parse(l)); },
      ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
  });
  afterEach(() => { __setEmbeddingOplogSeamsForTests(null); });
  const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true };
  test('each command\'s reason reads back from its own line; automatic lines carry none', async () => {
    const db = migratedDb(); addEntry(db, 'alpha');
    pinSpace(db, QWEN3_8B_SPACE.spaceId, '  pin reason P  ', e, ['state']);
    const p = fake8b();
    await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] });
    await createSpaceSwitchSupervisor(db, e, resolverFor(p)).advance();
    rollbackSpace(db, 'rollback reason R', e, ['state']);
    followSelection(db, 'follow reason F', e, ['state']);
    db.close();
    const by = (action: string) => oplog.filter(l => l.action === action);
    expect(by('pinned').map(l => l.reason)).toEqual(['pin reason P']);
    expect(by('rolled_back').map(l => l.reason)).toEqual(['rollback reason R']);
    expect(by('followed').map(l => l.reason)).toEqual(['follow reason F']);
    // Control: the automatic changes of the same sequence (target created, switched) record no reason.
    expect(by('target_created').length + by('switched').length).toBeGreaterThan(1);
    expect([...by('target_created'), ...by('switched')].some(l => 'reason' in l)).toBe(false);
  });
  test('a long or multi-line reason is flattened and shortened, marked, so the line is still written', () => {
    const db = migratedDb();
    pinSpace(db, QWEN3_8B_SPACE.spaceId, `line one\nline two\t${'x'.repeat(2000)}`, e, ['state']);
    db.close();
    const line = oplog.find(l => l.action === 'pinned')!;
    expect(line).toBeDefined();
    expect(String(line.reason)).toStartWith('line one line two x');
    expect(String(line.reason)).not.toContain('\n');
    expect(line.reason_truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(line), 'utf8')).toBeLessThanOrEqual(512);
  });
});

// ─── Per-consumer switching in the recovery runtime (owner decision on ISC 14143) ────────────────────────────────
describe('CP108 F: a completed target switches without waiting for another consumer\'s fill', () => {
  test('state switches in the same pass while the files target is still filling; files switches after', async () => {
    __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
    const dir = createIsolatedTestDir('cp108-per-consumer');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    for (let i = 0; i < 3; i++) addEntry(db, `state row ${i}`);
    seedReadyFiles(db, ['FILEMARK one: a file for the gated fill.', 'FILEMARK two: another file.']);
    const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true };
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'per-consumer test', e, ['state', 'files']);
    // The files fill blocks until released, so the files target is still filling when state completes.
    const eight = fake8b();
    let gateHit = false, release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const inner = eight.embedDocumentBatchAttributed!.bind(eight);
    eight.embedDocumentBatchAttributed = async (texts: string[]) => {
      if (texts.some(t => t.includes('FILEMARK'))) { gateHit = true; await gate; }
      return inner(texts);
    };
    const abort = new AbortController();
    const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: 'cp108-f', provider: new WriterProvider(), vecAvailable: true,
      signal: abort.signal, watcher: () => null, sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: e, spaceResolver: resolverFor(eight) });
    const set = (c: 'state' | 'files') => readVectorConsumer(db, c)!;
    try {
      const run = runtime.resume('startup');
      for (let i = 0; i < 200 && !gateHit; i++) await Bun.sleep(10);
      expect(gateHit).toBe(true);
      // While the files fill is blocked: state already switched; files (not complete) has not.
      expect(set('state').active_space).toBe(QWEN3_8B_SPACE.spaceId);
      expect(set('files').active_space).not.toBe(QWEN3_8B_SPACE.spaceId);
      release();
      await run;
      expect(set('files').active_space).toBe(QWEN3_8B_SPACE.spaceId);
    } finally { release(); runtime.dispose(); abort.abort(); db.close(); __setEmbeddingOplogSeamsForTests(null); }
  });
});
