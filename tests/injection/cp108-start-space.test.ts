/** CP-stm-108 B2, session 4's surface (ACK ISC 13757): the start index's match head reads the state consumer's active
 * family (own project only), embeds the opening in that space through its own provider, and gates at the space's
 * record (8B 0.503; nomic today's 0.65 and today's table). An 8B miss or outage leaves no match lane (CP 2.7); there is
 * no nomic retry at start. Fake providers throughout (no GPU). */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { composeSessionStart } from '../../src/injection/snapshot.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { runMigrations } from '../../src/core/migrations.js';
import { storeVector, QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { prepareDocumentForSpace } from '../../src/embedding/text-preparation.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import type { ReaderSpaceResolver } from '../../src/embedding/space-readers.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import type { EmbeddingProvider, QueryEmbeddingMiss, ReportedEmbeddings } from '../../src/types.js';
import { fixture, seed, body } from '../fixtures/cp084.js';
import { TEST_VECTOR_ATTRIBUTION } from '../fixtures/cp106-vectors.js';
import { arrange, fake8b, fakeVector, Q, resolverFor, set8b } from '../fixtures/cp108-families.js';

const T = '2026-10-25T09:00:00.000Z';
const N = 35, X = 4, Y = 7; // nomic's nearest entry X, the 8B's nearest entry Y; both in the index pool (1-31 show as recent changes; 32-35 and 4-9 are pooled)
const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } } });

/** Unit vector at cosine `c` with axis `i` (rest on the last axis, shared by nothing). */
function at(dims: number, i: number, c = 1): Float32Array {
  const v = new Float32Array(dims); v[i] = c; if (c < 1) v[dims - 1] = Math.sqrt(1 - c * c); return v;
}
const text = (n: number) => `start seed ${n} distinct words`;

