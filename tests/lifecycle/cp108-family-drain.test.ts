/** CP-stm-108 stream B: per-space families, their triggers, and the generic family drain (§2.5.1, §2.5.3, §12.2-12.5). */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { createSpaceFamilySet, dropSpaceFamilySet } from '../../src/embedding/space-families.js';
import { drainSpaceFamilies, familyBackoffMs, maintainedFamilies, spaceFamilyWork, FAMILY_CLAIM_EXPIRY_MS } from '../../src/lifecycle/space-migration.js';
import { storeVector, QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { embedDrainBatch } from '../../src/embedding/drain-batch.js';
import { familiesInDatabase } from '../../src/embedding/vector-family.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const lead = set8b('state').lead, pieces = set8b('state').pieces!;
const hasLead = (db: Database, id: number) => !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(lead, id);
const hasPieces = (db: Database, id: number) => !!db.query(`SELECT 1 FROM ${pieces} WHERE entry_id=?`).get(id);
const work = (db: Database, id: number, table = lead) =>
  db.query<{ state: string; attempts: number; retry_after: number | null; reason: string | null }, [string, number]>(
    'SELECT state, attempts, retry_after, reason FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').get(table, id);
const drain = (db: Database, provider = fake8b(), extra: Record<string, unknown> = {}) =>
  drainSpaceFamilies(db, provider, { owner: 'test', resolver: resolverFor(provider), ...extra });

test('unswitched project: no family, no triggers, no work, no dispatch (G-REGRESS precondition)', async () => {
  const db = fresh();
  addEntry(db, 'short'); addEntry(db, longText('long'));
  const provider = fake8b();
  expect(maintainedFamilies(db)).toEqual([]);
  expect(spaceFamilyWork(db, resolverFor(provider))).toBe(0);
  expect((await drain(db, provider)).calls).toBe(0);
  expect(provider.calls).toEqual([]);
  expect(db.query("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'vp_vec_state_entries__%'").get()).toEqual({ n: 0 });
  // Status and the vector audit enumerate only nomic's families here, as before.
  expect(familiesInDatabase(db).map(f => f.id)).toEqual(['vec_state_entries', 'vec_project_files', 'vec_session_messages']);
  arrange(db, 'state', 'target');
  expect(familiesInDatabase(db).map(f => f.id)).toContain(set8b('state').lead);
});

test('a target fills leads for every active-type row (superseded included) and complete piece sets in one pass', async () => {
  const db = fresh();
  const short = addEntry(db, 'a short entry');
  const long = addEntry(db, longText('long entry'));
  const superseded = addEntry(db, 'an old version');
  db.exec(`UPDATE state_entries SET invalid_at=datetime('now') WHERE id=${superseded}`);
  arrange(db, 'state', 'target');
  const provider = fake8b();
  expect(spaceFamilyWork(db, resolverFor(provider))).toBe(4); // three leads + one piece set
  const result = await drain(db, provider);
  expect(result.embedded).toBe(4);
  for (const id of [short, long, superseded]) expect(hasLead(db, id)).toBe(true);
  expect(hasPieces(db, long)).toBe(true); expect(hasPieces(db, short)).toBe(false);
  const content = db.query<{ content: string }, [number]>('SELECT content FROM state_entries WHERE id=?').get(long)!.content;
  const row = db.query<{ n: number; spans: Uint8Array; vectors: Uint8Array }, [number]>(`SELECT n, spans, vectors FROM ${pieces} WHERE entry_id=?`).get(long)!;
  const spans = splitBalancedSpans(content, 2048);
  expect(row.n).toBe(spans.length);
  expect([...new Uint32Array(new Uint8Array(row.spans).buffer)]).toEqual(spans.flatMap(s => [s.start, s.end]));
  const first = new Float32Array(new Uint8Array(row.vectors).buffer, 0, 1024);
  expect([...first]).toEqual([...fakeVector(prepareDocumentForSpace(content.slice(spans[0]!.start, spans[0]!.end), 'tq1'))]);
  expect(spaceFamilyWork(db, resolverFor(provider))).toBe(0);
  expect((await drain(db, provider)).calls).toBe(0);
  // The nomic family's own status is untouched by the 8B fill.
  expect(db.query('SELECT DISTINCT embedding_status AS s FROM state_entries').all()).toEqual([{ s: 'pending' }]);
});

test('a parked target is not filled; a realm that is not serving gets no dispatch and no attempt', async () => {
  const db = fresh();
  const id = addEntry(db, 'entry');
  arrange(db, 'state', 'parked');
  const provider = fake8b();
  expect((await drain(db, provider)).calls).toBe(0);
  db.exec("UPDATE vector_consumers SET parked_at=NULL WHERE consumer='state'");
  expect((await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(null) })).calls).toBe(0);
  expect(work(db, id)).toBeNull();
  expect((await drain(db, provider)).embedded).toBe(1);
});

