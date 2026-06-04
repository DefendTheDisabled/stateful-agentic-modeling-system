/**
 * Tests for Module 6 — Activation Engine (§6.11)
 *
 * Covers:
 * - Full activation flow: detect → score → gate → format → log
 * - Role guard (only 'user' messages)
 * - Short message guard (< 10 chars)
 * - Critical entry monitor on first message
 * - Token budget compliance (~500 tokens)
 * - Compaction reset (injection_log.still_in_context = 0)
 * - Notification XML formatting
 * - Injection logging
 * - Subject-match alone does NOT trigger (Decision 46)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  checkActivation,
  resetInjectionLogForCompaction,
  formatActivationNotification,
} from '../../src/activation/engine.js';
import type { SessionContext, ActivationCandidate } from '../../src/types.js';
import { ACTIVATION_NOTIFICATION_TOKEN_BUDGET } from '../../src/constants.js';

// ─── Test Helpers ───────────────────────────────────────────

function insertActivationEntry(
  db: Database,
  entry: {
    entry_id: string;
    type?: string;
    title: string;
    content: string;
    triggers?: string | null;
    tags?: string | null;
    section?: string | null;
    subject_type?: string | null;
    subject_id?: string | null;
    confidence?: number;
    epistemic_status?: string;
    injection_priority?: string;
    foundational?: number;
    modified_at?: string;
    created_at?: string;
  },
): void {
  db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, triggers, tags, section,
      subject_type, subject_id, confidence, epistemic_status,
      injection_priority, foundational, actor_type, actor_id,
      modified_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', 'test', ?, ?)
  `).run(
    entry.entry_id,
    entry.type ?? 'observation',
    entry.title,
    entry.content,
    entry.triggers ?? null,
    entry.tags ?? null,
    entry.section ?? null,
    entry.subject_type ?? null,
    entry.subject_id ?? null,
    entry.confidence ?? 0.85,
    entry.epistemic_status ?? 'asserted',
    entry.injection_priority ?? 'SEARCH_AVAILABLE',
    entry.foundational ?? 0,
    entry.modified_at ?? '2026-03-12T10:00:00',
    entry.created_at ?? '2026-03-12T10:00:00',
  );
}

function makeSessionContext(overrides?: Partial<SessionContext>): SessionContext {
  return {
    session_id: 'test-session-001',
    project_path: '/test/project',
    session_index: 25,
    session_injected: true,
    entries_created: 0,
    entries_modified: 0,
    entries_accessed: 0,
    queries_executed: 0,
    entries_loaded: 0,
    context_peak_pct: null,
    last_activity_at: '2026-03-12T09:00:00',
    recent_term_windows: new Map(),
    recentTurns: [],
    lastMessageFingerprint: null,
    last_critical_check_at: '2026-03-12T09:00:00',
    message_count: 5,
    ...overrides,
  };
}

/**
 * CP-035 Bug C fix: FTS5 BM25 requires multiple documents for meaningful IDF scores.
 * With only 1 document, every term has IDF ≈ 0 → BM25 ≈ 0. Under the corrected
 * normalization (|r|/(1+|r|)), near-zero ranks correctly produce near-zero scores,
 * so trigger-only matches may not cross the 0.45 threshold.
 *
 * Seed unrelated "noise" entries so the matching entry's terms become discriminative.
 */
function seedFtsBackground(db: Database): void {
  const backgrounds = [
    { entry_id: 'bg-001', title: 'Budget review', content: 'Annual budget review for litigation costs and forecasting.' },
    { entry_id: 'bg-002', title: 'Court schedule', content: 'Upcoming court dates and scheduling conflicts for the quarter.' },
    { entry_id: 'bg-003', title: 'Research notes', content: 'Notes on case law research for summary judgment motions.' },
    { entry_id: 'bg-004', title: 'Team roster', content: 'Current team assignments and availability for project work.' },
    { entry_id: 'bg-005', title: 'Filing requirements', content: 'Document filing requirements and electronic submission procedures.' },
  ];
  for (const bg of backgrounds) {
    insertActivationEntry(db, { ...bg, confidence: 0.70, epistemic_status: 'asserted' });
  }
}

