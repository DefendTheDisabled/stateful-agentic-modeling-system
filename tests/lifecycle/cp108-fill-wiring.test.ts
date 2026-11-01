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
import { defaultSpaceProviderResolver, drainSpaceFamilies, familyPendingCount, maintainedFamilies } from '../../src/lifecycle/space-migration.js';
import { Database } from 'bun:sqlite';
import { backfillFileEmbeddings } from '../../src/files/indexer.js';
import { canServeHere, createSpaceSwitchSupervisor, followSelection, pinSpace, reconcileConsumer, reconcileVectorConsumers, rollbackSpace, type SpaceSwitchEnvironment } from '../../src/lifecycle/space-switch.js';
import { createEmbeddingRecoveryRuntime } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { seedReadyFiles, seedSession, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { readVectorConsumer } from '../../src/embedding/space-families.js';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { addEntry, arrange, fake8b, longText, migratedDb, resolverFor, set8b } from '../fixtures/cp108-families.js';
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

// ─── Read families catch up before target fills (owner pass 2, issue 1) ──────────────────────────────────────────
describe('CP108 F: every family searches read catches up before any target fills', () => {
  test('nomic file rows and the 8B sessions active family are current before the first 8B files target call', async () => {
    __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
    const dir = createIsolatedTestDir('cp108-read-first');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true };
    const eight = fake8b();
    // Sessions already on the 8B (switched through the production path), with one row it has not embedded yet.
    seedSession(db, 'SESSIONMARK first session row', 0);
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'sessions on the 8B', env, ['sessions']);
    await drainSpaceFamilies(db, eight, { owner: 't', resolver: resolverFor(eight), consumers: ['sessions'] });
    expect((await createSpaceSwitchSupervisor(db, env, resolverFor(eight)).advance()).switched).toContain('sessions');
    const late = seedSession(db, 'SESSIONMARK late session row', 1);
    const sessionsTable = readVectorConsumer(db, 'sessions')!.active_table!;
    // Files: nomic rows pending, and a pinned 8B target.
    seedReadyFiles(db, ['FILEMARK one: a file.', 'FILEMARK two: another file.']);
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'files to the 8B', env, ['files']);
    expect(readVectorConsumer(db, 'files')!.target_table).not.toBeNull();
    const nomicPending = () => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM project_files WHERE embedding_status<>'complete'`).get()!.n;
    expect(nomicPending()).toBe(2);
    const order: string[] = [];
    const seen: { atFirstFileTarget: { nomicPending: number; lateSession: boolean } | null } = { atFirstFileTarget: null };
    const inner = eight.embedDocumentBatchAttributed!.bind(eight);
    eight.embedDocumentBatchAttributed = async (texts: string[]) => {
      if (texts.some(t => t.includes('FILEMARK'))) {
        order.push('8b-files');
        seen.atFirstFileTarget ??= { nomicPending: nomicPending(),
          lateSession: !!db.query(`SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?`).get(sessionsTable, late) };
      } else if (texts.some(t => t.includes('SESSIONMARK'))) order.push('8b-sessions');
      return inner(texts);
    };
    const nomic = new WriterProvider();
    nomic.beforeReturn = texts => { if (texts.some(t => t.includes('FILEMARK'))) order.push('nomic-files'); };
    const abort = new AbortController();
    const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: 'cp108-f', provider: nomic, vecAvailable: true,
      signal: abort.signal, sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: env, spaceResolver: resolverFor(eight),
      watcher: () => ({ resumePendingEmbeddings: async () => {
        let total = 0;
        for (let i = 0; i < 20; i++) { const n = await backfillFileEmbeddings(db, nomic, undefined, { signal: abort.signal }); total += n; if (!n) break; }
        return total;
      } }) as never });
    try {
      await runtime.resume('startup');
      expect(order).toContain('8b-files');
      expect(seen.atFirstFileTarget).toEqual({ nomicPending: 0, lateSession: true });
      expect(order.indexOf('nomic-files')).toBeLessThan(order.indexOf('8b-files'));
      expect(order.lastIndexOf('8b-sessions')).toBeLessThan(order.indexOf('8b-files'));
      expect(readVectorConsumer(db, 'files')!.active_space).toBe(QWEN3_8B_SPACE.spaceId);
    } finally { runtime.dispose(); abort.abort(); db.close(); __setEmbeddingOplogSeamsForTests(null); }
  });
  test('roles: a drain limited to read roles leaves the target alone; one limited to target fills only it', async () => {
    const db = migratedDb(); addEntry(db, 'alpha'); addEntry(db, 'beta');
    const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true };
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'roles', env, ['state']);
    const p = fake8b();
    expect((await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), roles: ['active', 'retained'] })).embedded).toBe(0);
    expect(p.calls.length).toBe(0);
    expect((await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), roles: ['target'] })).embedded).toBe(2);
    db.close();
  });
});

// ─── Claims given back at once after an error (owner pass 2, issue 2) ────────────────────────────────────────────
describe('CP108 F: an error after the claim gives the pass\'s claims back at once', () => {
  /** A store transaction that fails as a second writer's commit makes it fail: the injected connection commits between
   * the store's first read (its fence check) and its first write, so SQLite refuses the stale snapshot's write. */
  function withSnapshotConflict(db: Database, path: string) {
    const other = new Database(path); other.exec('PRAGMA busy_timeout = 0');
    let fired = false;
    const proxy = new Proxy(db, { get(target, prop) {
      if (prop === 'query') return (sql: string) => {
        const stmt = target.query(sql);
        if (fired || !sql.trimStart().startsWith('SELECT attempts FROM vector_family_work')) return stmt;
        return new Proxy(stmt, { get(s, p) {
          if (p === 'get') return (...args: unknown[]) => {
            const row = (s.get as (...a: unknown[]) => unknown)(...args);
            if (!fired) { fired = true; other.query(`INSERT OR REPLACE INTO project_meta(key,value) VALUES('cp108-poke','1')`).run(); }
            return row;
          };
          const v = Reflect.get(s, p); return typeof v === 'function' ? v.bind(s) : v;
        } });
      };
      const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v;
    } }) as Database;
    return { proxy, close: () => other.close(), fired: () => fired };
  }
  test('a store that fails on a second writer\'s commit: claims back immediately, claimable, and the next drain completes', async () => {
    const dir = createIsolatedTestDir('cp108-claims');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    for (let i = 0; i < 5; i++) addEntry(db, `claim row ${i}`);
    const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true };
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'claims', env, ['state']);
    const family = maintainedFamilies(db, ['state']).find(f => f.role === 'target')!;
    const p = fake8b();
    const conflict = withSnapshotConflict(db, path);
    const claimed = () => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'`).get()!.n;
    let error: unknown = null;
    try { await drainSpaceFamilies(conflict.proxy, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] }); }
    catch (e) { error = e; }
    conflict.close();
    expect(conflict.fired()).toBe(true);
    expect(error).not.toBeNull();
    expect(String((error as { code?: string }).code)).toBe('SQLITE_BUSY_SNAPSHOT');
    // Given back at once: nothing left claimed, every row claimable now (not after the 10-minute expiry).
    expect(claimed()).toBe(0);
    expect(familyPendingCount(db, family)).toBe(5);
    expect((await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] })).embedded).toBe(5);
    expect(familyPendingCount(db, family)).toBe(0);
    db.close();
  });
});
// ─── Scope-2 audit S2-01: a page of rejected piece candidates is not the end of the work ─────────────────────────
describe('CP108 F S2-01: drains page past candidates the exact piece check rejects', () => {
  for (const [label, unit, n] of [['multibyte (over 2,048 UTF-8 bytes, under 2,048 UTF-16 units)', '漢', 64],
    ['multibyte, several rejected pages', '漢', 150], ['ASCII control', 'a', 64]] as const) {
    test(`${label}: a later pending row is claimed and filled`, async () => {
      const db = migratedDb();
      try {
        arrange(db, 'state', 'active');
        for (let i = 0; i < n; i++) addEntry(db, `entry ${i} ${unit.repeat(1000)}`);
        const provider = fake8b(), resolver = resolverFor(provider);
        await drainSpaceFamilies(db, provider, { owner: 'probe', resolver });
        const late = addEntry(db, 'late row with no vector');
        const family = maintainedFamilies(db)[0]!;
        expect(familyPendingCount(db, family)).toBe(1);
        const out = await drainSpaceFamilies(db, provider, { owner: 'probe', resolver });
        expect(out.embedded).toBe(1);
        expect(db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(set8b('state').lead, late)).not.toBeNull();
        expect(familyPendingCount(db, family)).toBe(0);
        // And a drain with nothing left returns without a call (the rejected pages are paged through, not looped on).
        const calls = provider.calls.length;
        expect((await drainSpaceFamilies(db, provider, { owner: 'probe', resolver })).embedded).toBe(0);
        expect(provider.calls.length).toBe(calls);
      } finally { db.close(); }
    });
  }
});

