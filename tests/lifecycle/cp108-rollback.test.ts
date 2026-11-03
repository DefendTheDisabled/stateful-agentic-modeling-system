/** CP-stm-108 G-ROLLBACK (8.7 as amended by 12.2 and 12.6), fake-provider arms on the new build: the retained family
 * is current within its drain's catch-up after a day of writes (replacing the zero-dispatch arm); an 8B outage and
 * its catch-up, including after rolling forward with rows added; rollback during a nomic outage; finalisation for a
 * project that switches afterwards; purged nomic drains claim nothing for any consumer. The Build N (2e87a36) arms run
 * in the cross-build harness under Artifacts_Agents/evidence/cp108/impl/g-rollback/. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { __setEmbeddingOplogSeamsForTests } from '../../src/core/embedding-operational-log.js';
import { installSearchCoverage } from '../../src/core/search-coverage-schema.js';
import { consumerFamilies, readVectorConsumer, type VectorConsumer } from '../../src/embedding/space-families.js';
import { canStoreInto, NOMIC_GPU_SPACE_LABEL, spaceFromAttribution } from '../../src/embedding/vector-space.js';
import { backfillFileEmbeddings } from '../../src/files/indexer.js';
import { embeddingDrainWork } from '../../src/lifecycle/embedding-recovery.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import {
  createSpaceSwitchSupervisor, familyCounts, pinSpace, reconcileVectorConsumers, rollbackSpace, type SpaceSwitchEnvironment,
} from '../../src/lifecycle/space-switch.js';
import { backfillStateEntryEmbeddings } from '../../src/lifecycle/state-entry-backfill.js';
import { ENTRY_TYPES, type SessionContext, type WriteInput } from '../../src/types.js';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import { GPU_ATTR, plant, seedReadyFiles, seedSession, WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { addEntry, fake8b, longText, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';

const opened: Database[] = [];
beforeEach(() => {
  __setEmbeddingOplogSeamsForTests({ append: () => {}, ensureDir: () => {}, fileBytes: () => 0, rotate: () => {}, discard: () => {} });
});
afterEach(() => {
  __setEmbeddingOplogSeamsForTests(null);
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
});
function fresh(): Database {
  const db = migratedDb(); opened.push(db);
  seedProjectMeta(db, 'cp108-rollback'); installSearchCoverage(db);
  return db;
}
const env = (over: Partial<SpaceSwitchEnvironment> = {}): SpaceSwitchEnvironment => ({
  backstopFederation: { kind: 'none' },
  selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [] }, mode: 'gpu', canServe: () => true, vecLoaded: true, ...over,
});
const STATE = ['state'] as const;
const lead = set8b('state').lead;
const row = (db: Database, consumer: VectorConsumer = 'state') => readVectorConsumer(db, consumer)!;
const tableExists = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const counts = (db: Database, role: 'active' | 'retained', consumer: VectorConsumer = 'state') =>
  familyCounts(db, consumer, consumerFamilies(db, consumer).find(f => f.role === role)!);
const WRITER: SessionContext = {
  session_id: 'ses_cp108_rollback', project_path: 'cp108-rollback', session_index: 1, session_injected: true,
  agent_name: 'cp108-rollback', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-31T17:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
async function fillNomic(db: Database, nomic = new WriterProvider()) {
  while (await backfillStateEntryEmbeddings(db, nomic, 50) > 0) { /* drain */ }
  return nomic;
}
async function fill8b(db: Database, provider = fake8b(), consumers?: readonly VectorConsumer[]) {
  await drainSpaceFamilies(db, provider, { owner: 'rollback', resolver: resolverFor(provider), ...(consumers ? { consumers } : {}) });
  return provider;
}
/** Through the real write tools (state writes route inline to the active family). */
async function create(db: Database, content: string): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: 'Rollback entry',
    content, compact_summary: 'A faithful summary of the rollback entry.' } as WriteInput, new WriterProvider(), WRITER);
  expect(out.action).toBe('CREATE');
  return out.entry_id;
}
const version = (db: Database, entryId: string) => db.query<{ v: number }, [string]>('SELECT version AS v FROM state_entries WHERE entry_id=?').get(entryId)!.v;
async function edit(db: Database, entryId: string, content: string) {
  await updateEntry(db, { entry_id: entryId, version: version(db, entryId), content, reason: 'Edit' } as never, new WriterProvider(), WRITER);
}
/** A project whose state consumer is switched to the 8B with nomic retained and current. */
async function switched() {
  const db = fresh();
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) ids.push(await create(db, i === 7 ? longText('rollback long') : `rollback entry ${i}`));
  await fillNomic(db);
  const e = env();
  pinSpace(db, Q.spaceId, 'switch', e, STATE);
  const provider = await fill8b(db);
  expect((await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).switched).toEqual(['state']);
  expect(counts(db, 'retained')).toMatchObject({ pending: 0 });
  return { db, ids, e, provider };
}
const nomicBytes = (db: Database, rowid: number) => db.query<{ v: Uint8Array }, [number]>('SELECT content_embedding AS v FROM vec_state_entries WHERE rowid=?').get(rowid)?.v;
const rowidOf = (db: Database, entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id=?').get(entryId)!.id;

test('switched with nomic retained: after a day of writes both families are current within their drains\' catch-up; rollback serves at once, fully covered', async () => {
  const { db, ids, e } = await switched();
  const unchanged = [ids[0]!, ids[1]!, ids[2]!].map(id => rowidOf(db, id));
  const before = unchanged.map(id => nomicBytes(db, id));
  // A day of writes through the real tools: creates, edits and a supersession.
  for (let i = 0; i < 3; i++) await create(db, `written after the switch ${i}`);
  for (const id of [ids[3]!, ids[4]!, ids[5]!]) await edit(db, id, `edited after the switch ${id}`);
  await supersedeEntry(db, { entry_id: ids[6]!, version: version(db, ids[6]!), new_content: 'superseding content', reason: 'Revised' } as never,
    new WriterProvider(), WRITER);
  // Both families have exactly the changed and added rows to make (the superseded row keeps its 8B vector, 12.3).
  expect(counts(db, 'retained').pending).toBe(7);
  expect(counts(db, 'active').pending).toBe(7);
  expect(counts(db, 'active').current).toBe(12);
  await fillNomic(db); await fill8b(db);
  expect(counts(db, 'retained')).toMatchObject({ pending: 0, current: 11 });
  expect(counts(db, 'active')).toMatchObject({ pending: 0, current: 12 });
  // Rollback: the restored family is complete, so nothing is catching up; unchanged rows keep their pre-switch vectors.
  expect(rollbackSpace(db, 'rollback rehearsal', e, STATE)[0]).toMatchObject({ ok: true });
  expect(row(db)).toMatchObject({ active_table: 'vec_state_entries', retained_table: lead, catching_up_since: null });
  expect(counts(db, 'active')).toMatchObject({ pending: 0, complete: 11 });
  expect(unchanged.map(id => nomicBytes(db, id))).toEqual(before);
});

test('an 8B outage while switched: a write during it is caught up on recovery; rolling forward with rows added catches up too', async () => {
  const { db, e, provider } = await switched();
  const outage = () => ({ provider: null, reason: 'gpu_recovering' as const });
  await create(db, 'written during the outage');
  expect(await drainSpaceFamilies(db, provider, { owner: 'rollback', resolver: outage })).toMatchObject({ calls: 0 });
  expect(counts(db, 'active').pending).toBe(1);
  await fill8b(db, provider);
  expect(counts(db, 'active').pending).toBe(0);
  // Rolled back (nomic active, 8B retained), rows added: the retained 8B family is kept current (12.2) ...
  rollbackSpace(db, 'back', e, STATE);
  await create(db, 'added while rolled back A');
  await fill8b(db, provider);
  expect(counts(db, 'retained').pending).toBe(0);
  // ... so rolling forward after its drain has nothing to catch up,
  pinSpace(db, Q.spaceId, 'forward', e, STATE);
  expect(row(db)).toMatchObject({ active_table: lead, catching_up_since: null });
  // and rolling forward before it marks the catch-up, which the drain and the next advance clear.
  rollbackSpace(db, 'back again', e, STATE);
  await create(db, 'added while rolled back B');
  await fillNomic(db);
  pinSpace(db, Q.spaceId, 'forward again', e, STATE);
  expect(row(db).catching_up_since).not.toBeNull();
  await fill8b(db, provider);
  await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance();
  expect(row(db).catching_up_since).toBeNull();
});

test('rollback during a nomic outage: the swap is database-only; nomic catches up when its realm returns', async () => {
  const { db, e, provider } = await switched();
  await create(db, 'written before the rollback'); await fill8b(db, provider);
  const down = new WriterProvider(); down.vector = null; // nomic realm down: no vector
  await backfillStateEntryEmbeddings(db, down, 50);
  expect(counts(db, 'retained').pending).toBe(1);
  expect(rollbackSpace(db, 'rollback in a nomic outage', e, STATE)[0]).toMatchObject({ ok: true });
  expect(row(db)).toMatchObject({ active_table: 'vec_state_entries' });
  expect(row(db).catching_up_since).not.toBeNull();
  await fillNomic(db);
  await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance();
  expect(row(db).catching_up_since).toBeNull();
  expect(counts(db, 'active').pending).toBe(0);
});

test('finalisation: a project switching after nomic is retired keeps no retained family and cannot roll back; an unswitched one keeps nomic', async () => {
  const db = fresh();
  for (let i = 0; i < 3; i++) await create(db, `late switcher ${i}`);
  await fillNomic(db);
  const nomicId = spaceFromAttribution(GPU_ATTR, 768, new WriterProvider().modelId)!.spaceId;
  const e = env({ selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [nomicId] } });
  pinSpace(db, Q.spaceId, 'late switch', e, STATE);
  const provider = await fill8b(db);
  expect((await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance()).switched).toEqual(['state']);
  expect(row(db)).toMatchObject({ active_table: lead, retained_table: null });
  expect(tableExists(db, 'vec_state_entries')).toBe(false);
  expect(rollbackSpace(db, 'no way back', e, STATE)[0]).toEqual({ consumer: 'state', ok: false, reason: 'nothing_retained' });
  // An unswitched project's active nomic family is never purged by retirement.
  const plain = fresh();
  await create(plain, 'unswitched'); await fillNomic(plain);
  reconcileVectorConsumers(plain, e);
  expect(row(plain)).toMatchObject({ active_table: 'vec_state_entries', retained_table: null, target_table: null });
  expect(tableExists(plain, 'vec_state_entries')).toBe(true);
});

