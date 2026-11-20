/** CP-stm-108 §12.7 in file search: one query space per request (session 3, ISC 13789). The 8B only when every
 * searched home's files consumer is active in it and its query vector arrives; otherwise nomic for every home,
 * each read from its active or retained legacy family; a home keeping no family in the request's space is read
 * by words with the reason. Ranking is unchanged. Fake providers throughout (no GPU). */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { searchMeaningVerdict } from '../../src/core/search-scope.js';
import { executeFileSearchAsync } from '../../src/files/search.js';
import { searchFileProject } from '../../src/files/search-snapshot.js';
import { anyNomicFamily, consumerReadTable, requestSpaceFor, type ReaderSpaceResolver } from '../../src/embedding/space-readers.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import type { EmbeddingProvider, FileSearchParams } from '../../src/types.js';
import { seedReadyFiles } from '../fixtures/cp106-writer-fixture.js';
import { attestTestVectors, attributeTestProvider, TEST_VECTOR_SPACE } from '../fixtures/cp106-vectors.js';
import { arrange, fake8b, fakeVector, migratedDb, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

const TEXTS = ['quasar orchard alpha notes', 'nebula garden beta notes', 'comet field gamma notes'];
const PARAMS: FileSearchParams = { query: 'quasar' };
const unit768 = (axis: number) => { const v = new Float32Array(768); v[axis] = 1; return v; };

/** A project with three ready file chunks and nomic vectors (chunk i on axis i), declared in the test space. */
function project() {
  const db = migratedDb(); opened.push(db);
  const ids = seedReadyFiles(db, TEXTS);
  ids.forEach((id, axis) => db.query('INSERT INTO vec_project_files(rowid,chunk_embedding) VALUES (?,?)').run(id, unit768(axis)));
  attestTestVectors(db, 'vec_project_files', ids);
  return { db, ids };
}
/** Files consumer switched to the 8B (nomic retained) and the 8B family filled by the fake producer. */
async function switched() {
  const p = project();
  arrange(p.db, 'files', 'active');
  const producer = fake8b();
  await drainSpaceFamilies(p.db, producer, { owner: 't', resolver: resolverFor(producer) });
  expect(p.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(set8b('files').lead)!.n).toBe(3);
  return p;
}
const chunkText = (db: Database, id: number) =>
  db.query<{ t: string }, [number]>('SELECT chunk_content AS t FROM project_files WHERE id=?').get(id)!.t;

/** Nomic query provider answering with chunk `axis`'s vector; counts calls. */
function nomicQuery(axis: number) {
  const provider = attributeTestProvider({ dimensions: 768, modelId: 'fixture', calls: 0,
    embedQuery: async () => { provider.calls++; return unit768(axis); }, embedDocument: async () => unit768(axis) }) as EmbeddingProvider & { calls: number };
  return provider;
}
/** 8B query provider answering with the stored document vector of `text`, or missing (timeout). */
function q8Query(text: string | null) {
  const base = fake8b();
  const provider = Object.assign(base, { queryCalls: 0, embedQueryAttributed: async () => {
    provider.queryCalls++;
    return text === null ? { vector: null, binding: null, attribution: null, miss: 'timeout' as const }
      : { vector: fakeVector(prepareDocumentForSpace(text, 'tq1')), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION };
  } });
  return provider;
}
const counting = (inner: ReaderSpaceResolver) => { const r = Object.assign((space: string) => { r.calls++; return inner(space); }, { calls: 0 }); return r; };
const semanticPaths = (out: Awaited<ReturnType<typeof executeFileSearchAsync>>) =>
  out.results.filter(r => r.match_type === 'semantic').map(r => r.chunk_content); // vector-only rows, nearest first

test('unswitched home: the resolver is never consulted; output equals the direct nomic read (G-REGRESS shape)', async () => {
  const { db, ids } = project();
  const nomic = nomicQuery(2), resolver = counting(() => { throw new Error('must not be called'); });
  const out = await executeFileSearchAsync(db, PARAMS, nomic, 'p', undefined, undefined, resolver);
  expect(resolver.calls).toBe(0);
  expect(nomic.calls).toBe(1);
  const direct = searchFileProject(db, PARAMS, 'p', unit768(2), undefined, { filterAlreadyChecked: true, querySpace: TEST_VECTOR_SPACE });
  expect(JSON.stringify(out)).toBe(JSON.stringify(direct));
  expect(semanticPaths(out)[0]).toBe(chunkText(db, ids[2]!));
});

test('switched home, 8B serving: the 8B family is searched with the 8B query; nomic is not queried', async () => {
  const { db, ids } = await switched();
  const nomic = nomicQuery(2), q8 = q8Query(chunkText(db, ids[1]!));
  const out = await executeFileSearchAsync(db, PARAMS, nomic, 'p', undefined, undefined, resolverFor(q8));
  expect(q8.queryCalls).toBe(1);
  expect(nomic.calls).toBe(0);
  expect(out.meaning_skipped).toBeUndefined();
  expect(semanticPaths(out)[0]).toBe(chunkText(db, ids[1]!)); // the 8B neighbour, not nomic's axis-2 chunk
});

test('switched home, 8B not served or its query missing: the whole call reads nomic from the retained family', async () => {
  for (const resolver of ['outage', 'miss'] as const) {
    const { db, ids } = await switched();
    const nomic = nomicQuery(2), q8 = q8Query(null);
    const r: ReaderSpaceResolver = resolver === 'outage' ? () => ({ provider: null, reason: 'gpu_recovering' }) : resolverFor(q8);
    const out = await executeFileSearchAsync(db, PARAMS, nomic, 'p', undefined, undefined, r);
    expect(nomic.calls).toBe(1);
    expect(q8.queryCalls).toBe(resolver === 'miss' ? 1 : 0);
    expect(out.meaning_skipped).toBeUndefined();
    expect(semanticPaths(out)[0]).toBe(chunkText(db, ids[2]!)); // nomic's axis-2 chunk
  }
});

test('nomic purged after finalisation and the 8B unavailable: no nomic call, words only with the 8B reason', async () => {
  const { db } = await switched();
  db.query("UPDATE vector_consumers SET retained_table=NULL, retained_space=NULL, retained_at=NULL WHERE consumer='files'").run();
  const nomic = nomicQuery(2);
  const out = await executeFileSearchAsync(db, PARAMS, nomic, 'p', undefined, undefined, () => ({ provider: null, reason: 'gpu_recovering' }));
  expect(nomic.calls).toBe(0);
  expect(out.meaning_skipped).toEqual({ reason: 'gpu_recovering' });
  expect(out.results.map(r => r.match_type)).toEqual(['keyword']);
});

test('a nomic request reads a home that keeps no nomic family by words, reason space_not_kept', async () => {
  const { db } = await switched();
  db.query("UPDATE vector_consumers SET retained_table=NULL, retained_space=NULL, retained_at=NULL WHERE consumer='files'").run();
  const out = searchFileProject(db, PARAMS, 'p', unit768(2), undefined, { filterAlreadyChecked: true, querySpace: TEST_VECTOR_SPACE, requestSpace: 'nomic' });
  expect(out.meaning_skipped).toEqual({ reason: 'space_not_kept', scope: 'files' });
  expect(out.results.map(r => r.match_type)).toEqual(['keyword']);
  // Control: the same read with the nomic family kept searches meaning.
  const kept = project();
  const control = searchFileProject(kept.db, PARAMS, 'p', unit768(2), undefined, { filterAlreadyChecked: true, querySpace: TEST_VECTOR_SPACE, requestSpace: 'nomic' });
  expect(control.meaning_skipped).toBeUndefined();
  expect(control.results.some(r => r.match_type !== 'keyword')).toBe(true);
});

test('request space: the 8B only when every home is active in it; a filling target is never read', async () => {
  const a = (await switched()).db, b = (await switched()).db, plain = project().db;
  const filling = project().db; arrange(filling, 'files', 'target');
  expect(requestSpaceFor([a, b], 'files')).toBe('qwen3-8b');
  expect(requestSpaceFor([a, plain], 'files')).toBe('nomic');
  expect(requestSpaceFor([a, filling], 'files')).toBe('nomic');
  expect(requestSpaceFor([], 'files')).toBe('nomic');
  expect(consumerReadTable(filling, 'files', 'qwen3-8b')).toBeNull();
  expect(consumerReadTable(filling, 'files', 'nomic')).toEqual({ table: 'vec_project_files', column: 'chunk_embedding' });
  expect(consumerReadTable(a, 'files', 'qwen3-8b')).toEqual({ table: set8b('files').lead, column: 'chunk_embedding' });
  expect(consumerReadTable(a, 'files', 'nomic')).toEqual({ table: 'vec_project_files', column: 'chunk_embedding' });
  expect(anyNomicFamily([a], 'files')).toBe(true);
  db8Purge(a);
  expect(anyNomicFamily([a], 'files')).toBe(false);
  expect(anyNomicFamily([a, plain], 'files')).toBe(true);
});
function db8Purge(db: Database) {
  db.query("UPDATE vector_consumers SET retained_table=NULL, retained_space=NULL, retained_at=NULL WHERE consumer='files'").run();
}

test('search-scope reads a space family at its own column and scope (positive), a legacy table unchanged (control)', async () => {
  const { db } = await switched();
  expect(searchMeaningVerdict(db, set8b('files').lead, Q, 1024)).toEqual({ usable: true });
  expect(searchMeaningVerdict(db, set8b('files').lead, Q, 768).meaning_skipped).toEqual({ reason: 'space_mismatch', scope: 'files' });
  expect(searchMeaningVerdict(db, 'vec_project_files', TEST_VECTOR_SPACE, 768)).toEqual({ usable: true });
});