test('triggers: a text change, a pending status and a delete remove the 8B vector, piece set and claims for every writer', async () => {
  const db = fresh();
  const a = addEntry(db, longText('a')), b = addEntry(db, longText('b')), c = addEntry(db, 'c');
  arrange(db, 'state', 'active');
  await drain(db);
  for (const id of [a, b, c]) expect(hasLead(db, id)).toBe(true);
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,retry_after,state) VALUES (?,?,1,0,'waiting')`).run(lead, a);
  db.exec(`UPDATE state_entries SET content=content||' edited' WHERE id=${a}`);
  expect([hasLead(db, a), hasPieces(db, a), work(db, a)]).toEqual([false, false, null]);
  // Pending (pending to pending included) withdraws vectors but keeps a waiting row's attempts; it clears an unembeddable mark.
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,retry_after,state) VALUES (?,?,2,0,'waiting')`).run(lead, b);
  db.query(`INSERT INTO vector_family_work(vec_table,vec_rowid,attempts,state,reason) VALUES (?,?,0,'unembeddable','x')`).run(pieces, b);
  db.exec(`UPDATE state_entries SET embedding_status='pending' WHERE id=${b}`);
  expect([hasLead(db, b), hasPieces(db, b), work(db, b)?.attempts, work(db, b, pieces)]).toEqual([false, false, 2, null]);
  db.exec(`UPDATE state_entries SET embedding_status='in_progress' WHERE id=${c}; UPDATE state_entries SET embedding_status='complete' WHERE id=${c}`);
  expect(hasLead(db, c)).toBe(true); // only 'pending' fires
  db.exec(`DELETE FROM state_entries WHERE id=${c}`);
  expect(hasLead(db, c)).toBe(false);
});

test('nomic keeps its behaviour: storeVector still refuses a retired row in the legacy family, the 8B family accepts it', () => {
  const db = fresh();
  const id = addEntry(db, 'retired');
  db.exec(`UPDATE state_entries SET invalid_at=datetime('now') WHERE id=${id}`);
  arrange(db, 'state', 'target');
  const nomicAttr = { binding: 'webgpu/fp16', modelArtifactManifest: 'm', tokenizerArtifactManifest: 't' };
  const v768 = new Float32Array(768); v768[0] = 1;
  expect(storeVector(db, { table: 'vec_state_entries', rowid: id, sourceText: 'retired', vector: v768, attribution: nomicAttr, path: 'scalar' }))
    .toEqual({ stored: false, reason: 'row_gone' });
  expect(storeVector(db, { table: lead, rowid: id, sourceText: 'retired', vector: fakeVector('retired'), attribution: QWEN3_8B_ATTRIBUTION,
    path: 'batch', replace: true, dimensions: 1024, modelId: 'Qwen/Qwen3-Embedding-8B-GGUF' })).toEqual({ stored: true });
});