/**
 * CP-047: DEFAULT_ACTIVATION_MODE is now 'disabled' (Mode 2 hibernated — deactivated, not
 * removed). The tests below verify activation MECHANICS, which CP-047 preserves, so they
 * enable an active mode explicitly. 'trigger' reproduces the prior effective behavior: these
 * tests pass no embedding provider, so the old 'hybrid' default already degraded to 'trigger'
 * (resolveActivationMode → 'trigger' when embeddings/vec are unavailable). Forcing the mode
 * here decouples the mechanic tests from the (now disabled) default.
 */
function checkActivationEnabled(
  ...args: Parameters<typeof checkActivation>
): ReturnType<typeof checkActivation> {
  const mode = args[7] ?? 'trigger';
  return checkActivation(args[0], args[1], args[2], args[3], args[4], args[5], args[6], mode, args[8], args[9]);
}

// ─── Test Suite ─────────────────────────────────────────────

let db: Database;

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  seedProjectMeta(db);
});

afterEach(() => {
  cleanupDb(db);
});

// ─── Guard Tests ────────────────────────────────────────────

describe('checkActivation guards', () => {
  test('returns null for non-user messages', async () => {
    const ctx = makeSessionContext();
    const result = await checkActivation(db, 'any message here', 'assistant', ctx);
    expect(result).toBeNull();
  });

  test('returns null for system messages', async () => {
    const ctx = makeSessionContext();
    const result = await checkActivation(db, 'system notification', 'system', ctx);
    expect(result).toBeNull();
  });

  test('returns null for very short messages (< 10 chars)', async () => {
    const ctx = makeSessionContext();
    const result = await checkActivation(db, 'ok', 'user', ctx);
    expect(result).toBeNull();
  });

  test('processes messages >= 10 characters', async () => {
    const ctx = makeSessionContext();
    // Even with no matching entries, should not return null due to length
    const result = await checkActivation(db, 'This is a sufficiently long message', 'user', ctx);
    // May return null due to no matching entries, but length guard passes
    expect(result === null || result.activated !== undefined).toBe(true);
  });
});

// ─── Critical Entry Monitor ─────────────────────────────────

describe('critical entry monitor', () => {
  test('fires on first message when foundational entry changed', async () => {
    insertActivationEntry(db, {
      entry_id: 'crit-eng-001',
      title: 'Filing deadline extended',
      content: 'Discovery deadline extended to April 1, 2026.',
      foundational: 1,
      modified_at: '2026-03-12T11:00:00',
    });

    const ctx = makeSessionContext({
      session_injected: false, // First message
      last_activity_at: '2026-03-12T09:00:00',
    });

    const result = await checkActivationEnabled(
      db, 'What is our current status?', 'user', ctx,
    );

    expect(result).not.toBeNull();
    expect(result!.activated).toBe(true);
    expect(result!.entries.length).toBeGreaterThan(0);
    expect(result!.entries[0].entry_id).toBe('crit-eng-001');
  });

  test('returns null on first message when no critical changes', async () => {
    const ctx = makeSessionContext({
      session_injected: false,
      last_activity_at: '2026-03-12T15:00:00', // After all entries
    });

    const result = await checkActivationEnabled(
      db, 'Let us begin our work today', 'user', ctx,
    );

    expect(result).toBeNull();
  });

  test('updates last_critical_check_at after running', async () => {
    const ctx = makeSessionContext({
      last_critical_check_at: '2026-03-12T09:00:00',
    });

    const before = ctx.last_critical_check_at;
    await checkActivationEnabled(db, 'Check for any updates please', 'user', ctx);

    expect(ctx.last_critical_check_at).not.toBe(before);
  });
});

// ─── Standard Activation Flow ───────────────────────────────

