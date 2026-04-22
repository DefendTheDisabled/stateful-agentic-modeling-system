/**
 * Tests for Module 5 — Reintroduction Tracking (§6.7)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { checkReintroduction } from '../../src/injection/reintroduction.js';
import { resetInjectionLogForCompaction } from '../../src/activation/engine.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';

let db: Database;

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);

  // Create a session
  db.exec(`
    INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
    VALUES ('ses_test', datetime('now'), datetime('now'), 'Principal-Opus', 25)
  `);

  // Create a test entry
  db.exec(`
    INSERT INTO state_entries (
      entry_id, type, content, section, actor_type, actor_id,
      epistemic_status, confidence, foundational, injection_priority,
      created_at, modified_at
    ) VALUES (
      'reintro-001', 'observation', 'Original content for reintroduction test',
      'observations', 'agent', 'test', 'asserted', 0.8, 0,
      'SEARCH_AVAILABLE', datetime('now'), datetime('now')
    )
  `);
});

afterEach(() => {
  cleanupDb(db);
});

describe('checkReintroduction', () => {
  test('returns INJECT_FULL when entry never injected', () => {
    const hash = computeContentHash('Original content for reintroduction test');
    const result = checkReintroduction(db, 1, 'ses_test', hash);

    expect(result.decision).toBe('INJECT_FULL');
    expect(result.priorContentHash).toBeNull();
    expect(result.priorInjectedAt).toBeNull();
    expect(result.stillInContext).toBe(false);
  });

  test('returns SKIP when hash matches and still in context', () => {
    const content = 'Original content for reintroduction test';
    const hash = computeContentHash(content);

    // Simulate prior injection
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_test', 1, 'initial', datetime('now'), '${hash}', 1)
    `);

    const result = checkReintroduction(db, 1, 'ses_test', hash);
    expect(result.decision).toBe('SKIP');
    expect(result.priorContentHash).toBe(hash);
    expect(result.stillInContext).toBe(true);
  });

  test('returns INJECT_REFERENCE when hash matches but not in context', () => {
    const content = 'Original content for reintroduction test';
    const hash = computeContentHash(content);

    // Simulate prior injection that was compacted out
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_test', 1, 'initial', datetime('now'), '${hash}', 0)
    `);

    const result = checkReintroduction(db, 1, 'ses_test', hash);
    expect(result.decision).toBe('INJECT_REFERENCE');
    expect(result.priorContentHash).toBe(hash);
    expect(result.stillInContext).toBe(false);
  });

  test('returns INJECT_DELTA when hash differs (content updated)', () => {
    const oldHash = computeContentHash('Original content for reintroduction test');
    const newHash = computeContentHash('Updated content with new information');

    // Simulate prior injection with old hash
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_test', 1, 'initial', datetime('now'), '${oldHash}', 1)
    `);

    const result = checkReintroduction(db, 1, 'ses_test', newHash);
    expect(result.decision).toBe('INJECT_DELTA');
    expect(result.priorContentHash).toBe(oldHash);
  });

  test('uses most recent injection_log entry', () => {
    const hash1 = 'hash_old_old';
    const hash2 = computeContentHash('Original content for reintroduction test');

    // Insert older and newer injection records
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_test', 1, 'initial', '2026-03-01T10:00:00', '${hash1}', 0)
    `);
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_test', 1, 'reintroduction', '2026-03-02T10:00:00', '${hash2}', 1)
    `);

    const result = checkReintroduction(db, 1, 'ses_test', hash2);
    expect(result.decision).toBe('SKIP');
    expect(result.priorContentHash).toBe(hash2);
  });

  test('different sessions are independent', () => {
    const hash = computeContentHash('Original content for reintroduction test');

    // Inject in ses_other
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_other', 1, 'initial', datetime('now'), '${hash}', 1)
    `);

    // Check in ses_test — should be INJECT_FULL since no injection in this session
    const result = checkReintroduction(db, 1, 'ses_test', hash);
    expect(result.decision).toBe('INJECT_FULL');
  });
});

describe('resetInjectionLogForCompaction', () => {
  test('resets still_in_context for all entries in session', () => {
    const hash = 'test_hash';

    // Insert multiple injection_log entries
    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_test', 1, 'initial', datetime('now'), '${hash}', 1)
    `);

    const changes = resetInjectionLogForCompaction(db, 'ses_test');
    expect(changes).toBeGreaterThanOrEqual(1);

    // Verify reset
    const row = db.query<{ still_in_context: number }, [string]>(
      'SELECT still_in_context FROM injection_log WHERE session_id = ?'
    ).get('ses_test');
    expect(row!.still_in_context).toBe(0);
  });

  test('does not affect other sessions', () => {
    const hash = 'test_hash';

    db.exec(`
      INSERT INTO injection_log (session_id, state_entry_id, injection_type, injected_at, content_hash, still_in_context)
      VALUES ('ses_other', 1, 'initial', datetime('now'), '${hash}', 1)
    `);

    resetInjectionLogForCompaction(db, 'ses_test');

    // Other session should be unaffected
    const row = db.query<{ still_in_context: number }, [string]>(
      'SELECT still_in_context FROM injection_log WHERE session_id = ?'
    ).get('ses_other');
    expect(row!.still_in_context).toBe(1);
  });
});
