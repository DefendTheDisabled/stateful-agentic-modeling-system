/** CP-stm-108 stream F item 1 and owner follow-ups: canServeHere (reconciliation's servability) and the switch's log cause.
 * Item 1: the production resolver the family drain and the pre-switch integrity sample use.
 * Drains are background work (ISC 14014): they must get the space's BACKGROUND provider, never the foreground one
 * questions use. Nomic's path is unchanged (the tool-layer provider itself). Model-free: composition is lazy.
 * Calibration: the foreground provider of the same composition is the confusable negative; the test fails if the
 * resolver returns it (as the earlier providerForSpace wiring did).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSpaceProviderResolver, drainSpaceFamilies, familyPendingCount, maintainedFamilies } from '../../src/lifecycle/space-migration.js';
import { Database } from 'bun:sqlite';
import { backfillFileEmbeddings } from '../../src/files/indexer.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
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
  test.skipIf(process.platform !== 'win32')('reasons pass through: no context, unservable, no base provider', () => {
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
      const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: canServeHere(base), vecLoaded: true,
        backstopFederation: { kind: 'none' } };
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
      mode: 'gpu', canServe: () => true, vecLoaded: true, backstopFederation: { kind: 'none' } };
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
  const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
    backstopFederation: { kind: 'none' } };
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
    const e: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
      backstopFederation: { kind: 'none' } };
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
    const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
      backstopFederation: { kind: 'none' } };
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
    const env: SpaceSwitchEnvironment = { selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
      backstopFederation: { kind: 'none' } };
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'roles', env, ['state']);
    const p = fake8b();
    expect((await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), roles: ['active', 'retained'] })).embedded).toBe(0);
    expect(p.calls.length).toBe(0);
    expect((await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), roles: ['target'] })).embedded).toBe(2);
    db.close();
  });
});

// ─── Claims given back at once after an error (owner pass 2, issue 2) ────────────────────────────────────────────
/** A proxy over `db` that runs `onFenceRead` once, inside the store transaction, right after the store's first read
 * (its fence check, `SELECT attempts FROM vector_family_work`) and before its first write. */
function atStoreFenceRead(db: Database, onFenceRead: () => void) {
  let fired = false;
  const proxy = new Proxy(db, { get(target, prop) {
    if (prop === 'query') return (sql: string) => {
      const stmt = target.query(sql);
      if (fired || !sql.trimStart().startsWith('SELECT attempts FROM vector_family_work')) return stmt;
      return new Proxy(stmt, { get(s, p) {
        if (p === 'get') return (...args: unknown[]) => {
          const row = (s.get as (...a: unknown[]) => unknown)(...args);
          if (!fired) { fired = true; onFenceRead(); }
          return row;
        };
        const v = Reflect.get(s, p); return typeof v === 'function' ? v.bind(s) : v;
      } });
    };
    const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v;
  } }) as Database;
  return { proxy, fired: () => fired };
}
const env0 = (): SpaceSwitchEnvironment => ({ selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true,
  backstopFederation: { kind: 'none' } });