test('claims are fenced: a claimant whose claim was taken over, or whose family was re-created, stores nothing', async () => {
  // 'control' is the same path with no interference: it must store (instrument calibration).
  for (const arm of ['taken', 'recreated', 'control'] as const) {
    const db = fresh();
    const id = addEntry(db, `fenced ${arm}`);
    arrange(db, 'state', 'target');
    const provider = fake8b();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const inner = provider.embedDocumentBatchAttributed!.bind(provider);
    provider.embedDocumentBatchAttributed = async texts => { await gate; return inner(texts); };
    const running = drain(db, provider, { maxCalls: 1 }); // the original claimant's one call
    await Bun.sleep(20);
    if (arm === 'taken') db.query("UPDATE vector_family_work SET claim_id='B', claimed_at=? WHERE vec_table=? AND vec_rowid=?").run(Date.now(), lead, id);
    else if (arm === 'recreated') db.transaction(() => { dropSpaceFamilySet(db, set8b('state')); createSpaceFamilySet(db, set8b('state')); })();
    release();
    await running;
    expect(hasLead(db, id)).toBe(arm === 'control');
    if (arm === 'taken') expect(db.query('SELECT claim_id, state FROM vector_family_work WHERE vec_table=? AND vec_rowid=?').get(lead, id))
      .toEqual({ claim_id: 'B', state: 'claimed' });
    else expect(work(db, id)).toBeNull();
  }
});

test('an expired claim is reclaimed; an unexpired one is not', async () => {
  const db = fresh();
  const id = addEntry(db, 'stale claim');
  arrange(db, 'state', 'target');
  const now = Date.now();
  db.query("INSERT INTO vector_family_work(vec_table,vec_rowid,claim_id,owner,claimed_at,state) VALUES (?,?,'A','other',?,'claimed')").run(lead, id, now);
  expect((await drain(db, fake8b(), { now: () => now + 1000 })).embedded).toBe(0);
  expect((await drain(db, fake8b(), { now: () => now + FAMILY_CLAIM_EXPIRY_MS + 1 })).embedded).toBe(1);
  expect(work(db, id)).toBeNull();
});

test('S2: a failed call adds an attempt to each of its rows with backoff; two attempts dispatch alone; never unembeddable; recovery stores', async () => {
  const db = fresh();
  const ids = [addEntry(db, 'one'), addEntry(db, 'two'), addEntry(db, 'three')];
  arrange(db, 'state', 'target');
  const provider = fake8b();
  let now = 1_000_000;
  provider.failAll = 'service';
  await drain(db, provider, { now: () => now });
  for (const id of ids) expect(work(db, id)).toMatchObject({ state: 'waiting', attempts: 1, retry_after: now + familyBackoffMs(1) });
  expect(provider.calls.map(c => c.length)).toEqual([3]);
  now += familyBackoffMs(1);
  provider.failAll = 'model'; provider.calls = [];
  await drain(db, provider, { now: () => now });
  // The model failure is retried item by item inside the call; every row stays waiting, now at two attempts.
  for (const id of ids) expect(work(db, id)).toMatchObject({ state: 'waiting', attempts: 2 });
  expect(familyBackoffMs(2)).toBe(60_000); expect(familyBackoffMs(40)).toBe(24 * 3600 * 1000);
  now += familyBackoffMs(2);
  provider.failAll = null; provider.calls = [];
  expect((await drain(db, provider, { now: () => now })).embedded).toBe(3);
  expect(provider.calls.map(c => c.length)).toEqual([1, 1, 1]); // two attempts: dispatched alone
  for (const id of ids) { expect(hasLead(db, id)).toBe(true); expect(work(db, id)).toBeNull(); }
});

