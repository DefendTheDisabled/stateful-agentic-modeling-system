/**
 * Tests for Module 7 — Archival & False Coherence Defense (§7.7, §7.8)
 *
 * Tests:
 * - False coherence check flags low-similarity pairs
 * - False coherence with insufficient entries returns clean result
 * - Archival candidate identification (superseded, eliminated, low RS)
 * - Empty database returns no candidates
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  checkFalseCoherence,
  identifyArchivalCandidates,
} from '../../src/lifecycle/archival.js';
import { MERGE_COHERENCE_THRESHOLD, RS_FLOOR, DEMOTION_TIMEOUT_DAYS } from '../../src/constants.js';

let db: Database;
let vecAvailable: boolean;

function seedBasicEntries(db: Database) {
  const entries = [
    {
      entry_id: 'entry-active-1',
      type: 'decision',
      title: 'Active decision',
      content: 'This is an active decision entry.',
      section: 'decisions',
      injection_priority: 'SEARCH_AVAILABLE',
      epistemic_status: 'verified',
      retrieval_strength: 0.8,
      last_accessed_at: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
      access_utility_sum: 5.0,
    },
    {
      entry_id: 'entry-superseded-1',
      type: 'decision',
      title: 'Superseded decision',
      content: 'This decision has been superseded but not archived.',
      section: 'decisions',
      injection_priority: 'SEARCH_AVAILABLE',
      epistemic_status: 'superseded',
      retrieval_strength: 0.1,
      last_accessed_at: null as string | null,
      access_utility_sum: 0.0,
    },
    {
      entry_id: 'entry-eliminated-1',
      type: 'observation',
      title: 'Eliminated observation',
      content: 'This observation has been eliminated.',
      section: 'observations',
      injection_priority: 'SEARCH_AVAILABLE',
      epistemic_status: 'eliminated',
      retrieval_strength: 0.05,
      last_accessed_at: null as string | null,
      access_utility_sum: 0.0,
    },
    {
      entry_id: 'entry-stale-1',
      type: 'guide',
      title: 'Stale guide',
      content: 'A stale guide with very low retrieval strength.',
      section: 'guides',
      injection_priority: 'SEARCH_AVAILABLE',
      epistemic_status: 'asserted',
      retrieval_strength: 0.06, // Near RS_FLOOR (0.05)
      last_accessed_at: null as string | null,
      access_utility_sum: 0.0,
    },
    {
      entry_id: 'entry-always-stale',
      type: 'constraint',
      title: 'Stale always-loaded constraint',
      content: 'An always-loaded constraint that has not been accessed recently.',
      section: 'constraints',
      injection_priority: 'ALWAYS_LOADED',
      epistemic_status: 'asserted',
      retrieval_strength: 0.08,
      last_accessed_at: null as string | null,
      access_utility_sum: 0.0,
    },
  ];

  for (const e of entries) {
    db.run(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section,
        actor_type, confidence, epistemic_status,
        injection_priority, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        last_accessed_at, created_at, modified_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        'agent', 0.8, ?,
        ?, 0.5, ?,
        0, ?, 0,
        ?,
        datetime('now', '-60 days'), datetime('now', '-60 days')
      )
    `, [
      e.entry_id, e.type, e.title, e.content, e.section,
      e.epistemic_status,
      e.injection_priority, e.retrieval_strength,
      e.access_utility_sum,
      e.last_accessed_at,
    ]);
  }
}

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  vecAvailable = result.vecAvailable;
  seedProjectMeta(db);
  seedBasicEntries(db);
});

afterEach(() => {
  cleanupDb(db);
});

describe('checkFalseCoherence', () => {
  test('returns clean result for less than 2 entries', async () => {
    const result = await checkFalseCoherence(db, ['entry-active-1']);

    expect(result.has_low_coherence).toBe(false);
    expect(result.low_pair_count).toBe(0);
    expect(result.pair_similarities).toHaveLength(0);
    expect(result.min_similarity).toBe(1.0);
  });

  test('returns clean result for empty array', async () => {
    const result = await checkFalseCoherence(db, []);

    expect(result.has_low_coherence).toBe(false);
    expect(result.low_pair_count).toBe(0);
  });

  test('returns clean result when entries have no embeddings', async () => {
    // Entries are seeded without embeddings (vec0 not available in most test environments)
    const result = await checkFalseCoherence(db, ['entry-active-1', 'entry-superseded-1']);

    // Without embeddings, should return degenerate clean result
    expect(result.has_low_coherence).toBe(false);
    expect(result.pair_similarities).toHaveLength(0);
  });

  test('returns clean result for nonexistent entries', async () => {
    const result = await checkFalseCoherence(db, ['nonexistent-1', 'nonexistent-2']);

    expect(result.has_low_coherence).toBe(false);
    expect(result.low_pair_count).toBe(0);
  });

  test('fails closed on a present retired direct target before vector work', async () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type)
      VALUES ('false-coherence-retired', 'context_consolidated', 'Retired', 'retired content', 'agent')
    `);
    expect(checkFalseCoherence(db, ['entry-active-1', 'false-coherence-retired']))
      .rejects.toThrow('Unsupported or inactive entry type');
  });
});

describe('identifyArchivalCandidates', () => {
  test('identifies superseded entries not in ARCHIVE', async () => {
    const candidates = await identifyArchivalCandidates(db);

    const superseded = candidates.filter(c => c.reason.includes('Superseded'));
    expect(superseded.length).toBeGreaterThanOrEqual(1);
    expect(superseded[0].entry_id).toBe('entry-superseded-1');
    expect(superseded[0].recommendation).toBe('ARCHIVE');
  });

  test('identifies eliminated entries not in ARCHIVE', async () => {
    const candidates = await identifyArchivalCandidates(db);

    const eliminated = candidates.filter(c => c.reason.includes('Eliminated'));
    expect(eliminated.length).toBeGreaterThanOrEqual(1);
    expect(eliminated[0].entry_id).toBe('entry-eliminated-1');
    expect(eliminated[0].recommendation).toBe('ARCHIVE');
  });

  test('identifies entries with RS near floor and not recently accessed', async () => {
    const candidates = await identifyArchivalCandidates(db);

    // entry-stale-1 has RS=0.06 (near floor 0.05) and no recent access
    const stale = candidates.filter(c =>
      c.reason.includes('Retrieval strength near floor') && c.entry_id === 'entry-stale-1'
    );
    expect(stale.length).toBeGreaterThanOrEqual(1);
  });

  test('recommends DEMOTE for ALWAYS_LOADED entries near floor', async () => {
    const candidates = await identifyArchivalCandidates(db);

    const alwaysLoaded = candidates.filter(c =>
      c.entry_id === 'entry-always-stale' && c.recommendation === 'DEMOTE'
    );
    expect(alwaysLoaded.length).toBeGreaterThanOrEqual(1);
  });

  test('does not flag active entries with healthy RS', async () => {
    // entry-active-1 has RS=0.8 — should NOT appear
    const candidates = await identifyArchivalCandidates(db);

    const active = candidates.filter(c => c.entry_id === 'entry-active-1');
    expect(active).toHaveLength(0);
  });

  test('does not flag entries already in ARCHIVE', async () => {
    // Add an archived entry
    db.run(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section,
        actor_type, confidence, epistemic_status,
        injection_priority, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES (
        'entry-archived', 'todo', 'Archived todo', 'Already archived', 'todos',
        'agent', 0.5, 'superseded',
        'ARCHIVE', 0.1, 0.05,
        0, 0.0, 0,
        datetime('now', '-90 days'), datetime('now', '-90 days')
      )
    `);

    const candidates = await identifyArchivalCandidates(db);

    const archived = candidates.filter(c => c.entry_id === 'entry-archived');
    expect(archived).toHaveLength(0);
  });

  test('respects custom demotion timeout', async () => {
    // With a very short timeout, all entries should be candidates
    const candidates = await identifyArchivalCandidates(db, { demotionTimeoutDays: 1 });

    // Should still find superseded and eliminated
    expect(candidates.length).toBeGreaterThan(0);
  });

  test('returns empty array when no candidates', async () => {
    // Create a fresh DB with only healthy entries
    const freshResult = createTestDb();
    const freshDb = freshResult.db;
    seedProjectMeta(freshDb);

    // Add one healthy entry with recent access
    freshDb.run(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section,
        actor_type, confidence, epistemic_status,
        injection_priority, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        last_accessed_at, created_at, modified_at
      ) VALUES (
        'healthy-entry', 'decision', 'Healthy', 'Content', 'decisions',
        'agent', 0.9, 'verified',
        'SEARCH_AVAILABLE', 2.0, 0.9,
        10, 5.0, 0,
        datetime('now'), datetime('now'), datetime('now')
      )
    `);

    const candidates = await identifyArchivalCandidates(freshDb);

    expect(candidates).toHaveLength(0);
    cleanupDb(freshDb);
  });

  test('archival scans quarantine retired rows while preserving active candidates', async () => {
    db.exec(`
      INSERT INTO state_entries (
        entry_id, type, title, content, actor_type, epistemic_status,
        injection_priority, retrieval_strength, created_at, modified_at
      ) VALUES
        ('archival-retired-superseded', 'context_consolidated', 'RETIRED ARCHIVAL SECRET',
         'retired superseded content', 'agent', 'superseded', 'SEARCH_AVAILABLE', 0.01,
         datetime('now', '-90 days'), datetime('now', '-90 days')),
        ('archival-retired-eliminated', 'context_consolidated', 'RETIRED ELIMINATED SECRET',
         'retired eliminated content', 'agent', 'eliminated', 'SEARCH_AVAILABLE', 0.01,
         datetime('now', '-90 days'), datetime('now', '-90 days')),
        ('archival-retired-stale', 'context_consolidated', 'RETIRED STALE SECRET',
         'retired stale content', 'agent', 'asserted', 'SEARCH_AVAILABLE', 0.01,
         datetime('now', '-90 days'), datetime('now', '-90 days'))
    `);

    const candidates = await identifyArchivalCandidates(db);
    expect(candidates.some(candidate => candidate.entry_id.startsWith('archival-retired-'))).toBe(false);
    expect(candidates.some(candidate => candidate.entry_id === 'entry-superseded-1')).toBe(true);
  });
});
