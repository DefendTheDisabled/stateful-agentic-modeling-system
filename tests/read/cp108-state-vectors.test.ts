/** CP-stm-108 C14a: the state-vector accessor, contract v1.3 (§2, §2.7, §2.11): exact-space reads, roles, complete piece sets
 * only, SHA refusal, superseded rows, metadata-only stateSpaces, the empty-row availability probe and the cache cost. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadExtensions } from '../../src/core/database.js';
import { observeStateVectors, readStateVectors, resetStateVectorCache, stateSpaces } from '../../src/embedding/state-vectors.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { splitBalancedSpans } from '../../src/embedding/text-spans.js';
import { storePieceSet } from '../../src/lifecycle/space-migration.js';
import { QWEN3_8B_ATTRIBUTION, storeVector } from '../../src/embedding/vector-space.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, QWEN_MODEL_ID, resolverFor, set8b, sha } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const opened: Database[] = [];
const dirs: string[] = [];
const events: [string, number][] = [];
beforeEach(() => { resetStateVectorCache(); events.length = 0; observeStateVectors((event, rows) => events.push([event, rows])); });
afterEach(() => {
  observeStateVectors(null);
  for (const db of opened.splice(0)) db.close();
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } }
});
const fresh = (path = ':memory:') => { const db = migratedDb(path); opened.push(db); return db; };
const lead = set8b('state').lead;
async function filled(db: Database, role: 'active' | 'retained' | 'target' = 'active') {
  const ids = { short: addEntry(db, 'a short entry'), long: addEntry(db, longText('long entry')), old: addEntry(db, 'an old version') };
  db.exec(`UPDATE state_entries SET invalid_at=datetime('now') WHERE id=${ids.old}`);
  arrange(db, 'state', role);
  const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  return ids;
}
const content = (db: Database, id: number) => db.query<{ content: string }, [number]>('SELECT content FROM state_entries WHERE id=?').get(id)!.content;
/** Instrument: the SQL text of every statement a connection prepares (calibrated below by positive controls). */
function record(db: Database): string[] {
  const seen: string[] = [];
  const query = db.query.bind(db), prepare = db.prepare.bind(db);
  (db as unknown as { query: typeof db.query }).query = ((sql: string) => { seen.push(sql); return query(sql); }) as typeof db.query;
  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare;
  return seen;
}
/** A statement reads stored vectors: the vec0 lead table, or the piece sets' vector bytes. A piece-set existence probe by
 * entry_id reads no vector. */
const touchesVectors = (sql: string) => /FROM\s+vec_state_entries__/i.test(sql) || (/pieces__/.test(sql) && /SELECT[^;]*\bvectors\b/i.test(sql));

test('active set: leads for every active-type row (superseded included), complete piece sets with their spans, exact SHAs', async () => {
  const db = fresh();
  const ids = await filled(db);
  const read = readStateVectors(db, Q, [{ id: ids.short }, { id: ids.long }, { id: ids.old }]);
  expect(read.ok).toBe(true);
  if (!read.ok) return;
  expect(read.spaceId).toBe(Q.spaceId); expect(read.dims).toBe(1024);
  expect(read.counts).toEqual({ requested: 3, lead: 3, longWithPieces: 1, longWithoutPieces: 0, shaRefused: 0 });
  for (const id of Object.values(ids)) {
    const v = read.get(id)!;
    expect(v.contentSha256).toBe(sha(content(db, id)));
    expect(v.lead!.length).toBe(1024);
  }
  const pieces = read.get(ids.long)!.pieces!;
  const spans = splitBalancedSpans(content(db, ids.long), 2048);
  expect(pieces.n).toBe(spans.length);
  expect([...pieces.spans]).toEqual(spans.flatMap(s => [s.start, s.end]));
  expect(pieces.vectors.length).toBe(spans.length * 1024);
  expect(read.get(ids.short)!.pieces).toBeNull();
  expect(read.get(999)).toBeUndefined();
});

test('exact space only: unknown space and a filling target are space_mismatch; a retained set is readable', async () => {
  const target = fresh();
  const ids = await filled(target, 'target');
  expect(readStateVectors(target, Q, [{ id: ids.short }])).toEqual({ ok: false, reason: 'space_mismatch' });
  expect(readStateVectors(target, 'Qwen3-Embedding-8B/q8_0/tq1@0000000000000000', [])).toEqual({ ok: false, reason: 'space_mismatch' });
  const retained = fresh();
  const r = await filled(retained, 'retained');
  const read = readStateVectors(retained, Q.spaceId, [{ id: r.short }]);
  expect(read.ok && read.get(r.short)!.lead !== null).toBe(true);
  expect((stateSpaces(retained) as unknown as { role: string; spaceId: string }[]).find(s => s.spaceId === Q.spaceId)?.role).toBe('retained');
});