test('S8: an isolated input_too_long marks only that row unembeddable, limit 4095 and no token count; neighbours store', async () => {
  for (const place of ['first', 'last'] as const) {
    const db = fresh();
    const ids: number[] = [];
    const bad = 'BAD over-long input';
    for (let i = 0; i < 63; i++) ids.push(addEntry(db, `neighbour ${i}`));
    const badId = place === 'first' ? (() => { const x = addEntry(db, bad); return x; })() : addEntry(db, bad);
    arrange(db, 'state', 'target');
    const provider = fake8b();
    const inner = provider.embedDocumentBatchAttributed!.bind(provider);
    provider.embedDocumentBatchAttributed = async texts => texts.includes(bad)
      ? { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'input_too_long' as never } : inner(texts);
    const result = await drain(db, provider);
    expect(result.refused).toBe(1);
    expect(work(db, badId)).toMatchObject({ state: 'unembeddable' });
    expect(JSON.parse(work(db, badId)!.reason!)).toEqual({ reason: 'input_too_long', limit: 4095 });
    for (const id of ids) expect(hasLead(db, id)).toBe(true);
    // A text change clears the mark.
    db.exec(`UPDATE state_entries SET content='now short' WHERE id=${badId}`);
    expect(work(db, badId)).toBeNull();
  }
});

test('a service failure mid-pass releases undispatched rows without an attempt', async () => {
  const db = fresh();
  for (let i = 0; i < 40; i++) addEntry(db, `row ${i}`);
  arrange(db, 'state', 'target');
  const provider = fake8b();
  const inner = provider.embedDocumentBatchAttributed!.bind(provider);
  let calls = 0;
  provider.embedDocumentBatchAttributed = async texts => ++calls === 1
    ? { vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'service' } : inner(texts);
  const result = await drain(db, provider);
  expect(result.calls).toBe(1);
  const rows = db.query<{ attempts: number; n: number }, [string]>(
    'SELECT attempts, count(*) AS n FROM vector_family_work WHERE vec_table=? GROUP BY attempts ORDER BY attempts').all(lead);
  expect(rows).toEqual([{ attempts: 1, n: 32 }]); // the 32 of the failed call; the 8 undispatched were given back (fresh rows vanish)
  expect(db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM state_entries s WHERE NOT EXISTS (SELECT 1 FROM vector_provenance p WHERE p.vec_table=? AND p.vec_rowid=s.id)').get(lead)?.n).toBe(40);
});

test('files: the CP-111 barrier holds a files fill until the source state is ready', async () => {
  const db = fresh();
  arrange(db, 'files', 'target');
  const provider = fake8b();
  const before = maintainedFamilies(db).map(f => f.consumer);
  expect(before).toEqual(['files']);
  // A fresh database's file source is not yet reconciled: nothing is dispatched.
  expect((await drain(db, provider)).calls).toBe(0);
  expect(spaceFamilyWork(db, resolverFor(provider))).toBe(0);
});

test('backoff schedule: 30 s × 2^(attempts − 1), at most 24 h', () => {
  expect([1, 2, 3, 4].map(familyBackoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
  expect(familyBackoffMs(13)).toBe(24 * 3600 * 1000);
  expect(Q.dimensions).toBe(1024);
});

test('S8 seam: embedDrainBatch maps an isolated worker input_too_long to a refusal with the 8B limit and no tokens; nomic unchanged', async () => {
  const refusing = fake8b();
  refusing.embedDocumentBatchAttributed = async texts => ({ vectors: texts.map(() => null), bindings: texts.map(() => null), failureClass: 'input_too_long' as never });
  expect((await embedDrainBatch(refusing, ['one'])).refused).toEqual([{ reason: 'input_too_long', limit: 4095 }]);
  const two = await embedDrainBatch(refusing, ['a', 'b']);
  expect(two.refused).toEqual([{ reason: 'input_too_long', limit: 4095 }, { reason: 'input_too_long', limit: 4095 }]);
  expect(two.serviceFailure).toBe(false);
  // A provider of another model (nomic) reporting the same class is not given an invented limit: nothing is refused.
  const nomic = { ...refusing, modelId: 'nomic-ai/nomic-embed-text-v1.5', dimensions: 768 };
  expect((await embedDrainBatch(nomic, ['one'])).refused).toEqual([null]);
  // A model failure is still retried item by item and refuses nothing.
  const failing = fake8b(); failing.failAll = 'model';
  expect((await embedDrainBatch(failing, ['x', 'y'])).refused).toEqual([null, null]);
});