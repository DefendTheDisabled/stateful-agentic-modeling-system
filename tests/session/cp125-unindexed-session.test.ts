/** CP-stm-125 E: session_search on a named session of which this index holds no chunk (another project's session, or an
 * ID no index holds) is answered before the query embedding and both arms, with the empty answer the search returns; a
 * session this index does hold is searched exactly as before, including one whose chunks match nothing. */
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { sessionSearchDetailed } from '../../src/session/session-access.js';
import * as scope from '../../src/core/search-scope.js';
import * as vec0Nearest from '../../src/embedding/vec0-nearest.js';
import { SESSION_SCOPE_PROGRESS_KEY } from '../../src/session/session-classification.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { seedSession } from '../fixtures/cp106-writer-fixture.js';
import { arrange, fake8b, fakeVector, migratedDb, resolverFor } from '../fixtures/cp108-families.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

/** A home whose sessions consumer is the 8B family: 30 indexed sessions, two of them sharing the word "gantry". */
async function home() {
  const db = migratedDb(); opened.push(db);
  for (let s = 0; s < 30; s++) for (let m = 0; m < 2; m++) seedSession(db, `session ${s} message ${m} about ${s < 2 ? 'harbour gantry' : 'ledgers'}`, m, `ses_${s}`);
  arrange(db, 'sessions', 'active');
  const producer = fake8b();
  await drainSpaceFamilies(db, producer, { owner: 'cp125e', resolver: resolverFor(producer) });
  return db;
}
/** A query provider that counts its embeddings. */
function counted(text: string) {
  let calls = 0;
  const provider = Object.assign(fake8b(), { async embedQueryAttributed() { calls++;
    return { vector: fakeVector(prepareDocumentForSpace(text, 'tq1')), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION }; } });
  return { provider, calls: () => calls };
}
async function run(db: Database, text: string, session_id: string | undefined) {
  const q = counted(text);
  const verdict = spyOn(scope, 'searchMeaningVerdict'), read = spyOn(vec0Nearest, 'scopedNearest');
  try {
    const out = await sessionSearchDetailed(db, db, q.provider, { query: text, limit: 5, ...(session_id ? { session_id } : {}) },
      undefined, { spaceResolver: resolverFor(q.provider) });
    return { out, embeds: q.calls(), verdicts: verdict.mock.calls.length, reads: read.mock.calls.length };
  } finally { verdict.mockRestore(); read.mockRestore(); }
}

test('a session this index holds no chunk of is answered empty before the embedding, the verdict and both arms', async () => {
  const db = await home();
  for (const id of ['ses_of_another_project', 'ses_00000000000000000000000000']) for (const text of ['harbour gantry', 'session 3 message 1']) {
    const r = await run(db, text, id);
    expect(r.out).toEqual({ results: [], indexScope: null });
    expect([r.embeds, r.verdicts, r.reads]).toEqual([0, 0, 0]);
  }
});

test('confusables: a held session is searched as before, also when nothing in it matches, and so is an unscoped call', async () => {
  const db = await home();
  const hit = await run(db, 'harbour gantry', 'ses_1');
  expect([hit.embeds, hit.verdicts, hit.reads]).toEqual([1, 1, 1]);
  expect(hit.out.results.length).toBeGreaterThan(0);
  expect(hit.out.results.every(row => row.session_id === 'ses_1')).toBe(true);
  // A held session whose words do not match still runs both arms (the meaning arm answers with its nearest chunks).
  const miss = await run(db, 'zebra quartz', 'ses_5');
  expect([miss.embeds, miss.verdicts, miss.reads]).toEqual([1, 1, 1]);
  expect(miss.out.results.every(row => row.session_id === 'ses_5' && row.match_type === 'semantic')).toBe(true);
  const all = await run(db, 'harbour gantry', undefined);
  expect([all.embeds, all.verdicts]).toEqual([1, 1]);
  expect(all.out.results.length).toBeGreaterThan(0);
});

test('the early answer carries the same index scope as the full search while classification is pending', async () => {
  const db = await home();
  db.query("INSERT INTO project_meta(key,value,modified_at) VALUES(?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(SESSION_SCOPE_PROGRESS_KEY, JSON.stringify({ as_of: '2026-11-11T00:00:00Z', state: 'pending', pending_sessions: 3, admitted: 0, withheld: 0,
      source_absent: 0, reexamined: 0, evidence_digest: null, federation: 'test' }));
  const early = await run(db, 'harbour gantry', 'ses_of_another_project');
  expect(early.out).toEqual({ results: [], indexScope: { state: 'partial', pending_sessions: 3 } });
  const full = await run(db, 'zebra quartz', 'ses_5');
  expect(full.out.indexScope).toEqual(early.out.indexScope);
});
