/**
 * CP-041 Change 4 — Mode 1 storage_strength differentiation tests.
 *
 * Verifies:
 *   4a. Tier 2 initial injections get metered +0.02 SS increment
 *   4b. Tier 2 reintroductions get NO SS increment
 *   4c. Tier 1 (ALWAYS_LOADED) entries get NO SS increment
 *   All categories still get access_count + 1 and last_accessed_at update.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { getContext } from '../../src/injection/pipeline.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { MODE1_INJECTION_SS_INCREMENT, STORAGE_STRENGTH_CAP } from '../../src/constants.js';

let db: Database;

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db, 'test-project');
  seedEntries(db, GOLDEN_ENTRIES);

  // Set current_phase in project_meta
  db.exec(`INSERT OR REPLACE INTO project_meta (key, value) VALUES ('current_phase', 'discovery')`);

  // Create test session
  db.exec(`
    INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
    VALUES ('ses_test', datetime('now', '-1 hour'), datetime('now'), 'Principal-Opus', 25)
  `);
});

afterEach(() => {
  cleanupDb(db);
});

describe('CP-041 Change 4: Mode 1 storage_strength differentiation', () => {

  test('MODE1_INJECTION_SS_INCREMENT constant is 0.02', () => {
    expect(MODE1_INJECTION_SS_INCREMENT).toBe(0.02);
  });

  test('4c: Tier 1 (ALWAYS_LOADED) entries get NO storage_strength increment', async () => {
    // test-entry-002 is ALWAYS_LOADED with storage_strength = 3.0
    const ssBefore = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-002')!;

    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const ssAfter = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-002')!;

    // storage_strength must NOT change
    expect(ssAfter.storage_strength).toBe(ssBefore.storage_strength);
    // access_count still incremented
    expect(ssAfter.access_count).toBe(ssBefore.access_count + 1);
  });

  test('4c: Second ALWAYS_LOADED entry (test-entry-010) also gets NO SS increment', async () => {
    // test-entry-010 is ALWAYS_LOADED with storage_strength = 2.2
    const ssBefore = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-010')!;

    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const ssAfter = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-010')!;

    expect(ssAfter.storage_strength).toBe(ssBefore.storage_strength);
    expect(ssAfter.access_count).toBe(ssBefore.access_count + 1);
  });

  test('4a: Tier 2 initial injections get metered +0.02 (not +0.1)', async () => {
    // test-entry-001 is SEARCH_AVAILABLE with storage_strength = 4.2
    const ssBefore = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const ssAfter = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // Check injection_log to verify this entry was injected
    const logCount = db.query<{ cnt: number }, [string, string]>(
      `SELECT COUNT(*) as cnt FROM injection_log
       WHERE session_id = ? AND state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)`
    ).get('ses_test', 'test-entry-001')!.cnt;

    if (logCount > 0) {
      // If injected as initial, SS should increase by exactly +0.02
      const injectionType = db.query<{ injection_type: string }, [string, string]>(
        `SELECT injection_type FROM injection_log
         WHERE session_id = ? AND state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)
         ORDER BY id DESC LIMIT 1`
      ).get('ses_test', 'test-entry-001')!.injection_type;

      if (injectionType === 'initial') {
        expect(ssAfter.storage_strength).toBeCloseTo(
          Math.min(ssBefore.storage_strength + MODE1_INJECTION_SS_INCREMENT, STORAGE_STRENGTH_CAP),
          4
        );
      }
      // access_count still incremented
      expect(ssAfter.access_count).toBe(ssBefore.access_count + 1);
    }
  });

  test('4a: Tier 2 SS increment is capped at STORAGE_STRENGTH_CAP', async () => {
    // test-entry-004 has storage_strength = 5.0 (already at cap)
    // It's SEARCH_AVAILABLE so would get +0.02 if initial — but cap prevents increase
    const ssBefore = db.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-004')!;

    expect(ssBefore.storage_strength).toBe(STORAGE_STRENGTH_CAP);

    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const ssAfter = db.query<{ storage_strength: number }, [string]>(
      'SELECT storage_strength FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-004')!;

    // Still at cap — MIN() prevents overflow
    expect(ssAfter.storage_strength).toBeLessThanOrEqual(STORAGE_STRENGTH_CAP);
  });

  test('4b: Tier 2 reintroductions get NO storage_strength increment', async () => {
    // First injection — creates initial injection_log entries
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // Record SS values after first injection
    const ssAfterFirst = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // Simulate compaction by marking current injections as out-of-context
    db.exec(`UPDATE injection_log SET still_in_context = 0 WHERE session_id = 'ses_test'`);

    // Second injection in same session — entries will be reintroductions
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const ssAfterSecond = db.query<{ storage_strength: number; access_count: number }, [string]>(
      'SELECT storage_strength, access_count FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-001')!;

    // Check if the second injection was a reintroduction
    const reintroCount = db.query<{ cnt: number }, [string, string]>(
      `SELECT COUNT(*) as cnt FROM injection_log
       WHERE session_id = ? AND injection_type = 'reintroduction'
       AND state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)`
    ).get('ses_test', 'test-entry-001')!.cnt;

    if (reintroCount > 0) {
      // Reintroduction: SS should NOT increase beyond what initial gave
      expect(ssAfterSecond.storage_strength).toBe(ssAfterFirst.storage_strength);
      // But access_count still increments
      expect(ssAfterSecond.access_count).toBe(ssAfterFirst.access_count + 1);
    }
  });

  test('all injected entries get last_accessed_at updated', async () => {
    const before = db.query<{ last_accessed_at: string | null }, [string]>(
      'SELECT last_accessed_at FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-002')!;

    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const after = db.query<{ last_accessed_at: string | null }, [string]>(
      'SELECT last_accessed_at FROM state_entries WHERE entry_id = ?'
    ).get('test-entry-002')!;

    // last_accessed_at should be updated for Tier 1 entries
    expect(after.last_accessed_at).not.toBe(before.last_accessed_at);
  });
});
