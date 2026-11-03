/** CP-stm-108 C13 (§2.5.2, §2.5.4, §2.5.5 as amended by §12): reconciliation, checks and commit, pin/follow/rollback,
 * purge and the backstop, nomic's re-making, the family integrity gate at the read boundaries and its owner-side
 * clearing, backup normalisation and status data. Fake 8B provider throughout (no GPU). */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { openFederation } from '../../src/core/federation.js';
import { loadExtensions } from '../../src/core/database.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { applyVecSchema, ensureIndexTables } from '../../src/core/schema.js';
import { consumerFamilies, readVectorConsumer, spaceFamilySet } from '../../src/embedding/space-families.js';
import { registerNomicCalibration } from '../../src/embedding/space-calibration.js';
import {
  canStoreInto, eligibleSpaces, familyIntegrityGate, familyRebuildPending, getEligibleVectors, meaningUsable, NOMIC_GPU_SPACE_LABEL,
  QWEN3_8B_ATTRIBUTION, spaceFromAttribution, storeVector,
} from '../../src/embedding/vector-space.js';
import { getDefaultBackupConfig, performBackup } from '../../src/lifecycle/backup.js';
import { embeddingDrainWork } from '../../src/lifecycle/embedding-recovery.js';
import { createEmbeddingRecoveryRuntime, prepareVectorRecoveryStartup } from '../../src/lifecycle/embedding-recovery-runtime.js';
import { drainSpaceFamilies, type SpaceProviderResolver } from '../../src/lifecycle/space-migration.js';
import {
  checkTarget, clearRebuiltSpaceFamilies, commitSwitch, createSpaceSwitchSupervisor, familyCounts, followSelection,
  pinSpace, reconcileVectorConsumers, rollbackSpace, spaceSwitchStatus, sweepPieceSets, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { GPU_ATTR, seedReadyFiles, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, QWEN_MODEL_ID, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const opened: Database[] = [];
const dirs: string[] = [];
let oplog: Record<string, unknown>[] = [];
beforeEach(() => {
  oplog = [];
  __setEmbeddingOplogSeamsForTests({ append: (_path, data) => { for (const line of data.split('\n').filter(Boolean)) oplog.push(JSON.parse(line)); },
    ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
});
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } }
});
const fresh = (path = ':memory:') => { const db = migratedDb(path); opened.push(db); return db; };
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  backstopFederation: { kind: 'none' },
  selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true, ...over,
});
const STATE = ['state'] as const;
const row = (db: Database, consumer: 'state' | 'files' | 'sessions' = 'state') => readVectorConsumer(db, consumer)!;
const lead = set8b('state').lead;
const provCount = (db: Database, table: string) =>
  db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(table)!.n;
const tableExists = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
async function fill(db: Database, provider = fake8b()) {
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  return provider;
}
/** A project with a few entries (one long) whose state consumer is switched to the 8B, nomic retained. */
async function switched(path?: string) {
  const db = fresh(path);
  const ids = [addEntry(db, 'alpha entry'), addEntry(db, 'beta entry'), addEntry(db, longText('gamma')), addEntry(db, 'delta entry')];
  const e = env();
  expect(pinSpace(db, Q.spaceId, 'switch test', e, STATE)[0]).toMatchObject({ ok: true });
  const provider = await fill(db);
  const out = await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance();
  expect(out.switched).toEqual(['state']);
  return { db, ids, e, provider };
}
/** Declare and fill nomic's legacy state table with the CP-106 nomic writer (unit vectors, GPU attribution). */
async function fillNomic(db: Database) {
  const nomic = new WriterProvider();
  while (await backfillStateEntryEmbeddings(db, nomic, 50) > 0) { /* drain */ }
  return nomic;
}
const nomicSpace = () => spaceFromAttribution(GPU_ATTR, 768, new WriterProvider().modelId)!;

// ─── G-REGRESS ─────────────────────────────────────────────────────────────

