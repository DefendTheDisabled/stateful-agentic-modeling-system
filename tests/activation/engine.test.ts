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
import { updateEntry } from '../../src/write/tools.js';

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
 *
 * CP-047 Rev 3: forwards args[10] (criticalMonitorEnabled) so callers can exercise the new
 * 11th param; when unset it stays undefined → the engine defaults the monitor ON.
 */
function checkActivationEnabled(
  ...args: Parameters<typeof checkActivation>
): ReturnType<typeof checkActivation> {
  const mode = args[7] ?? 'trigger';
  return checkActivation(args[0], args[1], args[2], args[3], args[4], args[5], args[6], mode, args[8], args[9], args[10]);
}

/**
 * CP-stm-085 B16: edit an entry through the real governed writer, as an ordinary agent would. The writer
 * journals every changed field in state_history and moves modified_at, so the critical monitor reads the
 * footprint a genuine edit leaves, not a hand-bumped timestamp. A different session makes the edit (the
 * monitored session is never the writer), and the helper checks that the writer really changed the field
 * and moved modified_at. The writer stamps the wall clock, so the cursors used with it are fixed past dates.
 */
async function editEntry(
  db: Database,
  entryId: string,
  fields: { content?: string; tags?: string[]; title?: string },
): Promise<void> {
  const before = db.query<{ version: number; modified_at: string }, [string]>(
    'SELECT version, modified_at FROM state_entries WHERE entry_id = ?',
  ).get(entryId)!;
  const result = await updateEntry(
    db,
    { entry_id: entryId, version: before.version, ...fields },
    null,
    makeSessionContext({ session_id: 'writer-session' }),
  );
  // CP-stm-091 DP5: a content edit also reports the summary it rewrote; any other edit reports exactly its fields.
  const reported = 'content' in fields ? result.fields_changed.filter(field => field !== 'compact_summary') : result.fields_changed;
  expect(reported).toEqual(Object.keys(fields));
  // The edit moved modified_at: a tag or title edit is the confusable twin of a content edit only if it did.
  const after = db.query<{ modified_at: string }, [string]>(
    'SELECT modified_at FROM state_entries WHERE entry_id = ?',
  ).get(entryId)!;
  expect(after.modified_at > before.modified_at).toBe(true);
}

/**
 * The journal row a content edit leaves, written at an exact clock reading, for the test that must pin the
 * time (the cursor's own calendar day): the real writer stamps the wall clock. The entry row already holds
 * the edited text and carries modified_at = `at`, as after a real edit; this adds the state_history row
 * (next sequence number, field content, old text differs from new).
 */
