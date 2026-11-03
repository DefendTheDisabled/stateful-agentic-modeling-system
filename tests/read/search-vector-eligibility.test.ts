// CP-stm-082 T8 native mechanism controls. Frozen-corpus fidelity and latency are separate gates.
import { describe, test, expect, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTrace } from '../../src/read/search.js';
import type { SearchInput } from '../../src/types.js';
import { samsDebug } from '../../src/core/debug.js';
import { pinR0FamilyForThisFile } from '../fixtures/cp087-family.js';
import { attributeTestProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
// CP-stm-087: R0-pipeline contract suite; B2c is covered by the cp087-* suites and gate (a).
pinR0FamilyForThisFile();

const QUERY = 'unshared vocabulary';
const context = { session_index: 25, current_phase: null, project_id: 'cp082-vector' };
function unit(cosine: number): Float32Array {
  const v = new Float32Array(768);
  v[0] = cosine; v[1] = Math.sqrt(1 - cosine * cosine);
  return v;
}

function seed(db: Database, id: string, cosine: number, invalid = false, type = 'observation'): number {
  const row = db.query<{ id: number }, [string, string, string | null]>(`INSERT INTO state_entries
    (entry_id,type,title,content,actor_type,confidence,epistemic_status,invalid_at,
     storage_strength,retrieval_strength,foundational,tags,created_at,modified_at)
    VALUES (?,?,'specimen','aubergine specimen','agent',0.9,'verified',?,1,1,0,'[]',
      '2026-09-01 00:00:00','2026-09-01 00:00:00') RETURNING id`)
    .get(id, type, invalid ? '2026-09-02 00:00:00' : null)!;
  db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(row.id, unit(cosine));
  attestTestVectors(db, 'vec_state_entries', [row.id]);
  return row.id;
}

function fixture() {
  const created = createTestDb();
  expect(created.vecAvailable).toBe(true); // Required, no skip if the native extension is absent.
  expect(created.db.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
  seedProjectMeta(created.db);
  const provider = attributeTestProvider(new MockEmbeddingProvider());
  provider.registerQueryEmbedding(QUERY, unit(1));
  return { db: created.db, provider };
}

function observe(db: Database, failCount = false) {
  const query = db.query.bind(db);
  let counts = 0;
  const countSql: string[] = [];
  const nearest: { sql: string; args: unknown[]; rows: { rowid: number; distance: number }[] }[] = [];
  const spy = spyOn(db, 'query').mockImplementation((sql: string) => {
    if (sql.includes('FROM vec_state_entries vse')) {
      counts++;
      countSql.push(sql);
      if (failCount) throw new Error('forced diagnostic count failure');
    }
    const statement = query(sql);
    if (!sql.includes('SELECT nearest.rowid')) return statement;
    return { all: (...args: any[]) => {
      const rows = statement.all(...args) as { rowid: number; distance: number }[];
      nearest.push({ sql, args: args.slice(1), rows });
      return rows;
    } } as any;
  });
  return { nearest, countSql, counts: () => counts, restore: () => spy.mockRestore() };
}

describe('CP-stm-082 one pre-cut state-vector eligibility path', () => {
  test('more than 4096 nearer excluded vectors cannot hide the sole eligible vector', async () => {
    const { db, provider } = fixture();
    try {
      const target = seed(db, 'eligible-after-old-cap', 0.7);
      db.transaction(() => {
        for (let i = 0; i < 4100; i++) seed(db, `invalid-${i}`, 0.99, true);
        seed(db, 'retired-nearer', 0.995, false, 'context_consolidated');
        db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(999999, unit(0.999));
      })();
      const observed = observe(db);
      try {
        let trace!: SearchTrace;
        const out = await hybridSearch(db, { query: QUERY, max_results: 1 }, provider, context, true, null,
          undefined, undefined, { trace: value => { trace = value; } });
        expect(out.results.map(row => row.entry_id)).toEqual(['eligible-after-old-cap']);
        expect(trace.excluded_invalid_vector_count).toBe(4100);
        expect(trace.candidates.find(row => row.entry_id === 'eligible-after-old-cap')?.vec_rank).toBe(1);
        expect(observed.nearest).toHaveLength(1);
        expect(observed.nearest[0].args.slice(-2)).toEqual([3, 3]);
        expect(observed.nearest[0].rows.map(row => row.rowid)).toEqual([target]);
        expect(observed.nearest[0].sql).toContain('WITH nearest AS MATERIALIZED (');
        expect(observed.nearest[0].sql).toContain('vector_provenance');
        expect(observed.nearest[0].sql).toContain('SELECT se.id FROM state_entries se WHERE');
      } finally { observed.restore(); }
    } finally { cleanupDb(db); }
  });

  test('current/archive eligibility excludes retired and orphan vectors, including zero/one/many native sets', async () => {
    const { db, provider } = fixture();
    try {
      const first = seed(db, 'eligible-first', 0.8);
      const second = seed(db, 'eligible-second', 0.7);
      const archived = seed(db, 'archived-nearer', 0.99, true);
      seed(db, 'retired-nearer', 0.995, false, 'context_consolidated');
      db.query('INSERT INTO vec_state_entries(rowid,content_embedding) VALUES (?,?)').run(999999, unit(0.999));
      const observed = observe(db);
      try {
        for (const include_archived of [false, true]) {
          await hybridSearch(db, { query: QUERY, max_results: 3, include_archived }, provider, context, true);
          const call = observed.nearest.at(-1)!;
          expect(call.args.slice(-2)).toEqual([9, 9]);
          expect(call.rows.map(row => row.rowid)).toEqual(include_archived ? [archived, first, second] : [first, second]);
          expect(Math.abs(call.rows.at(-1)!.distance - Math.sqrt(2 * (1 - 0.7)))).toBeLessThan(1e-6);
        }
        db.query('UPDATE state_entries SET invalid_at = ? WHERE id IN (?,?)').run('2026-09-03 00:00:00', first, second);
        const none = await hybridSearch(db, { query: QUERY, max_results: 3 }, provider, context, true);
        expect(none.results).toEqual([]);
        expect(observed.nearest.at(-1)!.rows).toEqual([]);
        db.query('UPDATE state_entries SET invalid_at = NULL WHERE id = ?').run(first);
        const one = await hybridSearch(db, { query: QUERY, max_results: 3 }, provider, context, true);
        expect(one.results.map(row => row.entry_id)).toEqual(['eligible-first']);
        expect(observed.nearest.at(-1)!.rows.map(row => row.rowid)).toEqual([first]);
      } finally { observed.restore(); }
    } finally { cleanupDb(db); }
  });

  test('an unavailable diagnostic count is null, not a reason to disable a working semantic arm', async () => {
    const { db, provider } = fixture();
    try {
      seed(db, 'diagnostic-independent', 0.8);
      const observed = observe(db, true);
      try {
        let trace!: SearchTrace;
        const out = await hybridSearch(db, { query: QUERY, max_results: 1 }, provider, context, true, null,
          undefined, undefined, { trace: value => { trace = value; } });
        expect(observed.counts()).toBe(1);
        expect(out.results.map(row => row.entry_id)).toEqual(['diagnostic-independent']);
        expect(trace.excluded_invalid_vector_count).toBeNull();
        expect(trace.semantic_arm_operational).toBe(true);
        expect(observed.nearest).toHaveLength(1);
      } finally { observed.restore(); }
    } finally { cleanupDb(db); }
  });

  test('diagnostic population is traced independently of geometry, but filtered/archive requests perform no scan', async () => {
    const { db, provider } = fixture();
    try {
      seed(db, 'eligible', 0.8);
      seed(db, 'invalid-far', -0.9, true);
      const cases: { input: Partial<SearchInput>; scans: number; count: number | null }[] = [
        { input: {}, scans: 1, count: 1 },
        { input: { tags: [], epistemic_status: [] }, scans: 1, count: 1 },
        { input: { confidence_min: 0 }, scans: 0, count: null },
        { input: { include_archived: true }, scans: 0, count: 0 },
        { input: { include_archived: true, tags: [], epistemic_status: [] }, scans: 0, count: 0 },
      ];
      for (const item of cases) {
        for (const tracing of [false, true]) {
          const observed = observe(db);
          try {
            let trace: SearchTrace | undefined;
            await hybridSearch(db, { query: QUERY, max_results: 1, ...item.input }, provider, context, true, null,
              undefined, undefined, tracing ? { trace: value => { trace = value; } } : undefined);
            expect(observed.counts()).toBe(item.scans);
            expect(observed.nearest).toHaveLength(1);
            if (tracing) expect(trace!.excluded_invalid_vector_count).toBe(item.count);
          } finally { observed.restore(); }
        }
      }
    } finally { cleanupDb(db); }
  });

  test('diagnostic count pins vec0-first CROSS JOIN independently of tracing', async () => {
    const { db, provider } = fixture();
    try {
      seed(db, 'count-plan-eligible', 0.8);
      seed(db, 'count-plan-invalid', 0.9, true);
      for (const tracing of [false, true]) {
        const observed = observe(db);
        try {
          let trace: SearchTrace | undefined;
          await hybridSearch(db, { query: QUERY, max_results: 1 }, provider, context, true, null,
            undefined, undefined, tracing ? { trace: value => { trace = value; } } : undefined);
          expect(observed.countSql).toHaveLength(1);
          // Pin the actual executed SQL, not the source comment or a fragile timing threshold.
          expect(observed.countSql[0].trim()).toMatch(
            /^SELECT COUNT\(\*\) AS count FROM vec_state_entries vse\s+CROSS JOIN state_entries se ON se\.id = vse\.rowid\s+WHERE /u);
          if (tracing) expect(trace!.excluded_invalid_vector_count).toBe(1);
        } finally { observed.restore(); }
      }
    } finally { cleanupDb(db); }
  });

  test('only M itself binds the 4096 cap, using the same warning schema for unfiltered requests', async () => {
    const { db, provider } = fixture();
    try {
      seed(db, 'budget-target', 0.8);
      seed(db, 'budget-invalid', 0.99, true);
      const observed = observe(db);
      const warn = spyOn(samsDebug, 'warn');
      try {
        await hybridSearch(db, { query: QUERY, max_results: 1365 }, provider, context, true);
        expect(observed.nearest.at(-1)!.args.slice(-2)).toEqual([4095, 4095]);
        expect(warn.mock.calls.filter(([scope]) => scope === 'search')).toEqual([]);
        await hybridSearch(db, { query: QUERY, max_results: 1366 }, provider, context, true);
        expect(observed.nearest.at(-1)!.args.slice(-2)).toEqual([4096, 4098]);
        expect(warn.mock.calls.filter(([scope]) => scope === 'search')).toEqual([
          ['search', 'vec0 KNN budget clamped to sqlite-vec limit', { M: 4098, k: 4096, filtered: false }],
        ]);
      } finally { observed.restore(); warn.mockRestore(); }
    } finally { cleanupDb(db); }
  });
});