test('G-REGRESS: an unswitched project on the nomic selection, CPU-only, or any servability is only read: no write, no log', async () => {
  const db = fresh();
  addEntry(db, 'unswitched entry');
  const before = { changes: db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n,
    schema: db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version,
    consumers: JSON.stringify(db.query('SELECT * FROM vector_consumers ORDER BY consumer').all()) };
  for (const e of [env(), env({ mode: 'cpu_only', selection: { gpuSpace: Q.spaceId, retiredSpaces: [] } }), env({ canServe: () => false })]) {
    const out = await createSpaceSwitchSupervisor(db, e, resolverFor(fake8b())).advance();
    expect(out).toEqual({ switched: [], checks: {} });
  }
  expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n).toBe(before.changes);
  expect(db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version).toBe(before.schema);
  expect(JSON.stringify(db.query('SELECT * FROM vector_consumers ORDER BY consumer').all())).toBe(before.consumers);
  expect(oplog).toEqual([]);
  // A recorded source rebuild in an unswitched project: the per-space owner side writes nothing (CP-106's own handling
  // of nomic's families is unchanged).
  db.query("INSERT INTO project_meta(key,value) VALUES ('index_tables_recreated',?)").run(JSON.stringify({ at: new Date().toISOString(), created: ['project_files'] }));
  expect(clearRebuiltSpaceFamilies(db)).toEqual([]);
  expect(db.query("SELECT 1 FROM project_meta WHERE key='vector_reentry_rebuild_seen_all'").get()).toBeNull();
});

// ─── Reconciliation, checks, commit ────────────────────────────────────────

test('pin to the 8B: a target is created, filled, checked and committed; nomic becomes retained; one log line per change', async () => {
  const { db, provider, e } = await switched();
  const r = row(db);
  expect(r).toMatchObject({ active_table: lead, active_space: Q.spaceId, retained_table: 'vec_state_entries', retained_space: null,
    target_table: null, pinned_space: Q.spaceId, check_result: 'pass' });
  expect(r.active_since).not.toBeNull(); expect(r.retained_at).not.toBeNull();
  expect(oplog.map(line => line.action)).toEqual(['pinned', 'target_created', 'switched']);
  expect(oplog.every(line => line.event === 'vector_space_change' && line.consumer === 'state' && typeof line.project === 'string')).toBe(true);
  // The command's reason is in its own line only (12.5 S3 replaced 2.14's event record; owner ruling 2026-10-31).
  expect(oplog.find(line => line.action === 'pinned')?.reason).toBe('switch test');
  expect(oplog.filter(line => line.action !== 'pinned').some(line => 'reason' in line)).toBe(false);
  // Stable afterwards: nothing more to do.
  const writes = db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
  expect(await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).toEqual({ switched: [], checks: {} });
  expect(db.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n).toBe(writes);
});

test('the computer selection retargets on a GPU-mode computer that can serve the space; CPU-only and unservable do not', () => {
  for (const [e, created] of [
    [env({ selection: { gpuSpace: 'Qwen3-Embedding-8B/q8_0/tq1', retiredSpaces: [] } }), true],
    [env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] }, mode: 'cpu_only' }), false],
    [env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] }, canServe: () => false }), false],
    [env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [Q.spaceId] } }), false],
  ] as const) {
    const db = fresh();
    reconcileVectorConsumers(db, e);
    expect(row(db).target_table).toBe(created ? lead : null);
  }
});

test('selection back to nomic parks the target; forward again resumes it; each changes the generation', () => {
  const db = fresh();
  const forward = env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] } });
  reconcileVectorConsumers(db, forward);
  const g0 = row(db).generation;
  reconcileVectorConsumers(db, env());
  expect(row(db).parked_at).not.toBeNull(); expect(row(db).generation).toBe(g0 + 1);
  reconcileVectorConsumers(db, forward);
  expect(row(db).parked_at).toBeNull(); expect(row(db).generation).toBe(g0 + 2);

  expect(oplog.filter(line => line.consumer === 'state').map(line => line.action)).toEqual(['target_created', 'target_parked', 'target_resumed']);
});

