/**
 * Tests for Module 6 — Stimulus Detection (§6.11.0, §6.11.1)
 *
 * Covers:
 * - Sliding window FTS5 query construction
 * - Term extraction and deduplication
 * - FTS5 trigger matching
 * - Subject-match detection
 * - Critical entry monitor
 * - Awareness gate (already-in-context filtering)
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  buildSlidingWindowQuery,
  detectStimulus,
  checkCriticalEntries,
  checkTriggerMatch,
} from '../../src/activation/stimulus.js';
import { updateEntry } from '../../src/write/tools.js';
import type { SessionContext } from '../../src/types.js';

// ─── Test Helpers ───────────────────────────────────────────

/** Insert a test entry with triggers (golden dataset doesn't include triggers) */
function insertActivationEntry(
  db: Database,
  entry: {
    entry_id: string;
    type?: string;
    title: string;
    content: string;
    triggers?: string;
    tags?: string;
    section?: string;
    subject_type?: string;
    subject_id?: string;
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

/** Create a minimal SessionContext for testing */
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
    last_critical_check_at: null,
    message_count: 5,
    ...overrides,
  };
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
 * The journal row a content edit leaves, written at an exact clock reading, for the tests that must pin the
 * time (a change that pre-dates the cursor): the real writer stamps the wall clock. The entry row already
 * holds the edited text and carries modified_at = `at`, as after a real edit; this adds the state_history
 * row (next sequence number, field content, old text differs from new).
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

// ─── buildSlidingWindowQuery ────────────────────────────────

describe('buildSlidingWindowQuery', () => {
  test('extracts terms from single message', () => {
    const query = buildSlidingWindowQuery(['discuss the case theory']);
    expect(query).toBeTruthy();
    expect(query).toContain('discuss');
    expect(query).toContain('case');
    expect(query).toContain('theory');
    // "the" is a stop word, should be removed
    expect(query).not.toContain(' the ');
  });

  test('unions terms from multiple messages in sliding window', () => {
    const messages = [
      'discuss case theory',
      'the defendant motion is weak',
      'review expert witness list',
    ];
    const query = buildSlidingWindowQuery(messages);
    expect(query).toContain('discuss');
    expect(query).toContain('defendant');
    expect(query).toContain('expert');
    expect(query).toContain('witness');
  });

  test('deduplicates terms across messages', () => {
    const messages = [
      'discuss the case theory',
      'review the case evidence',
    ];
    const query = buildSlidingWindowQuery(messages);
    // "case" appears in both, should only appear once in the OR expression
    const terms = query.split(' OR ');
    const caseCount = terms.filter(t => t.toLowerCase() === 'case').length;
    expect(caseCount).toBe(1);
  });

  test('limits to last ACTIVATION_KEYWORD_WINDOW messages', () => {
    // 7 messages but window is 5
    const messages = [
      'old message one',
      'old message two',
      'message three',
      'message four',
      'message five',
      'message six',
      'message seven recent',
    ];
    const query = buildSlidingWindowQuery(messages);
    // "old" should NOT be in the query (messages 0-1 are outside window of 5)
    // "recent" should be in the query
    expect(query).toContain('recent');
    // "old" is from messages before the window
    expect(query.toLowerCase()).not.toContain('old');
  });

  test('returns empty string for empty messages', () => {
    expect(buildSlidingWindowQuery([])).toBe('');
  });

  test('returns empty string for messages with only stop words', () => {
    expect(buildSlidingWindowQuery(['the a an is it'])).toBe('');
  });

  test('handles FTS5 special characters safely', () => {
    const query = buildSlidingWindowQuery(['test "quoted" (parentheses) AND OR NOT special*']);
    // Should not contain FTS5 operators or special chars
    expect(query).not.toContain('"');
    expect(query).not.toContain('*');
    expect(query).not.toContain('(');
    expect(query).toContain('test');
    expect(query).toContain('special');
  });
});

// ─── checkTriggerMatch ──────────────────────────────────────

describe('checkTriggerMatch', () => {
  test('returns 1.0 when trigger phrase matches message text', () => {
    const triggers = '["case theory", "theory of the case"]';
    expect(checkTriggerMatch(triggers, 'we need to discuss the case theory')).toBe(1.0);
  });

  test('returns 0.0 when no trigger matches', () => {
    const triggers = '["motion to compel"]';
    expect(checkTriggerMatch(triggers, 'discuss the motion strategy')).toBe(0.0);
  });

  test('case-insensitive matching', () => {
    const triggers = '["Expert Witness"]';
    expect(checkTriggerMatch(triggers, 'review expert witness qualifications')).toBe(1.0);
  });

  test('returns 0.0 for null triggers', () => {
    expect(checkTriggerMatch(null, 'any message')).toBe(0.0);
  });

  test('returns 0.0 for empty array', () => {
    expect(checkTriggerMatch('[]', 'any message')).toBe(0.0);
  });

  test('returns 0.0 for invalid JSON', () => {
    expect(checkTriggerMatch('not json', 'any message')).toBe(0.0);
  });

  test('partial trigger does not match — full phrase required', () => {
    const triggers = '["motion to compel"]';
    // "motion" alone should not match "motion to compel"
    expect(checkTriggerMatch(triggers, 'the motion is weak')).toBe(0.0);
  });

  test('matches if any trigger in array matches', () => {
    const triggers = '["case theory", "deposition prep", "expert witness"]';
    expect(checkTriggerMatch(triggers, 'let us do deposition prep')).toBe(1.0);
  });
});

// ─── detectStimulus ─────────────────────────────────────────

describe('detectStimulus', () => {
  test('returns candidates matching FTS5 keywords', () => {
    insertActivationEntry(db, {
      entry_id: 'act-001',
      title: 'Deposition preparation checklist',
      content: 'Steps for deposition preparation including witness review and document assembly.',
      triggers: '["deposition preparation", "deposition prep"]',
      tags: '["depositions", "preparation"]',
    });

    const ctx = makeSessionContext();
    const candidates = detectStimulus(db, ['We need to prepare for depositions'], ctx);

    expect(candidates.length).toBeGreaterThan(0);
    const match = candidates.find(c => c.entry_id === 'act-001');
    expect(match).toBeDefined();
    expect(match!.match_sources).toContain('keyword');
  });

  test('detects trigger matches in candidates', () => {
    insertActivationEntry(db, {
      entry_id: 'act-002',
      title: 'Expert witness Dr. Smith',
      content: 'Dr. Smith qualifications and deposition strategy.',
      triggers: '["expert witness", "Dr. Smith"]',
    });

    const ctx = makeSessionContext();
    const candidates = detectStimulus(
      db,
      ['We need our expert witness ready for the hearing'],
      ctx,
    );

    const match = candidates.find(c => c.entry_id === 'act-002');
    expect(match).toBeDefined();
    expect(match!.trigger_match).toBe(1.0);
    expect(match!.match_sources).toContain('trigger');
  });

  test('finds subject-match candidates', () => {
    insertActivationEntry(db, {
      entry_id: 'act-003',
      title: 'Agent performance notes',
      content: 'Associate-Opus excels at cross-section audits.',
      subject_type: 'agent',
      subject_id: 'associate-opus',
    });

    const ctx = makeSessionContext();
    const candidates = detectStimulus(
      db,
      ['What tasks should we give associate-opus next?'],
      ctx,
    );

    const match = candidates.find(c => c.entry_id === 'act-003');
    expect(match).toBeDefined();
    expect(match!.match_sources).toContain('subject');
    expect(match!.subject_match).toBe(true);
  });

  test('deduplicates FTS5 and subject-match candidates', () => {
    insertActivationEntry(db, {
      entry_id: 'act-004',
      title: 'Defendant corporate structure analysis',
      content: 'Defendant Corp is a Delaware LLC with subsidiaries.',
      triggers: '["defendant"]',
      subject_type: 'concept',
      subject_id: 'defendant',
    });

    const ctx = makeSessionContext();
    const candidates = detectStimulus(
      db,
      ['Tell me about the defendant corporate structure'],
      ctx,
    );

    // Should not have duplicate entries
    const ids = candidates.map(c => c.entry_id);
    const unique = new Set(ids);
    expect(ids.length).toBe(unique.size);

    const match = candidates.find(c => c.entry_id === 'act-004');
    expect(match).toBeDefined();
    // Should have both keyword and subject sources
    expect(match!.match_sources).toContain('keyword');
    expect(match!.match_sources).toContain('subject');
  });

  test('excludes eliminated and superseded entries', () => {
    insertActivationEntry(db, {
      entry_id: 'act-005',
      title: 'Old deposition strategy',
      content: 'Outdated deposition preparation approach.',
      triggers: '["deposition preparation"]',
      epistemic_status: 'eliminated',
    });

    const ctx = makeSessionContext();
    const candidates = detectStimulus(
      db,
      ['Lets work on deposition preparation'],
      ctx,
    );

    const match = candidates.find(c => c.entry_id === 'act-005');
    expect(match).toBeUndefined();
  });

  test('excludes ARCHIVE priority entries', () => {
    insertActivationEntry(db, {
      entry_id: 'act-006',
      title: 'Archived deposition notes',
      content: 'Old deposition notes from prior case.',
      triggers: '["deposition"]',
      injection_priority: 'ARCHIVE',
    });

    const ctx = makeSessionContext();
    const candidates = detectStimulus(
      db,
      ['Review deposition strategy'],
      ctx,
    );

    const match = candidates.find(c => c.entry_id === 'act-006');
    expect(match).toBeUndefined();
  });

  test('awareness gate: excludes entries already in context', () => {
    insertActivationEntry(db, {
      entry_id: 'act-007',
      title: 'Case theory overview',
      content: 'Primary theory: breach of contract with fraud overlay.',
      triggers: '["case theory"]',
    });

    // Simulate the entry being already in context via injection_log
    const entryId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get('act-007') as { id: number }).id;
    db.prepare(`
      INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, '', 'initial', 1)
    `).run('test-session-001', entryId);

    const ctx = makeSessionContext();
    const candidates = detectStimulus(
      db,
      ['Let us discuss the case theory'],
      ctx,
    );

    const match = candidates.find(c => c.entry_id === 'act-007');
    expect(match).toBeUndefined();
  });

  test('sliding window: keyword from earlier message still triggers', () => {
    insertActivationEntry(db, {
      entry_id: 'act-008',
      title: 'Deposition witness preparation',
      content: 'Key steps for preparing witnesses for deposition testimony.',
      triggers: '["deposition preparation"]',
      tags: '["depositions", "witnesses"]',
    });

    const ctx = makeSessionContext();
    // "deposition" in message 1, "preparation" in message 3
    const candidates = detectStimulus(
      db,
      [
        'We have a deposition coming up',
        'Check the schedule for next week',
        'Start the preparation process',
      ],
      ctx,
    );

    // Both "deposition" and "preparation" should be in the sliding window
    const match = candidates.find(c => c.entry_id === 'act-008');
    expect(match).toBeDefined();
  });

  test('returns empty array for empty FTS5 query', () => {
    const ctx = makeSessionContext();
    const candidates = detectStimulus(db, ['the a is it'], ctx);
    expect(candidates).toEqual([]);
  });

  test('legacy FTS and subject discovery quarantine retired physical rows', () => {
    insertActivationEntry(db, {
      entry_id: 'legacy-active-control',
      title: 'Quarantine needle active control',
      content: 'quarantine needle active control content',
      subject_type: 'concept',
      subject_id: 'active-subject',
    });
    insertActivationEntry(db, {
      entry_id: 'legacy-retired',
      type: 'context_consolidated',
      title: 'RETIRED LEGACY SECRET',
      content: 'quarantine needle retired content',
      subject_type: 'concept',
      subject_id: 'retired-subject',
    });

    const candidates = detectStimulus(
      db,
      ['discuss quarantine needle active-subject retired-subject'],
      makeSessionContext(),
    );
    expect(candidates.some(candidate => candidate.entry_id === 'legacy-active-control')).toBe(true);
    expect(candidates.some(candidate => candidate.entry_id === 'legacy-retired')).toBe(false);
    expect(candidates.some(candidate => candidate.title === 'RETIRED LEGACY SECRET')).toBe(false);
  });
});

