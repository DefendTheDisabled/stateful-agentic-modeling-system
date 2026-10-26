/**
 * CP-stm-087 production core: B2c indexed hybrid == exact uncached by construction (BD3), with discriminating stale-posting
 * controls; coverage-store failure stays B2 (never L1); embedding failure takes the frozen L1 fallback once; A1 labels;
 * family resolution and L1. The full 61-call equality against the frozen e1060cb kernel is gate (a), run separately.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T18:25-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { hybridSearch, resolveSearchFamily, type SearchCallObservation, type SearchTrace, type SearchTuning } from '../../src/read/search.js';
import { drainCoverageBatch } from '../../src/write/search-coverage-maintenance.js';
import { supersedeEntry, writeEntry } from '../../src/write/tools.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors, storedMeaningCorpus } from '../fixtures/cp106-vectors.js';
import { resultLabels } from '../../src/read/search-labels.js';
import type { SearchInput, SessionContext, SupersedeInput, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const UUID = 'c0870000-0000-4000-8000-0000000000c1';
const CONTEXT = { session_index: 25, current_phase: null, project_id: 'cp087-core', project_uuid: UUID };
const WRITER: SessionContext = {
  session_id: 'ses_cp087_core', project_path: 'cp087-core', session_index: 7, session_injected: true,
  agent_name: 'cp087-core', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-16T18:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* supervisor cleanup */ } }
});

async function fixture(): Promise<{ db: Database; provider: MockEmbeddingProvider; vec: boolean; ids: Record<string, string>; written: number }> {
  const dir = createIsolatedTestDir('cp087-core');
  dirs.push(dir);
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = OFF');
  const vec = loadExtensions(db).vecLoaded;
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  if (vec) applyVecSchema(db);
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [k, v] of [['project_id', 'cp087-core'], ['project_uuid', UUID], ['project_name', 'cp087-core'], ['entry_sequence', '0'],
    ['session_counter', '25'], ['backup_change_counter', '0']]) stmt.run(k, v);
  const provider = new MockEmbeddingProvider();
  const ids: Record<string, string> = {};
  const add = async (key: string, input: Partial<WriteInput> & { content: string }) => {
    const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input } as WriteInput, provider, WRITER);
    ids[key] = out.entry_id;
  };
  await add('ranker', { type: 'decision', title: 'Ranking coverage design', content: 'coverage ranking uses weighted query terms and meaning similarity' });
  await add('index', { type: 'working_model', title: 'Word match index', content: 'postings store query term membership; dirty rows are tokenized per query' });
  await add('cost', { type: 'observation', title: 'Latency cost', content: 'uncached coverage tokenizes the whole population; indexed coverage reads postings' });
  await add('noise', { type: 'observation', title: 'Unrelated', content: 'backup rotation and compression ratios', tags: ['backup'] });
  await add('trigger', { type: 'guide', title: 'Trigger guide', content: 'declared phrases admit an entry', triggers: ['coverage ranking'] });
  await add('rare', { type: 'decision', title: 'Rare term', content: 'zygomorphic coverage appears once', confidence: 0.6 });
  ids.retired = (await supersedeEntry(db, { entry_id: ids.cost, new_content: 'latency of coverage after the index: postings make search fast', reason: 'fixture' } as SupersedeInput, provider, WRITER)).new_entry_id;
  ids.retiredOld = ids.cost;
  // CP-stm-106 G1 review S1/S2: every suite here rests on a STORED meaning corpus written by the real writers, not only
  // on query embedding. Checked against an independent count: the six writes and one supersede above.
  const written = WRITER_CALLS;
  if (vec) expectStoredCorpus(db, written);
  return { db, provider, vec, ids, written };
}

/** The fixture's writer calls (six writeEntry, one supersedeEntry); each installs one row and must store its vector. */
const WRITER_CALLS = 7;

/** One physical vector, one produced provenance row and one complete row per written entry; nothing more, nothing less. */
function expectStoredCorpus(db: Database, written: number): void {
  const corpus = storedMeaningCorpus(db);
  const produced = db.query<{ c: number }, []>("SELECT count(*) AS c FROM vector_provenance WHERE vec_table='vec_state_entries' AND basis='produced'").get()!.c;
  const complete = db.query<{ c: number }, []>("SELECT count(*) AS c FROM state_entries WHERE embedding_status='complete'").get()!.c;
  const rows = db.query<{ c: number }, []>('SELECT count(*) AS c FROM state_entries').get()!.c;
  expect({ rows, ...corpus, produced, complete }).toEqual({ rows: written, vectors: written, provenance: written, produced: written, complete: written });
}