test('boundaries: an edit, a generation change or unembeddable rows crossing the bound between check and commit prevent the switch', async () => {
  for (const between of ['edit', 'generation', 'unembeddable'] as const) {
    const db = fresh();
    const ids = Array.from({ length: 5 }, (_, i) => addEntry(db, `boundary ${i}`));
    const e = env();
    pinSpace(db, Q.spaceId, 'boundary', e, STATE);
    const provider = await fill(db);
    const checked = await checkTarget(db, 'state', resolverFor(provider));
    expect(checked).toMatchObject({ result: 'pass' });
    if (between === 'edit') db.exec(`UPDATE state_entries SET content='edited after the check' WHERE id=${ids[0]}`);
    if (between === 'generation') db.exec("UPDATE vector_consumers SET generation=generation+1 WHERE consumer='state'"); // another window's change
    if (between === 'unembeddable') {
      for (let i = 0; i < 11; i++) addEntry(db, `refused ${i}`);
      for (const r of db.query<{ id: number }, []>("SELECT id FROM state_entries WHERE content LIKE 'refused %'").all()) {
        db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable','{"reason":"input_too_long","limit":4095}')`).run(lead, r.id);
      }
    }
    expect(commitSwitch(db, 'state', checked as { generation: number; layoutGeneration: null }, e)).toBe('stale');
    expect(row(db).active_table).toBe('vec_state_entries');
  }
});

test('a missing physical vector with retained provenance counts as pending', async () => {
  const db = fresh();
  const id = addEntry(db, 'present then removed');
  pinSpace(db, Q.spaceId, 'missing', env(), STATE);
  const provider = await fill(db);
  const target = consumerFamilies(db, 'state').find(f => f.role === 'target')!;
  expect(familyCounts(db, 'state', target)).toMatchObject({ current: 1, complete: 1, pending: 0 });
  db.query(`DELETE FROM ${lead} WHERE rowid=?`).run(id); // vec0 rows have no trigger: the provenance stays
  expect(provCount(db, lead)).toBe(1);
  expect(familyCounts(db, 'state', target)).toMatchObject({ complete: 0, pending: 1 });
  expect(await checkTarget(db, 'state', resolverFor(provider))).toEqual({ result: 'filling', pending: 1 });
});

test('a failed check is recorded, not repeated in the same open at the same generation, and re-runs at the next open or generation', async () => {
  const db = fresh();
  for (let i = 0; i < 12; i++) addEntry(db, `row ${i}`);
  const e = env();
  pinSpace(db, Q.spaceId, 'fail', e, STATE);
  const provider = fake8b();
  provider.failText = text => text.startsWith('row 1'); // row 1 and rows 10, 11 fail every time
  await fill(db, provider);
  const marked = db.query<{ id: number }, []>("SELECT id FROM state_entries WHERE content LIKE 'row 1%'").all();
  for (const m of marked) db.query(`INSERT OR REPLACE INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable','r')`).run(lead, m.id);
  provider.failText = () => false;
  const supervisor = createSpaceSwitchSupervisor(db, e, resolverFor(provider));
  const first = await supervisor.advance();
  expect(first.checks.state).toEqual({ result: 'fail', reason: 'unembeddable:3/12' });
  expect(row(db).check_result).toBe('fail:unembeddable:3/12');
  expect((await supervisor.advance()).checks.state).toBeUndefined(); // same open, same generation
  expect((await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).checks.state).toMatchObject({ result: 'fail' }); // next open
  // Within the bound (≤ 10 and ≤ 0.1 % of current rows): 12 rows allow none. Clearing the marks and filling does not
  // re-run the failed check in this open (S4: next open or a generation change); the next open switches.
  db.exec(`DELETE FROM vector_family_work WHERE vec_table='${lead}'`);
  await fill(db, provider);
  expect((await supervisor.advance()).switched).toEqual([]);
  expect((await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).switched).toEqual(['state']);
});

