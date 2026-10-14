// CP-stm-082 T7: exercise native SQL and the independent in-memory guard through public
// search ingress. Expected IDs are specified by each fixture, not derived from SQL text.
import { describe, test, expect, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch } from '../../src/read/search.js';
import type { SearchTrace } from '../../src/read/search.js';
import type { SearchInput, SearchOutput } from '../../src/types.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const context = { session_index: 25, current_phase: null, project_id: 'cp082-filters' };
const ids = (out: SearchOutput) => out.results.map(row => row.entry_id).sort();

function unit(cosine: number): Float32Array {
  const vector = new Float32Array(768);
  vector[0] = cosine;
  vector[1] = Math.sqrt(1 - cosine * cosine);
  return vector;
}

function add(db: Database, entryId: string, patch: Record<string, string | number | null> = {}, cosine?: number): number {
  const columns = {
    entry_id: entryId, type: 'decision', title: 'specimen', content: 'quasar specimen',
    section: 'Target_%', tags: '["alpha","beta"]', actor_type: 'user', actor_id: 'author-A',
    subject_type: 'concept', subject_id: 'subject-A', confidence: 0.9, epistemic_status: 'verified',
    invalid_at: null, storage_strength: 1, retrieval_strength: 1, foundational: 0,
    injection_priority: 'SEARCH_AVAILABLE', created_at: '2026-09-01 00:00:00',
    modified_at: '2026-09-01 00:00:00', ...patch,
  };
  const names = Object.keys(columns);
  const row = db.query<{ id: number }, (string | number | null)[]>(
    `INSERT INTO state_entries (${names.join(',')}) VALUES (${names.map(() => '?').join(',')}) RETURNING id`,
  ).get(...Object.values(columns));
  expect(row).not.toBeNull();
  if (cosine !== undefined) {
    db.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(row!.id, unit(cosine));
    expect(db.query('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(row!.id)).toEqual({ rowid: row!.id });
  }
  return row!.id;
}

/** Feed the guard every fixture row through keyword candidates; no filter SQL decides this path. */
async function runtimeSurvivors(db: Database, input: SearchInput): Promise<SearchOutput> {
  const allRows = db.query<{ rowid: number; raw_bm25: number }, []>(
    'SELECT id AS rowid, -1.0 AS raw_bm25 FROM state_entries ORDER BY id',
  ).all();
  const query = db.query.bind(db);
  const spy = spyOn(db, 'query').mockImplementation((sql: string) => {
    if (sql.includes('FROM state_entries_fts fts')) return { all: () => allRows } as any;
    if (sql.includes('AS imp')) return { all: () => [] } as any;
    return query(sql);
  });
  try {
    return await hybridSearch(db, { ...input, query: 'quasar', max_results: 50 }, null, context, false);
  } finally { spy.mockRestore(); }
}

async function assertSqlRuntimeAgreement(db: Database, input: SearchInput, expected: string[]): Promise<void> {
  const metadata = await hybridSearch(db, { ...input, max_results: 50 }, null, context, false);
  expect(metadata.total_matches).toBe(expected.length);
  expect(ids(metadata)).toEqual([...expected].sort());
  const runtime = await runtimeSurvivors(db, input);
  expect(ids(runtime)).toEqual([...expected].sort());
  expect(ids(runtime)).toEqual(ids(metadata));
  // Native keyword and importance SQL must not lose healthy rows beside malformed-tag decoys.
  const keyword = await hybridSearch(db, { ...input, query: 'quasar', max_results: 50 }, null, context, false);
  expect(ids(keyword)).toEqual([...expected].sort());
}

describe('CP-stm-082 metadata filter contract', () => {
  test('all positional and importance named bindings exclude a nearer/stronger decoy for each field', async () => {
    const { db, vecAvailable } = createTestDb();
    expect(vecAvailable).toBe(true); // Required native mechanism: never a reported or silent skip.
    try {
      seedProjectMeta(db);
      add(db, 'inside-exact', {}, 0.8);
      add(db, 'inside-descendant', { section: 'Target_%/child', tags: '["alpha","alpha","beta"]' }, 0.7);
      const decoys: Record<string, string | number | null>[] = [
        { type: 'observation' }, { section: 'TargetXY/child' },
        { modified_at: '2026-01-01 00:00:00' }, { epistemic_status: 'hypothesis' },
        { subject_type: 'tool' }, { subject_id: 'subject-B' }, { actor_type: 'agent' },
        { actor_id: 'author-B' }, { confidence: 0.89 }, { tags: '["alpha"]' },
        { invalid_at: '2026-09-02 00:00:00' }, { type: 'context_consolidated' },
      ];
      decoys.forEach((patch, i) => add(db, `decoy-${i}`, { storage_strength: 5, times_derived: 10, ...patch }, 0.99 - i / 1000));
      const input: SearchInput = {
        type: 'decision', section: 'Target_%', since: '2026-08-01', epistemic_status: ['verified'],
        subject_type: 'concept', subject_id: 'subject-A', actor_type: 'user', actor_id: 'author-A',
        confidence_min: 0.9, tags: ['alpha', 'beta', 'alpha'],
      };
      await assertSqlRuntimeAgreement(db, input, ['inside-exact', 'inside-descendant']);
      const provider = new MockEmbeddingProvider();
      for (const query of ['quasar', 'unshared vocabulary']) {
        provider.registerQueryEmbedding(query, unit(1));
        let trace!: SearchTrace;
        const out = await hybridSearch(db, { ...input, query, max_results: 1, include_scoring: true }, provider,
          context, true, null, undefined, undefined, { trace: value => { trace = value; } });
        expect(ids(out)).toEqual(['inside-exact']);
        expect(trace.candidates.map(row => row.entry_id).sort()).toEqual(['inside-descendant', 'inside-exact']);
        expect(trace.candidates.find(row => row.entry_id === 'inside-exact')).toMatchObject({ vec_rank: 1 });
        expect(trace.candidates.map(row => row.importance_rank).sort()).toEqual([1, 2]);
        if (query === 'quasar') expect(trace.candidates.map(row => row.fts_rank).sort()).toEqual([1, 2]);
        else expect(trace.candidates.every(row => row.fts_rank === null)).toBe(true);
      }
      expect(input.tags).toEqual(['alpha', 'beta', 'alpha']); // Normalize a copy, not the caller's input.
    } finally { cleanupDb(db); }
  });

  test('sections are case-sensitive exact-or-slash descendants, with literal percent/underscore and an empty no-filter', async () => {
    const { db } = createTestDb();
    try {
      seedProjectMeta(db);
      const sections = ['Target_%', 'Target_%/child', 'target_%/child', 'TargetXY/child', 'Target_%ology', null];
      sections.forEach((section, i) => add(db, `section-${i}`, { section }));
      await assertSqlRuntimeAgreement(db, { section: 'Target_%' }, ['section-0', 'section-1']);
      await assertSqlRuntimeAgreement(db, { section: '' }, sections.map((_, i) => `section-${i}`));
    } finally { cleanupDb(db); }
  });

  test('tags are a distinct case-sensitive AND-set; malformed, JSON5, nonarray and nontext decoys do not throw', async () => {
    const { db } = createTestDb();
    try {
      seedProjectMeta(db);
      const values = [
        '["alpha","beta"]', '["alpha","alpha","beta"]', '["alpha"]', '["Alpha","beta"]',
        null, '{broken', '"alpha"', '{"k":"alpha"}', "['alpha','beta']", '[7]', '["7","7"]',
      ];
      values.forEach((tags, i) => add(db, `tags-${i}`, { tags }));
      await assertSqlRuntimeAgreement(db, { tags: ['alpha', 'beta', 'alpha'] }, ['tags-0', 'tags-1']);
      // A one-tag request makes the scalar/object decoys decisive for json_type='array'.
      await assertSqlRuntimeAgreement(db, { tags: ['alpha'] }, ['tags-0', 'tags-1', 'tags-2']);
      await assertSqlRuntimeAgreement(db, { tags: ['7', '7'] }, ['tags-10']);
      await assertSqlRuntimeAgreement(db, { tags: [] }, values.map((_, i) => `tags-${i}`));
    } finally { cleanupDb(db); }
  });

  test('actor-filtered importance is ranked after eligibility, with no CTE or scoring-formula change', async () => {
    const { db } = createTestDb();
    try {
      seedProjectMeta(db);
      add(db, 'importance-target', { content: 'aubergine specimen', triggers: '["importance beacon"]' });
      for (let i = 0; i < 4; i++) add(db, `importance-decoy-${i}`, {
        actor_type: 'agent', actor_id: 'other', storage_strength: 5, times_derived: 10,
      });
      // Isolate the native importance arm: keyword and vector candidates cannot rescue it.
      const query = db.query.bind(db);
      const spy = spyOn(db, 'query').mockImplementation((sql: string) =>
        sql.includes('FROM state_entries_fts fts') ? { all: () => [] } as any : query(sql));
      try {
        let trace!: SearchTrace;
        const out = await hybridSearch(db, { query: 'importance beacon', actor_type: 'user', actor_id: 'author-A', max_results: 1 },
          null, context, false, null, undefined, undefined, { trace: value => { trace = value; } });
        expect(ids(out)).toEqual(['importance-target']);
        expect(trace.candidates).toHaveLength(1);
        expect(trace.candidates[0]).toMatchObject({
          importance_rank: 1, fts_rank: null, vec_rank: null, keyword_match: false, trigger_match: true, admitted: true,
        });
      } finally { spy.mockRestore(); }
    } finally { cleanupDb(db); }
  });

  test('archive inclusion admits FTS/vector/metadata rows but does not expand the current-only importance population', async () => {
    const { db, vecAvailable } = createTestDb();
    expect(vecAvailable).toBe(true);
    try {
      seedProjectMeta(db);
      add(db, 'current', {}, 0.7);
      add(db, 'archived', { invalid_at: '2026-09-02 00:00:00' }, 0.9);
      add(db, 'retired', { type: 'context_consolidated' }, 0.99);
      await assertSqlRuntimeAgreement(db, { include_archived: false }, ['current']);
      await assertSqlRuntimeAgreement(db, { include_archived: true }, ['archived', 'current']);
      const provider = new MockEmbeddingProvider();
      provider.registerQueryEmbedding('quasar', unit(1));
      let trace!: SearchTrace;
      const out = await hybridSearch(db, { query: 'quasar', include_archived: true, max_results: 10 }, provider,
        context, true, null, undefined, undefined, { trace: value => { trace = value; } });
      expect(ids(out)).toEqual(['archived', 'current']);
      expect(trace.candidates.find(row => row.entry_id === 'archived')).toMatchObject({ vec_rank: 1, importance_rank: null });
      expect(trace.candidates.find(row => row.entry_id === 'current')?.importance_rank).toBe(1);
    } finally { cleanupDb(db); }
  });

  test('remote keyword and metadata ingress share actors, literal sections and tag sets for name/UUID/group selection', async () => {
    const root = createIsolatedTestDir('cp082-state-filters-');
    const remotePath = join(root, 'remote');
    mkdirSync(remotePath);
    const federation = openFederation(root);
    const remote = new Database(join(remotePath, 'remote.db'), { create: true });
    const { db } = createTestDb();
    const remoteId = '22222222-2222-4222-8222-222222222222';
    try {
      applySchema(remote);
      seedProjectMeta(db);
      add(remote, 'remote-target', { section: 'Target_%/child', tags: '["alpha","alpha","beta"]' });
      add(remote, 'remote-wrong-actor-type', { actor_type: 'agent' });
      add(remote, 'remote-wrong-actor-id', { actor_id: 'author-B' });
      add(remote, 'remote-wrong-case', { section: 'target_%/child' });
      add(remote, 'remote-wildcard-decoy', { section: 'TargetXY/child' });
      add(remote, 'remote-bad-json', { tags: '{broken' });
      registerProject(federation, remoteId, remotePath, 'remote-name');
      // A custom fixture-relative DB name avoids creating a project runtime .state/sams.db.
      federation.query('UPDATE projects SET db_relative = ? WHERE id = ?').run('remote.db', remoteId);
      federation.query('INSERT INTO project_groups(id,name) VALUES (?,?)').run(1, 'filter-group');
      federation.query('INSERT INTO project_group_members(group_id,project_id) VALUES (?,?)').run(1, remoteId);
      const delivery = new Map();
      for (const selection of [{ project_ids: ['remote-name'] }, { project_ids: [remoteId] }, { project_group: 'filter-group' }]) {
        for (const query of [undefined, 'quasar']) {
          const out = await hybridSearch(db, {
            ...selection, query, actor_type: 'user', actor_id: 'author-A', section: 'Target_%',
            tags: ['alpha', 'beta', 'alpha'], max_results: 10,
          }, null, context, false, federation, undefined, delivery);
          expect(ids(out)).toEqual(['remote-target']);
          expect(out.total_matches).toBe(1);
          expect(out.results[0].project_id).toBe(remoteId);
          if (query) {
            const own = await hybridSearch(remote, { query, actor_type: 'user', actor_id: 'author-A', section: 'Target_%',
              tags: ['alpha', 'beta', 'alpha'], max_results: 10 }, null, { ...context, project_id: remoteId }, false);
            expect(out.results[0].score).toBe(own.results[0].score);
            expect(out.results[0].highlight).toContain('quasar');
          } else expect(out.results[0]).not.toHaveProperty('highlight');
          expect(delivery.size).toBe(0); // Remote results never earn local delivery credits.
        }
      }
      // A plain request controls the fixture/read-only fan-out; no policy can make this vacuous.
      const plain = await hybridSearch(db, { query: 'quasar', project_ids: [remoteId], max_results: 10 }, null,
        context, false, federation);
      expect(plain.results).toHaveLength(6);
      const blocked = await hybridSearch(db, { query: 'quasar', project_ids: [], cross_project: true }, null,
        context, false, federation);
      expect(blocked.results).toEqual([]);
    } finally {
      remote.close(); federation.close(); cleanupDb(db);
      try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
      catch (error) {
        // Bun/Windows can release cached SQLite handles only on process exit. The package
        // supervisor owns this root and its final cleanup; never obscure a search assertion.
        if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
      }
    }
  });
});
