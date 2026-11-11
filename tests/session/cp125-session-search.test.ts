/** CP-stm-125 S1/S2 through session_search on a home whose sessions consumer is the 8B family (fake providers, no GPU):
 * a one-session search reads that session's vectors by point lookups (S2) and returns exactly what the KNN path returns,
 * ties included (repeated messages share a vector; the query is that vector, so they tie at distance 0); the KNN cut no
 * longer spends a reference count it cannot use (S1), leaving the meaning verdict's one. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { sessionSearchDetailed } from '../../src/session/session-access.js';
import * as vec0Nearest from '../../src/embedding/vec0-nearest.js';
import { observeCoverage } from '../../src/embedding/vector-coverage.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { seedSession } from '../fixtures/cp106-writer-fixture.js';
import { arrange, fake8b, fakeVector, migratedDb, resolverFor, set8b } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } observeCoverage(null); });

const REPEATED = 'repeated harbour gantry status line';
/** 240 sessions of one to three messages, and a target session whose messages repeat one text five times among others. */
async function home() {
  const db = migratedDb(); opened.push(db);
  let n = 12;
  for (let s = 0; s < 240; s++) for (let m = 0; m <= s % 3; m++, n++) seedSession(db, `session ${s} message ${m} about ${s % 7 ? 'ledgers' : 'harbour gantry'}`, m, `ses_${s}`);
  for (let m = 0; m < 12; m++) seedSession(db, m % 2 ? REPEATED : `target message ${m} harbour gantry ${m}`, m, 'ses_target');
  arrange(db, 'sessions', 'active');
  const producer = fake8b();
  await drainSpaceFamilies(db, producer, { owner: 'cp125', resolver: resolverFor(producer) });
  expect(db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(set8b('sessions').lead)!.n).toBe(n);
  expect(12 * vec0Nearest.SCOPED_NEAREST_MIN_RATIO).toBeLessThanOrEqual(n); // the target session is small against the index
  return db;
}
const query = (text: string) => Object.assign(fake8b(), { async embedQueryAttributed() {
  return { vector: fakeVector(prepareDocumentForSpace(text, 'tq1')), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION };
} });

test('a one-session search equals the KNN path, ties at distance 0 included, for every limit and offset', async () => {
  const db = await home();
  const read = spyOn(vec0Nearest, 'scopedNearest');
  try {
    for (const text of [REPEATED, 'harbour gantry', 'unrelated words entirely']) for (const [limit, offset] of [[2, 0], [3, 2], [6, 0], [20, 0]] as const) {
      const params = { query: text, session_id: 'ses_target', limit, offset };
      read.mockClear();
      const scoped = await sessionSearchDetailed(db, db, query(text), params, undefined, { spaceResolver: resolverFor(query(text)) });
      expect(read.mock.results.some(r => Array.isArray(r.value))).toBe(true); // the scoped read answered
      read.mockImplementationOnce(() => null);                                  // force the KNN for the next call only
      const knn = await sessionSearchDetailed(db, db, query(text), params, undefined, { spaceResolver: resolverFor(query(text)) });
      expect(JSON.stringify(scoped)).toBe(JSON.stringify(knn));
      if (text === REPEATED && limit === 6) expect(scoped.results.filter(r => r.match_type !== 'keyword').length).toBeGreaterThan(3);
    }
  } finally { read.mockRestore(); }
});

test('a search over every session keeps the KNN without trying the scoped read (the admitted set is the whole index)', async () => {
  const db = await home();
  const read = spyOn(vec0Nearest, 'scopedNearest');
  try {
    const out = await sessionSearchDetailed(db, db, query('harbour gantry'), { query: 'harbour gantry', limit: 6 }, undefined, { spaceResolver: resolverFor(query('harbour gantry')) });
    expect(read).not.toHaveBeenCalled();
    expect(out.results.some(r => r.match_type !== 'keyword')).toBe(true); // the meaning arm ran, by the KNN
  } finally { read.mockRestore(); }
});

test('S1: the 8B family call spends one reference count (the verdict), not two', async () => {
  const db = await home();
  const events: string[] = []; observeCoverage(event => { events.push(event); });
  await sessionSearchDetailed(db, db, query('harbour gantry'), { query: 'harbour gantry', session_id: 'ses_target', limit: 6 }, undefined, { spaceResolver: resolverFor(query('harbour gantry')) });
  expect(events).toEqual(['reference']);
});

test('P7 exclusions narrow both the CP-125 one-session point lookup and its KNN fallback', async () => {
  const db = await home(), provider = query(REPEATED);
  const params = { query: REPEATED, session_id: 'ses_target', limit: 6 };
  const run = (excludedSessionIds?: string[]) => sessionSearchDetailed(db, db, provider, params, undefined,
    { spaceResolver: resolverFor(provider), ...(excludedSessionIds ? { excludedSessionIds } : {}) });
  const read = spyOn(vec0Nearest, 'scopedNearest');
  try {
    const baseline = await run();
    expect(baseline.results.some(r => r.match_type !== 'keyword')).toBe(true);
    expect(JSON.stringify(await run(['ses_1']))).toBe(JSON.stringify(baseline));
    read.mockClear();
    const excluded = await run(['ses_target']);
    expect(read.mock.results.some(r => Array.isArray(r.value))).toBe(true);
    expect(excluded.results).toEqual([]);
    read.mockImplementationOnce(() => null);
    expect(JSON.stringify(await run(['ses_target']))).toBe(JSON.stringify(excluded));
  } finally { read.mockRestore(); }
});

test('P7 global KNN excludes the nearest session before LIMIT and returns an admitted next result', async () => {
  const db = await home(), provider = query(REPEATED), params = { query: REPEATED, limit: 1 };
  const run = (excludedSessionIds?: string[]) => sessionSearchDetailed(db, db, provider, params, undefined,
    { spaceResolver: resolverFor(provider), ...(excludedSessionIds ? { excludedSessionIds } : {}) });
  const before = await run();
  expect(before.results[0]?.session_id).toBe('ses_target');
  const after = await run(['ses_target']);
  expect(after.results).toHaveLength(1);
  expect(after.results[0]?.session_id).not.toBe('ses_target');
  expect(after.results[0]?.match_type).not.toBe('keyword');
});