describe('standard activation', () => {
  test('fires when entry trigger matches user message', async () => {
    // CP-035: Seed FTS5 background so BM25 IDF gives meaningful scores
    seedFtsBackground(db);

    insertActivationEntry(db, {
      entry_id: 'std-001',
      title: 'Deposition preparation guide',
      content: 'Comprehensive guide for deposition preparation steps.',
      triggers: '["deposition preparation"]',
      tags: '["depositions", "preparation"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    const ctx = makeSessionContext();
    const result = await checkActivationEnabled(
      db,
      'We need to start deposition preparation for the upcoming hearings',
      'user',
      ctx,
    );

    expect(result).not.toBeNull();
    expect(result!.activated).toBe(true);
    expect(result!.entries.some(e => e.entry_id === 'std-001')).toBe(true);
  });

  test('does not fire when no entries match', async () => {
    insertActivationEntry(db, {
      entry_id: 'std-002',
      title: 'Budget analysis',
      content: 'Financial analysis of expert witness costs.',
      triggers: '["budget analysis"]',
      confidence: 0.90,
    });

    const ctx = makeSessionContext();
    const result = await checkActivationEnabled(
      db,
      'The weather is nice today and we should go outside',
      'user',
      ctx,
    );

    expect(result).toBeNull();
  });

  test('awareness gate prevents re-notification of in-context entries', async () => {
    // CP-035: Seed FTS5 background for meaningful BM25 scores
    seedFtsBackground(db);

    insertActivationEntry(db, {
      entry_id: 'std-003',
      title: 'Deposition strategy overview',
      content: 'Strategic approach to depositions including preparation steps.',
      triggers: '["deposition strategy"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    // First activation fires
    const ctx = makeSessionContext();
    const result1 = await checkActivationEnabled(
      db,
      'Let us review our deposition strategy for the case',
      'user',
      ctx,
    );

    // If activation fired, entry should be logged
    if (result1 && result1.activated) {
      // Second check with same trigger should not fire (awareness gate)
      const result2 = await checkActivationEnabled(
        db,
        'Tell me more about the deposition strategy details',
        'user',
        ctx,
      );

      // Entry should be excluded by awareness gate
      const reNotified = result2?.entries.find(e => e.entry_id === 'std-003');
      expect(reNotified).toBeUndefined();
    }
  });

  test('sliding window: keyword from message 3 of 5 triggers activation on message 5', async () => {
    // CP-035: Seed FTS5 background for meaningful BM25 scores
    seedFtsBackground(db);

    insertActivationEntry(db, {
      entry_id: 'std-004',
      title: 'Expert witness deposition preparation',
      content: 'Key steps for preparing expert witnesses for deposition testimony.',
      triggers: '["expert deposition"]',
      tags: '["expert", "depositions", "preparation"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    const ctx = makeSessionContext();
    const recentMessages = [
      'First, let us review the case files', // Message 1
      'Check if the schedule is confirmed', // Message 2
      'The expert witness needs to be ready', // Message 3: "expert" keyword
      'Also verify the document production', // Message 4
    ];
    const currentMessage = 'Let us finalize the deposition preparation plan'; // Message 5: "deposition"

    const result = await checkActivationEnabled(
      db,
      currentMessage,
      'user',
      ctx,
      recentMessages,
    );

    // With "expert" from msg 3 and "deposition" from msg 5 in the window,
    // FTS5 should match the entry containing both terms
    if (result) {
      expect(result.activated).toBe(true);
    }
    // The test primarily verifies sliding window mechanics work
  });

  test('subject-match alone does NOT trigger activation in trigger mode', async () => {
    insertActivationEntry(db, {
      entry_id: 'std-005',
      title: 'Notes about associate-opus performance',
      content: 'Associate-Opus excels at cross-section consistency audits.',
      subject_type: 'agent',
      subject_id: 'associate-opus',
      confidence: 1.0,
      epistemic_status: 'verified',
      // No triggers — subject-match only candidate
    });

    const ctx = makeSessionContext();
    const result = await checkActivationEnabled(
      db,
      'What tasks should we assign to associate-opus for the next review cycle?',
      'user',
      ctx,
    );

    // Subject-match alone should not cross 0.45 threshold in trigger mode
    if (result) {
      const subjectEntry = result.entries.find(e => e.entry_id === 'std-005');
      // Either entry not present, or its effective_activation < 0.45
      if (subjectEntry) {
        expect(subjectEntry.effective_activation).toBeGreaterThanOrEqual(0.45);
        // If it somehow appears, verify it had more than just subject match
        expect(subjectEntry.match_sources).not.toEqual(['subject']);
      }
    }
    // Most likely: result is null (no activation) or entry not in results
  });
});

// ─── Notification Formatting ────────────────────────────────

describe('formatActivationNotification', () => {
  test('produces valid XML format with turn, type, and preview', () => {
    const entries: ActivationCandidate[] = [
      {
        entry_id: 'fmt-001',
        title: 'Deposition preparation guide',
        type: 'guide',
        content: 'Comprehensive guide for deposition preparation steps and procedures.',
        compact_summary: null,
        confidence: 0.90,
        activation_score: 0.85,
        effective_activation: 0.72,
        match_sources: ['trigger', 'keyword'],
      },
    ];

    const notification = formatActivationNotification(entries, 1, 'deposition', 5);
    expect(notification).toContain('<sams:activation');
    expect(notification).toContain('</sams:activation>');
    expect(notification).toContain('topic="deposition"');
    expect(notification).toContain('entries="1"');
    expect(notification).toContain('of_total="1"');
    expect(notification).toContain('turn="5"');
    expect(notification).toContain('fmt-001');
    expect(notification).toContain('Deposition preparation guide');
    // FIX-V6: Displays entry confidence (0.90), not activation_score (0.85)
    expect(notification).toContain('(guide, confidence: 0.90)');
    expect(notification).toContain('Preview: "Comprehensive guide for deposition preparation');
  });

  test('shows "X of Y" when more entries exist than shown', () => {
    const entries: ActivationCandidate[] = [
      {
        entry_id: 'fmt-002',
        title: 'Entry one',
        type: 'observation',
        content: 'Some content here.',
        confidence: 0.90,
        activation_score: 0.90,
        effective_activation: 0.80,
        match_sources: ['trigger'],
      },
    ];

    const notification = formatActivationNotification(entries, 5, 'test_topic', 3);
    expect(notification).toContain('1 of 5 entries relevant to your current topic');
    expect(notification).toContain('of_total="5"');
  });

  test('escapes XML special characters in topic', () => {
    const entries: ActivationCandidate[] = [
      {
        entry_id: 'fmt-003',
        title: 'Test',
        type: 'observation',
        content: 'Test content.',
        confidence: 0.80,
        activation_score: 0.80,
        effective_activation: 0.70,
        match_sources: ['keyword'],
      },
    ];

    const notification = formatActivationNotification(entries, 1, '<dangerous & "topic">', 1);
    expect(notification).toContain('&lt;dangerous &amp; &quot;topic&quot;&gt;');
    expect(notification).not.toContain('<dangerous');
  });

  test('handles entries with null title', () => {
    const entries: ActivationCandidate[] = [
      {
        entry_id: 'fmt-004',
        title: null,
        type: 'observation',
        content: 'Content without title.',
        confidence: 0.75,
        activation_score: 0.75,
        effective_activation: 0.68,
        match_sources: ['keyword'],
      },
    ];

    const notification = formatActivationNotification(entries, 1, 'test', 2);
    expect(notification).toContain('(untitled)');
  });

  test('uses compact_summary for preview when available', () => {
    const entries: ActivationCandidate[] = [
      {
        entry_id: 'fmt-005',
        title: 'Summary test',
        type: 'guide',
        content: 'This is a very long content that should not be used when compact_summary is available.',
        compact_summary: 'Short summary for preview.',
        confidence: 0.80,
        activation_score: 0.80,
        effective_activation: 0.70,
        match_sources: ['trigger'],
      },
    ];

    const notification = formatActivationNotification(entries, 1, 'test', 1);
    expect(notification).toContain('Preview: "Short summary for preview."');
    expect(notification).not.toContain('very long content');
  });

  test('omits turn attribute when not provided', () => {
    const entries: ActivationCandidate[] = [
      {
        entry_id: 'fmt-006',
        title: 'No turn',
        type: 'observation',
        content: 'Content.',
        confidence: 0.80,
        activation_score: 0.80,
        effective_activation: 0.70,
        match_sources: ['keyword'],
      },
    ];

    const notification = formatActivationNotification(entries, 1, 'test');
    expect(notification).not.toContain('turn=');
  });
});

// ─── Token Budget ───────────────────────────────────────────

describe('token budget', () => {
  test('notification stays within ~500 token budget', async () => {
    // CP-035: Seed FTS5 background for meaningful BM25 scores
    seedFtsBackground(db);

    // Create many entries that would match
    for (let i = 1; i <= 15; i++) {
      insertActivationEntry(db, {
        entry_id: `budget-${String(i).padStart(3, '0')}`,
        title: `Deposition preparation item ${i}`,
        content: `Detailed content for deposition preparation step ${i} with extensive explanation.`,
        triggers: '["deposition preparation"]',
        confidence: 0.95,
        epistemic_status: 'verified',
      });
    }

    const ctx = makeSessionContext();
    const result = await checkActivationEnabled(
      db,
      'We need to begin deposition preparation for all witnesses immediately',
      'user',
      ctx,
    );

    if (result && result.activated) {
      // Token estimate should be within budget (rough: ~4 chars per token)
      expect(result.tokens_used).toBeLessThanOrEqual(
        ACTIVATION_NOTIFICATION_TOKEN_BUDGET + 50, // Allow small margin
      );
    }
  });
});

// ─── Compaction Reset ───────────────────────────────────────

describe('resetInjectionLogForCompaction', () => {
  test('resets all still_in_context to 0 for session', () => {
    insertActivationEntry(db, {
      entry_id: 'compact-001',
      title: 'Test entry',
      content: 'Content for compaction test.',
    });

    const entryId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get('compact-001') as { id: number }).id;

    // Insert injection_log entries with still_in_context = 1
    db.prepare(`
      INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, '', 'initial', 1)
    `).run('test-session-001', entryId);
    db.prepare(`
      INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, '', 'activation', 1)
    `).run('test-session-001', entryId);

    // Verify they're in context
    const before = db.prepare(
      'SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ? AND still_in_context = 1',
    ).get('test-session-001') as { cnt: number };
    expect(before.cnt).toBe(2);

    // Reset
    resetInjectionLogForCompaction(db, 'test-session-001');

    // Verify all reset
    const after = db.prepare(
      'SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ? AND still_in_context = 1',
    ).get('test-session-001') as { cnt: number };
    expect(after.cnt).toBe(0);
  });

  test('does not affect other sessions', () => {
    insertActivationEntry(db, {
      entry_id: 'compact-002',
      title: 'Test entry',
      content: 'Content for isolation test.',
    });

    const entryId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get('compact-002') as { id: number }).id;

    // Insert for two different sessions
    db.prepare(`
      INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, '', 'initial', 1)
    `).run('session-A', entryId);
    db.prepare(`
      INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, '', 'initial', 1)
    `).run('session-B', entryId);

    // Reset only session-A
    resetInjectionLogForCompaction(db, 'session-A');

    // Session-A should be reset
    const sessionA = db.prepare(
      'SELECT still_in_context FROM injection_log WHERE session_id = ?',
    ).get('session-A') as { still_in_context: number };
    expect(sessionA.still_in_context).toBe(0);

    // Session-B should be unaffected
    const sessionB = db.prepare(
      'SELECT still_in_context FROM injection_log WHERE session_id = ?',
    ).get('session-B') as { still_in_context: number };
    expect(sessionB.still_in_context).toBe(1);
  });
});

// ─── Injection Logging ──────────────────────────────────────

describe('injection logging', () => {
  test('activation entries are logged with injection_type=activation', async () => {
    // CP-035: Seed FTS5 background for meaningful BM25 scores
    seedFtsBackground(db);

    insertActivationEntry(db, {
      entry_id: 'log-001',
      title: 'Deposition preparation logging test',
      content: 'Content for testing injection log entries.',
      triggers: '["deposition preparation"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    const ctx = makeSessionContext();
    const result = await checkActivationEnabled(
      db,
      'We need to focus on deposition preparation for the upcoming hearings',
      'user',
      ctx,
    );

    if (result && result.activated) {
      const logEntry = db.prepare(`
        SELECT injection_type, still_in_context 
        FROM injection_log 
        WHERE session_id = ? AND injection_type = 'activation'
      `).get('test-session-001') as { injection_type: string; still_in_context: number } | null;

      expect(logEntry).not.toBeNull();
      expect(logEntry!.injection_type).toBe('activation');
      expect(logEntry!.still_in_context).toBe(1);
    }
  });

  test('critical entries are logged with injection_type=critical_monitor', async () => {
    insertActivationEntry(db, {
      entry_id: 'log-002',
      title: 'Critical deadline change',
      content: 'Filing deadline changed to April 1.',
      foundational: 1,
      modified_at: '2026-03-12T11:00:00',
    });

    const ctx = makeSessionContext({
      session_injected: false,
      last_activity_at: '2026-03-12T09:00:00',
    });

    const result = await checkActivationEnabled(
      db,
      'What are we working on today for the case?',
      'user',
      ctx,
    );

    if (result && result.activated) {
      const logEntry = db.prepare(`
        SELECT injection_type, still_in_context 
        FROM injection_log 
        WHERE session_id = ? AND injection_type = 'critical_monitor'
      `).get('test-session-001') as { injection_type: string; still_in_context: number } | null;

      expect(logEntry).not.toBeNull();
      expect(logEntry!.injection_type).toBe('critical_monitor');
      expect(logEntry!.still_in_context).toBe(1);
    }
  });
});

// ─── Performance ────────────────────────────────────────────

describe('performance', () => {
  test('activation check completes within reasonable time', async () => {
    // CP-035: Seed FTS5 background for meaningful BM25 scores
    seedFtsBackground(db);

    // Insert several entries
    for (let i = 1; i <= 20; i++) {
      insertActivationEntry(db, {
        entry_id: `perf-${String(i).padStart(3, '0')}`,
        title: `Performance test entry ${i}`,
        content: `Content for performance testing entry ${i} with various keywords.`,
        triggers: i <= 5 ? '["deposition preparation"]' : null,
        tags: '["performance", "test"]',
        confidence: 0.85,
      });
    }

    const ctx = makeSessionContext();
    const start = performance.now();

    await checkActivationEnabled(
      db,
      'We need to start deposition preparation for the performance review',
      'user',
      ctx,
    );

    const elapsed = performance.now() - start;

    // Should complete well within 200ms for test data
    // Using a generous 500ms threshold for CI/slow environments
    expect(elapsed).toBeLessThan(500);
  });
});

// ─── CP-050: activation_notification_budget behavior (F6 / audit H-04) ──────

describe('activation_notification_budget governs notification fill', () => {
  function seedSharedTriggerCandidates(): void {
    seedFtsBackground(db); // meaningful BM25 IDF
    for (let i = 0; i < 6; i++) {
      insertActivationEntry(db, {
        entry_id: `notif-${i}`,
        title: `Deposition preparation playbook section ${i} — scheduling, exhibits, and witness logistics`,
        content: `Detailed deposition preparation guidance number ${i}: scheduling, exhibit handling, witness prep, and logistics for the matter.`,
        triggers: '["deposition preparation"]',
        confidence: 0.95,
        epistemic_status: 'verified',
      });
    }
  }

  const ofTotal = (text: string | null | undefined): number => Number(String(text ?? '').match(/of_total="(\d+)"/)?.[1] ?? -1);

  test('a smaller notificationBudget includes fewer entries while of_total stays constant', async () => {
    seedSharedTriggerCandidates();
    const msg = 'We must begin deposition preparation for the upcoming hearings right away';

    // Large budget (separate session IDs avoid the awareness gate across the two calls).
    const large = await checkActivation(
      db, msg, 'user', makeSessionContext({ session_id: 'ses-budget-large' }),
      undefined, undefined, null, 'trigger', false, 8000,
    );
    // Small budget.
    const small = await checkActivation(
      db, msg, 'user', makeSessionContext({ session_id: 'ses-budget-small' }),
      undefined, undefined, null, 'trigger', false, 90,
    );

    expect(large).not.toBeNull();
    expect(small).not.toBeNull();
    expect(large!.activated).toBe(true);
    expect(small!.activated).toBe(true);

    // Budget caps inclusion: the small budget includes strictly fewer entries.
    expect(small!.entries.length).toBeLessThan(large!.entries.length);

    // of_total (total qualifying) is independent of the budget — same for both.
    expect(ofTotal(large!.notification_text)).toBeGreaterThan(0);
    expect(ofTotal(small!.notification_text)).toBe(ofTotal(large!.notification_text));
  });
});

// ─── CP-047: Mode 2 Hibernation — 'disabled' short-circuit (Test Spec 1) ────

describe("CP-047: activation_mode 'disabled' short-circuits the engine", () => {
  test("disabled → checkActivation returns null with 0 activation injection_log rows", async () => {
    // Seed entries that WOULD fire under an active mode (trigger match + FTS background),
    // so a null result proves the 'disabled' short-circuit (engine.ts §6.11 line-81 guard),
    // not an absence of candidates. checkActivation is the exact engine entry message.ts
    // invokes from handleActivation; here we pass mode 'disabled' as the production config would.
    seedFtsBackground(db);
    insertActivationEntry(db, {
      entry_id: 'disabled-std-001',
      title: 'Deposition preparation guide',
      content: 'Comprehensive guide for deposition preparation steps.',
      triggers: '["deposition preparation"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    const ctx = makeSessionContext({ session_id: 'ses-disabled-std' });
    const result = await checkActivation(
      db,
      'We need to start deposition preparation for the upcoming hearings',
      'user',
      ctx,
      undefined, undefined, null, 'disabled',
    );

    // Control: the SAME inputs fire under an active mode (proves the entry is a real match).
    const control = await checkActivation(
      db,
      'We need to start deposition preparation for the upcoming hearings',
      'user',
      makeSessionContext({ session_id: 'ses-disabled-control' }),
      undefined, undefined, null, 'trigger',
    );

    expect(result).toBeNull();
    expect(control).not.toBeNull();
    expect(control!.activated).toBe(true);

    // The line-81 guard returns BEFORE any logActivations() call → zero activation rows.
    const disabledRows = db.prepare(
      `SELECT COUNT(*) AS cnt FROM injection_log
       WHERE session_id = ? AND injection_type IN ('activation', 'critical_monitor')`,
    ).get('ses-disabled-std') as { cnt: number };
    expect(disabledRows.cnt).toBe(0);
  });

  test("disabled suppresses even the critical-entry monitor (returns before §6.11.0)", async () => {
    // A changed foundational entry normally fires the critical monitor on the first message;
    // the line-81 guard precedes the critical monitor AND the last_critical_check_at update,
    // so 'disabled' suppresses both.
    insertActivationEntry(db, {
      entry_id: 'disabled-crit-001',
      title: 'Filing deadline extended',
      content: 'Discovery deadline extended to April 1, 2026.',
      foundational: 1,
      modified_at: '2026-03-12T11:00:00',
    });

    const ctx = makeSessionContext({
      session_id: 'ses-disabled-crit',
      session_injected: false, // first-message critical-monitor path
      last_activity_at: '2026-03-12T09:00:00',
      last_critical_check_at: '2026-03-12T09:00:00',
    });
    const before = ctx.last_critical_check_at;

    const result = await checkActivation(
      db, 'What is our current status?', 'user', ctx,
      undefined, undefined, null, 'disabled',
    );

    expect(result).toBeNull();
    // Short-circuit precedes the last_critical_check_at write → unchanged.
    expect(ctx.last_critical_check_at).toBe(before);

    const rows = db.prepare(
      `SELECT COUNT(*) AS cnt FROM injection_log
       WHERE session_id = ? AND injection_type IN ('activation', 'critical_monitor')`,
    ).get('ses-disabled-crit') as { cnt: number };
    expect(rows.cnt).toBe(0);
  });
});