const claimedRows = (db: Database) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM vector_family_work WHERE state='claimed'`).get()!.n;

describe('CP108 F: an error after the claim gives the pass\'s claims back at once', () => {
  test('a store that fails after its claim: claims back immediately, claimable, and the next drain completes', async () => {
    const dir = createIsolatedTestDir('cp108-claims');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    for (let i = 0; i < 5; i++) addEntry(db, `claim row ${i}`);
    pinSpace(db, QWEN3_8B_SPACE.spaceId, 'claims', env0(), ['state']);
    const family = maintainedFamilies(db, ['state']).find(f => f.role === 'target')!;
    const p = fake8b();
    // Any error inside the store after the claim (P2 removed the lock-conflict class this test first used).
    const failing = atStoreFenceRead(db, () => { throw Object.assign(new Error('injected store failure'), { code: 'CP108_INJECTED' }); });
    const claimed = () => claimedRows(db);
    let error: unknown = null;
    try { await drainSpaceFamilies(failing.proxy, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] }); }
    catch (e) { error = e; }
    expect(failing.fired()).toBe(true);
    expect(error).not.toBeNull();
    expect(String((error as { code?: string }).code)).toBe('CP108_INJECTED');
    // Given back at once: nothing left claimed, every row claimable now (not after the 10-minute expiry).
    expect(claimed()).toBe(0);
    expect(familyPendingCount(db, family)).toBe(5);
    expect((await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] })).embedded).toBe(5);
    expect(familyPendingCount(db, family)).toBe(0);
    db.close();
  });
});
// ─── Owner P2: storeCall's transaction is BEGIN IMMEDIATE ────────────────────────────────────────────────────────
/** The lines a child process prints, consumed in order: `next` returns the first unconsumed line that matches. */
function lineReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder();
  const seen: string[] = []; let buffer = '', cursor = 0;
  return { seen, async next(...want: string[]): Promise<string> {
    for (;;) {
      while (cursor < seen.length) { const line = seen[cursor++]!; if (want.includes(line)) return line; }
      const { value, done } = await reader.read();
      if (done) throw new Error(`child ended before ${want.join('/')}: ${seen.join(' | ')}`);
      buffer += decoder.decode(value, { stream: true });
      for (let n = buffer.indexOf('\n'); n >= 0; n = buffer.indexOf('\n')) { seen.push(buffer.slice(0, n).trim()); buffer = buffer.slice(n + 1); }
    }
  } };
}
/** Another process that takes the write lock on 'lock' (busy_timeout 0: it prints 'busy' rather than waiting), holds it
 * `holdMs` with one write, then commits. */
function lockHolder(dir: string, path: string, holdMs: number) {
  const script = join(dir, 'lock-holder.ts');
  writeFileSync(script, `import { Database } from 'bun:sqlite';