test('a caller-supplied SHA that differs withholds that row; a matching one is served', async () => {
  const db = fresh();
  const ids = await filled(db);
  const read = readStateVectors(db, Q, [{ id: ids.short, contentSha256: sha('something else') }, { id: ids.long, contentSha256: sha(content(db, ids.long)) }]);
  if (!read.ok) throw new Error('read failed');
  expect(read.get(ids.short)).toEqual({ contentSha256: sha(content(db, ids.short)), lead: null, pieces: null });
  expect(read.get(ids.long)!.lead).not.toBeNull();
  expect(read.counts.shaRefused).toBe(1);
});

test('partial or stale sets are never served: a long row whose pieces are pending has a lead and no pieces', async () => {
  const db = fresh();
  const ids = await filled(db);
  db.exec(`UPDATE state_entries SET content=content||' and more' WHERE id=${ids.long}`); // trigger withdraws lead and set
  const provider = fake8b();
  provider.failText = text => text.length <= 2048 && !text.startsWith('long entry paragraph 0'); // leads ok, most pieces fail
  await drainSpaceFamilies(db, provider, { owner: 't', resolver: resolverFor(provider) });
  const read = readStateVectors(db, Q, [{ id: ids.long }]);
  if (!read.ok) throw new Error('read failed');
  expect(read.get(ids.long)!.lead).not.toBeNull();
  expect(read.get(ids.long)!.pieces).toBeNull();
  expect(read.counts.longWithoutPieces).toBe(1);
});

test('v1.2: stateSpaces is metadata; a gated family keeps role and qualified; the empty-row probe is checking without touching vectors', async () => {
  const db = fresh();
  const ids = await filled(db);
  const healthy = stateSpaces(db) as unknown as { spaceId: string; label: string; role: string; qualified: boolean; hasPieces: boolean; leadPending: number; longWithoutPieces: number }[];
  expect(healthy.find(s => s.spaceId === Q.spaceId)).toMatchObject({ role: 'active', qualified: true, hasPieces: true, leadPending: 0, longWithoutPieces: 0 });
  expect(healthy.some(s => s.label === 'nomic-embed-text-v1.5/fp16/tp1' && s.role === 'retained') || healthy.length === 1).toBe(true);
  // Positive control for the instrument: an ordinary read prepares statements that read the vector tables.
  resetStateVectorCache();
  const seen = record(db);
  expect(readStateVectors(db, Q, [{ id: ids.long }]).ok).toBe(true);
  expect(seen.some(touchesVectors)).toBe(true);
  seen.length = 0;
  db.exec(`DROP TRIGGER vp_${lead}_content`); // the integrity gate now withholds the family
  const gated = stateSpaces(db) as unknown as { spaceId: string; role: string; qualified: boolean }[];
  expect(gated.find(s => s.spaceId === Q.spaceId)).toMatchObject({ role: 'active', qualified: true });
  expect(seen.some(touchesVectors)).toBe(false);
  events.length = 0;
  expect(readStateVectors(db, Q, [])).toEqual({ ok: false, reason: 'checking' });
  expect(readStateVectors(db, Q, [{ id: ids.short }])).toEqual({ ok: false, reason: 'checking' });
  expect(seen.some(touchesVectors)).toBe(false);
  expect(events).toEqual([]); // neither validated nor filled the cache
});

test('v1.2: the healthy empty-row probe is ok with zero counts and reads no vector table or cache', async () => {
  const db = fresh();
  await filled(db);
  const seen = record(db);
  events.length = 0;
  const probe = readStateVectors(db, Q, []);
  expect(probe.ok && probe.counts).toEqual({ requested: 0, lead: 0, longWithPieces: 0, longWithoutPieces: 0, shaRefused: 0 });
  expect(seen.some(touchesVectors)).toBe(false);
  expect(events).toEqual([]);
});

test('v1.2: before migration 21 the legacy nomic set is the active one, not unavailable', () => {
  const db = fresh();
  db.exec('DROP TABLE vector_consumers');
  db.exec("UPDATE vector_table_spaces SET space_id='nomic-embed-text-v1.5/fp16/tp1@legacy' WHERE vec_table='vec_state_entries'");
  const spaces = stateSpaces(db);
  expect(Array.isArray(spaces)).toBe(true);
  expect((spaces as unknown as { role: string; label: string; hasPieces: boolean }[])).toEqual([expect.objectContaining({
    role: 'active', label: 'nomic-embed-text-v1.5/fp16/tp1', hasPieces: false, dims: 768 })]);
  expect(readStateVectors(db, Q, [])).toEqual({ ok: false, reason: 'space_mismatch' });
});

