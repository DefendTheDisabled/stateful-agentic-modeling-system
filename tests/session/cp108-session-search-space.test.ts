/** CP-stm-108 §12.7 in session search, as confirmed by session 3 (ISC 14066): the home searched with a provider (the only
 * one with a meaning arm; other homes stay keyword-only) uses the 8B when its sessions consumer is active in it and the
 * 8B query vector arrives; otherwise nomic, read from the active or retained legacy family; a home keeping no nomic
 * family is read by words with space_not_kept. Ranking is unchanged. Fake providers throughout (no GPU). */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { sessionSearchDetailed } from '../../src/session/session-access.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import type { ReaderSpaceResolver } from '../../src/embedding/space-readers.js';
import type { EmbeddingProvider, ReportedEmbeddings } from '../../src/types.js';
import { seedSession } from '../fixtures/cp106-writer-fixture.js';
import { attestTestVectors, attributeTestProvider } from '../fixtures/cp106-vectors.js';
import { arrange, fake8b, fakeVector, migratedDb, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

const TEXTS = ['alpha quasar remark', 'beta nebula remark', 'gamma comet remark'];
const QUERY = { query: 'orchard', limit: 5 }; // no keyword hit: the page is the meaning arm's order
const unit = (dims: number, axis: number) => { const v = new Float32Array(dims); v[axis] = 1; return v; };

/** Three sessions, one message each, with nomic vectors (message i on axis i). */
function project() {
  const db = migratedDb(); opened.push(db);
  const ids = TEXTS.map((text, i) => seedSession(db, text, 0, `ses_${i}`));
  ids.forEach((id, axis) => db.query('INSERT INTO vec_session_messages(rowid,content_embedding) VALUES (?,?)').run(id, unit(768, axis)));
  attestTestVectors(db, 'vec_session_messages', ids);
  return { db, ids };
}
/** Sessions consumer switched to the 8B (nomic retained), its family filled by the drain: message i on axis 10 + i. */
async function switched() {
  const p = project();
  arrange(p.db, 'sessions', 'active');
  const vectors = new Map(TEXTS.map((t, i) => [t, unit(1024, 10 + i)] as const));
  const producer = Object.assign(fake8b(), { async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    return { vectors: texts.map(t => vectors.get(t) ?? fakeVector(prepareDocumentForSpace(t, 'tq1'))),
      bindings: texts.map(() => QWEN3_8B_ATTRIBUTION.binding), attributions: texts.map(() => QWEN3_8B_ATTRIBUTION) };
  } });
  await drainSpaceFamilies(p.db, producer, { owner: 't', resolver: resolverFor(producer) });
  expect(p.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(set8b('sessions').lead)!.n).toBe(3);
  return p;
}
/** Nomic query provider at message `axis`; counts calls; `during` runs while the query is in flight. */
function nomic(axis: number, during?: () => void) {
  const provider = attributeTestProvider({ dimensions: 768, modelId: 'fixture', calls: 0,
    embedQuery: async () => { provider.calls++; during?.(); return unit(768, axis); }, embedDocument: async () => unit(768, axis) }) as EmbeddingProvider & { calls: number };
  return provider;
}
/** 8B query provider at message `axis` (on 10 + axis), or a classified miss. */
function q8(axis: number | null) {
  const p = Object.assign(fake8b(), { queries: 0, async embedQueryAttributed() {
    p.queries++;
    return axis === null ? { vector: null, binding: null, attribution: null, miss: 'timeout' as const }
      : { vector: unit(1024, 10 + axis), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION };
  } });
  return p;
}
const counting = (inner: ReaderSpaceResolver) => { const r = Object.assign((space: string) => { r.calls++; return inner(space); }, { calls: 0 }); return r; };
const search = (db: Database, provider: EmbeddingProvider, spaceResolver?: ReaderSpaceResolver) =>
  sessionSearchDetailed(db, db, provider, QUERY, undefined, spaceResolver ? { spaceResolver } : undefined);
const first = (out: Awaited<ReturnType<typeof search>>) => out.results[0]?.session_id ?? null;
const purgeNomic = (db: Database) =>
  db.query("UPDATE vector_consumers SET retained_table=NULL, retained_space=NULL, retained_at=NULL WHERE consumer='sessions'").run();

test('unswitched: the resolver is never consulted; one nomic call on vec_session_messages, output as today', async () => {
  const { db } = project();
  const p = nomic(2), resolver = counting(() => { throw new Error('must not be called'); });
  const out = await search(db, p, resolver), plain = await search(db, nomic(2));
  expect(resolver.calls).toBe(0);
  expect(p.calls).toBe(1);
  expect(JSON.stringify(out)).toBe(JSON.stringify(plain));
  expect(first(out)).toBe('ses_2');
  expect(out.results.map(r => r.match_type)).toEqual(['semantic', 'semantic', 'semantic']);
  expect(out.meaning_skipped).toBeUndefined();
  console.log(`CP108-SESSION-DIGEST unswitched ${createHash('sha256').update(JSON.stringify(out)).digest('hex')}`);
});

test('switched, 8B serving: the 8B family is searched with the 8B query (names ses_1); nomic is not queried', async () => {
  const { db } = await switched();
  const base = nomic(2), p = q8(1);
  const out = await search(db, base, resolverFor(p));
  expect([base.calls, p.queries]).toEqual([0, 1]);
  expect(out.meaning_skipped).toBeUndefined();
  expect(first(out)).toBe('ses_1'); // retained nomic would name ses_2
});

test('switched, 8B not served or its query missing: the call reads nomic from the retained family (ses_2)', async () => {
  for (const kind of ['outage', 'miss'] as const) {
    const { db } = await switched();
    const base = nomic(2), p = q8(null);
    const out = await search(db, base, kind === 'outage' ? () => ({ provider: null, reason: 'gpu_recovering' }) : resolverFor(p));
    expect(base.calls).toBe(1);
    expect(p.queries).toBe(kind === 'miss' ? 1 : 0);
    expect(out.meaning_skipped).toBeUndefined();
    expect(first(out)).toBe('ses_2');
  }
});

test('nomic purged after finalisation and the 8B unavailable: no nomic call, words only with the 8B reason', async () => {
  const { db } = await switched();
  purgeNomic(db);
  const base = nomic(2);
  const out = await search(db, base, () => ({ provider: null, reason: 'gpu_recovering' }));
  expect(base.calls).toBe(0);
  expect(out.meaning_skipped).toEqual({ reason: 'gpu_recovering' });
  expect(out.results).toEqual([]);
  // Control: the same home with the 8B serving still searches meaning.
  expect(first(await search(db, base, resolverFor(q8(0))))).toBe('ses_0');
});

test('a nomic request whose home stops keeping nomic before the read: words only, reason space_not_kept', async () => {
  const { db } = await switched();
  // The 8B is down, so the call goes to nomic; the retained nomic family is purged while that query is in flight.
  const out = await search(db, nomic(2, () => purgeNomic(db)), () => ({ provider: null, reason: 'gpu_recovering' }));
  expect(out.meaning_skipped).toEqual({ reason: 'space_not_kept', scope: 'sessions' });
  expect(out.results).toEqual([]);
});