test('integrity sample: a stored vector that disagrees with a fresh embedding fails the check; the intact family passes (calibrated)', async () => {
  for (const corrupt of [false, true]) {
    const db = fresh();
    const ids = Array.from({ length: 5 }, (_, i) => addEntry(db, `sampled ${i}`));
    pinSpace(db, Q.spaceId, 'sample', env(), STATE);
    const provider = await fill(db);
    if (corrupt) {
      const text = db.query<{ content: string }, [number]>('SELECT content FROM state_entries WHERE id=?').get(ids[2]!)!.content;
      expect(storeVector(db, { table: lead, rowid: ids[2]!, sourceText: text, vector: fakeVector('something else entirely'),
        attribution: QWEN3_8B_ATTRIBUTION, path: 'scalar', replace: true, mode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID }).stored).toBe(true);
    }
    const outcome = await checkTarget(db, 'state', resolverFor(provider));
    if (corrupt) expect(outcome).toMatchObject({ result: 'fail', reason: expect.stringMatching(/^integrity_sample:/) });
    else expect(outcome).toMatchObject({ result: 'pass' });
  }
});

test('integrity sample needs the realm: not serving is a deferral, not a failure', async () => {
  const db = fresh();
  addEntry(db, 'only row');
  pinSpace(db, Q.spaceId, 'realm', env(), STATE);
  await fill(db);
  expect(await checkTarget(db, 'state', resolverFor(null))).toMatchObject({ result: 'deferred', reason: expect.stringMatching(/^realm_not_serving/) });
});

test('files: CP-111 not ready is a deferral; once ready the files family fills and switches', async () => {
  const db = fresh();
  const e = env();
  pinSpace(db, Q.spaceId, 'files', e, ['files']);
  const provider = fake8b();
  const supervisor = createSpaceSwitchSupervisor(db, e, resolverFor(provider));
  expect((await supervisor.advance()).checks.files).toMatchObject({ result: 'deferred', reason: expect.stringMatching(/^file_source_/) });
  seedReadyFiles(db, ['first file text', 'second file text']);
  await fill(db, provider);
  const target = consumerFamilies(db, 'files').find(f => f.role === 'target')!;
  expect(familyCounts(db, 'files', target)).toMatchObject({ current: 2, complete: 2, pending: 0 });
  expect((await supervisor.advance()).switched).toEqual(['files']);
  expect(row(db, 'files')).toMatchObject({ active_table: set8b('files').lead, check_layout_generation: expect.any(Number) });
});

// ─── Commands ─────────────────────────────────────────────────────────────

test('rollback swaps from the stored columns and pins the restored space; pinning the 8B rolls forward; follow clears the pin', async () => {
  const { db, e, provider } = await switched();
  expect(rollbackSpace(db, '', e, STATE)[0]).toEqual({ consumer: 'state', ok: false, reason: 'no_reason' });
  expect(rollbackSpace(db, 'back to nomic', e, STATE)[0]).toMatchObject({ ok: true });
  expect(row(db)).toMatchObject({ active_table: 'vec_state_entries', retained_table: lead, retained_space: Q.spaceId,
    pinned_space: NOMIC_GPU_SPACE_LABEL, pin_reason: 'back to nomic' });
  // The computer selecting the 8B does not move a rolled-back project forward (pinned) …
  const forward = env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] } });
  await createSpaceSwitchSupervisor(db, forward, resolverFor(provider)).advance();
  expect(row(db).active_table).toBe('vec_state_entries');
  // … an explicit pin to the retained space does, at once (the retained family is current, §12.2).
  expect(pinSpace(db, Q.spaceId, 'forward again', forward, STATE)[0]).toMatchObject({ ok: true, changed: ['rolled_back'] });
  expect(row(db)).toMatchObject({ active_table: lead, retained_table: 'vec_state_entries', pinned_space: Q.spaceId });
  expect(followSelection(db, 'follow the computer', forward, STATE)[0]).toMatchObject({ ok: true });
  expect(row(db)).toMatchObject({ active_table: lead, pinned_space: null, pin_reason: null });
  // Configuration back to nomic: the retained space is never swapped to automatically.
  reconcileVectorConsumers(db, env());
  expect(row(db).active_table).toBe(lead);
  expect(spaceSwitchStatus(db, env())![0]).toMatchObject({ consumer: 'state', wanted: NOMIC_GPU_SPACE_LABEL, wantedRole: 'retained' });
  // Nothing retained: refused.
  const plain = fresh();
  expect(rollbackSpace(plain, 'nothing', e, STATE)[0]).toEqual({ consumer: 'state', ok: false, reason: 'nothing_retained' });
  expect(pinSpace(plain, 'no-such/space/x', 'bad', e, STATE)[0]).toEqual({ consumer: 'state', ok: false, reason: 'unknown_space' });
});

