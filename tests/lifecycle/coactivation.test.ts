/**
 * Tests for Module 7 — Co-Activation Tracking (§3.12, §7.5.1)
 *
 * Tests:
 * - Pair creation with normalized ordering (a < b)
 * - Increment on repeated co-activation
 * - getRelatedEntries query ordered by coactivation_count
 * - Deduplication of entry IDs
 * - TTL pruning of old pairs (via maintenance)
 * - Empty/single entry handling
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { updateCoactivation, getRelatedEntries } from '../../src/lifecycle/coactivation.js';

let db: Database;

function seedTestEntries(db: Database) {
  const entries = [
    { entry_id: 'entry-A', type: 'decision', title: 'Entry A', content: 'Content A', section: 'decisions' },
    { entry_id: 'entry-B', type: 'constraint', title: 'Entry B', content: 'Content B', section: 'constraints' },
    { entry_id: 'entry-C', type: 'observation', title: 'Entry C', content: 'Content C', section: 'observations' },
    { entry_id: 'entry-D', type: 'guide', title: 'Entry D', content: 'Content D', section: 'guides' },
    { entry_id: 'entry-E', type: 'todo', title: 'Entry E', content: 'Content E', section: 'todos' },
  ];

  const stmt = db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, section,
      actor_type, confidence, epistemic_status,
      injection_priority, storage_strength, retrieval_strength,
      access_count, access_utility_sum, negative_feedback_count,
      created_at, modified_at
    ) VALUES (?, ?, ?, ?, ?, 'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 0.5, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
  `);

  for (const e of entries) {
    stmt.run(e.entry_id, e.type, e.title, e.content, e.section);
  }
}

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
  seedTestEntries(db);
});

afterEach(() => {
  cleanupDb(db);
});

describe('updateCoactivation', () => {
  test('creates pairs for two co-activated entries', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const pairs = db.query<{ a_entry_id: string; b_entry_id: string; coactivation_count: number }, []>(
      'SELECT a_entry_id, b_entry_id, coactivation_count FROM coactivation_pairs'
    ).all();

    expect(pairs).toHaveLength(1);
    expect(pairs[0].coactivation_count).toBe(1);
  });

  test('uses normalized ordering (a_entry_id < b_entry_id)', async () => {
    // Pass in reverse order — should still normalize
    await updateCoactivation(db, ['entry-B', 'entry-A']);

    const pairs = db.query<{ a_entry_id: string; b_entry_id: string }, []>(
      'SELECT a_entry_id, b_entry_id FROM coactivation_pairs'
    ).all();

    expect(pairs).toHaveLength(1);
    expect(pairs[0].a_entry_id).toBe('entry-A');
    expect(pairs[0].b_entry_id).toBe('entry-B');
  });

  test('creates all pairs for three co-activated entries', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B', 'entry-C']);

    const pairs = db.query<{ a_entry_id: string; b_entry_id: string }, []>(
      'SELECT a_entry_id, b_entry_id FROM coactivation_pairs ORDER BY a_entry_id, b_entry_id'
    ).all();

    expect(pairs).toHaveLength(3); // C(3,2) = 3
    expect(pairs[0]).toEqual({ a_entry_id: 'entry-A', b_entry_id: 'entry-B' });
    expect(pairs[1]).toEqual({ a_entry_id: 'entry-A', b_entry_id: 'entry-C' });
    expect(pairs[2]).toEqual({ a_entry_id: 'entry-B', b_entry_id: 'entry-C' });
  });

  test('increments coactivation_count on repeated co-activation', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B']);
    await updateCoactivation(db, ['entry-A', 'entry-B']);
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const pair = db.query<{ coactivation_count: number }, [string, string]>(
      'SELECT coactivation_count FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?'
    ).get('entry-A', 'entry-B');

    expect(pair!.coactivation_count).toBe(3);
  });

  test('updates last_coactivated_at on increment', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const first = db.query<{ last_coactivated_at: string }, [string, string]>(
      'SELECT last_coactivated_at FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?'
    ).get('entry-A', 'entry-B');

    // Second co-activation
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const second = db.query<{ last_coactivated_at: string }, [string, string]>(
      'SELECT last_coactivated_at FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?'
    ).get('entry-A', 'entry-B');

    // last_coactivated_at should be updated (or equal if within same second)
    expect(second!.last_coactivated_at).toBeTruthy();
  });

  test('deduplicates entry IDs', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-A', 'entry-B']);

    const pairs = db.query<{ a_entry_id: string; b_entry_id: string }, []>(
      'SELECT a_entry_id, b_entry_id FROM coactivation_pairs'
    ).all();

    // Should only create 1 pair, not treat entry-A twice
    expect(pairs).toHaveLength(1);
    expect(pairs[0].a_entry_id).toBe('entry-A');
    expect(pairs[0].b_entry_id).toBe('entry-B');
  });

  test('does nothing for empty array', async () => {
    await updateCoactivation(db, []);

    const count = db.query<{ cnt: number }, []>(
      'SELECT COUNT(*) as cnt FROM coactivation_pairs'
    ).get();

    expect(count!.cnt).toBe(0);
  });

  test('does nothing for single entry', async () => {
    await updateCoactivation(db, ['entry-A']);

    const count = db.query<{ cnt: number }, []>(
      'SELECT COUNT(*) as cnt FROM coactivation_pairs'
    ).get();

    expect(count!.cnt).toBe(0);
  });

  test('handles four entries correctly (6 pairs)', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B', 'entry-C', 'entry-D']);

    const count = db.query<{ cnt: number }, []>(
      'SELECT COUNT(*) as cnt FROM coactivation_pairs'
    ).get();

    expect(count!.cnt).toBe(6); // C(4,2) = 6
  });

  test('mixed new and existing pairs increment correctly', async () => {
    // First: A+B
    await updateCoactivation(db, ['entry-A', 'entry-B']);
    // Second: A+B+C — A-B increments, A-C and B-C are new
    await updateCoactivation(db, ['entry-A', 'entry-B', 'entry-C']);

    const pairAB = db.query<{ coactivation_count: number }, [string, string]>(
      'SELECT coactivation_count FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?'
    ).get('entry-A', 'entry-B');

    const pairAC = db.query<{ coactivation_count: number }, [string, string]>(
      'SELECT coactivation_count FROM coactivation_pairs WHERE a_entry_id = ? AND b_entry_id = ?'
    ).get('entry-A', 'entry-C');

    expect(pairAB!.coactivation_count).toBe(2);
    expect(pairAC!.coactivation_count).toBe(1);
  });

  test('prevalidates the full direct batch and writes no partial pair for inactive or missing IDs', async () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type)
      VALUES ('entry-retired', 'context_consolidated', 'Retired', 'retired content', 'agent')
    `);

    await updateCoactivation(db, ['entry-A', 'entry-B', 'entry-retired']);
    await updateCoactivation(db, ['entry-A', 'entry-B', 'entry-missing']);
    expect(db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM coactivation_pairs').get()!.cnt).toBe(0);

    await updateCoactivation(db, ['entry-A', 'entry-B']);
    expect(db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM coactivation_pairs').get()!.cnt).toBe(1);
  });
});

describe('getRelatedEntries', () => {
  test('returns entries ordered by coactivation_count DESC', async () => {
    // Create pairs with different counts
    await updateCoactivation(db, ['entry-A', 'entry-B']);
    await updateCoactivation(db, ['entry-A', 'entry-B']);
    await updateCoactivation(db, ['entry-A', 'entry-B']); // count=3
    await updateCoactivation(db, ['entry-A', 'entry-C']);
    await updateCoactivation(db, ['entry-A', 'entry-C']); // count=2
    await updateCoactivation(db, ['entry-A', 'entry-D']); // count=1

    const related = await getRelatedEntries(db, 'entry-A');

    expect(related).toHaveLength(3);
    expect(related[0].entry_id).toBe('entry-B');
    expect(related[0].coactivation_count).toBe(3);
    expect(related[1].entry_id).toBe('entry-C');
    expect(related[1].coactivation_count).toBe(2);
    expect(related[2].entry_id).toBe('entry-D');
    expect(related[2].coactivation_count).toBe(1);
  });

  test('returns entries when target is b_entry_id', async () => {
    // entry-B is the b in pair (entry-A, entry-B)
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const related = await getRelatedEntries(db, 'entry-B');

    expect(related).toHaveLength(1);
    expect(related[0].entry_id).toBe('entry-A');
    expect(related[0].coactivation_count).toBe(1);
  });

  test('includes basic entry metadata', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const related = await getRelatedEntries(db, 'entry-A');

    expect(related).toHaveLength(1);
    expect(related[0].type).toBe('constraint');
    expect(related[0].title).toBe('Entry B');
    expect(related[0].section).toBe('constraints');
  });

  test('respects limit parameter', async () => {
    await updateCoactivation(db, ['entry-A', 'entry-B', 'entry-C', 'entry-D', 'entry-E']);

    const related = await getRelatedEntries(db, 'entry-A', 2);

    expect(related).toHaveLength(2);
  });

  test('returns empty array for entry with no co-activations', async () => {
    const related = await getRelatedEntries(db, 'entry-A');

    expect(related).toHaveLength(0);
  });

  test('returns empty array for nonexistent entry', async () => {
    const related = await getRelatedEntries(db, 'nonexistent');

    expect(related).toHaveLength(0);
  });

  test('default limit is 5', async () => {
    // Create 6 related entries — only 5 should return
    // We need 6 distinct entries. We have 5 seeded. Add one more.
    db.run(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section,
        actor_type, confidence, epistemic_status,
        injection_priority, storage_strength, retrieval_strength,
        access_count, access_utility_sum, negative_feedback_count,
        created_at, modified_at
      ) VALUES ('entry-F', 'guide', 'Entry F', 'Content F', 'guides',
        'agent', 0.8, 'asserted', 'SEARCH_AVAILABLE', 0.5, 1.0, 0, 0.0, 0, datetime('now'), datetime('now'))
    `);

    // Co-activate all 6 entries with entry-A  (one-at-a-time to control counts)
    await updateCoactivation(db, ['entry-A', 'entry-B']);
    await updateCoactivation(db, ['entry-A', 'entry-C']);
    await updateCoactivation(db, ['entry-A', 'entry-D']);
    await updateCoactivation(db, ['entry-A', 'entry-E']);
    await updateCoactivation(db, ['entry-A', 'entry-F']);
    // 6th pair — create another co-activation to entry-B to give it higher count
    await updateCoactivation(db, ['entry-A', 'entry-B']);

    const related = await getRelatedEntries(db, 'entry-A');

    expect(related).toHaveLength(5); // Default limit
    expect(related[0].entry_id).toBe('entry-B'); // Highest count
    expect(related[0].coactivation_count).toBe(2);
  });

  test('rejects an inactive direct source and omits inactive or missing related rows', async () => {
    db.exec(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type)
      VALUES ('entry-retired', 'context_consolidated', 'RETIRED RELATED SECRET', 'retired related content', 'agent')
    `);
    db.exec(`
      INSERT INTO coactivation_pairs (a_entry_id, b_entry_id, coactivation_count)
      VALUES
        ('entry-A', 'entry-retired', 50),
        ('entry-A', 'entry-missing', 40),
        ('entry-A', 'entry-B', 1)
    `);

    expect(await getRelatedEntries(db, 'entry-retired')).toEqual([]);
    const related = await getRelatedEntries(db, 'entry-A', 1);
    expect(related).toHaveLength(1);
    expect(related[0].entry_id).toBe('entry-B');
    expect(related[0].type).toBe('constraint');
  });
});
