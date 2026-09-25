/**
 * Module 4 — Hybrid Search Pipeline Tests
 *
 * Tests: FTS5 search, RRF fusion, gatekeeper, type boost, filters, scoring breakdown
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { hybridSearch, normalizeBM25 } from '../../src/read/search.js';
import type { EmbeddingProvider, SearchInput } from '../../src/types.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SamsConfig } from '../../src/plugin/config.js';
import {
  K_FTS, K_VECTOR, K_IMPORTANCE,
  TYPE_BOOSTS,
  RELEVANCE_GATEKEEPER_THRESHOLD,
} from '../../src/constants.js';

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

  test('foundational entries bypass gatekeeper', async () => {
    // Foundational entries (test-entry-002, 004, 010) should pass even without keyword match
    // Search for something that might not match keywords but foundational entries should survive
    const result = await hybridSearch(db, {
      query: 'summary judgment strategy', // Not in foundational entries directly
      max_results: 13,
    });

    // Result should include entries; the foundational flag protects from exclusion
    expect(result).toBeDefined();
  });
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

  test('query_expanded contains HyDE template', async () => {
    const result = await hybridSearch(db, {
      query: 'test query',
      max_results: 1,
    });

    expect(result.query_expanded).toContain('Relevant project state for query:');
    expect(result.query_expanded).toContain('test query');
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

    expect(result.query_expanded).toBeUndefined();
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

  test('inactive vectors cannot saturate top-k or consume the active vector rank', async () => {
    if (!sVecAvailable) return;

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
    activeVector[1] = 0.1;
    const activeId = seedRaw(sDb, 'vec-active-after-saturation', 'observation', 'active vector-only body');
    sDb.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)')
      .run(activeId, activeVector);

    const provider: EmbeddingProvider = {
      dimensions: 768,
      modelId: 'cp070-vector-saturation',
      embedDocument: async () => queryVector,
      embedQuery: async () => queryVector,
    };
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