test('cost: the first call builds; unchanged calls reuse with no vector read; a change replays only its row', async () => {
  const db = fresh();
  const ids = await filled(db);
  const all = Object.values(ids).map(id => ({ id }));
  readStateVectors(db, Q, all);
  expect(events.map(e => e[0])).toEqual(['built']);
  const seen = record(db);
  readStateVectors(db, Q, all);
  expect(events.at(-1)).toEqual(['reused', 0]);
  expect(seen.some(touchesVectors)).toBe(false); // no per-call vector-table scan
  db.exec(`UPDATE state_entries SET content='changed' WHERE id=${ids.short}`);
  seen.length = 0;
  const read = readStateVectors(db, Q, all);
  expect(events.at(-1)).toEqual(['replayed', 1]);
  expect(seen.some(sql => /SELECT rowid AS id, content_embedding AS v FROM vec_state_entries__/.test(sql))).toBe(false); // no scan, point reads only
  if (!read.ok) throw new Error('read failed');
  expect(read.get(ids.short)!.lead).toBeNull();
  expect(read.get(ids.long)!.lead).not.toBeNull();
});

test('cache validation: a write committed by another connection is seen; a rolled-back write never is', async () => {
  const dir = createIsolatedTestDir('cp108-sv'); dirs.push(dir);
  const path = join(dir, 'sams.db');
  const a = fresh(path);
  const ids = await filled(a);
  const b = new Database(path); opened.push(b);
  expect(loadExtensions(b).vecLoaded).toBe(true);
  const read = (db: Database) => { const r = readStateVectors(db, Q, [{ id: ids.short }]); if (!r.ok) throw new Error(r.reason); return r.get(ids.short)!; };
  expect(read(a).lead).not.toBeNull();
  // Rolled back: b builds or replays inside its own write transaction, then rolls back; a must still see the vector.
  b.exec('BEGIN IMMEDIATE');
  b.exec(`UPDATE state_entries SET content='uncommitted' WHERE id=${ids.short}`);
  expect(read(b).lead).toBeNull();
  b.exec('ROLLBACK');
  expect(read(a).lead).not.toBeNull();
  expect(read(b).lead).not.toBeNull();
  // Committed by b: a sees it on its next call.
  b.exec(`UPDATE state_entries SET content='committed' WHERE id=${ids.short}`);
  expect(read(a).lead).toBeNull();
  expect(read(a).contentSha256).toBe(sha('committed'));
});

test('v1.3: returned arrays are immutable by identity: a re-embedding from another connection serves new arrays; earlier arrays keep their bytes', async () => {
  const dir = createIsolatedTestDir('cp108-sv13'); dirs.push(dir);
  const path = join(dir, 'sams.db');
  const a = fresh(path);
  const ids = await filled(a);
  const b = new Database(path); opened.push(b);
  expect(loadExtensions(b).vecLoaded).toBe(true);
  const get = (db: Database, id: number) => { const r = readStateVectors(db, Q, [{ id }]); if (!r.ok) throw new Error(r.reason); return r.get(id)!; };
  const bytes = (v: Float32Array) => Buffer.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  const oldLead = get(a, ids.short).lead!, oldPieces = get(a, ids.long).pieces!, untouched = get(a, ids.old).lead!;
  const leadBefore = Buffer.from(bytes(oldLead)), piecesBefore = Buffer.from(bytes(oldPieces.vectors));
  // Negative control through the same path: nothing changed, so the same arrays are served.
  expect(get(a, ids.short).lead).toBe(oldLead);
  expect(get(a, ids.long).pieces!.vectors).toBe(oldPieces.vectors);
  // Same-content re-embedding by connection b: new bytes for the lead and the piece set, content unchanged.
  const shortText = content(b, ids.short), longContent = content(b, ids.long);
  const relead = fakeVector(`re-embedded ${shortText}`);
  const spans = splitBalancedSpans(longContent, 2048);
  b.transaction(() => {
    expect(storeVector(b, { table: lead, rowid: ids.short, sourceText: shortText, vector: relead, attribution: QWEN3_8B_ATTRIBUTION,
      path: 'scalar', replace: true, mode: 'gpu', dimensions: 1024, modelId: QWEN_MODEL_ID }).stored).toBe(true);
    expect(storePieceSet(b, set8b('state'), ids.long, longContent, spans.map((_, i) => fakeVector(`re-embedded piece ${i}`)),
      spans.map(() => QWEN3_8B_ATTRIBUTION))).toEqual({ stored: true });
  })();
  const nowLead = get(a, ids.short).lead!, nowPieces = get(a, ids.long).pieces!;
  expect(nowLead).not.toBe(oldLead);
  expect(bytes(nowLead).equals(bytes(relead))).toBe(true);
  expect(nowPieces.vectors).not.toBe(oldPieces.vectors);
  expect(bytes(nowPieces.vectors).equals(piecesBefore)).toBe(false);
  // The arrays returned before the change keep their bytes.
  expect(bytes(oldLead).equals(leadBefore)).toBe(true);
  expect(bytes(oldPieces.vectors).equals(piecesBefore)).toBe(true);
  // A row nobody changed keeps its identity.
  expect(get(a, ids.old).lead).toBe(untouched);
});