// ─── checkCriticalEntries ───────────────────────────────────

describe('checkCriticalEntries', () => {
  // Fixtures use production-realistic `modified_at`: SQLite space-format ('YYYY-MM-DD HH:MM:SS'),
  // as written by the schema DEFAULT/trigger and every write path (datetime('now')) — production
  // never stores ISO-'T' modified_at. Cursors (last_critical_check_at / last_activity_at) are left
  // ISO-'T' on purpose, to exercise the CP-047 Rev 3 audit-fix normalization: the engine's
  // null→last_activity_at fallback is ISO-'T' (session.ts toISOString), so checkCriticalEntries
  // must normalize the cursor to space-format before the lexical `modified_at > :cursor` compare.
  // (Pre-fix, these fixtures used ISO-'T' modified_at too, which masked the cross-format defect.)
  //
  // CP-stm-085 B16: an entry this session was never told about is reported only for a MEANINGFUL change
  // after the cursor - creation (created_at), or a journaled content / status / promotion edit - never for
  // a moved modified_at alone. So each positive below carries exactly one genuine witness and lacks the
  // other: an edited entry is created BEFORE the cursor (creation cannot qualify it) and changed through
  // the real writer; a created entry has no history. The paired negative is a tag or title edit, which
  // moves modified_at exactly as a content edit does but is not a meaningful change.
  test('detects foundational entries whose content was edited since last check; a tag-only edit is silent', async () => {
    insertActivationEntry(db, {
      entry_id: 'crit-001',
      title: 'Discovery deadline: March 15, 2026',
      content: 'All discovery must be completed by March 15, 2026.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    insertActivationEntry(db, {
      entry_id: 'crit-001-tags',
      title: 'Discovery custodians',
      content: 'Custodians for discovery are listed in the case file.',
      foundational: 1,
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'crit-001', { content: 'All discovery must be completed by April 1, 2026.' });
    await editEntry(db, 'crit-001-tags', { tags: ['discovery'] });

    const ctx = makeSessionContext({
      last_critical_check_at: '2026-03-12T10:00:00',
    });

    const results = checkCriticalEntries(db, ctx);
    expect(results.map(r => r.entry_id)).toEqual(['crit-001']);
    expect(results[0].effective_activation).toBe(1.0); // Bypasses scoring
  });

  test('detects ALWAYS_LOADED entries whose content was edited since last check; a title-only edit is silent', async () => {
    insertActivationEntry(db, {
      entry_id: 'crit-002',
      title: 'Core constraint',
      content: 'Budget cap for expert witnesses.',
      injection_priority: 'ALWAYS_LOADED',
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    insertActivationEntry(db, {
      entry_id: 'crit-002-title',
      title: 'Filing limits',
      content: 'Page limits for filings.',
      injection_priority: 'ALWAYS_LOADED',
      created_at: '2026-03-12 08:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    await editEntry(db, 'crit-002', { content: 'Budget cap for expert witnesses is $50,000.' });
    await editEntry(db, 'crit-002-title', { title: 'Filing page limits' });

    const ctx = makeSessionContext({
      last_critical_check_at: '2026-03-12T10:00:00',
    });

    const results = checkCriticalEntries(db, ctx);
    expect(results.map(r => r.entry_id)).toEqual(['crit-002']);
  });

  test('ignores entries modified before last check', () => {
    // A genuine journaled content edit (it would qualify if it fell after the cursor) made BEFORE the cursor.
    insertActivationEntry(db, {
      entry_id: 'crit-003',
      title: 'Old constraint',
      content: 'This was modified before the check.',
      foundational: 1,
      created_at: '2026-03-12 07:00:00',
      modified_at: '2026-03-12 08:00:00',
    });
    journalContentEdit(db, 'crit-003', 'This constraint was drafted.', '2026-03-12 08:00:00');

    const ctx = makeSessionContext({
      last_critical_check_at: '2026-03-12T10:00:00',
    });

    const results = checkCriticalEntries(db, ctx);
    expect(results.find(r => r.entry_id === 'crit-003')).toBeUndefined();
  });

  test('uses last_activity_at when last_critical_check_at is null', () => {
    insertActivationEntry(db, {
      entry_id: 'crit-004',
      title: 'New foundational entry',
      content: 'Just created in another session.',
      foundational: 1,
      created_at: '2026-03-12 10:30:00', // a creation after the cursor: created_at alone is the witness (no history row)
      modified_at: '2026-03-12 10:30:00',
    });

    const ctx = makeSessionContext({
      last_critical_check_at: null,
      last_activity_at: '2026-03-12T09:00:00',
    });

    const results = checkCriticalEntries(db, ctx);
    expect(results.length).toBe(1);
    expect(results[0].entry_id).toBe('crit-004');
  });

  test('excludes eliminated foundational entries', () => {
    insertActivationEntry(db, {
      entry_id: 'crit-005',
      title: 'Eliminated constraint',
      content: 'No longer valid.',
      foundational: 1,
      epistemic_status: 'eliminated',
      created_at: '2026-03-12 12:00:00', // created after the cursor, so only its status keeps it out
      modified_at: '2026-03-12 12:00:00',
    });

    const ctx = makeSessionContext({
      last_critical_check_at: '2026-03-12T10:00:00',
    });

    const results = checkCriticalEntries(db, ctx);
    expect(results.find(r => r.entry_id === 'crit-005')).toBeUndefined();
  });

  test('limited to 5 results', () => {
    // Insert 7 foundational entries, each created after the cursor (a creation burst)
    for (let i = 1; i <= 7; i++) {
      const at = `2026-03-12 12:0${i}:00`;
      insertActivationEntry(db, {
        entry_id: `crit-batch-${i}`,
        title: `Foundational entry ${i}`,
        content: `Content for foundational entry ${i}.`,
        foundational: 1,
        created_at: at,
        modified_at: at,
      });
    }

    const ctx = makeSessionContext({
      last_critical_check_at: '2026-03-12T10:00:00',
    });

    // The cap is exact and keeps the newest five; an empty result would not satisfy it.
    const results = checkCriticalEntries(db, ctx);
    expect(results.map(r => r.entry_id)).toEqual([
      'crit-batch-7', 'crit-batch-6', 'crit-batch-5', 'crit-batch-4', 'crit-batch-3',
    ]);
  });

  test('critical monitor quarantines retired rows and preserves active controls', () => {
    insertActivationEntry(db, {
      entry_id: 'critical-active-control',
      title: 'Active critical control',
      content: 'active critical content',
      type: 'constraint',
      foundational: 1,
      created_at: '2026-03-12 12:00:00',
      modified_at: '2026-03-12 12:00:00',
    });
    insertActivationEntry(db, {
      entry_id: 'critical-retired',
      title: 'RETIRED CRITICAL SECRET',
      content: 'retired critical content',
      type: 'context_consolidated',
      foundational: 1,
      created_at: '2026-03-12 12:01:00', // same witness as the active control: only its retired type excludes it
      modified_at: '2026-03-12 12:01:00',
    });

    const results = checkCriticalEntries(db, makeSessionContext({
      last_critical_check_at: '2026-03-12T10:00:00',
    }));
    expect(results.some(entry => entry.entry_id === 'critical-active-control')).toBe(true);
    expect(results.some(entry => entry.entry_id === 'critical-retired')).toBe(false);
  });
});
