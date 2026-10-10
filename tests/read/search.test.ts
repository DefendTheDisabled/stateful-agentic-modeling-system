/**
 * Module 4 — Hybrid Search Pipeline Tests
 *
 * Tests: FTS5 search, RRF fusion, gatekeeper, type boost, filters, scoring breakdown
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { hybridSearch, normalizeBM25 } from '../../src/read/search.js';
import type { SearchTuning, SearchTrace, DeliveredEntryState } from '../../src/read/search.js';
import { samsDebug } from '../../src/core/debug.js';
import type { EmbeddingProvider, SearchInput } from '../../src/types.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SamsConfig } from '../../src/plugin/config.js';
import {
  K_FTS, K_VECTOR, K_IMPORTANCE,
  TYPE_BOOSTS,
  RELEVANCE_GATEKEEPER_THRESHOLD,
  SEARCH_KEYWORD_RULE, SEARCH_DISTINCTIVE_CEILING,
} from '../../src/constants.js';

// A reported skip, never a return from an already-running vector test. Each running
// vector test also asserts its own extension/table/rows, so this probe cannot mask
// failure to load vec0 in the database actually searched.
const vecProbe = createTestDb();
const vectorTest = test.skipIf(!vecProbe.vecAvailable);
if (!vecProbe.vecAvailable) console.warn('CP-stm-080 required vector tests skipped: sqlite-vec could not load');
cleanupDb(vecProbe.db);

let db: Database;
let vecAvailable: boolean;

beforeAll(() => {
  const result = createTestDb();
  db = result.db;
  vecAvailable = result.vecAvailable;

  seedProjectMeta(db);
  seedEntries(db, GOLDEN_ENTRIES);
});

afterAll(() => {
  cleanupDb(db);
});

describe('FTS5 keyword search', () => {
  test('basic keyword search returns matching entries', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 10,
    });

    expect(result.results.length).toBeGreaterThan(0);
    // Entries about depositions should appear
    const entryIds = result.results.map(r => r.entry_id);
    // test-entry-003, 006, 008, 011 all mention depositions
    expect(entryIds.some(id => ['test-entry-003', 'test-entry-006', 'test-entry-008', 'test-entry-011'].includes(id))).toBe(true);
  });

  test('query sanitization prevents FTS5 crash', async () => {
    // Special characters that would crash FTS5 parser
    const result = await hybridSearch(db, {
      query: 'depositions AND "test" NOT (something)',
      max_results: 5,
    });

    // Should not throw, should return results or empty
    expect(result).toBeDefined();
    expect(result.results).toBeDefined();
  });

  test('empty sanitized query returns empty results', async () => {
    // All stop words
    const result = await hybridSearch(db, {
      query: 'the and or but in on at to for of',
      max_results: 5,
    });

    expect(result.results.length).toBe(0);
    expect(result.total_matches).toBe(0);
    expect(result).not.toHaveProperty('query_expanded');
  });

  test('FTS5 field weights affect ranking — title match > content match', async () => {
    const result = await hybridSearch(db, {
      query: 'privilege log',
      max_results: 5,
    });

    // test-entry-013 has "privilege log" in title — should rank highly
    if (result.results.length > 0) {
      const topEntryIds = result.results.slice(0, 3).map(r => r.entry_id);
      expect(topEntryIds).toContain('test-entry-013');
    }
  });
});

describe('CP-050: sams_search_max_results from config (1d)', () => {
  const cfg = (over: Partial<SamsConfig>): SamsConfig => ({ ...CONFIG_DEFAULTS, ...over });

  test('config cap applies when per-call max_results is omitted', async () => {
    // 'depositions' matches multiple GOLDEN entries. With config limit 2 and NO per-call
    // override, results are capped at 2 — proving the threaded config governs, not the
    // constant default (10) or a project_meta read (removed).
    const limited = await hybridSearch(
      db, { query: 'depositions' }, undefined, undefined, vecAvailable, undefined,
      cfg({ sams_search_max_results: 2 }),
    );
    expect(limited.results.length).toBeLessThanOrEqual(2);
    // total_matches is the pre-limit count — proves the cap actually truncated.
    expect(limited.total_matches).toBeGreaterThan(2);
  });

  test('per-call max_results overrides the config cap', async () => {
    const r = await hybridSearch(
      db, { query: 'depositions', max_results: 1 }, undefined, undefined, vecAvailable, undefined,
      cfg({ sams_search_max_results: 5 }),
    );
    expect(r.results.length).toBeLessThanOrEqual(1);
  });
});

describe('RRF fusion', () => {
  test('RRF score is sum of 1/(K+rank) contributions', async () => {
    const result = await hybridSearch(db, {
      query: 'discovery depositions schedule',
      max_results: 13,
      include_scoring: true,
    });

    expect(result.results.length).toBeGreaterThan(0);

    for (const r of result.results) {
      if (r.scoring_breakdown) {
        const breakdown = r.scoring_breakdown;
        // Each contribution should be within expected bounds
        if (breakdown.fts_contribution > 0) {
          // FTS contribution: 1/(K_FTS + rank), max is 1/(60+1) ≈ 0.0164
          expect(breakdown.fts_contribution).toBeLessThanOrEqual(1 / (K_FTS + 1) + 0.001);
          expect(breakdown.fts_contribution).toBeGreaterThan(0);
        }
        if (breakdown.importance_score_contribution > 0) {
          // Importance contribution: 1/(K_IMPORTANCE + rank), max is 1/(120+1) ≈ 0.0083
          expect(breakdown.importance_score_contribution).toBeLessThanOrEqual(1 / (K_IMPORTANCE + 1) + 0.001);
        }
      }
    }
  });

  test('type boost multiplier applied correctly', async () => {
    const result = await hybridSearch(db, {
      query: 'breach contract theory',
      max_results: 13,
      include_scoring: true,
    });

    for (const r of result.results) {
      if (r.scoring_breakdown) {
        const expectedBoost = TYPE_BOOSTS[r.type as keyof typeof TYPE_BOOSTS] ?? 1.0;
        expect(r.scoring_breakdown.type_boost).toBe(expectedBoost);
      }
    }
  });

  test('content_gate is null in search scoring breakdown', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
      include_scoring: true,
    });

    for (const r of result.results) {
      if (r.scoring_breakdown) {
        // Search path has NO content gate (§6.2)
        expect(r.scoring_breakdown.content_gate).toBeNull();
      }
    }
  });

  test('results sorted by final_score DESC', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 13,
    });

    for (let i = 1; i < result.results.length; i++) {
      expect(result.results[i].score!).toBeLessThanOrEqual(result.results[i - 1].score!);
    }
  });
});

describe('Relevance gatekeeper', () => {
  test('entries with FTS5 keyword match pass gatekeeper', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 13,
    });

    // All entries that matched FTS5 should pass gatekeeper
    // (keyword_match = 1 automatically passes)
    expect(result.results.length).toBeGreaterThan(0);
  });

  // The former toBeDefined-only foundational-bypass test is replaced by the
  // named positive/negative CP-stm-080 vector test below (there is no bypass).
});

describe('Search filters', () => {
  test('filter by type', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      type: 'observation',
      max_results: 10,
    });

    for (const r of result.results) {
      expect(r.type).toBe('observation');
    }
  });

  test('filter by section', async () => {
    const result = await hybridSearch(db, {
      query: 'strategy',
      section: 'decisions',
      max_results: 10,
    });

    for (const r of result.results) {
      expect(r.section).toBe('decisions');
    }
  });

  test('filter by epistemic_status', async () => {
    const result = await hybridSearch(db, {
      query: 'breach contract',
      epistemic_status: ['hypothesis'],
      max_results: 10,
    });

    // All results should be hypotheses
    for (const r of result.results) {
      // Check via DB since SearchResult doesn't include epistemic_status directly
      const entry = db.query<{ epistemic_status: string }, [string]>(
        'SELECT epistemic_status FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.epistemic_status).toBe('hypothesis');
      }
    }
  });

  test('filter by subject_type and subject_id', async () => {
    const result = await hybridSearch(db, {
      query: 'delays depositions',
      subject_type: 'agent',
      subject_id: 'opposing-counsel-blake',
      max_results: 10,
    });

    // Should only return entries about opposing-counsel-blake
    for (const r of result.results) {
      const entry = db.query<{ subject_type: string; subject_id: string }, [string]>(
        'SELECT subject_type, subject_id FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.subject_type).toBe('agent');
        expect(entry.subject_id).toBe('opposing-counsel-blake');
      }
    }
  });

  test('filter by since timestamp', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      since: '2026-03-05T00:00:00',
      max_results: 10,
    });

    // All results should have modified_at >= since
    for (const r of result.results) {
      const entry = db.query<{ modified_at: string }, [string]>(
        'SELECT modified_at FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.modified_at >= '2026-03-05T00:00:00').toBe(true);
      }
    }
  });

  test('include_archived shows superseded entries', async () => {
    // First, supersede an entry
    db.query<null, [string, string]>(
      `UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?`
    ).run('2026-03-06T12:00:00', 'test-entry-007');

    const resultWithout = await hybridSearch(db, {
      query: 'arbitration jury trial',
      include_archived: false,
      max_results: 13,
    });

    const resultWith = await hybridSearch(db, {
      query: 'arbitration jury trial',
      include_archived: true,
      max_results: 13,
    });

    // Restore entry
    db.query<null, [string]>(
      `UPDATE state_entries SET invalid_at = NULL WHERE entry_id = ?`
    ).run('test-entry-007');

    // With archived should potentially include more
    expect(resultWith.total_matches).toBeGreaterThanOrEqual(resultWithout.total_matches);
  });

  test('max_results limits output', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions discovery',
      max_results: 3,
    });

    expect(result.results.length).toBeLessThanOrEqual(3);
  });
});

describe('Scoring breakdown', () => {
  test('scoring breakdown included when include_scoring=true', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
      include_scoring: true,
    });

    for (const r of result.results) {
      expect(r.scoring_breakdown).toBeDefined();
      expect(r.scoring_breakdown!.final_score).toBeGreaterThan(0);
      expect(r.scoring_breakdown!.project_multiplier).toBe(1.0);
      expect(r.scoring_breakdown!.content_gate).toBeNull(); // Search path, no content gate
    }
  });

  test('scoring breakdown not included when include_scoring=false', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
      include_scoring: false,
    });

    for (const r of result.results) {
      expect(r.scoring_breakdown).toBeUndefined();
    }
  });

  test('final_score equals score field in result', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
      include_scoring: true,
    });

    for (const r of result.results) {
      if (r.scoring_breakdown) {
        expect(Math.abs(r.score! - r.scoring_breakdown.final_score)).toBeLessThan(0.0001);
      }
    }
  });
});

describe('BM25 normalization', () => {
  test('normalizeBM25 converts negative BM25 to [0,1) range', () => {
    // FTS5 BM25 scores are negative; more negative = better match
    expect(normalizeBM25(-5.0)).toBeGreaterThan(0);
    expect(normalizeBM25(-5.0)).toBeLessThan(1);

    // More negative = higher normalized score
    expect(normalizeBM25(-10.0)).toBeGreaterThan(normalizeBM25(-5.0));

    // Zero BM25 = zero normalized (Math.tanh(-0) = -0, normalize to 0)
    expect(normalizeBM25(0)).toBeCloseTo(0, 10);
  });
});

describe('Post-RRF modifiers', () => {
  test('negative feedback dampens score', async () => {
    // Set high negative feedback on test-entry-013
    const originalCount = db.query<{ negative_feedback_count: number }, [string]>(
      'SELECT negative_feedback_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-013')!.negative_feedback_count;

    db.query<null, [string]>(
      'UPDATE state_entries SET negative_feedback_count = 5 WHERE entry_id = ?'
    ).run('test-entry-013');

    const result = await hybridSearch(db, {
      query: 'privilege log production',
      max_results: 13,
      include_scoring: true,
    });

    // Restore
    db.query<null, [number, string]>(
      'UPDATE state_entries SET negative_feedback_count = ? WHERE entry_id = ?'
    ).run(originalCount, 'test-entry-013');

    // Entry should have negative_feedback_count reflected in breakdown
    const entry013 = result.results.find(r => r.entry_id === 'test-entry-013');
    if (entry013?.scoring_breakdown) {
      expect(entry013.scoring_breakdown.negative_feedback_count).toBe(5);
    }
  });
});

describe('Search with embedding provider', () => {
  test('search works with mock embedding provider', async () => {
    const provider = new MockEmbeddingProvider();

    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
    }, provider);

    // Should still return results even if vec0 isn't available
    // (graceful degradation to FTS5-only)
    expect(result).toBeDefined();
    expect(result.results).toBeDefined();
  });

  test('search works without embedding provider', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
    }, null);

    expect(result.results.length).toBeGreaterThan(0);
  });

  // CP-062 §10.4 preservation. The case above passes a null PROVIDER, i.e. none
  // is configured. CP-062's actual degradation mode is different and was not
  // covered: the provider is PRESENT and live, and returns null/all-null under
  // realm-busy, realm-terminal, or ownership-stall conditions. State search must
  // omit the vector path and still return lexical/FTS results.
  test('CP-062: a present-but-degraded provider still returns lexical/FTS results', async () => {
    const degraded: EmbeddingProvider = {
      dimensions: 768,
      modelId: 'cp062-degraded-fixture',
      embedDocument: async () => null,
      embedQuery: async () => null,
    };

    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 5,
      include_scoring: true,
    }, degraded);

    expect(result.results.length).toBeGreaterThan(0);
    // Substantive, not vacuous. An earlier version asserted
    // `r.match_type !== 'vector'`, but SearchResult has no `match_type` — that
    // field belongs to FileSearchResult — so the comparison was
    // `undefined !== 'vector'`, trivially true and incapable of failing. Bun
    // does not typecheck, so it passed; only `tsc --noEmit` caught it.
    // `vector_contribution` is the real signal that the vector branch was omitted.
    for (const entry of result.results) {
      expect(entry.scoring_breakdown?.vector_contribution ?? 0).toBe(0);
    }
  });
});

describe('Search result fields', () => {
  test('results contain all required fields', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 3,
    });

    for (const r of result.results) {
      expect(r.entry_id).toBeDefined();
      expect(r.type).toBeDefined();
      expect(r.content).toBeDefined();
      expect(typeof r.score).toBe('number');
      expect(r.highlight).toBeDefined();
      expect(r.project_id).toBeDefined();
      expect(typeof r.confidence).toBe('number');
      expect(typeof r.staleness_days).toBe('number');
    }
  });

  test('highlight contains query terms', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      max_results: 3,
    });

    for (const r of result.results) {
      // Highlight should contain the search term (possibly bolded)
      const highlightLower = r.highlight!.toLowerCase();
      expect(highlightLower.includes('deposition')).toBe(true);
    }
  });

  test('query_expanded is structurally absent in query mode', async () => {
    const result = await hybridSearch(db, {
      query: 'test query',
      max_results: 1,
    });

    expect(result).not.toHaveProperty('query_expanded');
  });
});

describe('Performance', () => {
  test('search completes within 50ms with test data', async () => {
    const start = performance.now();
    await hybridSearch(db, {
      query: 'depositions discovery schedule',
      max_results: 10,
    });
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(50);
  });
});

// ─── CP-012: Query-optional mode tests ──────────────────────

describe('Query-optional mode (CP-012)', () => {
  test('returns entries when query is omitted (undefined)', async () => {
    const result = await hybridSearch(db, {
      max_results: 5,
    });

    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results.length).toBeLessThanOrEqual(5);
  });

  test('returns entries when query is empty string', async () => {
    const result = await hybridSearch(db, {
      query: '',
      max_results: 5,
    });

    expect(result.results.length).toBeGreaterThan(0);
  });

  test('returns entries when query is whitespace-only', async () => {
    const result = await hybridSearch(db, {
      query: '   ',
      max_results: 5,
    });

    expect(result.results.length).toBeGreaterThan(0);
  });

  test('results ordered by modified_at DESC in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      max_results: 13,
    });

    for (let i = 1; i < result.results.length; i++) {
      const prev = result.results[i - 1];
      const curr = result.results[i];
      // Check entry modified_at via DB (SearchResult doesn't expose modified_at)
      const prevEntry = db.query<{ modified_at: string; entry_id: string }, [string]>(
        'SELECT modified_at, entry_id FROM state_entries WHERE entry_id = ?'
      ).get(prev.entry_id);
      const currEntry = db.query<{ modified_at: string; entry_id: string }, [string]>(
        'SELECT modified_at, entry_id FROM state_entries WHERE entry_id = ?'
      ).get(curr.entry_id);

      if (prevEntry && currEntry) {
        if (prevEntry.modified_at === currEntry.modified_at) {
          expect(prevEntry.entry_id <= currEntry.entry_id).toBe(true);
        } else {
          expect(prevEntry.modified_at >= currEntry.modified_at).toBe(true);
        }
      }
    }
  });

  test('score field is ABSENT (undefined) in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      max_results: 3,
    });

    for (const r of result.results) {
      expect(r.score).toBeUndefined();
    }
  });

  test('highlight field is ABSENT (undefined) in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      max_results: 3,
    });

    for (const r of result.results) {
      expect(r.highlight).toBeUndefined();
    }
  });

  test('scoring_breakdown field is ABSENT in query-omitted mode even with include_scoring', async () => {
    const result = await hybridSearch(db, {
      max_results: 3,
      include_scoring: true,
    });

    for (const r of result.results) {
      expect(r.scoring_breakdown).toBeUndefined();
    }
  });

  test('query_expanded field is ABSENT in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      max_results: 3,
    });

    expect(result).not.toHaveProperty('query_expanded');
  });

  test('total_matches reflects filtered count in query-omitted mode', async () => {
    const allResult = await hybridSearch(db, { max_results: 20 });
    const typeResult = await hybridSearch(db, { type: 'decision', max_results: 20 });

    expect(allResult.total_matches).toBeGreaterThan(0);
    expect(typeResult.total_matches).toBeGreaterThan(0);
    expect(typeResult.total_matches).toBeLessThanOrEqual(allResult.total_matches);
  });

  test('entry metadata fields are always present in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      max_results: 3,
    });

    for (const r of result.results) {
      expect(r.entry_id).toBeDefined();
      expect(r.type).toBeDefined();
      expect(r.content).toBeDefined();
      expect(r.project_id).toBeDefined();
      expect(typeof r.confidence).toBe('number');
      expect(typeof r.staleness_days).toBe('number');
    }
  });

  test('max_results limits output in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      max_results: 2,
    });

    expect(result.results.length).toBeLessThanOrEqual(2);
  });

  test('filter by type in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      type: 'observation',
      max_results: 10,
    });

    expect(result.results.length).toBeGreaterThan(0);
    for (const r of result.results) {
      expect(r.type).toBe('observation');
    }
  });

  test('filter by section in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      section: 'decisions',
      max_results: 10,
    });

    expect(result.results.length).toBeGreaterThan(0);
    for (const r of result.results) {
      expect(r.section).toBe('decisions');
    }
  });

  test('include_archived works in query-omitted mode', async () => {
    // Invalidate an entry
    db.query<null, [string, string]>(
      'UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?'
    ).run('2026-03-06T12:00:00', 'test-entry-007');

    const withoutArchived = await hybridSearch(db, { include_archived: false, max_results: 20 });
    const withArchived = await hybridSearch(db, { include_archived: true, max_results: 20 });

    // Restore
    db.query<null, [string]>(
      'UPDATE state_entries SET invalid_at = NULL WHERE entry_id = ?'
    ).run('test-entry-007');

    expect(withArchived.total_matches).toBeGreaterThanOrEqual(withoutArchived.total_matches);
  });

  test('filter by since in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      since: '2026-03-05T00:00:00',
      max_results: 20,
    });

    for (const r of result.results) {
      const entry = db.query<{ modified_at: string }, [string]>(
        'SELECT modified_at FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.modified_at >= '2026-03-05T00:00:00').toBe(true);
      }
    }
  });
});

// ─── CP-012: New filter parameters ──────────────────────────

describe('New filter parameters (CP-012)', () => {
  // ─── actor_type filter ─────────────────────────
  test('filter by actor_type in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      actor_type: 'user',
      max_results: 10,
    });

    // test-entry-010 has actor_type='user'
    expect(result.results.length).toBe(1);
    expect(result.results[0].entry_id).toBe('test-entry-010');
  });

  test('filter by actor_type=agent in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      actor_type: 'agent',
      max_results: 20,
    });

    // 12 of 13 entries are 'agent' (all except test-entry-010)
    expect(result.results.length).toBe(12);
  });

  test('filter by actor_type in search mode', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      actor_type: 'agent',
      max_results: 10,
    });

    // All results should be from agent actor_type
    for (const r of result.results) {
      const entry = db.query<{ actor_type: string }, [string]>(
        'SELECT actor_type FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.actor_type).toBe('agent');
      }
    }
  });

  // ─── actor_id filter ──────────────────────────
  test('filter by actor_id in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      actor_id: 'Associate-Gemini',
      max_results: 10,
    });

    // test-entry-003 has actor_id='Associate-Gemini'
    expect(result.results.length).toBe(1);
    expect(result.results[0].entry_id).toBe('test-entry-003');
  });

  test('filter by actor_id in search mode', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      actor_id: 'Associate-Gemini',
      max_results: 10,
    });

    for (const r of result.results) {
      const entry = db.query<{ actor_id: string }, [string]>(
        'SELECT actor_id FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.actor_id).toBe('Associate-Gemini');
      }
    }
  });

  // ─── confidence_min filter ────────────────────
  test('filter by confidence_min in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      confidence_min: 0.9,
      max_results: 20,
    });

    // Entries with confidence >= 0.9: 001(0.9), 002(0.98), 006(0.92), 010(0.95), 012(0.92)
    expect(result.results.length).toBe(5);
    for (const r of result.results) {
      expect(r.confidence).toBeGreaterThanOrEqual(0.9);
    }
  });

  test('filter by confidence_min=0.95 in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      confidence_min: 0.95,
      max_results: 20,
    });

    // Entries with confidence >= 0.95: 002(0.98), 010(0.95)
    expect(result.results.length).toBe(2);
    for (const r of result.results) {
      expect(r.confidence).toBeGreaterThanOrEqual(0.95);
    }
  });

  test('filter by confidence_min in search mode', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      confidence_min: 0.9,
      max_results: 10,
    });

    for (const r of result.results) {
      expect(r.confidence).toBeGreaterThanOrEqual(0.9);
    }
  });

  // ─── tags filter ──────────────────────────────
  test('filter by single tag in query-omitted mode', async () => {
    const result = await hybridSearch(db, {
      tags: ['depositions'],
      max_results: 20,
    });

    // Entries with 'depositions' tag: 003, 008
    expect(result.results.length).toBeGreaterThanOrEqual(1);
    for (const r of result.results) {
      const entry = db.query<{ tags: string }, [string]>(
        'SELECT tags FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry && entry.tags) {
        const tags: string[] = JSON.parse(entry.tags);
        expect(tags).toContain('depositions');
      }
    }
  });

  test('filter by multiple tags uses AND semantics', async () => {
    const result = await hybridSearch(db, {
      tags: ['discovery', 'depositions'],
      max_results: 20,
    });

    // Only entries with BOTH 'discovery' AND 'depositions' in tags
    for (const r of result.results) {
      const entry = db.query<{ tags: string }, [string]>(
        'SELECT tags FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry && entry.tags) {
        const tags: string[] = JSON.parse(entry.tags);
        expect(tags).toContain('discovery');
        expect(tags).toContain('depositions');
      }
    }
  });

  test('filter by non-existent tag returns empty results', async () => {
    const result = await hybridSearch(db, {
      tags: ['nonexistent-tag-xyz'],
      max_results: 20,
    });

    expect(result.results.length).toBe(0);
  });

  test('filter by tags in search mode', async () => {
    const result = await hybridSearch(db, {
      query: 'depositions',
      tags: ['depositions'],
      max_results: 10,
    });

    for (const r of result.results) {
      const entry = db.query<{ tags: string }, [string]>(
        'SELECT tags FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry && entry.tags) {
        const tags: string[] = JSON.parse(entry.tags);
        expect(tags).toContain('depositions');
      }
    }
  });

  // ─── Combined filters ────────────────────────
  test('combine actor_type and confidence_min filters', async () => {
    const result = await hybridSearch(db, {
      actor_type: 'agent',
      confidence_min: 0.9,
      max_results: 20,
    });

    // agent AND confidence >= 0.9: 001(0.9), 002(0.98), 006(0.92), 012(0.92)
    // (010 is user, not agent)
    expect(result.results.length).toBe(4);
    for (const r of result.results) {
      expect(r.confidence).toBeGreaterThanOrEqual(0.9);
    }
  });

  test('combine type, actor_id, and tags filters', async () => {
    const result = await hybridSearch(db, {
      actor_id: 'Principal-Opus',
      tags: ['strategy'],
      max_results: 20,
    });

    // Principal-Opus entries with 'strategy' tag: test-entry-001 (strategy, motion-practice, summary-judgment)
    expect(result.results.length).toBeGreaterThanOrEqual(1);
    for (const r of result.results) {
      const entry = db.query<{ actor_id: string; tags: string }, [string]>(
        'SELECT actor_id, tags FROM state_entries WHERE entry_id = ?'
      ).get(r.entry_id);
      if (entry) {
        expect(entry.actor_id).toBe('Principal-Opus');
        const tags: string[] = JSON.parse(entry.tags);
        expect(tags).toContain('strategy');
      }
    }
  });

  test('combine all new filters together', async () => {
    const result = await hybridSearch(db, {
      actor_type: 'agent',
      actor_id: 'Principal-Opus',
      confidence_min: 0.85,
      tags: ['strategy'],
      max_results: 20,
    });

    // Principal-Opus, agent, confidence >= 0.85, has 'strategy' tag
    // test-entry-001: agent, Principal-Opus, 0.90, tags=[strategy, motion-practice, summary-judgment] ✓
    expect(result.results.length).toBeGreaterThanOrEqual(1);
    for (const r of result.results) {
      expect(r.confidence).toBeGreaterThanOrEqual(0.85);
    }
  });

  test('new filters work with existing filters', async () => {
    const result = await hybridSearch(db, {
      type: 'decision',
      actor_type: 'agent',
      confidence_min: 0.85,
      max_results: 20,
    });

    for (const r of result.results) {
      expect(r.type).toBe('decision');
      expect(r.confidence).toBeGreaterThanOrEqual(0.85);
    }
  });
});

// ─── CP-070 B-04: search quarantines physically-retained inactive rows ───────

describe('CP-070: search excludes inactive rows from results, counts, and ranking', () => {
  let sDb: Database;
  let sVecAvailable: boolean;
  const sCtx = { session_index: 25, current_phase: null, project_id: 'test-project' };

  function seedRaw(target: Database, entryId: string, type: string, content: string): number {
    return Number(target.query<{ id: number }, [string, string, string, string]>(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type,
        confidence, epistemic_status, injection_priority, storage_strength,
        retrieval_strength, access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES (?, ?, ?, ?, 'decisions', 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE',
                1.0, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
      RETURNING id
    `).get(entryId, type, `Title ${entryId}`, content)!.id);
  }

  beforeAll(() => {
    const created = createTestDb();
    sDb = created.db;
    sVecAvailable = created.vecAvailable;
    seedProjectMeta(sDb);
    // Identical content across active and retired rows, so any leak is attributable to the
    // active-type boundary rather than to relevance.
    const content = 'Zephyr quarantine deposition scheduling strategy';
    seedRaw(sDb, 'srch-active-1', 'decision', content);
    seedRaw(sDb, 'srch-active-2', 'observation', content);
    seedRaw(sDb, 'srch-retired-1', 'context_consolidated', content);
  });

  afterAll(() => {
    cleanupDb(sDb);
  });

  test('positive control: the retired row is physically present', () => {
    const raw = sDb.query<{ c: number }, []>(
      `SELECT COUNT(*) AS c FROM state_entries WHERE type = 'context_consolidated'`,
    ).get()!;
    expect(raw.c).toBe(1); // a zero here would make every exclusion below vacuous
  });

  test('metadata-only search excludes the retired row from results AND total_matches', async () => {
    const result = await hybridSearch(sDb, { max_results: 50 }, null, sCtx, false, null);
    const ids = result.results.map(r => r.entry_id);

    expect(ids).toContain('srch-active-1');
    expect(ids).toContain('srch-active-2');
    expect(ids).not.toContain('srch-retired-1');
    // The COUNT query carries the same predicate, so the retired row cannot inflate the total.
    expect(result.total_matches).toBe(2);
  });

  test('keyword search excludes the retired row while active matches still rank', async () => {
    const result = await hybridSearch(
      sDb, { query: 'zephyr quarantine deposition', max_results: 50 }, null, sCtx, false, null,
    );
    const ids = result.results.map(r => r.entry_id);

    expect(ids.length).toBeGreaterThan(0);
    expect(ids).toContain('srch-active-1');
    expect(ids).not.toContain('srch-retired-1');
    expect(result.results.every(r => (r.type as string) !== 'context_consolidated')).toBe(true);
  });

  test('an inactive type filter returns no semantic result rather than physical access', async () => {
    const result = await hybridSearch(
      sDb, { type: 'context_consolidated' as any, max_results: 50 }, null, sCtx, false, null,
    );
    expect(result.results).toEqual([]);
    expect(result.total_matches).toBe(0);
  });

  test('an inactive type filter is refused on the keyword path too', async () => {
    const result = await hybridSearch(
      sDb,
      { query: 'zephyr quarantine', type: 'context_consolidated' as any, max_results: 50 },
      null, sCtx, false, null,
    );
    expect(result.results).toEqual([]);
    expect(result.total_matches).toBe(0);
  });

  test('an active type filter still returns its rows (positive control)', async () => {
    const result = await hybridSearch(sDb, { type: 'decision', max_results: 50 }, null, sCtx, false, null);
    const ids = result.results.map(r => r.entry_id);
    expect(ids).toContain('srch-active-1');
    expect(ids).not.toContain('srch-active-2'); // observation, correctly filtered by type
    expect(result.total_matches).toBe(1);
  });

  vectorTest('inactive vectors cannot saturate top-k or consume the active vector rank', async () => {
    expect(sVecAvailable).toBe(true);
    expect(sDb.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    expect(sDb.query('SELECT name FROM sqlite_master WHERE name = ?').get('vec_state_entries')).toEqual({ name: 'vec_state_entries' });

    const queryVector = new Float32Array(768);
    queryVector[0] = 1;
    // Five inactive vectors are exact matches. max_results:1 gives ordinary overfetch k=3, so the
    // pre-remediation query returned only retired rows and starved the active vector completely.
    for (let i = 0; i < 5; i++) {
      const id = seedRaw(sDb, `vec-retired-${i}`, 'context_consolidated', `retired vector body ${i}`);
      sDb.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)')
        .run(id, queryVector);
    }
    const activeVector = new Float32Array(768);
    activeVector[0] = 0.9;
    activeVector[1] = Math.sqrt(1 - 0.9 ** 2);
    const activeId = seedRaw(sDb, 'vec-active-after-saturation', 'observation', 'active vector-only body');
    sDb.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)')
      .run(activeId, activeVector);

    expect(sDb.query('SELECT rowid FROM vec_state_entries WHERE rowid = ?').get(activeId)).toEqual({ rowid: activeId });
    expect(Array.from(activeVector).reduce((sum, x) => sum + x * x, 0)).toBeCloseTo(1, 6);
    const provider = new MockEmbeddingProvider();
    provider.registerQueryEmbedding('semantically unrelated lexical query', queryVector);
    const result = await hybridSearch(
      sDb,
      { query: 'semantically unrelated lexical query', max_results: 1, include_scoring: true },
      provider,
      sCtx,
      true,
      null,
    );

    expect(result.results).toHaveLength(1);
    expect(result.results[0].entry_id).toBe('vec-active-after-saturation');
    expect(result.results[0].scoring_breakdown!.vector_contribution)
      .toBeCloseTo(1 / (K_VECTOR + 1), 10); // active ranks are rebuilt after quarantine
  });
});

// ─── since bound against production-form timestamps ─────────
// GOLDEN_ENTRIES store ISO 'T' timestamps, but production stores SQLite UTC text
// ('YYYY-MM-DD HH:MM:SS'). Raw ISO bounds compared correctly only against the 'T'
// fixture, which is how the text-comparison defect went unseen (state-model:890).

describe('since bound against SQLite UTC timestamps', () => {
  let sDb: Database;
  const ON_OR_AFTER_MARCH_5 = ['test-entry-001', 'test-entry-004', 'test-entry-006', 'test-entry-008', 'test-entry-011'];
  const ids = (output: { results: { entry_id: string }[] }) => output.results.map(r => r.entry_id).sort();

  beforeAll(() => {
    sDb = createTestDb().db;
    seedProjectMeta(sDb);
    seedEntries(sDb, GOLDEN_ENTRIES.map(e => ({
      ...e,
      created_at: e.created_at.replace('T', ' '),
      modified_at: e.modified_at.replace('T', ' '),
    })));
  });

  afterAll(() => {
    cleanupDb(sDb);
  });

  test('date, date-time, Z and offset forms select the same UTC window', async () => {
    for (const since of ['2026-03-05', '2026-03-05T00:00:00', '2026-03-05T00:00:00Z', '2026-03-04T19:00:00-05:00']) {
      const result = await hybridSearch(sDb, { since, max_results: 20 });
      expect(ids(result)).toEqual(ON_OR_AFTER_MARCH_5);
    }
  });

  test('an offset is converted to UTC before comparison', async () => {
    // 06:00 at UTC-5 is 11:00 UTC: 004 (11:00) stays; 001 and 011 (10:30) drop out
    const result = await hybridSearch(sDb, { since: '2026-03-05T06:00:00-05:00', max_results: 20 });
    expect(ids(result)).toEqual(['test-entry-004', 'test-entry-006', 'test-entry-008']);
  });

  test('query mode applies the converted bound', async () => {
    const result = await hybridSearch(sDb, { query: 'depositions', since: '2026-03-05T00:00:00Z', max_results: 20 });
    const found = result.results.map(r => r.entry_id);
    expect(found).toContain('test-entry-011');
    expect(found).not.toContain('test-entry-003');
  });

  test('an unparseable since rejects with an error naming the parameter', async () => {
    await expect(hybridSearch(sDb, { since: 'last week' })).rejects.toThrow(/since/);
  });
});

// ─── CP-stm-080: production-path discriminating fixtures ───────────────────

describe('CP-stm-080: cosine, eligibility, keyword rules and trace', () => {
  let vdb: Database;
  let provider: MockEmbeddingProvider;
  let trace: SearchTrace;
  const ctx = { session_index: 25, current_phase: null, project_id: 'cp080-fixture' };
  const queryVector = unitVector(1);

  function unitVector(cosine: number): Float32Array {
    const vector = new Float32Array(768);
    vector[0] = cosine;
    vector[1] = Math.sqrt(1 - cosine * cosine);
    expect(Array.from(vector).reduce((sum, x) => sum + x * x, 0)).toBeCloseTo(1, 6);
    return vector;
  }

  function seed(
    id: string, content: string, vector?: Float32Array,
    options: { type?: string; invalid?: boolean; foundational?: boolean; title?: string; section?: string } = {},
  ): number {
    const rowid = Number(vdb.query<{ id: number }, (string | number | null)[]>(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type, confidence,
        epistemic_status, injection_priority, storage_strength, retrieval_strength,
        foundational, invalid_at, created_at, modified_at
      ) VALUES (?, ?, ?, ?, ?, 'agent', 0.8, 'verified', 'SEARCH_AVAILABLE', 1, 1,
                ?, ?, datetime('now'), datetime('now')) RETURNING id
    `).get(id, options.type ?? 'observation', options.title ?? id, content,
      options.section ?? 'fixtures', options.foundational ? 1 : 0,
      options.invalid ? '2026-03-01 00:00:00' : null)!.id);
    if (vector) {
      vdb.query('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(rowid, vector);
      assertVector(id);
    }
    return rowid;
  }

  function assertVector(id: string): void {
    expect(vdb.query(`SELECT se.entry_id FROM vec_state_entries vse
      JOIN state_entries se ON se.id = vse.rowid WHERE se.entry_id = ?`).get(id)).toEqual({ entry_id: id });
  }

  function ids(output: { results: { entry_id: string }[] }): string[] {
    return output.results.map(row => row.entry_id);
  }

  function candidate(id: string) {
    const row = trace.candidates.find(row => row.entry_id === id);
    expect(row).toBeDefined();
    return row!;
  }

  async function search(query: string, tuning: Partial<SearchTuning> = {}, input: Partial<SearchInput> = {}) {
    provider.registerQueryEmbedding(query, queryVector);
    return hybridSearch(vdb, { query, max_results: 20, include_scoring: true, ...input },
      provider, ctx, true, null, undefined, undefined, { ...tuning, trace: value => { trace = value; } });
  }

  // All tests in this group require vec0 even when they deliberately disable its
  // search arm: known physical vectors discriminate missing from merely unmeasured.
  beforeEach(() => {
    const created = createTestDb();
    vdb = created.db;
    provider = new MockEmbeddingProvider();
    expect(created.vecAvailable).toBe(true);
    expect(vdb.query('SELECT vec_version() AS version').get()).toMatchObject({ version: expect.any(String) });
    expect(vdb.query('SELECT name FROM sqlite_master WHERE name = ?').get('vec_state_entries')).toEqual({ name: 'vec_state_entries' });
    seedProjectMeta(vdb, ctx.project_id);
  });

  afterEach(() => { cleanupDb(vdb); });

  vectorTest('C7: the physical-vector assertion distinguishes a stored named vector from a missing one', () => {
    seed('assertion-present', 'aubergine specimen', unitVector(0.9));
    seed('assertion-missing', 'botanical specimen');
    expect(() => assertVector('assertion-present')).not.toThrow();
    expect(() => assertVector('assertion-missing')).toThrow();
  });

  vectorTest('C1: vector-only above/equal/below targets have opposite gate membership', async () => {
    seed('cosine-above', 'aubergine specimen', unitVector(0.501));
    seed('cosine-equal', 'botanical specimen', unitVector(0.5));
    seed('cosine-below', 'celadon specimen', unitVector(0.499));
    const result = await search('unshared vocabulary', { gateThreshold: 0.5 });
    expect(ids(result)).toContain('cosine-above');
    expect(ids(result)).toContain('cosine-equal');
    expect(ids(result)).not.toContain('cosine-below');
    assertVector('cosine-below');
    expect(candidate('cosine-equal').semantic_similarity).toBe(0.5);
    for (const id of ['cosine-above', 'cosine-equal', 'cosine-below']) {
      expect(candidate(id).keyword_match).toBe(false);
      expect(candidate(id).trigger_match).toBe(false);
      expect(candidate(id).has_vector).toBe(true);
    }
    expect(candidate('cosine-below').admitted).toBe(false);
  });

  vectorTest('C1/C5: measured positive and negative cosine equal the independent dot product', async () => {
    const positive = unitVector(0.6);
    const negative = unitVector(-0.6);
    seed('conversion-positive', 'aubergine specimen', positive);
    seed('conversion-negative', 'botanical specimen', negative);
    const result = await search('unshared vocabulary', { gateThreshold: -0.9 });
    for (const [id, document] of [['conversion-positive', positive], ['conversion-negative', negative]] as const) {
      const row = result.results.find(row => row.entry_id === id)!;
      expect(row).toBeDefined();
      const dot = Array.from(document).reduce((sum, x, i) => sum + x * queryVector[i], 0);
      expect(Math.abs(row.scoring_breakdown!.semantic_similarity! - dot)).toBeLessThan(1e-6);
      expect(row.scoring_breakdown!.keyword_match).toBe(false);
      expect(row.scoring_breakdown!.trigger_match).toBe(false);
    }
  });

  vectorTest('C5: named no-vector keyword target has null similarity, not a fabricated cosine', async () => {
    seed('null-keyword', 'meteorology atlas');
    seed('semantic-anchor', 'aubergine specimen', unitVector(0.9));
    const result = await search('meteorology');
    const row = result.results.find(row => row.entry_id === 'null-keyword')!;
    expect(row).toBeDefined();
    expect(row.scoring_breakdown!.semantic_similarity).toBeNull();
    expect(row.scoring_breakdown!.keyword_match).toBe(true);
    expect(row.scoring_breakdown!.trigger_match).toBe(false);
    expect(candidate('null-keyword').has_vector).toBeNull(); // K0 does not inspect vector presence
  });

  vectorTest('C7: foundational positive is admitted but an importance-eligible negative has no bypass', async () => {
    seed('foundation-positive', 'aubergine specimen', unitVector(0.8), { foundational: true });
    seed('foundation-negative', 'botanical specimen', unitVector(0.2), { foundational: true });
    const result = await search('unshared vocabulary', { gateThreshold: 0.5 });
    expect(ids(result)).toContain('foundation-positive');
    expect(ids(result)).not.toContain('foundation-negative');
    expect(candidate('foundation-negative').importance_rank).not.toBeNull();
    expect(candidate('foundation-negative').keyword_match).toBe(false);
    expect(candidate('foundation-negative').trigger_match).toBe(false);
    assertVector('foundation-negative');
  });

  vectorTest('C1b: superseded nearer vectors cannot consume valid ranks; archives explicitly can', async () => {
    for (let i = 0; i < 5; i++) {
      seed(`predecessor-${i}`, 'aubergine specimen', unitVector(0.99 - i / 1000), { invalid: true });
    }
    seed('current-successor', 'botanical specimen', unitVector(0.9));
    const ordinary = await search('unshared vocabulary', { gateThreshold: 0.5 }, { max_results: 1 });
    expect(ids(ordinary)).toEqual(['current-successor']);
    expect(candidate('current-successor').vec_rank).toBe(1);
    expect(trace.excluded_invalid_vector_count).toBe(5);
    expect(trace.candidates.some(row => row.entry_id.startsWith('predecessor-'))).toBe(false);
    const archived = await search('unshared vocabulary', { gateThreshold: 0.5 }, { max_results: 1, include_archived: true });
    expect(ids(archived)).toEqual(['predecessor-0']);
    expect(candidate('predecessor-0').vec_rank).toBe(1);
    expect(candidate('current-successor').vec_rank).toBeNull();
    expect(trace.excluded_invalid_vector_count).toBe(0);
    assertVector('current-successor');
  });

  vectorTest('C6: excluded invalid-vector count is the active eligibility population, independent of geometry', async () => {
    seed('near-invalid', 'aubergine specimen', unitVector(0.999), { invalid: true });
    seed('retired-invalid', 'botanical specimen', unitVector(0.9995), { type: 'context_consolidated', invalid: true });
    seed('eligible-a', 'celadon specimen', unitVector(0.9));
    seed('eligible-b', 'damask specimen', unitVector(0.8));
    seed('eligible-c', 'ecru specimen', unitVector(0.7));
    seed('far-invalid-a', 'flax specimen', unitVector(0.1), { invalid: true });
    seed('far-invalid-b', 'garnet specimen', unitVector(-0.2), { invalid: true });
    await search('unshared vocabulary', { gateThreshold: 0.5 }, { max_results: 1 });
    expect(candidate('eligible-a').vec_rank).toBe(1);
    expect(trace.excluded_invalid_vector_count).toBe(3); // not nearest-prefix 1, or 4 including the retired row
    provider.registerQueryEmbedding('alternate vocabulary', unitVector(0));
    await hybridSearch(vdb, { query: 'alternate vocabulary', max_results: 1 }, provider, ctx, true, null,
      undefined, undefined, { gateThreshold: 0.5, trace: value => { trace = value; } });
    expect(candidate('eligible-c').vec_rank).toBe(1);
    expect(trace.excluded_invalid_vector_count).toBe(3); // different geometry; unchanged eligibility population
  });

  vectorTest('C1b: resolved non-10 budget inflates the exclusion union once, including retired-plus-invalid overlap', async () => {
    seed('budget-invalid-a', 'aubergine specimen', unitVector(0.999), { invalid: true });
    seed('budget-invalid-b', 'botanical specimen', unitVector(0.998), { invalid: true });
    seed('budget-retired-invalid', 'celadon specimen', unitVector(1), { type: 'context_consolidated', invalid: true });
    for (let i = 0; i < 6; i++) seed(`budget-eligible-${i}`, 'damask specimen', unitVector(0.95 - i / 100));
    const original = vdb.query.bind(vdb);
    const budgets: number[][] = [];
    const sqlSpy = spyOn(vdb, 'query').mockImplementation((sql: string) => {
      const statement = original(sql);
      if (sql.includes('SELECT nearest.rowid')) return { all: (...args: any[]) => {
        budgets.push([args[1], args[2]]);
        return statement.all(...args);
      } } as any;
      return statement;
    });
    try {
      await search('unshared vocabulary', { gateThreshold: 0.5 }, { max_results: 2 });
      expect(budgets).toEqual([[9, 6]]); // M=6 plus three excluded rows, not four
      expect(candidate('budget-eligible-0').vec_rank).toBe(1);
      expect(trace.excluded_invalid_vector_count).toBe(2); // retired invalidation is not an active population member
      await search('unshared vocabulary', { gateThreshold: 0.5 }, { max_results: 2, include_archived: true });
      expect(budgets).toEqual([[9, 6], [7, 6]]); // only the retired row is excluded with archives
      expect(trace.excluded_invalid_vector_count).toBe(0);
      expect(candidate('budget-invalid-a').vec_rank).toBe(1);
    } finally { sqlSpy.mockRestore(); }
  });

  vectorTest('C3: embedQuery receives the exact raw query, without a template or search prefix', async () => {
    seed('raw-target', 'aubergine specimen', unitVector(0.9));
    const query = '  Evening display, dims automatically?!  ';
    const result = await search(query);
    expect(provider.embedQueryCalls).toEqual([query]);
    expect(result).not.toHaveProperty('query_expanded');
    expect(ids(result)).toEqual(['raw-target']);
  });

  function keywordCorpus(): void {
    seed('distinctive-target', 'quasar system', unitVector(0.1));
    seed('ordinary-vector', 'system record', unitVector(0));
    seed('no-vector-strong', 'system system record', undefined, { title: 'system system' });
    seed('no-vector-weak', 'system record');
    for (let i = 0; i < 4; i++) seed(`ordinary-filler-${i}`, 'system record');
    seed('semantic-anchor', 'aubergine specimen', unitVector(0.95));
    seed('neutral-filler', 'botanical specimen');
  }

  for (const rule of ['K1', 'K2'] as const) {
    vectorTest(`C4 ${rule}: distinctive admission and no-vector recall, but ordinary-only vector rejection`, async () => {
      keywordCorpus();
      const baseline = await search('quasar system', { gateThreshold: 0.8, keywordRule: 'K0' });
      const baselineOrdinary = candidate('ordinary-vector');
      const result = await search('quasar system', { gateThreshold: 0.8, keywordRule: rule });
      expect(ids(baseline)).toContain('ordinary-vector');
      expect(ids(result)).toContain('distinctive-target');
      expect(ids(result)).toContain('no-vector-strong');
      expect(ids(result)).not.toContain('ordinary-vector');
      expect(trace.applied_rule).toBe(rule);
      expect(trace.N).toBe(10);
      expect(trace.terms).toEqual([
        { term: 'quasar', df: 1, distinctive: true },
        { term: 'system', df: 8, distinctive: false },
      ]);
      const ordinary = candidate('ordinary-vector');
      expect(ordinary.keyword_match).toBe(false);
      expect(ordinary.trigger_match).toBe(false);
      expect(ordinary.admitted).toBe(false);
      expect(ordinary.has_vector).toBe(true);
      expect(candidate('no-vector-strong').keyword_match).toBe(true);
      expect(candidate('no-vector-strong').has_vector).toBe(false);
      if (rule === 'K1') {
        expect(ordinary.fts_rank).toBe(baselineOrdinary.fts_rank);
        expect(ordinary.in_keyword_list).toBe(true);
      } else {
        expect(ordinary.fts_rank).toBeNull();
        expect(ordinary.in_keyword_list).toBe(false);
        expect(candidate('distinctive-target').fts_rank).toBe(1);
        expect(candidate('no-vector-strong').fts_rank).toBe(2);
        expect(candidate('no-vector-weak').fts_rank).toBe(3);
      }
    });

    vectorTest(`C4 ${rule}: a zero-df rare word prevents common-word K0 fallback`, async () => {
      keywordCorpus();
      const result = await search('system extraterrestrialword', { gateThreshold: 0.8, keywordRule: rule });
      expect(trace.applied_rule).toBe(rule);
      expect(trace.fallback_reason).toBeNull();
      expect(trace.terms.find(term => term.term === 'extraterrestrialword'))
        .toEqual({ term: 'extraterrestrialword', df: 0, distinctive: true });
      expect(ids(result)).not.toContain('ordinary-vector');
      expect(ids(result)).toContain('no-vector-strong');
    });

    vectorTest(`C4 ${rule}: all-common queries fall back to K0`, async () => {
      keywordCorpus();
      const result = await search('system', { gateThreshold: 0.8, keywordRule: rule });
      expect(ids(result)).toContain('ordinary-vector');
      expect(trace.applied_rule).toBe('K0');
      expect(trace.fallback_reason).toBe('no_distinctive_terms');
      expect(candidate('ordinary-vector').keyword_match).toBe(true);
    });

    for (const mode of ['no-provider', 'null-provider', 'vec-disabled', 'empty-vector-search', 'failed-vector-search', 'failed-df', 'failed-presence'] as const) {
      vectorTest(`C4 ${rule}: ${mode} keeps named ordinary-vector keyword recall under K0`, async () => {
        keywordCorpus();
        const query = 'quasar system';
        provider.registerQueryEmbedding(query, queryVector);
        const original = vdb.query.bind(vdb);
        const sqlSpy = (mode === 'empty-vector-search' || mode === 'failed-vector-search' || mode === 'failed-df' || mode === 'failed-presence')
          ? spyOn(vdb, 'query').mockImplementation((sql: string) => {
            if (sql.includes('SELECT nearest.rowid') && mode === 'empty-vector-search') return { all: () => [] } as any;
            if (sql.includes('SELECT nearest.rowid') && mode === 'failed-vector-search') throw new Error('forced vector-search failure');
            if (sql.includes('FROM state_entries_fts f JOIN state_entries') && mode === 'failed-df') throw new Error('forced df failure');
            if (sql.includes('SELECT rowid FROM vec_state_entries WHERE rowid IN') && mode === 'failed-presence') throw new Error('forced presence failure');
            return original(sql);
          }) : null;
        const warn = spyOn(samsDebug, 'warn');
        if (mode === 'null-provider') provider.shouldReturnNull = true;
        try {
          const baseline = await hybridSearch(vdb, { query, max_results: 20, include_scoring: true },
            mode === 'no-provider' ? null : provider, ctx, mode !== 'vec-disabled', null,
            undefined, undefined, { gateThreshold: 0.8, keywordRule: 'K0' });
          const result = await hybridSearch(vdb, { query, max_results: 20, include_scoring: true },
            mode === 'no-provider' ? null : provider, ctx, mode !== 'vec-disabled', null,
            undefined, undefined, { gateThreshold: 0.8, keywordRule: rule, trace: value => { trace = value; } });
          expect(ids(result)).toContain('ordinary-vector');
          expect(result).toEqual(baseline); // complete K0 list/ranks/scoring, not just keyword admission
          expect(trace.requested_rule).toBe(rule);
          expect(trace.applied_rule).toBe('K0');
          expect(candidate('ordinary-vector').keyword_match).toBe(true);
          expect(candidate('ordinary-vector').has_vector).toBe(mode === 'failed-df' || mode === 'failed-presence' ? true : null);
          assertVector('ordinary-vector');
          if (mode === 'failed-df') {
            expect(trace.semantic_arm_operational).toBe(true);
            expect(trace.fallback_reason).toBe('df_error');
            expect(warn.mock.calls.some(call => String(call[1]).includes('document-frequency'))).toBe(true);
          } else if (mode === 'failed-presence') {
            expect(trace.semantic_arm_operational).toBe(true);
            expect(trace.fallback_reason).toBe('vector_presence_error');
            expect(warn.mock.calls.some(call => String(call[1]).includes('vector-presence'))).toBe(true);
          } else {
            expect(trace.semantic_arm_operational).toBe(false);
            expect(trace.fallback_reason).toBe('semantic_unavailable');
            expect(result.results.find(row => row.entry_id === 'ordinary-vector')!.scoring_breakdown!.vector_contribution).toBe(0);
          }
          if (mode === 'vec-disabled') expect(provider.embedQueryCalls).toEqual([]);
        } finally { sqlSpy?.mockRestore(); warn.mockRestore(); }
      });
    }

    vectorTest(`C4 ${rule}: archive eligibility changes results but not the active-population df`, async () => {
      keywordCorpus();
      seed('rare-archive', 'quasar archive', unitVector(0.1), { invalid: true });
      const ordinary = await search('quasar system', { keywordRule: rule, gateThreshold: 0.8 });
      expect(ids(ordinary)).not.toContain('rare-archive');
      expect(trace.terms.find(term => term.term === 'quasar')!.df).toBe(1);
      const archived = await search('quasar system', { keywordRule: rule, gateThreshold: 0.8 }, { include_archived: true });
      expect(ids(archived)).toContain('rare-archive');
      expect(trace.N).toBe(10);
      expect(trace.terms.find(term => term.term === 'quasar')!.df).toBe(1);
    });
  }

  vectorTest('C4 K1: qualification failure independently falls back to the full K0 result', async () => {
    keywordCorpus();
    const baseline = await search('quasar system', { keywordRule: 'K0', gateThreshold: 0.8 });
    const original = vdb.query.bind(vdb);
    const sqlSpy = spyOn(vdb, 'query').mockImplementation((sql: string) => {
      if (sql.includes('SELECT rowid FROM state_entries_fts WHERE')) throw new Error('forced qualification failure');
      if (sql.includes('SELECT rowid FROM vec_state_entries WHERE rowid IN')) throw new Error('unnecessary post-fallback presence query');
      return original(sql);
    });
    const warn = spyOn(samsDebug, 'warn');
    try {
      const result = await search('quasar system', { keywordRule: 'K1', gateThreshold: 0.8 });
      expect(result).toEqual(baseline);
      expect(trace.applied_rule).toBe('K0');
      expect(trace.fallback_reason).toBe('qualification_error');
      expect(candidate('ordinary-vector').keyword_match).toBe(true);
      expect(warn.mock.calls.some(call => String(call[1]).includes('qualification'))).toBe(true);
      expect(sqlSpy.mock.calls.some(([sql]) => sql.includes('SELECT rowid FROM vec_state_entries WHERE rowid IN'))).toBe(false);
    } finally { sqlSpy.mockRestore(); warn.mockRestore(); }
  });

  vectorTest('C4: vec-disabled database without the vec schema uses K0 and truthful uncomputed trace values', async () => {
    seed('schema-free-keyword', 'system record');
    vdb.query('DROP TABLE vec_state_entries').run();
    const original = vdb.query.bind(vdb);
    const sqlSpy = spyOn(vdb, 'query').mockImplementation((sql: string) => {
      if (sql.includes('vec_state_entries') || sql.includes('FROM state_entries_fts f JOIN state_entries')
        || sql.includes('SELECT rowid FROM state_entries_fts WHERE')) throw new Error('non-operational arm did C4 work');
      return original(sql);
    });
    try {
      for (const keywordRule of ['K1', 'K2'] as const) {
        const result = await hybridSearch(vdb, { query: 'system absentterm', include_scoring: true }, provider, ctx, false,
          null, undefined, undefined, { keywordRule, trace: value => { trace = value; } });
        expect(ids(result)).toEqual(['schema-free-keyword']);
        expect(trace.applied_rule).toBe('K0');
        expect(trace.fallback_reason).toBe('semantic_unavailable');
        expect(trace.N).toBeNull();
        expect(trace.terms).toEqual([
          { term: 'system', df: null, distinctive: null }, { term: 'absentterm', df: null, distinctive: null },
        ]);
        expect(trace.excluded_invalid_vector_count).toBeNull();
        expect(candidate('schema-free-keyword').has_vector).toBeNull();
        expect(candidate('schema-free-keyword').semantic_similarity).toBeNull();
        expect(candidate('schema-free-keyword').keyword_match).toBe(true);
      }
      expect(provider.embedQueryCalls).toEqual([]);
    } finally { sqlSpy.mockRestore(); }
  });

  vectorTest('C4 K1: retained FTS credit can coexist with keyword_match false on an admitted semantic result', async () => {
    keywordCorpus();
    vdb.query('UPDATE vec_state_entries SET content_embedding = ? WHERE rowid = (SELECT id FROM state_entries WHERE entry_id = ?)')
      .run(unitVector(0.9), 'ordinary-vector');
    const baseline = await search('quasar system', { gateThreshold: 0.8, keywordRule: 'K0' });
    const before = baseline.results.find(row => row.entry_id === 'ordinary-vector')!.scoring_breakdown!;
    const result = await search('quasar system', { gateThreshold: 0.8, keywordRule: 'K1' });
    const after = result.results.find(row => row.entry_id === 'ordinary-vector')!.scoring_breakdown!;
    expect(after.keyword_match).toBe(false);
    expect(after.semantic_similarity!).toBeGreaterThan(0.8);
    expect(after.fts_contribution).toBe(before.fts_contribution);
    expect(after.fts_contribution).toBeGreaterThan(0);
  });

  function keywordIds(): string[] {
    return trace.candidates.filter(row => row.in_keyword_list)
      .sort((a, b) => a.fts_rank! - b.fts_rank!).map(row => row.entry_id);
  }

  vectorTest('C4 K2: saturated distinctive hits reserve the no-vector K0 member and cap the combined list', async () => {
    for (let i = 0; i < 3; i++) seed(`rare-vector-${i}`, 'quasar atlas', unitVector(0.3 - i / 10),
      { title: i === 0 ? 'quasar quasar quasar' : i === 1 ? 'quasar' : `rare-vector-${i}` });
    seed('reserved-no-vector', 'system system record', undefined, { title: 'system system' });
    for (let i = 0; i < 5; i++) seed(`ordinary-${i}`, 'system record', unitVector(0));
    for (let i = 0; i < 31; i++) seed(`neutral-${i}`, 'botanical specimen');
    await search('quasar system', { keywordRule: 'K0', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds()).toContain('reserved-no-vector');
    expect(candidate('reserved-no-vector').keyword_match).toBe(true);
    await search('quasar system', { keywordRule: 'K2', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds()).toEqual(['rare-vector-0', 'rare-vector-1', 'reserved-no-vector']);
    expect(candidate('reserved-no-vector').admitted).toBe(true);
    expect(candidate('reserved-no-vector').has_vector).toBe(false);
    expect(candidate('rare-vector-2').vec_rank).toBe(3);
    expect(candidate('rare-vector-2').in_keyword_list).toBe(false);
    expect(candidate('rare-vector-2').admitted).toBe(false);
  });

  vectorTest('C4 K2: no-vector ordinary matches outside the K0 list cannot be appended from a wider query', async () => {
    for (let i = 0; i < 3; i++) seed(`ordinary-vector-${i}`, 'system record', unitVector(0.1), { title: 'system system system' });
    seed('outside-no-vector', 'system record');
    seed('outside-filler-a', 'system record');
    seed('outside-filler-b', 'system record');
    for (let i = 0; i < 34; i++) seed(`neutral-${i}`, 'botanical specimen');
    await search('quasar system', { keywordRule: 'K0', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds().sort()).toEqual(['ordinary-vector-0', 'ordinary-vector-1', 'ordinary-vector-2']);
    const result = await search('quasar system', { keywordRule: 'K2', gateThreshold: 0.8 }, { max_results: 1 });
    expect(trace.applied_rule).toBe('K2'); // df = 0 is distinctive, so this is not a K0 fallback
    expect(keywordIds()).toEqual([]);
    expect(ids(result)).not.toContain('outside-no-vector');
  });

  vectorTest('C4 K2: overlap consumes a reservation only once, leaving room for distinctive hits', async () => {
    seed('distinctive-no-vector', 'quasar atlas', undefined, { title: 'quasar quasar quasar' });
    for (let i = 0; i < 3; i++) seed(`rare-vector-${i}`, 'quasar atlas', unitVector(0.1));
    seed('reserved-ordinary', 'system record', undefined, { title: 'system system system' });
    for (let i = 0; i < 5; i++) seed(`ordinary-${i}`, 'system record', unitVector(0.1));
    for (let i = 0; i < 30; i++) seed(`neutral-${i}`, 'botanical specimen');
    await search('quasar system', { keywordRule: 'K0', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds()).toContain('distinctive-no-vector');
    expect(keywordIds()).toContain('reserved-ordinary');
    await search('quasar system', { keywordRule: 'K2', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds()).toHaveLength(3);
    expect(keywordIds()[0]).toBe('distinctive-no-vector');
    expect(keywordIds()[1]).toMatch(/^rare-vector-/);
    expect(keywordIds()[2]).toBe('reserved-ordinary');
    expect(new Set(keywordIds()).size).toBe(3);
    expect(candidate('reserved-ordinary').admitted).toBe(true);
  });

  vectorTest('C4 K2: M=3, R={a}, D=[a,b,c] retains all three positions', async () => {
    seed('overlap-a', 'quasar atlas', undefined, { title: 'quasar quasar quasar' });
    seed('overlap-b', 'quasar atlas', unitVector(0.3), { title: 'quasar' });
    seed('overlap-c', 'quasar atlas', unitVector(0.2));
    for (let i = 0; i < 5; i++) seed(`ordinary-${i}`, 'system record', unitVector(0.1));
    for (let i = 0; i < 32; i++) seed(`neutral-${i}`, 'botanical specimen');
    await search('quasar system', { keywordRule: 'K0', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds()).toEqual(['overlap-a', 'overlap-b', 'overlap-c']);
    await search('quasar system', { keywordRule: 'K2', gateThreshold: 0.8 }, { max_results: 1 });
    expect(keywordIds()).toEqual(['overlap-a', 'overlap-b', 'overlap-c']);
    expect(candidate('overlap-a').has_vector).toBe(false);
    expect(candidate('overlap-c').fts_rank).toBe(3);
  });

  vectorTest('C4 K2: a vector-bearing Q0-only auxiliary row outside every final arm is not fused', async () => {
    for (let i = 0; i < 3; i++) {
      seed(`selected-rare-${i}`, 'quasar atlas', unitVector(0.99 - i / 100));
      vdb.query('UPDATE state_entries SET storage_strength = 5, retrieval_strength = 5, times_derived = 10 WHERE entry_id = ?')
        .run(`selected-rare-${i}`);
    }
    const auxiliary = seed('q0-only-vector', 'system record', unitVector(-0.8), { title: 'system system system system system' });
    vdb.query('UPDATE state_entries SET storage_strength = 0, retrieval_strength = 0 WHERE id = ?').run(auxiliary);
    for (let i = 0; i < 5; i++) seed(`ordinary-${i}`, 'system record', unitVector(0));
    for (let i = 0; i < 31; i++) seed(`neutral-${i}`, 'botanical specimen');
    await search('quasar system', { keywordRule: 'K0', gateThreshold: 0.8 }, { max_results: 1 });
    expect(candidate('q0-only-vector').fts_rank).not.toBeNull();
    expect(candidate('q0-only-vector').vec_rank).toBeNull();
    expect(candidate('q0-only-vector').importance_rank).toBeNull();
    const original = vdb.query.bind(vdb);
    const inspected: number[] = [];
    const sqlSpy = spyOn(vdb, 'query').mockImplementation((sql: string) => {
      const statement = original(sql);
      if (sql.includes('SELECT rowid FROM vec_state_entries WHERE rowid IN')) return { all: (...args: any[]) => {
        inspected.push(...args);
        return statement.all(...args);
      } } as any;
      return statement;
    });
    try {
      await search('quasar system', { keywordRule: 'K2', gateThreshold: 0.8 }, { max_results: 1 });
      expect(trace.applied_rule).toBe('K2');
      expect(inspected).toContain(auxiliary); // really inspected by the auxiliary lookup
      expect(trace.candidates.some(row => row.entry_id === 'q0-only-vector')).toBe(false);
      expect(keywordIds().sort()).toEqual(['selected-rare-0', 'selected-rare-1', 'selected-rare-2']);
      assertVector('q0-only-vector');
    } finally { sqlSpy.mockRestore(); }
  });

  vectorTest('C4: tokenizer frequency counts documents once, excludes invalid/retired rows and includes no-vector rows', async () => {
    for (let i = 0; i < 40; i++) {
      seed(`frequency-${i}`, `${i < 4 ? 'boundary ' : ''}${i < 5 ? 'crowded ' : ''}${i === 0 ? 'runs CP-stm-079 alpha' : 'botanical specimen'}`,
        i === 0 ? unitVector(0.9) : undefined,
        { title: i === 0 ? 'alpha' : `record-${i}`, section: i === 0 ? 'alpha' : 'fixtures' });
    }
    vdb.query('UPDATE state_entries SET tags = ?, triggers = ? WHERE entry_id = ?')
      .run('["alpha"]', '["alpha"]', 'frequency-0');
    seed('invalid-frequency', 'boundary crowded alpha', undefined, { invalid: true });
    seed('retired-frequency', 'boundary crowded alpha', undefined, { type: 'context_consolidated' });
    await search('BOUNDARY boundary crowded qwertyz Alpha CP-stm-079 running', { keywordRule: 'K1', distinctiveCeiling: 0.10 });
    expect(trace.N).toBe(40);
    const term = (value: string) => trace.terms.find(term => term.term === value)!;
    expect(trace.terms.map(term => term.term)).toEqual(['boundary', 'crowded', 'qwertyz', 'alpha', 'cp', 'stm', '079', 'running']);
    expect(term('boundary')).toEqual({ term: 'boundary', df: 4, distinctive: true });
    expect(term('crowded')).toEqual({ term: 'crowded', df: 5, distinctive: false });
    expect(term('qwertyz')).toEqual({ term: 'qwertyz', df: 0, distinctive: true });
    expect(term('alpha')).toEqual({ term: 'alpha', df: 1, distinctive: true });
    expect(term('running').df).toBe(1); // porter stemming: runs ↔ running
    for (const token of ['cp', 'stm', '079']) expect(term(token).df).toBe(1);
    expect(vdb.query(`SELECT 1 FROM vec_state_entries WHERE rowid = (SELECT id FROM state_entries WHERE entry_id = 'frequency-3')`).get()).toBeNull();
    await search('boundary crowded', { keywordRule: 'K1', distinctiveCeiling: 0 });
    expect(trace.terms.every(term => term.distinctive === false)).toBe(true); // floor 3, not floor 4
    expect(trace.applied_rule).toBe('K0');
    await search('alpha boundary', { keywordRule: 'K1' }, { type: 'decision' });
    expect(trace.N).toBe(40); // request filter has zero matches, but df is still project-wide
    expect(trace.terms.find(term => term.term === 'boundary')!.df).toBe(4);
  });

  vectorTest('C4: the minimum distinctive ceiling is 3 even when c × N is smaller', async () => {
    seed('floor-a', 'liminal crowded', unitVector(0.1));
    seed('floor-b', 'liminal crowded');
    seed('floor-c', 'liminal crowded');
    seed('floor-d', 'crowded');
    const result = await search('liminal crowded', { keywordRule: 'K1', distinctiveCeiling: 0 });
    expect(trace.terms).toEqual([
      { term: 'liminal', df: 3, distinctive: true },
      { term: 'crowded', df: 4, distinctive: false },
    ]);
    expect(trace.applied_rule).toBe('K1');
    expect(ids(result)).toContain('floor-a');
  });

  for (const keywordRule of ['K1', 'K2'] as const) {
    vectorTest(`C4 ${keywordRule}: ASCII aliases deduplicate but Ã/ã remain separate and preserve non-ASCII exact admission`, async () => {
      seed('unicode-upper-target', 'Ã', unitVector(0), { title: 'Ã' });
      for (let i = 0; i < 4; i++) seed(`unicode-lower-${i}`, 'ã', unitVector(0), { title: 'ã' });
      const result = await search('ALIAS alias Alias Ã ã', { keywordRule, gateThreshold: 0.8 });
      expect(trace.applied_rule).toBe(keywordRule);
      expect(trace.terms).toEqual([
        { term: 'alias', df: 0, distinctive: true },
        { term: 'Ã', df: 1, distinctive: true },
        { term: 'ã', df: 4, distinctive: false },
      ]);
      expect(ids(result)).toEqual(['unicode-upper-target']);
      expect(candidate('unicode-upper-target').keyword_match).toBe(true);
      expect(candidate('unicode-lower-0').keyword_match).toBe(false);
      expect(candidate('unicode-lower-0').in_keyword_list).toBe(keywordRule === 'K1');
      expect(candidate('unicode-lower-0').semantic_similarity!).toBeLessThan(0.8);
    });
  }

  vectorTest('C5: a vector-bearing candidate outside top-k has null measured similarity, not no-vector fallback', async () => {
    keywordCorpus();
    for (let i = 0; i < 4; i++) seed(`nearer-${i}`, 'aubergine specimen', unitVector(0.99 - i / 100));
    await search('quasar system', { keywordRule: 'K1', gateThreshold: 0.8 }, { max_results: 1 });
    const row = candidate('ordinary-vector');
    expect(row.has_vector).toBe(true);
    expect(row.vec_rank).toBeNull();
    expect(row.semantic_similarity).toBeNull();
    expect(row.keyword_match).toBe(false);
    expect(row.admitted).toBe(false);
  });

  vectorTest('C5/C9: operational K1 isolates phrase-only admission from ordinary words and an unmeasured vector', async () => {
    const triggerId = seed('trigger-only', 'aubergine specimen', unitVector(-0.5), { foundational: true });
    vdb.query('UPDATE state_entries SET triggers = ? WHERE id = ?').run('["  THEORY of change  ", " ", 7]', triggerId);
    vdb.query('UPDATE state_entries SET storage_strength = 5, retrieval_strength = 5, times_derived = 10 WHERE id = ?').run(triggerId);
    // These common words cannot qualify, while the unmatched rare word (df=0)
    // keeps K1 operational. The physical target lies outside M=3 vector neighbors.
    for (let i = 0; i < 4; i++) seed(`trigger-filler-${i}`, 'theory change history empire', unitVector(0.95 - i / 100));
    vdb.query("UPDATE state_entries SET confidence = 0.05 WHERE entry_id LIKE 'trigger-filler-%'").run();
    const tuning = { keywordRule: 'K1' as const, gateThreshold: 0.8 };
    const positive = await search('what is our theory of change here absentterm', tuning, { max_results: 1 });
    const row = positive.results.find(row => row.entry_id === 'trigger-only')!;
    expect(row).toBeDefined();
    expect(row.scoring_breakdown).toMatchObject({ semantic_similarity: null, keyword_match: false, trigger_match: true });
    expect(trace.applied_rule).toBe('K1');
    expect(trace.semantic_arm_operational).toBe(true);
    expect(trace.terms.find(term => term.term === 'absentterm')).toEqual({ term: 'absentterm', df: 0, distinctive: true });
    for (const term of ['theory', 'change']) expect(trace.terms.find(row => row.term === term)!.distinctive).toBe(false);
    expect(candidate('trigger-only').has_vector).toBe(true);
    expect(candidate('trigger-only').vec_rank).toBeNull();
    assertVector('trigger-only');
    for (const query of ['history of the empire absentterm', '  history of the empire absentterm  ', 'a change in theory absentterm']) {
      const negative = await search(query, tuning, { max_results: 1 });
      expect(ids(negative)).not.toContain('trigger-only');
      expect(trace.applied_rule).toBe('K1');
      expect(trace.semantic_arm_operational).toBe(true);
      expect(candidate('trigger-only').trigger_match).toBe(false);
      expect(candidate('trigger-only').keyword_match).toBe(false);
      expect(candidate('trigger-only').admitted).toBe(false);
    }
    for (const triggers of ['not-json', '42', '{}', '["", "   ", 7, null]']) {
      vdb.query('UPDATE state_entries SET triggers = ? WHERE id = ?').run(triggers, triggerId);
      const result = await search('theory of change absentterm', tuning, { max_results: 1 });
      expect(ids(result)).not.toContain('trigger-only');
      expect(candidate('trigger-only').trigger_match).toBe(false);
    }
  });

  vectorTest('C6: per-field overrides honor zero, omitted defaults and successive-call isolation', async () => {
    expect(RELEVANCE_GATEKEEPER_THRESHOLD).toBe(0.71875);
    expect(SEARCH_KEYWORD_RULE).toBe('K0');
    expect(SEARCH_DISTINCTIVE_CEILING).toBe(0.10);
    seed('default-above', 'aubergine specimen', unitVector(0.72));
    seed('default-below', 'botanical specimen', unitVector(0.71));
    seed('zero-target', 'celadon specimen', unitVector(0));
    const defaults = await search('unshared vocabulary');
    expect(ids(defaults)).toEqual(['default-above']);
    expect(trace.applied_rule).toBe('K0');
    const zero = await search('unshared vocabulary', { gateThreshold: 0 });
    expect(ids(zero)).toContain('zero-target');
    const notZero = await search('unshared vocabulary', { gateThreshold: 0.001 });
    expect(ids(notZero)).not.toContain('zero-target');
    const reset = await search('unshared vocabulary');
    expect(ids(reset)).toEqual(['default-above']);
    keywordCorpus();
    const narrow = await search('quasar system', { keywordRule: 'K1', distinctiveCeiling: 0 });
    expect(ids(narrow)).not.toContain('ordinary-vector');
    const wide = await search('quasar system', { keywordRule: 'K1', distinctiveCeiling: 0.9 });
    expect(ids(wide)).toContain('ordinary-vector');
    const defaultRule = await search('quasar system');
    expect(ids(defaultRule)).toContain('ordinary-vector');
    expect(trace.applied_rule).toBe('K0');
    expect(trace.N).toBeNull();
    expect(trace.terms.find(term => term.term === 'system')!.distinctive).toBeNull();
  });

  vectorTest('C6: config remains seventh, delivery eighth; trace observes the union before the cutoff', async () => {
    seed('delivery-strong', 'aubergine specimen', unitVector(0.99));
    seed('delivery-tail', 'botanical specimen', unitVector(0.9));
    seed('delivery-rejected', 'celadon specimen', unitVector(0.1));
    const delivery = new Map<string, DeliveredEntryState>();
    provider.registerQueryEmbedding('unshared vocabulary', queryVector);
    const result = await hybridSearch(vdb, { query: 'unshared vocabulary', include_scoring: true }, provider, ctx, true, null,
      { ...CONFIG_DEFAULTS, sams_search_max_results: 1 }, delivery,
      { gateThreshold: 0.5, trace: value => { trace = value; } });
    expect(ids(result)).toEqual(['delivery-strong']);
    expect([...delivery.entries()]).toEqual([['delivery-strong', { epistemic_status: 'verified', invalid_at: null }]]);
    expect(trace.candidates).toHaveLength(3);
    expect(candidate('delivery-tail').admitted).toBe(true);
    expect(candidate('delivery-rejected').admitted).toBe(false);
    expect(candidate('delivery-strong').final_rank).toBe(1);
    expect(candidate('delivery-tail').final_rank).toBe(2);
    expect(candidate('delivery-tail').final_score).toBeGreaterThan(0);
    expect(candidate('delivery-rejected').final_score).toBeNull();
    expect(candidate('delivery-rejected').final_rank).toBeNull();
    expect(candidate('delivery-strong').final_score).toBe(result.results[0].score!);
    expect(candidate('delivery-strong').confidence_multiplier).toBe(result.results[0].scoring_breakdown!.confidence_multiplier);
    expect(candidate('delivery-strong').status_multiplier).toBe(result.results[0].scoring_breakdown!.status_multiplier);
  });

  for (const keywordRule of ['K0', 'K1', 'K2'] as const) {
    vectorTest(`C6 ${keywordRule}: trace on/off results and delivery are identical, with a single copied-data sink before top N`, async () => {
      keywordCorpus();
      const query = 'quasar system';
      provider.registerQueryEmbedding(query, queryVector);
      const input = { query, max_results: 2, include_scoring: true };
      const before = new Map<string, DeliveredEntryState>();
      const after = new Map<string, DeliveredEntryState>();
      const baseline = await hybridSearch(vdb, input, provider, ctx, true, null, undefined, before, { keywordRule, gateThreshold: 0.8 });
      let calls = 0;
      const traced = await hybridSearch(vdb, input, provider, ctx, true, null, undefined, after, {
        keywordRule, gateThreshold: 0.8, trace: value => {
          calls++;
          expect(after.size).toBe(0); // synchronous and before delivery/top-N processing
          trace = structuredClone(value);
          value.candidates[0].entry_id = 'sink-only-mutation';
          value.candidates[0].final_score = -999;
          value.candidates.length = 0;
          value.terms[0].df = 999;
        },
      });
      expect(calls).toBe(1);
      expect(traced).toEqual(baseline);
      expect([...after.entries()]).toEqual([...before.entries()]);
      expect(trace.candidates.length).toBeGreaterThan(traced.results.length);
    });
  }

  vectorTest('C6: K0 tracing performs no C4 lookup and unknown vector presence stays null', async () => {
    keywordCorpus();
    const original = vdb.query.bind(vdb);
    const sqlSpy = spyOn(vdb, 'query').mockImplementation((sql: string) => {
      if (sql.includes('FROM state_entries_fts f JOIN state_entries')
        || sql.includes('SELECT rowid FROM state_entries_fts WHERE')
        || sql.includes('SELECT rowid FROM vec_state_entries WHERE rowid IN')) throw new Error('K0 trace performed C4 work');
      return original(sql);
    });
    try {
      await search('quasar system', { keywordRule: 'K0' });
      expect(trace.applied_rule).toBe('K0');
      expect(trace.N).toBeNull();
      expect(trace.terms.every(term => term.df === null && term.distinctive === null)).toBe(true);
      expect(candidate('semantic-anchor').has_vector).toBe(true); // observed by vec0
      expect(candidate('no-vector-strong').has_vector).toBeNull(); // not inspected; not fabricated absence
      expect(trace.excluded_invalid_vector_count).toBe(0); // the ordinary C1b count was obtained
    } finally { sqlSpy.mockRestore(); }
  });

  vectorTest('C6: a throwing sink fails the call before delivery, rather than being swallowed', async () => {
    seed('sink-error-target', 'aubergine specimen', unitVector(0.9));
    provider.registerQueryEmbedding('unshared vocabulary', queryVector);
    const delivery = new Map<string, DeliveredEntryState>();
    await expect(hybridSearch(vdb, { query: 'unshared vocabulary' }, provider, ctx, true, null, undefined, delivery,
      { trace: () => { throw new Error('forced trace sink error'); } })).rejects.toThrow('forced trace sink error');
    expect(delivery.size).toBe(0);
  });

  vectorTest('C6: requested K0 has no rule fallback when semantics are unavailable, and uncomputed values stay null', async () => {
    keywordCorpus();
    provider.shouldReturnNull = true;
    const result = await search('quasar system', { keywordRule: 'K0' });
    expect(ids(result)).toContain('ordinary-vector');
    expect(trace.requested_rule).toBe('K0');
    expect(trace.applied_rule).toBe('K0');
    expect(trace.fallback_reason).toBeNull();
    expect(trace.semantic_arm_operational).toBe(false);
    expect(trace.N).toBeNull();
    expect(trace.excluded_invalid_vector_count).toBeNull();
    expect(trace.terms.every(term => term.df === null && term.distinctive === null)).toBe(true);
    expect(candidate('ordinary-vector').has_vector).toBeNull();
    expect(candidate('ordinary-vector').semantic_similarity).toBeNull();
  });

  vectorTest('C3/C4/C5: metadata and sanitized-empty guards do no embedding or frequency work', async () => {
    seed('guard-target', 'aubergine specimen', unitVector(0.9));
    const original = vdb.query.bind(vdb);
    const sqlSpy = spyOn(vdb, 'query').mockImplementation((sql: string) => {
      if (sql.includes('state_entries_fts') || sql.includes('vec_state_entries')) throw new Error('guard entered query search');
      return original(sql);
    });
    const traces: SearchTrace[] = [];
    try {
      for (const query of [undefined, '', '   ', 'the and of', '!?-;']) {
        const result = await hybridSearch(vdb, { query, include_scoring: true }, provider, ctx, true, null, undefined, undefined,
          { keywordRule: 'K2', trace: value => { traces.push(value); } });
        expect(result).not.toHaveProperty('query_expanded');
        for (const row of result.results) expect(row).not.toHaveProperty('scoring_breakdown');
        if (query?.trim()) expect(result.results).toEqual([]);
        else expect(ids(result)).toEqual(['guard-target']);
      }
      expect(provider.embedQueryCalls).toEqual([]);
      expect(traces).toEqual([]);
    } finally { sqlSpy.mockRestore(); }
  });

  vectorTest('C5: scoring fields are absent without include_scoring despite an admitted named vector', async () => {
    seed('no-breakdown-target', 'aubergine specimen', unitVector(0.9));
    const result = await search('unshared vocabulary', {}, { include_scoring: false });
    expect(ids(result)).toEqual(['no-breakdown-target']);
    expect(result.results[0]).not.toHaveProperty('scoring_breakdown');
  });

  vectorTest('C7: punctuated CP identifier outranks a higher-importance ordinary-word competitor', async () => {
    seed('identifier-target', 'CP-stm-079 system fix', unitVector(0.6));
    seed('ordinary-overview', 'system overview', undefined, { type: 'decision', foundational: true });
    vdb.query('UPDATE state_entries SET storage_strength = 5, confidence = 0.98, times_derived = 10 WHERE entry_id = ?')
      .run('ordinary-overview');
    const result = await search('system CP-stm-079', {}, { max_results: 1 });
    expect(candidate('ordinary-overview').importance_rank).toBe(1);
    expect(candidate('ordinary-overview').keyword_match).toBe(true);
    expect(ids(result)).toEqual(['identifier-target']);
    expect(candidate('identifier-target').keyword_match).toBe(true);
    expect(candidate('identifier-target').semantic_similarity!).toBeLessThan(RELEVANCE_GATEKEEPER_THRESHOLD);
  });
});
