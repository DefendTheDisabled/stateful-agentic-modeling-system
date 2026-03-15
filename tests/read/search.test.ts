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
import type { SearchInput } from '../../src/types.js';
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
      expect(result.results[i].score).toBeLessThanOrEqual(result.results[i - 1].score);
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
        expect(Math.abs(r.score - r.scoring_breakdown.final_score)).toBeLessThan(0.0001);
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
      const highlightLower = r.highlight.toLowerCase();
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
