/**
 * CP-stm-090 B-N2 (§8 T-B12): a stored negative_feedback_count no longer changes a search score in the production
 * B2c family or in its frozen L1 fallback; confidence still orders otherwise identical entries.
 * Author: Partner-Opus 2026-10-18 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import { loadExtensions } from '../../src/core/database.js';
import { applyVecSchema } from '../../src/core/schema.js';
import { hybridSearch, type SearchTrace } from '../../src/read/search.js';
import { writeEntry } from '../../src/write/tools.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import type { SearchInput, SessionContext, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const UUID = 'c0900000-0000-4000-8000-0000000000c1';
const CONTEXT = { session_index: 25, current_phase: null, project_id: 'cp090-ratings', project_uuid: UUID };
const WRITER: SessionContext = {
  session_id: 'ses_cp090_ratings', project_path: 'cp090-ratings', session_index: 7, session_injected: true,
  agent_name: 'cp090', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-18T22:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const dirs: string[] = [];
const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of dirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* supervisor cleanup */ } }
});

async function fixture() {
  const dir = createIsolatedTestDir('cp090-ratings');
  dirs.push(dir);
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  open.push(db);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  const vec = loadExtensions(db).vecLoaded;
  const { migrationResult } = initializeProjectDatabase(db);
  if (!migrationResult.success) throw new Error(migrationResult.error);
  if (vec) applyVecSchema(db);
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [k, v] of [['project_id', 'cp090-ratings'], ['project_uuid', UUID], ['project_name', 'cp090-ratings'], ['entry_sequence', '0'],
    ['session_counter', '25'], ['backup_change_counter', '0']]) stmt.run(k, v);
  const provider = new MockEmbeddingProvider();
  const add = async (input: Partial<WriteInput> & { content: string }) =>
    (await writeEntry(db, { type: 'decision', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input } as WriteInput, provider, WRITER)).entry_id;
  const ids = {
    // Twins: identical except, later, a planted negative count on `counted`.
    plain: await add({ title: 'Quokka ledger policy', content: 'quokka ledger reconciliation policy for disputed entries', confidence: 0.8 }),
    counted: await add({ title: 'Quokka ledger policy', content: 'quokka ledger reconciliation policy for disputed entries', confidence: 0.8 }),
    // Confusable: the same document with a lower confidence.
    lowConfidence: await add({ title: 'Quokka ledger policy', content: 'quokka ledger reconciliation policy for disputed entries', confidence: 0.5 }),
    // An unpenalized pair whose mutual order must not change.
    otherA: await add({ title: 'Quokka audit trail', content: 'quokka audit trail retention and ledger export', confidence: 0.9 }),
    otherB: await add({ title: 'Quokka export format', content: 'quokka export format notes', confidence: 0.7 }),
  };
  return { db, provider, vec, ids };
}

async function search(db: Database, provider: unknown, input: SearchInput, vec: boolean) {
  let trace: SearchTrace | null = null;
  const out = await hybridSearch(db, input, provider as MockEmbeddingProvider, CONTEXT, vec, null, undefined, undefined, { trace: t => { trace = t; } }, {} as never);
  const scores = new Map(out.results.map(r => [r.entry_id as string, r.scoring_breakdown?.final_score as number]));
  return { out, scores, trace: trace as SearchTrace | null };
}

// CP-stm-106 G1: the query is embedded only through embedQueryAttributed (src/embedding/query.ts), so the fault goes there.
const failingProvider = () => ({ ...new MockEmbeddingProvider(), embedQuery: async () => { throw new Error('provider down'); },
  embedQueryAttributed: async () => { throw new Error('provider down'); } });
const INPUT: SearchInput = { query: 'quokka ledger policy', max_results: 10, include_scoring: true };

describe('T-B12 negative damping is gone from B2c and its L1 fallback', () => {
  for (const [label, providerOf] of [['B2c', (p: MockEmbeddingProvider) => p], ['forced L1 fallback', () => failingProvider()]] as const) {
    test(`${label}: a stored count of 3 changes no score (B2c twins score equally)`, async () => {
      const { db, provider, vec, ids } = await fixture();
      const before = await search(db, providerOf(provider), INPUT, vec);
      db.query('UPDATE state_entries SET negative_feedback_count = 3 WHERE entry_id = ?').run(ids.counted);
      const after = await search(db, providerOf(provider), INPUT, vec);
      if (label === 'forced L1 fallback') expect(after.trace?.gathering?.applied).toBe('l1_fallback');
      expect(after.scores.get(ids.counted)).toBeDefined();
      // B2c scores are value-based, so identical twins score identically. L1 is rank fusion: tied twins take
      // different list ranks (deterministic ties), so there the test is that the count changes no score.
      if (label === 'B2c') expect(after.scores.get(ids.counted)).toBe(after.scores.get(ids.plain));
      expect([...after.scores]).toEqual([...before.scores]);
      for (const r of after.out.results) expect(r.scoring_breakdown).not.toHaveProperty('negative_feedback_count');
    });

    test(`${label} (confusable negative): a lower confidence still ranks the same document lower; the unpenalized pair keeps its order`, async () => {
      const { db, provider, vec, ids } = await fixture();
      const pair = (r: Awaited<ReturnType<typeof search>>) => r.out.results.map(x => x.entry_id).filter(id => id === ids.otherA || id === ids.otherB);
      const before = await search(db, providerOf(provider), INPUT, vec);
      db.query('UPDATE state_entries SET negative_feedback_count = 3 WHERE entry_id = ?').run(ids.counted);
      const after = await search(db, providerOf(provider), INPUT, vec);
      expect(after.scores.get(ids.lowConfidence)!).toBeLessThan(after.scores.get(ids.plain)!);
      expect(pair(after)).toEqual(pair(before));
    });
  }
});