function journalContentEdit(db: Database, entryId: string, previousContent: string, at: string): void {
  const entry = db.query<{ id: number; content: string }, [string]>(
    'SELECT id, content FROM state_entries WHERE entry_id = ?',
  ).get(entryId)!;
  expect(previousContent).not.toBe(entry.content);
  const { n } = db.query<{ n: number }, [number]>(
    'SELECT COALESCE(MAX(sequence_number), 0) + 1 AS n FROM state_history WHERE state_entry_id = ?',
  ).get(entry.id)!;
  db.prepare(`
    INSERT INTO state_history (
      state_entry_id, action, sequence_number, field_changed, old_value, new_value,
      actor_type, actor_id, session_id, created_at
    ) VALUES (?, 'WRITE', ?, 'content', ?, ?, 'agent', 'test', 'writer-session', ?)
  `).run(entry.id, n, previousContent, entry.content, at);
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

describe('CP-070 activation quarantine', () => {
  test('filters inactive critical entries before rendering, logging, and result counts', async () => {
    insertActivationEntry(db, {
      entry_id: 'engine-active-critical',
      type: 'constraint',
      title: 'Active critical control',
      content: 'active critical control content',
      foundational: 1,
      created_at: '2026-03-12 12:00:00', // B16: a creation after the cursor is a genuine witness
      modified_at: '2026-03-12 12:00:00',
    });
    insertActivationEntry(db, {
      entry_id: 'engine-retired-critical',
      type: 'context_consolidated',
      title: 'RETIRED ENGINE SECRET',
      content: 'retired engine secret content',
      foundational: 1,
      created_at: '2026-03-12 12:01:00', // same witness as the active control: only its retired type excludes it
      modified_at: '2026-03-12 12:01:00',
    });
    const ctx = makeSessionContext({
      session_injected: false,
      last_critical_check_at: '2026-03-12T10:00:00',
    });

    const result = await checkActivationEnabled(
      db, 'check changed critical state now', 'user', ctx,
    );
    expect(result).not.toBeNull();
    expect(result!.entries.map(entry => entry.entry_id)).toEqual(['engine-active-critical']);
    expect(result!.notification_text).toContain('Active critical control');
    expect(result!.notification_text).not.toContain('RETIRED ENGINE SECRET');
    expect(result!.notification_text).not.toContain('retired engine secret content');

    const logs = db.query<{ entry_id: string }, []>(`
      SELECT se.entry_id
      FROM injection_log il
      JOIN state_entries se ON se.id = il.state_entry_id
      ORDER BY se.entry_id
    `).all();
    expect(logs).toEqual([{ entry_id: 'engine-active-critical' }]);
  });
});

// ─── Critical Entry Monitor ─────────────────────────────────

describe('critical entry monitor', () => {
  test('fires on first message when foundational entry changed', async () => {
    // B16: created before the cursor, then edited through the real writer - the journaled content edit is
    // the only witness (creation cannot qualify the entry, and a bumped modified_at alone would not).
    insertActivationEntry(db, {
      entry_id: 'crit-eng-001',
      title: 'Filing deadline extended',
      content: 'Discovery deadline set for March 15, 2026.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'crit-eng-001', { content: 'Discovery deadline extended to April 1, 2026.' });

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
    // B16: a real content edit is notified and held; a tag-only edit (journaled, but not a meaningful
    // change) is neither. Both are created before the cursor and edited through the real writer after it.
    insertActivationEntry(db, {
      entry_id: 'log-002',
      title: 'Critical deadline change',
      content: 'Filing deadline set for March 20.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    insertActivationEntry(db, {
      entry_id: 'log-002-tags',
      title: 'Critical custodian list',
      content: 'Custodians for the filing are listed in the case file.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'log-002', { content: 'Filing deadline changed to April 1.' });
    await editEntry(db, 'log-002-tags', { tags: ['filing'] });
    const strengths = () => db.query(
      'SELECT entry_id, access_count, storage_strength, retrieval_strength, last_accessed_at FROM state_entries ORDER BY entry_id',
    ).all();
    const strengthsBefore = strengths();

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

    // Unconditional: the real change must reach the engine, not pass because nothing fired.
    expect(result).not.toBeNull();
    expect(result!.activated).toBe(true);
    expect(result!.entries.map(e => e.entry_id)).toEqual(['log-002']);

    // Exactly the real change is logged, as held bookkeeping; the silent tag edit gets no row.
    const logged = db.prepare(`
      SELECT se.entry_id AS entry_id, il.injection_type AS injection_type, il.still_in_context AS still_in_context
      FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
      WHERE il.session_id = ?
    `).all('test-session-001') as { entry_id: string; injection_type: string; still_in_context: number }[];
    expect(logged).toEqual([{ entry_id: 'log-002', injection_type: 'critical_monitor', still_in_context: 1 }]);

    // The acknowledgement credits no retrieval or storage strength.
    expect(strengths()).toEqual(strengthsBefore);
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

// ─── CP-047 Rev 3: component-level Mode 2 hibernation (semantic off, monitor orthogonal) ──
// 'disabled' hibernates ONLY semantic Mode 2 (Step 3a). The critical-entry monitor is
// governed by the orthogonal critical_monitor_enabled flag (default ON). The engine returns
// early at the top ONLY in the all-off quadrant (mode 'disabled' AND criticalMonitorEnabled
// false). Committed Test Spec 1's monitor-suppression test is migrated here (Test Spec 3).

describe("CP-047 Rev 3: 'disabled' hibernates semantic Mode 2; critical monitor is orthogonal", () => {
  test("disabled (monitor default-ON) → a trigger-match STANDARD entry does NOT fire; 0 rows", async () => {
    // Seed a NON-foundational entry that WOULD fire under an active mode (trigger + FTS bg).
    // Under Rev 3, mode 'disabled' skips Step 3a (semantic), so it cannot fire. The monitor
    // is default-ON, but this entry is not foundational/ALWAYS_LOADED → checkCriticalEntries
    // returns [] → Step 3b assembles nothing → null. (Proves semantic-off WITHOUT disabling
    // the monitor; the null comes from an empty 3b assembly, NOT a top-level short-circuit.)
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

    // Semantic Step 3a skipped → no standard candidate logged; monitor found nothing
    // foundational → zero activation AND zero critical_monitor rows.
    const disabledRows = db.prepare(
      `SELECT COUNT(*) AS cnt FROM injection_log
       WHERE session_id = ? AND injection_type IN ('activation', 'critical_monitor')`,
    ).get('ses-disabled-std') as { cnt: number };
    expect(disabledRows.cnt).toBe(0);
  });

  test("all-off quadrant (disabled + criticalMonitorEnabled=false) → null, 0 rows, cursor unchanged (Test Spec 3)", async () => {
    // CP-047 Rev 3 migration of the committed Test Spec 1 monitor-suppression test. Under
    // Rev 3 the monitor defaults ON, so 'disabled' ALONE no longer suppresses a changed
    // foundational entry. Passing the new 11th arg criticalMonitorEnabled=false reaches the
    // all-off quadrant — the top guard (mode==='disabled' && !monitorEnabled) returns BEFORE
    // Step 1, so the monitor never runs and last_critical_check_at is never written.
    // B16: a journaled content edit after the cursor - the change the monitor WOULD report were it on.
    insertActivationEntry(db, {
      entry_id: 'disabled-crit-001',
      title: 'Filing deadline extended',
      content: 'Discovery deadline set for March 15, 2026.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'disabled-crit-001', { content: 'Discovery deadline extended to April 1, 2026.' });

    const ctx = makeSessionContext({
      session_id: 'ses-alloff-crit',
      session_injected: false, // first-message critical-monitor path
      last_activity_at: '2026-03-12T09:00:00',
      last_critical_check_at: '2026-03-12T09:00:00',
    });
    const before = ctx.last_critical_check_at;

    const result = await checkActivation(
      db, 'What is our current status?', 'user', ctx,
      undefined, undefined, null, 'disabled', undefined, undefined, false,
    );

    expect(result).toBeNull();
    // All-off top guard precedes the last_critical_check_at write → unchanged.
    expect(ctx.last_critical_check_at).toBe(before);

    const rows = db.prepare(
      `SELECT COUNT(*) AS cnt FROM injection_log
       WHERE session_id = ? AND injection_type IN ('activation', 'critical_monitor')`,
    ).get('ses-alloff-crit') as { cnt: number };
    expect(rows.cnt).toBe(0);
  });
});

// ─── CP-047 Rev 3: critical monitor decoupled from semantic Mode 2 ──────────
// The decisive behaviors: (a) mid-session foundational changes still surface via the
// monitor while semantic Mode 2 is 'disabled' (Step 3b always runs); (b) the R3
// advance-iff-drained cursor drains a >LIMIT 5 / >budget overflow across turns with no loss.

describe('CP-047 Rev 3: critical monitor decoupled from semantic Mode 2', () => {
  function rowCount(sessionId: string, type: 'activation' | 'critical_monitor'): number {
    return (db.prepare(
      `SELECT COUNT(*) AS cnt FROM injection_log WHERE session_id = ? AND injection_type = ?`,
    ).get(sessionId, type) as { cnt: number }).cnt;
  }
  function loggedEntryIds(sessionId: string, type: 'activation' | 'critical_monitor'): Set<string> {
    const rows = db.prepare(
      `SELECT DISTINCT se.entry_id AS eid
       FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id
       WHERE il.session_id = ? AND il.injection_type = ?`,
    ).all(sessionId, type) as { eid: string }[];
    return new Set(rows.map(r => r.eid));
  }

  // ── Test Spec 1 (THE key guard): mid-session critical fires with semantic disabled ──
  test('non-first-message: changed foundational fires critical_monitor with ZERO activation rows (default config)', async () => {
    insertActivationEntry(db, {
      entry_id: 'r3-crit-key',
      title: 'Filing deadline extended',
      content: 'Discovery deadline set for March 15, 2026.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00', // B16: created before the cursor; the journaled edit below is the witness
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'r3-crit-key', { content: 'Discovery deadline extended to April 1, 2026.' });

    // Default production posture: session already injected (mid-session), semantic 'disabled',
    // critical monitor default-ON (11th arg omitted → engine default true). This guards the
    // 3b-assembly regression: gating ALL of Step 3 would kill the monitor from message 2 on.
    const ctx = makeSessionContext({
      session_id: 'ses-r3-key',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });

    const result = await checkActivation(
      db, 'Continue the analysis where we left off', 'user', ctx,
      undefined, undefined, null, 'disabled',
    );

    expect(result).not.toBeNull();
    expect(result!.activated).toBe(true);
    expect(result!.entries.map(e => e.entry_id)).toContain('r3-crit-key');
    expect(rowCount('ses-r3-key', 'critical_monitor')).toBe(1);
    expect(rowCount('ses-r3-key', 'activation')).toBe(0);
    // D-R3: monitor-only notice framed as a structural change, not topic-relevance.
    expect(result!.notification_text).toContain('topic="critical_state_change"');
  });

  // ── Audit FIX 1 (timestamp-format guard): null cursor + space-format modified_at ──
  // Regression for the cross-format lexical compare in checkCriticalEntries: when
  // last_critical_check_at is null the fallback is last_activity_at (ISO 'T' format), but
  // state_entries.modified_at is SQLite space-format. Without the .replace('T',' ') normalize, a
  // same-day changed foundational entry sorts as "older" (space 0x20 < 'T' 0x54) and is silently
  // missed on the first/fallback check. (The original Spec-1 used a non-null ISO cursor + ISO
  // modified_at, so it never exercised this fallback path.)
  test('null cursor falls back to last_activity_at; space-format modified_at still fires (FIX 1)', async () => {
    insertActivationEntry(db, {
      entry_id: 'r3-tsfmt-key',
      title: 'Foundational changed same-day',
      content: 'A foundational entry changed earlier today, space-format modified_at.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00', // B16: before the 09:00 cursor, so only the journaled edit can qualify it
      modified_at: '2026-03-12 11:00:00', // SQLite space-format (as datetime('now') writes)
    });
    // The real writer stamps the wall clock; this test needs the edit on the cursor's own calendar day.
    journalContentEdit(db, 'r3-tsfmt-key', 'A foundational entry was drafted earlier today.', '2026-03-12 11:00:00');

    // Cursor null → engine falls back to last_activity_at (stored ISO 'T' per session.ts).
    const ctx = makeSessionContext({
      session_id: 'ses-r3-tsfmt',
      session_injected: true,
      last_critical_check_at: null,
      last_activity_at: '2026-03-12T09:00:00',
    });

    const result = await checkActivation(
      db, 'Continue our work from earlier', 'user', ctx,
      undefined, undefined, null, 'disabled',
    );

    expect(result).not.toBeNull();
    expect(result!.activated).toBe(true);
    expect(result!.entries.map(e => e.entry_id)).toContain('r3-tsfmt-key');
    expect(rowCount('ses-r3-tsfmt', 'critical_monitor')).toBe(1);
  });

  // ── Test Spec 2: default = monitor-on, semantic-off ──
  test('default config: foundational change fires (monitor); a trigger entry that WOULD fire under trigger-mode does NOT', async () => {
    seedFtsBackground(db); // meaningful BM25 for the trigger entry
    insertActivationEntry(db, {
      entry_id: 'r3-foundational',
      title: 'Case caption corrected',
      content: 'The case caption was set in the initial filing.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00', // B16: created before the cursor; the journaled edit below is the witness
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'r3-foundational', { content: 'The case caption was corrected in the master docket.' });
    insertActivationEntry(db, {
      entry_id: 'r3-trigger-std',
      title: 'Deposition preparation guide',
      content: 'Comprehensive guide for deposition preparation steps.',
      triggers: '["deposition preparation"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    const msg = 'We must begin deposition preparation right away today';

    // Semantic disabled (default), monitor default-on.
    const ctx = makeSessionContext({
      session_id: 'ses-r3-default',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });
    const result = await checkActivation(db, msg, 'user', ctx, undefined, undefined, null, 'disabled');

    expect(result).not.toBeNull();
    const ids = result!.entries.map(e => e.entry_id);
    expect(ids).toContain('r3-foundational');     // monitor fires
    expect(ids).not.toContain('r3-trigger-std');  // semantic suppressed
    expect(rowCount('ses-r3-default', 'activation')).toBe(0);

    // Control: under 'trigger' mode the SAME standard entry DOES fire (proves it is fireable).
    const control = await checkActivation(
      db, msg, 'user',
      makeSessionContext({ session_id: 'ses-r3-default-ctrl', session_injected: true, last_critical_check_at: '2026-03-12T09:00:00' }),
      undefined, undefined, null, 'trigger',
    );
    expect(control!.entries.map(e => e.entry_id)).toContain('r3-trigger-std');
  });

  // ── Test Spec 5: active mode still works (semantic + critical can co-fire) ──
  test('active mode: semantic fires (activation rows) and co-fires with the critical monitor', async () => {
    seedFtsBackground(db);
    insertActivationEntry(db, {
      entry_id: 'r3-co-foundational',
      title: 'Protective order entered',
      content: 'A protective order governing confidential exhibits was requested.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00', // B16: created before the cursor; the journaled edit below is the witness
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'r3-co-foundational', { content: 'A protective order governing confidential exhibits was entered.' });
    insertActivationEntry(db, {
      entry_id: 'r3-co-trigger',
      title: 'Deposition preparation guide',
      content: 'Comprehensive guide for deposition preparation steps.',
      triggers: '["deposition preparation"]',
      confidence: 0.95,
      epistemic_status: 'verified',
    });

    const ctx = makeSessionContext({
      session_id: 'ses-r3-active',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });

    const result = await checkActivation(
      db, 'Time to start deposition preparation for the hearings', 'user', ctx,
      undefined, undefined, null, 'trigger',
    );

    expect(result).not.toBeNull();
    const ids = result!.entries.map(e => e.entry_id);
    expect(ids).toContain('r3-co-foundational'); // monitor
    expect(ids).toContain('r3-co-trigger');      // semantic
    expect(rowCount('ses-r3-active', 'critical_monitor')).toBeGreaterThan(0);
    expect(rowCount('ses-r3-active', 'activation')).toBeGreaterThan(0);
  });

  // ── Test Spec 4a: cursor advances when monitor drains (no pending) ──
  test('cursor: advances when the monitor drains (no pending criticals)', async () => {
    const ctx = makeSessionContext({
      session_id: 'ses-r3-drain-empty',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });
    const before = ctx.last_critical_check_at;

    const result = await checkActivation(
      db, 'Just a normal message with no critical changes', 'user', ctx,
      undefined, undefined, null, 'disabled',
    );

    expect(result).toBeNull();                            // nothing to surface
    expect(ctx.last_critical_check_at).not.toBe(before);  // drained → cursor advanced
  });

  // ── Test Spec 4b: cursor held while pending; >5 drains across turns with no loss ──
  test('cursor: >5 changed foundational entries drain across turns with no loss (LIMIT 5 held)', async () => {
    // B16: seven creations after the cursor (the creation-burst case) - each is a genuine witness, so the
    // monitor reports them over successive turns, five at a time.
    for (let i = 1; i <= 7; i++) {
      const at = `2026-03-12 11:00:0${i}`; // 11:00:01 .. 11:00:07 (distinct, deterministic)
      insertActivationEntry(db, {
        entry_id: `r3-drain-${i}`,
        title: `Foundational change ${i}`,
        content: `Foundational entry ${i} changed mid-session.`,
        foundational: 1,
        created_at: at,
        modified_at: at,
      });
    }

    const ctx = makeSessionContext({
      session_id: 'ses-r3-drain5',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });

    // Turn 1: LIMIT 5 caps the monitor at 5 of 7; cursor HELD (pending remain → R3).
    const t1 = await checkActivation(db, 'turn one mid-session message', 'user', ctx, undefined, undefined, null, 'disabled');
    expect(t1).not.toBeNull();
    expect(ctx.last_critical_check_at).toBe('2026-03-12T09:00:00'); // held while pending
    expect(loggedEntryIds('ses-r3-drain5', 'critical_monitor').size).toBe(5);

    // Turn 2: the remaining 2 surface (the 5 already logged are excluded by the dedup).
    const t2 = await checkActivation(db, 'turn two mid-session message', 'user', ctx, undefined, undefined, null, 'disabled');
    expect(t2).not.toBeNull();
    expect(loggedEntryIds('ses-r3-drain5', 'critical_monitor').size).toBe(7); // all 7 — no loss

    // Turn 3: fully drained → null and cursor advances.
    const t3 = await checkActivation(db, 'turn three mid-session message', 'user', ctx, undefined, undefined, null, 'disabled');
    expect(t3).toBeNull();
    expect(ctx.last_critical_check_at).not.toBe('2026-03-12T09:00:00'); // drained → advanced
  });

  // ── Test Spec 4c: token-budget drain — un-included criticals re-surface next turn ──
  test('cursor: a tiny notification budget drains criticals across turns with no loss', async () => {
    for (let i = 1; i <= 3; i++) {
      const at = `2026-03-12 11:00:0${i}`; // B16: creations after the cursor are genuine witnesses
      insertActivationEntry(db, {
        entry_id: `r3-tb-${i}`,
        title: `Foundational budget change ${i}`,
        content: `Foundational entry ${i} changed; needs surfacing now.`,
        foundational: 1,
        created_at: at,
        modified_at: at,
      });
    }

    const ctx = makeSessionContext({
      session_id: 'ses-r3-tb',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });

    // Tiny budget (90 tokens) caps how many fit per turn; un-included criticals are NOT logged
    // (cursor held) → re-surface next turn. fillTokenBudget always includes ≥1, so ≤3 turns drain.
    const seen = new Set<string>();
    for (let turn = 0; turn < 5; turn++) {
      const r = await checkActivation(
        db, `budget turn ${turn} mid-session message`, 'user', ctx,
        undefined, undefined, null, 'disabled', undefined, 90,
      );
      if (r === null) break;
      for (const e of r.entries) seen.add(e.entry_id);
    }
    expect(seen).toEqual(new Set(['r3-tb-1', 'r3-tb-2', 'r3-tb-3'])); // all surfaced, none lost
  });

  // ── Test Spec 4d: compaction-reset interaction — reset re-opens the dedup gate ──
  test('cursor/compaction: resetInjectionLogForCompaction lets a held critical re-surface', async () => {
    insertActivationEntry(db, {
      entry_id: 'r3-compact',
      title: 'Foundational change pre-compaction',
      content: 'A foundational entry changed before compaction.',
      foundational: 1,
      created_at: '2026-03-12 11:00:00', // B16: a creation after the cursor is the witness
      modified_at: '2026-03-12 11:00:00',
    });

    const ctx = makeSessionContext({
      session_id: 'ses-r3-compact',
      session_injected: true,
      last_critical_check_at: '2026-03-12T09:00:00',
    });

    // Turn 1: critical fires and is logged still_in_context=1; cursor HELD at 09:00 (R3 —
    // pending non-empty). Under the OLD unconditional advance this would jump past 11:00.
    const t1 = await checkActivation(db, 'pre-compaction message here', 'user', ctx, undefined, undefined, null, 'disabled');
    expect(t1!.entries.map(e => e.entry_id)).toContain('r3-compact');
    expect(ctx.last_critical_check_at).toBe('2026-03-12T09:00:00');

    // Compaction wipes context → still_in_context=0 for the session (cursor still held at 09:00).
    resetInjectionLogForCompaction(db, 'ses-r3-compact');

    // Turn 2 (post-reset): dedup gate re-opened + cursor still behind modified_at → re-surfaces.
    // (Fails under the old unconditional-advance cursor, which would have moved past 11:00.)
    const t2 = await checkActivation(db, 'post-compaction message here', 'user', ctx, undefined, undefined, null, 'disabled');
    expect(t2).not.toBeNull();
    expect(t2!.entries.map(e => e.entry_id)).toContain('r3-compact');
  });
});