test('purged nomic families: the new build\'s nomic drains claim nothing for state, files or sessions', async () => {
  const db = fresh();
  await create(db, 'state row');
  seedReadyFiles(db, ['file row one', 'file row two']);
  const session = seedSession(db, 'session row', 0, 'ses_cp108_purge');
  // Every nomic table holds a vector, so each has a declared space. (A legacy table that never stored one has no
  // declared space and cannot be matched to a retired space; it is empty and goes at the 90-day backstop.)
  plant(db, 'vec_session_messages', session, 'session row');
  const nomic = new WriterProvider();
  await fillNomic(db, nomic);
  while (await backfillFileEmbeddings(db, nomic) > 0) { /* drain */ }
  const e = env();
  pinSpace(db, Q.spaceId, 'switch all', e);
  const provider = await fill8b(db);
  const out = await createSpaceSwitchSupervisor(db, e, resolverFor(provider)).advance();
  expect([...out.switched].sort()).toEqual(['files', 'sessions', 'state']);
  const nomicId = spaceFromAttribution(GPU_ATTR, 768, nomic.modelId)!.spaceId;
  reconcileVectorConsumers(db, env({ selection: { gpuSpace: NOMIC_GPU_SPACE_LABEL, retiredSpaces: [nomicId] } }));
  for (const consumer of ['state', 'files', 'sessions'] as const) expect(row(db, consumer).retained_table).toBeNull();
  // New pending rows in every source, as later writes leave them.
  await create(db, 'state row after the purge');
  db.exec("UPDATE project_files SET embedding_status='pending'"); db.exec("UPDATE session_message_embeddings SET embedding_status='pending'");
  for (const table of ['vec_state_entries', 'vec_project_files', 'vec_session_messages']) expect(canStoreInto(db, table).allowed).toBe(false);
  expect(embeddingDrainWork(db, nomic)).toMatchObject({ entries: 0, files: 0, sessions: 0 });
  expect(await backfillFileEmbeddings(db, nomic)).toBe(0);
  expect(await backfillStateEntryEmbeddings(db, nomic, 50)).toBe(0);
  expect(nomic.batchCalls.length + nomic.documentCalls.length).toBeGreaterThan(0); // calibration: the same provider did embed before
});