const db = new Database(process.argv[2]); db.exec('PRAGMA busy_timeout = 0');
for await (const line of console) {
  if (line.trim() === 'lock') {
    try { db.exec('BEGIN IMMEDIATE'); } catch { console.log('busy'); continue; }
    db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES('cp108-holder', ?)").run(String(Date.now()));
    console.log('locked'); await Bun.sleep(${holdMs}); db.exec('COMMIT'); console.log('committed');
  } else if (line.trim() === 'exit') break;
}
db.close();
`);
  const child = Bun.spawn([process.execPath, script, path], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const lines = lineReader(child.stdout as ReadableStream<Uint8Array>);
  return {
    /** 'locked' or 'busy' for this request. */
    async lock(): Promise<string> { child.stdin.write('lock\n'); child.stdin.flush(); return lines.next('locked', 'busy'); },
    async committed(): Promise<void> { await lines.next('committed'); },
    async exit() { try { child.stdin.write('exit\n'); child.stdin.flush(); child.stdin.end(); } catch { /* gone */ } await child.exited; },
  };
}
describe('CP108 F P2: a store takes the write lock before its fence read', () => {
  test('the reproduction\'s interleave: a writer arriving between the fence read and the writes is held off; the store completes', async () => {
    const dir = createIsolatedTestDir('cp108-p2-interleave');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    const other = new Database(path); other.exec('PRAGMA busy_timeout = 0'); // one thread: it cannot wait, so it reports
    try {
      for (let i = 0; i < 5; i++) addEntry(db, `store row ${i}`);
      pinSpace(db, QWEN3_8B_SPACE.spaceId, 'p2 interleave', env0(), ['state']);
      const family = maintainedFamilies(db, ['state']).find(f => f.role === 'target')!;
      let poke: string | null = null;
      const conflict = atStoreFenceRead(db, () => {
        try { other.query(`INSERT OR REPLACE INTO project_meta(key,value) VALUES('cp108-poke','1')`).run(); poke = 'committed'; }
        catch (e) { poke = String((e as { code?: string }).code); }
      });
      const p = fake8b();
      const out = await drainSpaceFamilies(conflict.proxy, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] });
      expect(conflict.fired()).toBe(true);
      // The store already holds the write lock: the other writer must wait for it (here, with no busy wait, refused).
      expect(poke as string | null).toBe('SQLITE_BUSY');
      expect(out.embedded).toBe(5);
      expect(claimedRows(db)).toBe(0);
      expect(familyPendingCount(db, family)).toBe(0);
      // Once the store has committed, the other writer's write goes through.
      other.query(`INSERT OR REPLACE INTO project_meta(key,value) VALUES('cp108-poke','2')`).run();
      expect(db.query<{ value: string }, []>(`SELECT value FROM project_meta WHERE key='cp108-poke'`).get()?.value).toBe('2');
    } finally { other.close(); db.close(); }
  });
  test('a store that begins while another process holds the write lock waits for its commit, then completes', async () => {
    const dir = createIsolatedTestDir('cp108-p2-wait');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    db.exec('PRAGMA busy_timeout = 5000'); // the plugin connection's setting (BUSY_TIMEOUT)
    const holdMs = 600;
    const holder = lockHolder(dir, path, holdMs);
    try {
      for (let i = 0; i < 5; i++) addEntry(db, `waiting store row ${i}`);
      pinSpace(db, QWEN3_8B_SPACE.spaceId, 'p2 wait', env0(), ['state']);
      const family = maintainedFamilies(db, ['state']).find(f => f.role === 'target')!;
      const p = fake8b();
      const inner = p.embedDocumentBatchAttributed!.bind(p);
      let during: string | null = null, lockedAt = 0;
      p.embedDocumentBatchAttributed = async (texts: string[]) => {
        // While the provider call is in flight the drain holds no lock: the other process takes the write lock at once
        // (with busy_timeout 0 it would print 'busy' otherwise), and still holds it when the call returns.
        if (!during) { during = await holder.lock(); lockedAt = performance.now(); }
        return inner(texts);
      };
      const out = await drainSpaceFamilies(db, p, { owner: 't', resolver: resolverFor(p), consumers: ['state'] });
      const waited = performance.now() - lockedAt;
      expect(during as string | null).toBe('locked');
      expect(out.embedded).toBe(5);
      expect(waited).toBeGreaterThanOrEqual(holdMs - 150); // the store waited for the other commit
      expect(waited).toBeLessThan(5000);
      await holder.committed();
      expect(claimedRows(db)).toBe(0);
      expect(familyPendingCount(db, family)).toBe(0);
    } finally { await holder.exit(); db.close(); }
  });
  test('control: in both interleaves a deferred transaction (the old store form) fails instead of waiting', async () => {
    const dir = createIsolatedTestDir('cp108-p2-control');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    db.exec('PRAGMA busy_timeout = 5000');
    const other = new Database(path); other.exec('PRAGMA busy_timeout = 0');
    const holder = lockHolder(dir, path, 600);
    const fenceThenWrite = (between: () => void) => {
      db.query(`SELECT value FROM project_meta WHERE key='project_id'`).get(); // the fence read starts the snapshot
      between();
      db.query(`INSERT OR REPLACE INTO project_meta(key,value) VALUES('cp108-store','1')`).run();
    };
    const code = (fn: () => void) => { try { fn(); return 'ok'; } catch (e) { return String((e as { code?: string }).code); } };
    try {
      // Interleave 1 (the reproduction): another connection commits between the read and the write.
      expect(code(() => db.transaction(() => fenceThenWrite(() =>
        other.query(`INSERT OR REPLACE INTO project_meta(key,value) VALUES('cp108-poke','1')`).run()))())).toBe('SQLITE_BUSY_SNAPSHOT');
      // Interleave 2: another process holds the write lock when the write comes; the deferred form does not wait for it.
      expect(await holder.lock()).toBe('locked');
      const s = performance.now();
      const deferred = code(() => db.transaction(() => fenceThenWrite(() => {}))());
      const deferredMs = performance.now() - s;
      expect(deferred).toBe('SQLITE_BUSY');
      expect(deferredMs).toBeLessThan(300);
      await holder.committed();
      // The same write in the IMMEDIATE form, against the same holder, waits and succeeds.
      expect(await holder.lock()).toBe('locked');
      const t = performance.now();
      expect(code(() => db.transaction(() => fenceThenWrite(() => {})).immediate())).toBe('ok');
      expect(performance.now() - t).toBeGreaterThanOrEqual(450);
      await holder.committed();
    } finally { await holder.exit(); other.close(); db.close(); }
  });
});

// ─── Owner P1b: a long target fill hands back to the read families' catch-up every pass ─────────────────────────
describe('CP108 F P1b: target fills spend a per-pass call budget, then the next pass catches read families up first', () => {
  for (const budgeted of [true, false]) test(budgeted
    ? 'a retained nomic row edited mid-fill, and a new long entry\'s 8B pieces, complete before the files target finishes'
    : 'control: with no budget the same rows wait until the files target has finished', async () => {
    __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
    const dir = createIsolatedTestDir('cp108-p1b');
    const path = join(dir, 'sams.db');
    const db = migratedDb(path);
    const env = env0();
    const eight = fake8b();
    const nomic = new WriterProvider();
    try {
      // State on the 8B, switched through the production path; nomic kept current beside it as the retained family.
      const edited = addEntry(db, 'NOMICMARK a state row before its edit');
      for (let i = 0; i < 2; i++) addEntry(db, `state row ${i}`);
      while (await backfillStateEntryEmbeddings(db, nomic, 32)) { /* nomic current */ }
      pinSpace(db, QWEN3_8B_SPACE.spaceId, 'state on the 8B', env, ['state']);
      await drainSpaceFamilies(db, eight, { owner: 't', resolver: resolverFor(eight), consumers: ['state'] });
      expect((await createSpaceSwitchSupervisor(db, env, resolverFor(eight)).advance()).switched).toContain('state');
      expect(readVectorConsumer(db, 'state')!.retained_table).toBe('vec_state_entries');
      // Files: nomic current, and a pinned 8B target ten calls long.
      seedReadyFiles(db, Array.from({ length: 320 }, (_, i) => `FILEMARK ${i}: a file in the long target fill.`));
      while (await backfillFileEmbeddings(db, nomic)) { /* nomic current */ }
      pinSpace(db, QWEN3_8B_SPACE.spaceId, 'files to the 8B', env, ['files']);
      // At the first files target call: an edit changes the state row (its nomic and 8B vectors are now stale, as an
      // edit leaves them), and a new long entry arrives (8B pieces are never inline).
      let fileCalls = 0;
      const at: { nomicEdit?: number; eightEdit?: number; eightPieces?: number } = {};
      const inner = eight.embedDocumentBatchAttributed!.bind(eight);
      let fillTexts = 0;
      eight.embedDocumentBatchAttributed = async (texts: string[]) => {
        // A fill call (32 rows here), not the switch check's one-text integrity-sample calls after the fill.
        if (texts.length > 1 && texts.every(t => t.includes('FILEMARK'))) {
          fillTexts += texts.length;
          if (++fileCalls === 1) {
            db.query(`UPDATE state_entries SET content='NOMICMARK the state row after its edit', embedding_status='pending' WHERE id=?`).run(edited);
            addEntry(db, longText('PIECEMARK', 5000));
          }
        } else {
          if (texts.some(t => t.includes('NOMICMARK the state row after'))) at.eightEdit ??= fileCalls;
          if (texts.filter(t => t.includes('PIECEMARK')).length > 1) at.eightPieces ??= fileCalls;
        }
        return inner(texts);
      };
      nomic.beforeReturn = texts => { if (texts.some(t => t.includes('NOMICMARK the state row after'))) at.nomicEdit ??= fileCalls; };
      const abort = new AbortController();
      const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: 'cp108-f', provider: nomic, vecAvailable: true,
        signal: abort.signal, sessionRunner: { resumePending: async () => 0 } as never, spaceSwitch: env, spaceResolver: resolverFor(eight),
        targetCallsPerPass: budgeted ? 2 : Number.POSITIVE_INFINITY,
        watcher: () => ({ resumePendingEmbeddings: async () => {
          let total = 0;
          for (let i = 0; i < 20; i++) { const n = await backfillFileEmbeddings(db, nomic, undefined, { signal: abort.signal }); total += n; if (!n) break; }
          return total;
        } }) as never });
      try { await runtime.resume('startup'); } finally { runtime.dispose(); abort.abort(); }
      expect({ fileCalls, fillTexts }).toEqual({ fileCalls: 10, fillTexts: 320 });
      expect(readVectorConsumer(db, 'files')!.active_space).toBe(QWEN3_8B_SPACE.spaceId);
      // Files target calls already made when each read-family row was embedded: two (the next pass), or all ten.
      const expected = budgeted ? 2 : 10;
      expect(at).toEqual({ nomicEdit: expected, eightEdit: expected, eightPieces: expected });
    } finally { db.close(); __setEmbeddingOplogSeamsForTests(null); }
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
          if (park) reconcileConsumer(other, 'state', { backstopFederation: { kind: 'none' }, selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu',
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