// ─── Purge, backstop, nomic re-made ────────────────────────────────────────

test('finalisation: a retained nomic family in a retired space is purged at the next open and its drains stop; the 8B keeps serving', async () => {
  const db = fresh();
  for (let i = 0; i < 3; i++) addEntry(db, `nomic ${i}`);
  const nomic = await fillNomic(db);
  const nomicId = nomicSpace().spaceId;
  expect(db.query("SELECT space_id FROM vector_table_spaces WHERE vec_table='vec_state_entries'").get()).toEqual({ space_id: nomicId });
  const e = env();
  pinSpace(db, Q.spaceId, 'switch', e, STATE);
  const provider = await fill(db);
  expect((await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).switched).toEqual(['state']);
  // Control: a project rolled back (active nomic, retained 8B) loses neither family when nomic is retired.
  const control = fresh();
  addEntry(control, 'control');
  await fillNomic(control);
  pinSpace(control, Q.spaceId, 'switch', e, STATE);
  await fill(control, provider);
  await createSpaceSwitchSupervisor(control, e, resolverFor(provider)).advance();
  rollbackSpace(control, 'back', e, STATE);
  const retiredEnv = env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [nomicId] } });
  reconcileVectorConsumers(control, retiredEnv);
  expect(row(control)).toMatchObject({ active_table: 'vec_state_entries', retained_table: lead });
  // Retiring nomic purges the switched project's retained nomic family.
  reconcileVectorConsumers(db, retiredEnv);
  expect(row(db)).toMatchObject({ active_table: lead, retained_table: null, retained_at: null });
  expect(tableExists(db, 'vec_state_entries')).toBe(false);
  expect(provCount(db, 'vec_state_entries')).toBe(0);
  expect(db.query('SELECT label FROM vector_spaces WHERE space_id=?').get(nomicId)).not.toBeNull(); // kept as history
  expect(oplog.filter(line => line.action === 'retained_purged').map(line => line.cause)).toEqual(['retired']);
  // Nomic's drains stop: an inline 8B write marks nomic pending, but no store into a purged table is attempted.
  addEntry(db, 'written after the purge');
  expect(canStoreInto(db, 'vec_state_entries').allowed).toBe(false);
  expect(embeddingDrainWork(db, nomic).entries).toBe(0);
  expect(await backfillStateEntryEmbeddings(db, nomic, 50)).toBe(0);
  applyVecSchema(db); // consumer-aware: the purged table is not re-created
  expect(tableExists(db, 'vec_state_entries')).toBe(false);
  await fill(db, provider);
  expect(meaningUsable(db, lead, Q)).toMatchObject({ usable: true });
});

test('backstop: a retained family 90 days old and a parked target 90 days old are purged at the next open; younger ones are kept', async () => {
  const { db, e } = await switched();
  // The nomic backstop requires a readable registry with no nomic-active peer.
  const federationRoot = createIsolatedTestDir('cp108-backstop-empty-'); dirs.push(federationRoot);
  const fed = openFederation(federationRoot); opened.push(fed);
  const guarded: SpaceSwitchEnvironment = { ...e, backstopFederation: { kind: 'configured', root: federationRoot } };
  db.exec("UPDATE vector_consumers SET retained_at=datetime('now','-89 days') WHERE consumer='state'");
  reconcileVectorConsumers(db, guarded);
  expect(row(db).retained_table).toBe('vec_state_entries');
  db.exec("UPDATE vector_consumers SET retained_at=datetime('now','-91 days') WHERE consumer='state'");
  reconcileVectorConsumers(db, guarded);
  expect(row(db).retained_table).toBeNull();
  // A parked target: files pinned forward then back to nomic.
  const other = fresh();
  pinSpace(other, Q.spaceId, 'forward', e, ['files']);
  pinSpace(other, NOMIC_GPU_SPACE_LABEL, 'back', e, ['files']);
  expect(row(other, 'files').parked_at).not.toBeNull();
  other.exec("UPDATE vector_consumers SET parked_at=datetime('now','-91 days') WHERE consumer='files'");
  reconcileVectorConsumers(other, e);
  expect(row(other, 'files')).toMatchObject({ target_table: null, parked_at: null });
  expect(tableExists(other, set8b('files').lead)).toBe(false);
});