test('[ISC 14406 regression for ISC 13901] resetting nomic-failed state rows to pending keeps their 8B lead and pieces; editing content still invalidates', async () => {
  const db = fresh();
  const entryId = await create(db, longText('nomic refused this'));
  const id = rowidOf(db, entryId);
  await fillNomic(db);
  pinSpace(db, Q.spaceId, 'switch', env(), STATE);
  const provider = await fill8b(db);
  await createSpaceSwitchSupervisor(db, env(), resolverFor(provider)).advance();
  db.query("UPDATE state_entries SET embedding_status='failed' WHERE id=?").run(id); // nomic refused it (CP-111 §13 preflight)
  const has8b = () => [!!db.query(`SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?`).get(lead, id),
    !!db.query(`SELECT 1 FROM ${set8b('state').pieces} WHERE entry_id=?`).get(id)];
  expect(has8b()).toEqual([true, true]);
  // plugin/index.ts startup: "Reset stuck/failed state entry embeddings - every startup is a fresh retry opportunity" (verbatim SQL).
  db.prepare(`UPDATE state_entries SET embedding_status = 'pending'
       WHERE embedding_status IN ('in_progress', 'failed')
         AND type IN (${ENTRY_TYPES.map(type => `'${type}'`).join(', ')})`).run();
  expect(has8b()).toEqual([true, true]);
  // Control: the actual text-change signal remains in force after dropping the unrelated nomic-pending signal.
  db.query("UPDATE state_entries SET content=content || ' edited' WHERE id=?").run(id);
  expect(has8b()).toEqual([false, false]);
});