const rowOf = (db: Database, entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;

async function run(db: Database, provider: MockEmbeddingProvider | null, input: SearchInput, tuning: Partial<SearchTuning> = {}, vec = true) {
  let trace: SearchTrace | null = null;
  const observation = {} as SearchCallObservation;
  const out = await hybridSearch(db, input, provider, CONTEXT, vec, null, undefined, undefined, { ...tuning, trace: t => { trace = t; } }, observation);
  return { out, trace: trace as SearchTrace | null, observation };
}
const comparable = (r: Awaited<ReturnType<typeof run>>) => JSON.stringify({ out: r.out, candidates: r.trace?.candidates ?? null });

const QUERIES: SearchInput[] = [
  { query: 'coverage ranking query terms', max_results: 10 },
  { query: 'coverage', max_results: 3, type: 'decision' },
  { query: 'postings coverage latency', include_archived: true, max_results: 10 },
  { query: 'zygomorphic', max_results: 5 },
];

describe('CP-stm-106 G1 S2 - the stored-corpus check discriminates', () => {
  test('control: deleting one physical vector fails the check the fixture applies', async () => {
    const { db, vec, ids, written } = await fixture();
    expect(vec).toBe(true);
    expectStoredCorpus(db, written);
    db.query('DELETE FROM vec_state_entries WHERE rowid = ?').run(rowOf(db, ids.ranker));
    expect(() => expectStoredCorpus(db, written)).toThrow();
  });
});

describe('CP-087 B2c: indexed hybrid equals exact uncached (BD3)', () => {
  test('clean index: every query mode reads postings and equals forced uncached, byte for byte', async () => {
    const { db, provider, vec } = await fixture();
    for (const input of QUERIES) {
      const indexed = await run(db, provider, input, {}, vec);
      const forced = await run(db, provider, input, { forceCoverageUncached: true }, vec);
      expect(indexed.observation.targets[0]!.observation).toMatchObject({ family: 'b2c', path: 'indexed', coverage_store: 'usable', tokenized_rows: 0, pending_rows: 0 });
      expect(forced.observation.targets[0]!.observation).toMatchObject({ path: 'uncached', coverage_store: 'forced_uncached' });
      expect(comparable(indexed)).toBe(comparable(forced));
    }
  });

  test('stale-posting controls: P-only (filtered DF), retired R-only under include_archived, added/removed terms — hybrid exact; marker-ignoring confusable differs', async () => {
    const { db, provider, vec, ids } = await fixture();
    // P-only: an observation (outside the type=decision filter) gains 'coverage' twice over and loses 'backup' — changes DF only.
    db.query("UPDATE state_entries SET content = 'coverage coverage zygomorphic ranking terms', tags = NULL WHERE entry_id = ?").run(ids.noise);
    // R-only: the RETIRED row (outside P) gains query terms; visible only under include_archived.
    db.query("UPDATE state_entries SET content = 'postings latency coverage of retired text' WHERE entry_id = ?").run(ids.retiredOld);
    // Removed terms: the decision drops 'ranking' and 'query'.
    db.query("UPDATE state_entries SET content = 'meaning similarity only' WHERE entry_id = ?").run(ids.ranker);
    const dirty = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_cov_dirty').get()!.n;
    expect(dirty).toBe(3);
    const results: string[] = [];
    for (const input of QUERIES) {
      const hybrid = await run(db, provider, input, {}, vec);
      const forced = await run(db, provider, input, { forceCoverageUncached: true }, vec);
      expect(hybrid.observation.targets[0]!.observation).toMatchObject({ path: 'indexed', pending_rows: 3 });
      expect(hybrid.observation.targets[0]!.observation!.tokenized_rows!).toBeGreaterThan(0);
      expect(comparable(hybrid)).toBe(comparable(forced));
      results.push(comparable(forced));
    }
    // Confusable: discard the markers (stale postings now read as clean). At least one query must now differ.
    db.exec('DELETE FROM search_cov_dirty');
    let differs = 0;
    for (const [i, input] of QUERIES.entries()) if (comparable(await run(db, provider, input, {}, vec)) !== results[i]) differs++;
    expect(differs).toBeGreaterThan(0);
    // The drain restores exactness through the index.
    db.exec('INSERT INTO search_cov_dirty SELECT id FROM state_entries');
    drainCoverageBatch(db, 1000);
    for (const [i, input] of QUERIES.entries()) expect(comparable(await run(db, provider, input, {}, vec))).toBe(results[i]);
  });

  test('a missing/unreadable coverage store keeps B2 on exact uncached coverage — never the L1 fallback', async () => {
    const { db, provider, vec } = await fixture();
    const forced = await run(db, provider, QUERIES[0]!, { forceCoverageUncached: true }, vec);
    db.exec('DROP TABLE search_cov_posting');
    const degraded = await run(db, provider, QUERIES[0]!, {}, vec);
    expect(degraded.observation.targets[0]!.observation).toMatchObject({ family: 'b2c', path: 'uncached', fallback: null });
    expect(degraded.observation.targets[0]!.observation!.coverage_store).toContain('needs_build');
    expect(degraded.trace!.gathering!.applied).toBe('exhaustive');
    expect(comparable(degraded)).toBe(comparable(forced));
  });

  test('local embedding failure takes the frozen L1 fallback without a second provider call', async () => {
    const { db, vec } = await fixture();
    let calls = 0;
    // CP-stm-106 G1: queries go only through embedQueryAttributed (src/embedding/query.ts never falls back to
    // embedQuery), so the provider-down fault must be thrown there to reach the call-level L1 fallback.
    const fail = async () => { calls++; throw new Error('provider down'); };
    const failing = { ...new MockEmbeddingProvider(), embedQuery: fail, embedQueryAttributed: fail } as unknown as MockEmbeddingProvider;
    const r = await run(db, failing, QUERIES[0]!, {}, vec);
    expect(calls).toBe(1);
    expect(r.trace!.gathering!.applied).toBe('l1_fallback');
    expect(r.observation.targets[0]!.observation).toMatchObject({ family: 'l1', fallback: expect.stringContaining('embedding') });
    expect(r.out.results.length).toBeGreaterThan(0);
  });
});

describe('CP-087 family resolution and L1', () => {
  test('compiled default b2c; explicit family wins; any legacy R0 hook keeps R0; contradictions are refused', () => {
    expect(resolveSearchFamily(undefined)).toBe('b2c');
    expect(resolveSearchFamily({ family: 'l1' })).toBe('l1');
    expect(resolveSearchFamily({ kFts: 60 })).toBe('r0f');
    expect(resolveSearchFamily({ cc: { alpha: 0.5, lambda: 0.5, kappa: 15 } })).toBe('r0f');
    expect(() => resolveSearchFamily({ family: 'b2c', importanceCredit: true })).toThrow('contradicts');
    expect(() => resolveSearchFamily({ family: 'x' as never })).toThrow('unknown family');
  });

  test('L1 builds no importance list and gives no importance credit; R0 keeps both', async () => {
    const { db, provider, vec } = await fixture();
    const l1 = await run(db, provider, QUERIES[0]!, { family: 'l1' }, vec);
    expect(l1.trace!.candidates.every(c => c.importance_rank === null && !c.source.includes('importance'))).toBe(true);
    expect(l1.observation.targets[0]!.observation).toMatchObject({ family: 'l1', path: 'lists' });
    const r0 = await run(db, provider, QUERIES[0]!, { family: 'r0f' }, vec);
    expect(r0.trace!.candidates.some(c => c.importance_rank !== null)).toBe(true);
  });
});

describe('CP-087 A1 labels', () => {
  test('rule table: retired > ruled_out > record > current; overlays disputed then status_inconsistent', () => {
    expect(resultLabels('asserted', null, 'SEARCH_AVAILABLE')).toEqual({ class: 'current', overlays: [] });
    expect(resultLabels('asserted', null, 'ARCHIVE')).toEqual({ class: 'record', overlays: [] });
    expect(resultLabels('eliminated', null, 'ARCHIVE')).toEqual({ class: 'ruled_out', overlays: [] });
    expect(resultLabels('superseded', '2026-01-01', 'ARCHIVE')).toEqual({ class: 'retired', overlays: [] });
    expect(resultLabels('disputed', null, 'ALWAYS_LOADED')).toEqual({ class: 'current', overlays: ['disputed'] });
    expect(resultLabels('superseded', null, 'SEARCH_AVAILABLE')).toEqual({ class: 'current', overlays: ['status_inconsistent'] });
    expect(resultLabels('disputed', '2026-01-01', 'ARCHIVE')).toEqual({ class: 'retired', overlays: ['disputed', 'status_inconsistent'] });
  });

  test('every route appends class then overlays as the last two keys, describing the stored row', async () => {
    const { db, provider, vec, ids } = await fixture();
    db.query("UPDATE state_entries SET epistemic_status = 'disputed' WHERE entry_id = ?").run(ids.rare);
    db.query("UPDATE state_entries SET injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(ids.index);
    const routes: Array<[string, SearchInput, Partial<SearchTuning>]> = [
      ['b2c', { query: 'coverage zygomorphic postings', include_archived: true }, {}],
      ['l1', { query: 'coverage zygomorphic postings', include_archived: true }, { family: 'l1' }],
      ['r0f', { query: 'coverage zygomorphic postings', include_archived: true }, { family: 'r0f' }],
      ['metadata', { include_archived: true, max_results: 20 }, {}],
      ['exact', { query: ids.retiredOld }, {}],
    ];
    for (const [name, input, tuning] of routes) {
      const { out } = await run(db, provider, input, tuning, vec);
      expect(out.results.length).toBeGreaterThan(0);
      for (const row of out.results) {
        const keys = Object.keys(row);
        expect(keys.slice(-2)).toEqual(['class', 'overlays']);
        const stored = db.query<{ epistemic_status: string; invalid_at: string | null; injection_priority: string }, [string]>(
          'SELECT epistemic_status, invalid_at, injection_priority FROM state_entries WHERE entry_id = ?').get(row.entry_id)!;
        expect({ route: name, class: row.class, overlays: row.overlays })
          .toEqual({ route: name, ...resultLabels(stored.epistemic_status, stored.invalid_at, stored.injection_priority) });
      }
    }
    expect(rowOf(db, ids.retiredOld)).toBeGreaterThan(0);
  });
});