test('nomic re-made after its purge: a legacy target refills while the active 8B state family keeps its vectors', async () => {
  const db = fresh();
  for (let i = 0; i < 3; i++) addEntry(db, `remake ${i}`);
  await fillNomic(db);
  const nomicId = nomicSpace().spaceId;
  const e = env();
  pinSpace(db, Q.spaceId, 'switch', e, STATE);
  const provider = await fill(db);
  await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance();
  reconcileVectorConsumers(db, env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [nomicId] } }));
  expect(row(db).retained_table).toBeNull();
  // Still retired: a pin to nomic is never filled toward.
  pinSpace(db, NOMIC_GPU_SPACE_LABEL, 're-make', env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [nomicId] } }), STATE);
  expect(row(db).target_table).toBeNull();
  // Un-retired: re-made as a legacy target, every source row pending, the 8B's vectors untouched.
  const before8b = provCount(db, lead);
  expect(before8b).toBe(3);
  reconcileVectorConsumers(db, e, 'pin');
  expect(row(db)).toMatchObject({ target_table: 'vec_state_entries', target_space: NOMIC_GPU_SPACE_LABEL });
  expect(tableExists(db, 'vec_state_entries')).toBe(true);
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM state_entries WHERE embedding_status<>'pending'").get()!.n).toBe(0);
  expect(provCount(db, lead)).toBe(before8b);
  // Control: state vectors also survive an ordinary nomic reset, but not an actual content edit.
  const control = fresh();
  addEntry(control, 'control row');
  arrange(control, 'state', 'active');
  await fill(control, provider);
  expect(provCount(control, lead)).toBe(1);
  control.exec("UPDATE state_entries SET embedding_status='failed'");
  control.exec("UPDATE state_entries SET embedding_status='pending'");
  expect(provCount(control, lead)).toBe(1); // state nomic re-queues no longer need trigger suppression
  control.exec("UPDATE state_entries SET content=content||' changed'");
  expect(provCount(control, lead)).toBe(0); // actual text changes still invalidate
  // The nomic drains fill the re-made family; with nomic's calibration registered it is checked and committed.
  const nomic = await fillNomic(db);
  registerNomicCalibration(nomicSpace());
  const resolver: SpaceProviderResolver = id => id === Q.spaceId ? { provider } : { provider: nomic as EmbeddingProvider };
  expect((await createSpaceSwitchSupervisor(db, e, resolver).advance()).switched).toEqual(['state']);
  expect(row(db)).toMatchObject({ active_table: 'vec_state_entries', active_space: null, retained_table: lead, retained_space: Q.spaceId });
});

// ─── Family integrity gate at the read boundaries, owner-side clearing ─────

test('integrity gate: meaningUsable and getEligibleVectors withhold a family with a missing trigger; nomic keeps CP-106 semantics', async () => {
  const { db, ids } = await switched();
  expect(meaningUsable(db, lead, Q)).toMatchObject({ usable: true });
  expect(getEligibleVectors(db, lead, [ids[0]!], Q).size).toBe(1);
  db.exec(`DROP TRIGGER vp_${lead}_delete`);
  expect(familyIntegrityGate(db, lead)).toBe('checking');
  expect(meaningUsable(db, lead, Q)).toMatchObject({ usable: false, reason: 'checking' });
  expect(getEligibleVectors(db, lead, [ids[0]!], Q).size).toBe(0);
  expect(familyIntegrityGate(db, 'vec_state_entries')).toBeNull();
  // The owning open re-installs the triggers, sets checking until the audit, which then releases the family.
  prepareVectorRecoveryStartup(db);
  expect(familyIntegrityGate(db, lead)).toBe('checking');
});