// ─── Scope-2 audit S2-02: a target parked during its fill stops at the in-flight call ────────────────────────────
describe('CP108 F S2-02: a target parked by another window during a fill stops after the in-flight call', () => {
  for (const park of [true, false]) test(park ? 'parked on the first call: one call stores, the rest is given back, no new batch' : 'control: not parked, all 96 rows fill in three calls', async () => {
    const dir = createIsolatedTestDir('cp108-park-during-fill');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    const other = migratedDb(path); // another window's connection
    try {
      arrange(db, 'state', 'target');
      for (let i = 0; i < 96; i++) addEntry(db, `pending entry ${i}`);
      const provider = fake8b();
      const normal = provider.embedDocumentBatchAttributed!.bind(provider);
      let first = true;
      provider.embedDocumentBatchAttributed = async (texts: string[]) => {
        if (first) {
          first = false;
          if (park) reconcileConsumer(other, 'state', { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu',
            canServe: () => true, vecLoaded: true });
        }
        return normal(texts);
      };
      const result = await drainSpaceFamilies(db, provider, { owner: 'probe', resolver: resolverFor(provider) });
      expect(!!readVectorConsumer(db, 'state')!.parked_at).toBe(park);
      if (park) {
        expect(provider.calls.length).toBe(1);
        expect(result.embedded).toBe(32); // the in-flight call stores under its fence
        // Nothing left claimed: the undispatched group and no second batch.
        expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'").get()!.n).toBe(0);
      } else {
        expect(provider.calls.length).toBe(3);
        expect(result.embedded).toBe(96);
      }
    } finally { other.close(); db.close(); }
  });
});