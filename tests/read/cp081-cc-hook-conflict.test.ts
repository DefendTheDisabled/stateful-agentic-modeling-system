/**
 * CP-stm-081 Stage 2 CC hook: a tuning object that asks for CC together with explicit importance settings is rejected, before any I/O.
 * Author: Assistant-Sonnet (ses_ed0ce571effekaCt7I8H6rUfpH) 2026-10-13T08:57-05:00
 *
 * CC takes no importance points and the trigger-phrase candidate source. `importanceCredit: true` or `candidateSource: 'importance'`
 * next to a `cc` profile is a contradictory profile label (for example a whole Stage-1 profile spread beside `cc`): it throws
 * rather than resolving either way, and it reaches no SQL, no embedding, no trace and no delivery. An ordinary profile without `cc`
 * is not affected, whatever its importance settings.
 *
 * Open point for the director: the consistent explicit forms (`importanceCredit: false`, `candidateSource: 'trigger'`) are accepted
 * here as redundant. Rejecting every explicit importance field beside `cc` would be a one-line change in resolveCcProfile and a
 * change of the first test below.
 */
import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { hybridSearch, resolveCcProfile } from '../../src/read/search.js';
import type { SearchTuning } from '../../src/read/search.js';
// CP-stm-106 G1 (§2.4.3-§2.4.4): vectors are compared only with produced provenance in the query's space.
import { AttributedMockEmbeddingProvider as MockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import { writeEntry } from '../../src/write/tools.js';
import type { SearchInput, SessionContext, WriteInput } from '../../src/types.js';
import { createTestDb } from '../fixtures/test-helpers.js';

const UUID = 'c0810000-0000-4000-8000-00000000ee01';
const CONTEXT = { session_index: 25, current_phase: null, project_id: 'cp081-cc-conflict', project_uuid: UUID };
const CC = { alpha: 0.5, lambda: 1, kappa: 10 };
const R0: Partial<SearchTuning> = { idLookup: false, kFts: 60, kVector: 40, kImportance: 120, importanceCredit: true, candidateSource: 'importance', typeBoost: true };
const QUERY = 'quillon to be it';
const WRITER: SessionContext = {
  session_id: 'ses_cp081_cc_conflict', project_path: 'cp081-fixture', session_index: 7, session_injected: true, agent_name: 'cp081-fixture',
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-13T07:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

async function fixture(): Promise<Database> {
  const { db } = createTestDb();
  const meta: Array<[string, string]> = [
    ['project_id', CONTEXT.project_id], ['project_uuid', UUID], ['project_name', CONTEXT.project_id], ['schema_version', '1'], ['entry_sequence', '100'],
    ['session_counter', '25'], ['primary_session_counter', '0'], ['migration_status', 'adopted'], ['hook_enabled', 'true'],
  ];
  for (const [k, v] of meta) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k, v);
  const make = (title: string, content: string) => writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', section: 'cc', tags: ['cc'], confidence: 0.9, title, content } as WriteInput, null, WRITER);
  await make('Keyword one', 'quillon quillon quillon amber brook cedar dune ember fjord grove heath inlet');
  await make('Keyword two', 'quillon amber brook cedar dune ember fjord grove heath inlet juniper knoll');
  for (let i = 0; i < 8; i += 1) await make(`Importance only ${i}`, `Unrelated harbor note number ${i} about gulls and nets`);
  return db;
}
const message = (fn: () => unknown): string => { try { fn(); return 'no-error'; } catch (e) { return e instanceof Error ? e.message : String(e); } };

/** Counts every statement the connection is asked to prepare, run or execute (instance-level interposition; restore() removes it). */
function countSql(db: Database): { count: () => number; restore: () => void } {
  const target = db as unknown as Record<'query' | 'prepare' | 'exec', (...args: unknown[]) => unknown>;
  const names = ['query', 'prepare', 'exec'] as const;
  const originals = { query: db.query, prepare: db.prepare, exec: db.exec } as Record<(typeof names)[number], (...args: unknown[]) => unknown>;
  let calls = 0;
  for (const name of names) target[name] = (...args: unknown[]) => { calls += 1; return originals[name].apply(db, args); };
  return { count: () => calls, restore: () => { for (const name of names) delete (target as Record<string, unknown>)[name]; } };
}

describe('policy: contradictory importance settings next to a CC profile are rejected', () => {
  test('explicit importanceCredit true or candidateSource importance is rejected; the consistent and absent forms are accepted', () => {
    expect(message(() => resolveCcProfile({ cc: CC, importanceCredit: true }))).toContain('contradicts');
    expect(message(() => resolveCcProfile({ cc: CC, candidateSource: 'importance' }))).toContain('contradicts');
    expect(message(() => resolveCcProfile({ cc: CC, ...R0 }))).toContain('contradicts'); // a whole Stage-1 profile spread beside cc
    expect(resolveCcProfile({ cc: CC, importanceCredit: false, candidateSource: 'trigger' })).toEqual(CC); // consistent: redundant, accepted
    expect(resolveCcProfile({ cc: CC, typeBoost: false, kFts: 40 })).toEqual(CC); // other Stage-1 settings are not contradictions
    expect(resolveCcProfile({ cc: CC })).toEqual(CC); // a CC-only object is complete
    // the confusable: the same values WITHOUT cc are an ordinary Stage-1 profile, not an error
    expect(resolveCcProfile(R0)).toBeUndefined();
  });

  test('the shape and grid errors come first, so a malformed profile is reported as malformed even beside importance settings', () => {
    expect(message(() => resolveCcProfile({ cc: { ...CC, kappa: 0 }, importanceCredit: true }))).toContain('kappa');
    expect(message(() => resolveCcProfile({ cc: { ...CC, alpha: 0.4 }, candidateSource: 'importance' }))).toContain('alpha');
  });

  test('hybridSearch rejects a contradictory CC call before ANY SQL, before the query is embedded, before the trace and before any delivery', async () => {
    const db = await fixture();
    const provider = new MockEmbeddingProvider();
    let traced = 0;
    const sql = countSql(db);
    try {
      for (const contrary of [{ importanceCredit: true }, { candidateSource: 'importance' }, R0] as Array<Partial<SearchTuning>>) {
        const delivery = new Map();
        await expect(hybridSearch(db, { query: QUERY } as SearchInput, provider, CONTEXT, true, null, undefined, delivery, { ...contrary, cc: CC, trace: () => { traced += 1; } }))
          .rejects.toThrow(/contradicts/);
        expect(delivery.size).toBe(0);
      }
      expect(sql.count()).toBe(0);
      expect(provider.embedQueryCalls.length).toBe(0);
      expect(traced).toBe(0);
      // the confusable: the consistent call on the same fixture runs SQL, embeds once and traces once
      await hybridSearch(db, { query: QUERY } as SearchInput, provider, CONTEXT, true, null, undefined, undefined, { cc: CC, importanceCredit: false, candidateSource: 'trigger', trace: () => { traced += 1; } });
      expect(sql.count()).toBeGreaterThan(0);
    } finally {
      sql.restore();
    }
    expect(provider.embedQueryCalls.length).toBe(1);
    expect(traced).toBe(1);
    db.close();
  });

  test('a CC-only object runs end to end, and an ordinary profile without cc is not an error whatever its importance settings', async () => {
    const db = await fixture();
    const provider = new MockEmbeddingProvider();
    const ccOnly = await hybridSearch(db, { query: QUERY, include_scoring: true } as SearchInput, provider, CONTEXT, true, null, undefined, undefined, { cc: CC });
    expect(ccOnly.results.length).toBeGreaterThan(0);
    expect(ccOnly.results.every(row => row.scoring_breakdown?.cc !== undefined)).toBe(true);
    for (const ordinary of [R0, { importanceCredit: true }, { candidateSource: 'importance' } as Partial<SearchTuning>]) {
      const out = await hybridSearch(db, { query: QUERY, include_scoring: true } as SearchInput, provider, CONTEXT, true, null, undefined, undefined, ordinary);
      expect(out.results.length).toBeGreaterThan(0);
      expect(out.results.every(row => row.scoring_breakdown !== undefined && !('cc' in row.scoring_breakdown))).toBe(true);
    }
    db.close();
  });
});