test('a rebuilt source withholds its dependent families until the owning open clears them; then the seen marker releases the gate', async () => {
  const db = fresh();
  const [file] = seedReadyFiles(db, ['rebuild file text']);
  arrange(db, 'files', 'active');
  const provider = await fill(db);
  const filesLead = set8b('files').lead;
  expect(provCount(db, filesLead)).toBe(1);
  expect(eligibleSpaces(db, filesLead, Q)).toEqual([Q.spaceId]);
  db.query(`INSERT INTO project_meta(key,value) VALUES ('index_tables_recreated',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), created: ['project_files'], dropped: [], vector_tables_recreated: [] }));
  expect(familyIntegrityGate(db, filesLead)).toBe('checking');
  expect(eligibleSpaces(db, filesLead, Q)).toEqual([]);
  expect(getEligibleVectors(db, filesLead, [file!], Q).size).toBe(0);
  // The state family's source was not rebuilt: not affected by this event.
  expect(familyRebuildPending(db, lead)).toBe(false);
  expect(clearRebuiltSpaceFamilies(db)).toEqual(['files']);
  expect(provCount(db, filesLead)).toBe(0);
  expect(familyIntegrityGate(db, filesLead)).toBeNull();
  expect(row(db, 'files').catching_up_since).not.toBeNull();
  expect(clearRebuiltSpaceFamilies(db)).toEqual([]); // marker recorded: once only
  await fill(db, provider);
  await createSpaceSwitchSupervisor(db, env({ selection: { gpuSpace: Q.spaceId, retiredSpaces: [] } }), resolverFor(provider)).advance();
  expect(row(db, 'files').catching_up_since).toBeNull();
});

// ─── Backup and restore ───────────────────────────────────────────────────

test('backup copy: per-space vectors, provenance and claims removed, piece sets emptied, retention ended; restore re-creates and refills the active family', async () => {
  const dir = createIsolatedTestDir('cp108-backup'); dirs.push(dir);
  const { db, provider, e } = await switched(join(dir, 'sams.db'));
  expect(db.query(`SELECT count(*) AS n FROM ${set8b('state').pieces}`).get()).toEqual({ n: 1 });
  pinSpace(db, Q.spaceId, 'files target', e, ['files']);
  db.exec("UPDATE vector_consumers SET check_result='deferred:file_source_pending', check_generation=generation WHERE consumer='files'");
  const filesGeneration = row(db, 'files').generation;
  const backup = await performBackup(db, 1, { ...getDefaultBackupConfig(), backupPath: join(dir, 'backups'), brotliMaxSize: 0 }, dir, true, true);
  expect(backup && existsSync(backup.path)).toBe(true);
  const copy = new Database(backup!.path); opened.push(copy);
  expect(loadExtensions(copy).vecLoaded).toBe(true);
  expect(tableExists(copy, lead)).toBe(false);
  expect(copy.query(`SELECT count(*) AS n FROM ${set8b('state').pieces}`).get()).toEqual({ n: 0 });
  expect(provCount(copy, lead)).toBe(0);
  expect(copy.query("SELECT active_table, retained_table, retained_at FROM vector_consumers WHERE consumer='state'").get())
    .toEqual({ active_table: lead, retained_table: null, retained_at: null });
  // A target's check is cleared and its generation moves: the fill restarts from an empty family after restore.
  expect(copy.query("SELECT target_table, check_result, generation FROM vector_consumers WHERE consumer='files'").get())
    .toEqual({ target_table: set8b('files').lead, check_result: null, generation: filesGeneration + 1 });
  expect(tableExists(copy, set8b('files').lead)).toBe(false);
  // Restore: the startup sequence on the copy.
  copy.exec('PRAGMA foreign_keys=ON');
  ensureIndexTables(copy, { vecLoaded: true });
  expect(initializeProjectDatabase(copy).migrationResult.success).toBe(true);
  prepareVectorRecoveryStartup(copy);
  applyVecSchema(copy);
  expect(tableExists(copy, lead)).toBe(true);
  expect(tableExists(copy, set8b('files').lead)).toBe(true); // the target, re-created empty
  expect(tableExists(copy, 'vec_state_entries')).toBe(false); // retention ended: not named, not re-created
  expect(readVectorConsumer(copy, 'state')!.catching_up_since).not.toBeNull();
  await fill(copy, provider);
  await createSpaceSwitchSupervisor(copy, env(), resolverFor(provider)).advance();
  expect(readVectorConsumer(copy, 'state')!.catching_up_since).toBeNull();
  expect(meaningUsable(copy, lead, Q)).toMatchObject({ usable: true });
});

// ─── Status data ──────────────────────────────────────────────────────────

test('status data: per consumer roles, counts against current rows, pin, check, backstop dates and repeatedly failing rows', async () => {
  const db = fresh();
  const ids = [addEntry(db, 'status one'), addEntry(db, 'status two'), addEntry(db, longText('status long'))];
  const e = env();
  pinSpace(db, Q.spaceId, 'status', e, STATE);
  const provider = fake8b();
  provider.failText = text => text === 'status two';
  await fill(db, provider);
  db.query('UPDATE vector_family_work SET attempts=3 WHERE vec_table=? AND vec_rowid=?').run(lead, ids[1]!);
  const status = spaceSwitchStatus(db, e)!.find(s => s.consumer === 'state')!;
  expect(status).toMatchObject({ wanted: Q.spaceId, wantedRole: 'target', pin: { space: Q.spaceId, reason: 'status' },
    active: { table: 'vec_state_entries', legacy: true }, retained: null, retainedUntil: null });
  expect(status.target).toMatchObject({ table: lead, spaceId: Q.spaceId, legacy: false, parked: false, rowsWithThreeOrMoreAttempts: 1,
    counts: { current: 3, complete: 2, pending: 1, unembeddable: 0, piecesComplete: 1, piecesPending: 0 } });
  expect(status.attemptRows).toEqual([{ table: lead, rowid: ids[1]!, attempts: 3, retryAfter: expect.any(Number) }]);
  expect(spaceSwitchStatus(fresh())!.map(s => s.target)).toEqual([null, null, null]);
});

test('owner-side audit: a piece set no longer describing its entry is removed when triggers were missing; a current one is kept', async () => {
  const { db, ids } = await switched();
  const set = set8b('state');
  const long2 = addEntry(db, longText('epsilon'));
  await fill(db);
  expect(db.query(`SELECT count(*) AS n FROM ${set.pieces}`).get()).toEqual({ n: 2 });
  db.exec(`DROP TRIGGER vp_${lead}_content`); // an older writer's rebuild left the family untriggered
  db.exec(`UPDATE state_entries SET content=content || ' changed while untriggered' WHERE id=${ids[2]}`);
  expect(sweepPieceSets(db, set)).toBe(1);
  expect(db.query(`SELECT entry_id FROM ${set.pieces}`).all()).toEqual([{ entry_id: long2 }]);
});

test('the recovery runtime reconciles at open, fills through the families step and commits after the drains', async () => {
  const dir = createIsolatedTestDir('cp108-runtime'); dirs.push(dir);
  const path = join(dir, 'sams.db');
  const db = fresh(path);
  for (let i = 0; i < 4; i++) addEntry(db, `runtime ${i}`);
  const eight = fake8b();
  const abort = new AbortController();
  const runtime = createEmbeddingRecoveryRuntime({ db, dbPath: path, owner: 'cp108-test', provider: new WriterProvider(), vecAvailable: true,
    signal: abort.signal, watcher: () => null, sessionRunner: { resumePending: async () => 0 } as never,
    spaceSwitch: env({ selection: { gpuSpace: 'Qwen3-Embedding-8B/q8_0/tq1', retiredSpaces: [] } }), spaceResolver: resolverFor(eight) });
  try {
    await runtime.resume('startup');
    expect(row(db)).toMatchObject({ active_table: lead, retained_table: 'vec_state_entries', pinned_space: null });
    expect(provCount(db, lead)).toBe(4);
    expect(provCount(db, 'vec_state_entries')).toBe(4); // nomic kept current beside it (§12.2)
  } finally { runtime.dispose(); abort.abort(); }
});
