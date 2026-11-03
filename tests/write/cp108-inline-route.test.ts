/** CP-stm-108 C14 (§2.5.3, §12.2): inline producers embed only into the consumer's active family. */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { embedInline, inlineRoute, storeStateInline } from '../../src/write/embedding-route.js';
import { storeVector } from '../../src/embedding/vector-space.js';
import { addEntry, arrange, fake8b, migratedDb, Q, set8b } from '../fixtures/cp108-families.js';
import type { EmbeddingProvider } from '../../src/types.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const fresh = () => { const db = migratedDb(); opened.push(db); return db; };
const lead = set8b('state').lead;
const serving = (provider: EmbeddingProvider) => (_base: EmbeddingProvider, spaceId: string) =>
  spaceId === Q.spaceId ? { provider } : { provider: null, reason: 'binding_not_admitted' as const };
const notServing = () => ({ provider: null, reason: 'gpu_recovering' as const });
const NOMIC = { binding: 'webgpu/fp16', modelArtifactManifest: 'fixture-model', tokenizerArtifactManifest: 'fixture-tokenizer' };
const unit768 = () => { const v = new Float32Array(768); v[0] = 1; return v; };
const status = (db: Database, id: number) => db.query<{ s: string }, [number]>('SELECT embedding_status AS s FROM state_entries WHERE id=?').get(id)!.s;
const has = (db: Database, table: string, id: number) => !!db.query('SELECT 1 FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get(table, id);

test('nomic active (the seed): the caller\'s provider and the legacy table, today\'s store exactly', () => {
  const db = fresh();
  const nomic = { ...fake8b(), dimensions: 768, modelId: 'nomic-ai/nomic-embed-text-v1.5' } as EmbeddingProvider;
  const route = inlineRoute(db, 'state', nomic, () => { throw new Error('legacy must not resolve a space provider'); });
  expect(route).toEqual({ consumer: 'state', table: 'vec_state_entries', provider: nomic, legacy: true });
  const id = addEntry(db, 'legacy write');
  const produced = { vector: unit768(), binding: 'webgpu/fp16' as const, attribution: NOMIC };
  const viaRoute = db.transaction(() => storeStateInline(db, route, { rowid: id, sourceText: 'legacy write', produced, path: 'scalar' }))();
  expect(viaRoute).toEqual({ stored: true });
  expect([status(db, id), has(db, 'vec_state_entries', id)]).toEqual(['complete', true]);
  // Byte-for-byte the same call as before the change: a second row stored directly gives the same provenance shape.
  const other = addEntry(db, 'legacy write');
  storeVector(db, { table: 'vec_state_entries', rowid: other, sourceText: 'legacy write', vector: unit768(), attribution: NOMIC, path: 'scalar',
    mode: 'gpu', dimensions: 768, modelId: 'nomic-ai/nomic-embed-text-v1.5' });
  const shape = (rowid: number) => db.query('SELECT space_id, execution_binding, embedding_path, input_sha256, basis FROM vector_provenance WHERE vec_table=? AND vec_rowid=?').get('vec_state_entries', rowid);
  expect(shape(id)).toEqual(shape(other));
  expect(storeStateInline(db, route, { rowid: id, sourceText: 'x', produced: { vector: null, binding: null, attribution: null }, path: 'scalar' })).toBeUndefined();
});

test('8B active: embeds through the 8B provider, marks the nomic row pending before storing, stores only the active family', async () => {
  const db = fresh();
  const id = addEntry(db, 'before');
  db.exec(`UPDATE state_entries SET embedding_status='complete' WHERE id=${id}`);
  arrange(db, 'state', 'active');
  const provider = fake8b();
  const route = inlineRoute(db, 'state', fake8b() as EmbeddingProvider, serving(provider));
  expect(route).toMatchObject({ table: lead, legacy: false, provider });
  db.exec(`UPDATE state_entries SET content='after' WHERE id=${id}`);
  const produced = await embedInline(route, 'after');
  expect(provider.calls).toEqual([['after']]);
  const stored = db.transaction(() => storeStateInline(db, route, { rowid: id, sourceText: 'after', produced, path: 'scalar', replace: true }))();
  expect(stored).toEqual({ stored: true });
  expect([status(db, id), has(db, lead, id), has(db, 'vec_state_entries', id)]).toEqual(['pending', true, false]);
});

test('8B active but not served here: no inline vector, the row is pending for both drains', async () => {
  const db = fresh();
  const id = addEntry(db, 'text');
  arrange(db, 'state', 'active');
  const route = inlineRoute(db, 'state', fake8b(), notServing);
  expect(route).toMatchObject({ provider: null, legacy: false, reason: 'gpu_recovering' });
  const produced = await embedInline(route, 'text');
  expect(produced.vector).toBeNull();
  expect(db.transaction(() => storeStateInline(db, route, { rowid: id, sourceText: 'text', produced, path: 'scalar' }))()).toBeUndefined();
  expect([status(db, id), has(db, lead, id)]).toEqual(['pending', false]);
});

test('a switch between the embed and the store stores nothing inline; the drains catch the row up', async () => {
  const db = fresh();
  const id = addEntry(db, 'text');
  arrange(db, 'state', 'active');
  const provider = fake8b();
  const route = inlineRoute(db, 'state', provider, serving(provider));
  const produced = await embedInline(route, 'text');
  db.exec("UPDATE vector_consumers SET active_table='vec_state_entries', active_space=NULL, retained_table=NULL, retained_space=NULL, retained_at=NULL WHERE consumer='state'");
  expect(db.transaction(() => storeStateInline(db, route, { rowid: id, sourceText: 'text', produced, path: 'scalar' }))()).toBeUndefined();
  expect(has(db, lead, id)).toBe(false);
  expect(status(db, id)).toBe('pending');
});

test('the session consumer routes the same way', () => {
  const db = fresh();
  expect(inlineRoute(db, 'sessions', null).legacy).toBe(true);
  arrange(db, 'sessions', 'active');
  expect(inlineRoute(db, 'sessions', null)).toMatchObject({ legacy: false, table: set8b('sessions').lead, provider: null });
  expect(inlineRoute(db, 'state', null).legacy).toBe(true);
});