/** N index entries, each with a nomic vector on its own axis (n). */
function project() {
  const { db } = fixture(); opened.push(db); expect(runMigrations(db).success).toBe(true);
  for (let n = 1; n <= N; n++) seed(db, n, { content: text(n), estimated_tokens: 4, created_at: '2026-10-01 00:00:00', modified_at: '2026-10-01 00:00:00' });
  for (let n = 1; n <= N; n++) {
    const row = body(db, `11111111-1111-4111-8111-111111111111:${n}`);
    expect(storeVector(db, { table: 'vec_state_entries', rowid: row.id, sourceText: row.content, vector: at(768, n),
      attribution: TEST_VECTOR_ATTRIBUTION, path: 'scalar' })).toEqual({ stored: true });
  }
  return db;
}
/** The state consumer switched to the 8B (nomic retained, still current) with each entry's 8B lead on its own axis (n). */
async function switched() {
  const db = project();
  arrange(db, 'state', 'active');
  const vectors = new Map(Array.from({ length: N }, (_, k) => [text(k + 1), at(1024, k + 1)] as const));
  const producer = Object.assign(fake8b(), { async embedDocumentBatchAttributed(texts: string[]): Promise<ReportedEmbeddings> {
    return { vectors: texts.map(t => vectors.get(t) ?? fakeVector(prepareDocumentForSpace(t, 'tq1'))),
      bindings: texts.map(() => QWEN3_8B_ATTRIBUTION.binding), attributions: texts.map(() => QWEN3_8B_ATTRIBUTION) };
  } });
  await drainSpaceFamilies(db, producer, { owner: 't', resolver: resolverFor(producer) });
  expect(db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM vector_provenance WHERE vec_table=?').get(set8b('state').lead)!.n).toBe(N);
  return db;
}
/** The tool-layer nomic provider: the opening sits at cosine `c` from entry X. Counts query calls. */
function nomic(c: number) {
  const p = { dimensions: 768, modelId: EMBEDDING_MODEL_ID, embeddingMode: 'gpu' as const, queries: 0,
    async embedQuery() { return at(768, X, c); }, async embedDocument() { return at(768, X, c); },
    async embedQueryAttributed() { p.queries++; return { vector: at(768, X, c), binding: TEST_VECTOR_ATTRIBUTION.binding, attribution: TEST_VECTOR_ATTRIBUTION }; } };
  return p as typeof p & EmbeddingProvider;
}
/** The 8B query provider: the opening at cosine `c` from entry Y, after `delayMs`; or a classified miss. */
function q8(c: number, options: { delayMs?: number; miss?: QueryEmbeddingMiss } = {}) {
  const p = Object.assign(fake8b(), { queries: 0, async embedQueryAttributed() {
    p.queries++;
    if (options.delayMs) await Bun.sleep(options.delayMs);
    return options.miss ? { vector: null, binding: null, attribution: null, miss: options.miss }
      : { vector: at(1024, Y, c), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION };
  } });
  return p;
}
const counting = (inner: ReaderSpaceResolver) => { const r = Object.assign((space: string) => { r.calls++; return inner(space); }, { calls: 0 }); return r; };
const compose = (db: Database, provider: EmbeddingProvider, spaceResolver?: ReaderSpaceResolver) => composeSessionStart(db, {
  projectId: 'p', projectName: 'p', selectedAt: T, sessionBoundary: null, modelBudget: 100_000, indexBudget: 8000,
  notifications: [], roster: { status: 'known', agents: [] }, prompt: 'an opening that shares no seeded words', provider,
  ...(spaceResolver ? { spaceResolver } : {}) });
type Start = Awaited<ReturnType<typeof composeSessionStart>>;
const matchFirst = (s: Start) => s.snapshot!.index.find(entry => entry.heads.match === 1)?.entry_id ?? null;
const id = (n: number) => `11111111-1111-4111-8111-111111111111:${n}`;
const sha = (s: Start) => createHash('sha256').update(formatStateBlock(s)).digest('hex');

test('unswitched: the resolver is never consulted; nomic at 0.65 on vec_state_entries exactly as today', async () => {
  for (const [c, enabled] of [[0.70, true], [0.60, false]] as const) {
    const db = project();
    const p = nomic(c), resolver = counting(() => { throw new Error('must not be called'); });
    const withSeam = await compose(db, p, resolver), without = await compose(db, nomic(c));
    expect(resolver.calls).toBe(0);
    expect(p.queries).toBe(1);
    expect(withSeam.metadata.match_list_enabled).toBe(enabled);
    expect(withSeam.metadata.scoring_mode).toBe('query_aware');
    expect(matchFirst(withSeam)).toBe(enabled ? id(X) : null);
    expect(formatStateBlock(withSeam)).toBe(formatStateBlock(without));
    // Printed for the base-vs-tip comparison (the same file run at 85de4751 must print the same digests).
    console.log(`CP108-START-DIGEST unswitched c=${c} ${sha(withSeam)}`);
  }
});

test('switched: the 8B family and the 8B opening, gate 0.503 (0.55 enables and names Y, not nomic\'s X)', async () => {
  const db = await switched();
  const base = nomic(0.70), p = q8(0.55), resolver = counting(resolverFor(p));
  const s = await compose(db, base, resolver);
  expect(resolver.calls).toBe(1);
  expect([base.queries, p.queries]).toEqual([0, 1]); // nomic is not queried at start
  expect(s.metadata.scoring_mode).toBe('query_aware');
  expect(s.metadata.embedding_notice).toBeUndefined();
  expect(s.metadata.match_list_enabled).toBe(true); // 0.55 < nomic's 0.65: only the 8B gate enables it
  expect(matchFirst(s)).toBe(id(Y)); // retained nomic would name X at 0.70
});

test('switched, confusable negative: 0.49 is below 0.503, so no match lane, although retained nomic would enable one', async () => {
  const db = await switched();
  const s = await compose(db, nomic(0.70), resolverFor(q8(0.49)));
  expect(s.metadata.scoring_mode).toBe('query_aware');
  expect(s.metadata.match_list_enabled).toBe(false);
  expect(matchFirst(s)).toBeNull();
});

test('switched, the 8B not served here: no match lane, the reason disclosed; no nomic retry', async () => {
  const db = await switched();
  const base = nomic(0.70);
  const s = await compose(db, base, () => ({ provider: null, reason: 'gpu_recovering' }));
  expect(base.queries).toBe(0);
  expect(s.metadata.scoring_mode).toBe('base');
  expect(s.metadata.match_list_enabled).toBe(false);
  expect(s.metadata.embedding_notice).toContain('was skipped (gpu_recovering:');
});

test('switched, the 8B query missed within its patience: today\'s opening-only notice, no match lane', async () => {
  const db = await switched();
  const base = nomic(0.70);
  const s = await compose(db, base, resolverFor(q8(0.9, { miss: 'service_starting' })));
  expect(base.queries).toBe(0);
  expect(s.metadata.match_list_enabled).toBe(false);
  expect(s.metadata.embedding_notice).toContain('opening message only (service_starting)');
});

test('switched, the active 8B family missing here: words only with space_not_kept', async () => {
  const db = await switched();
  db.exec(`DROP TABLE ${set8b('state').lead}`);
  const s = await compose(db, nomic(0.70), resolverFor(q8(0.9)));
  expect(s.metadata.match_list_enabled).toBe(false);
  expect(s.metadata.scoring_mode).toBe('base');
  expect(s.metadata.embedding_notice).toContain('was skipped (space_not_kept:');
});

test('cold start: the start waits exactly as long as the 8B query takes (injected 1,500 ms); measured and reported', async () => {
  const db = await switched();
  const time = async (provider: ReturnType<typeof q8>) => {
    const t0 = performance.now(); const s = await compose(db, nomic(0.70), resolverFor(provider)); return { ms: performance.now() - t0, s };
  };
  await time(q8(0.55)); // warm the code path
  const fast = await time(q8(0.55)), slow = await time(q8(0.55, { delayMs: 1500 }));
  const added = slow.ms - fast.ms;
  console.log(`CP108-START-COLD fast=${fast.ms.toFixed(1)}ms slow(1500ms injected)=${slow.ms.toFixed(1)}ms added=${added.toFixed(1)}ms`);
  expect(slow.s.metadata.match_list_enabled).toBe(true);
  expect(added).toBeGreaterThanOrEqual(1450);
  expect(added).toBeLessThan(1500 + 500); // no wait of the wiring's own beyond the provider's
});
