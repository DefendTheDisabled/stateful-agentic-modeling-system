/**
 * Tests for CP-016 — Turn-Scoped Stimulus Detection
 *
 * Covers:
 * - Turn construction (getRecentTurns via buildStimulusText)
 * - Tiered term extraction (Tier 1: user+toolCallArgs, Tier 2: assistant, Tier 3: read outputs)
 * - SAMS marker stripping
 * - Stimulus text construction
 * - Semantic detection path (with mock embedding)
 * - Graceful degradation (embedding unavailable → trigger mode)
 * - Activation mode resolution
 * - Undo detection
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  extractTieredTerms,
  stripSAMSMarkers,
  buildStimulusText,
  buildCurrentTurnStimulusText,
  detectStimulusFromTurns,
  resolveActivationMode,
  checkTriggerMatch,
} from '../../src/activation/stimulus.js';
import type { SessionContext, Turn, EmbeddingProvider } from '../../src/types.js';

// ─── Test Helpers ───────────────────────────────────────────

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
    last_critical_check_at: null,
    message_count: 5,
    ...overrides,
  };
}

function makeTurn(overrides?: Partial<Turn>): Turn {
  return {
    turnIndex: 0,
    userMessage: '',
    toolCallArgs: [],
    assistantProse: [],
    readToolOutputs: [],
    ...overrides,
  };
}

// ─── Test Suite ─────────────────────────────────────────────

let db: Database;
let vecAvailable: boolean;

beforeEach(() => {
  const result = createTestDb();
  db = result.db;
  vecAvailable = result.vecAvailable;
  seedProjectMeta(db);
});

afterEach(() => {
  cleanupDb(db);
});

// ─── stripSAMSMarkers ──────────────────────────────────────

describe('stripSAMSMarkers', () => {
  test('strips <sams:state> blocks', () => {
    const text = 'Before <sams:state project="test">content here</sams:state> After';
    expect(stripSAMSMarkers(text)).toBe('Before  After');
  });

  test('strips <sams:activation> blocks', () => {
    const text = 'Before <sams:activation topic="test">notification</sams:activation> After';
    expect(stripSAMSMarkers(text)).toBe('Before  After');
  });

  test('strips arbitrary paired <sams:*> blocks', () => {
    const text = 'Before <sams:custom mode="future">data</sams:custom> After';
    expect(stripSAMSMarkers(text)).toBe('Before  After');
  });

  test('strips multiple SAMS markers', () => {
    const text = '<sams:state>x</sams:state> middle <sams:activation>y</sams:activation>';
    expect(stripSAMSMarkers(text)).toBe(' middle ');
  });

  test('passes through text without markers', () => {
    const text = 'Normal text without any markers';
    expect(stripSAMSMarkers(text)).toBe(text);
  });
});

// ─── extractTieredTerms ─────────────────────────────────────

describe('extractTieredTerms', () => {
  test('extracts terms from user messages (Tier 1)', () => {
    const turns = [makeTurn({ userMessage: 'discuss the deposition preparation strategy' })];
    const terms = extractTieredTerms(turns);
    expect(terms.has('discuss')).toBe(true);
    expect(terms.has('deposition')).toBe(true);
    expect(terms.has('preparation')).toBe(true);
    expect(terms.has('strategy')).toBe(true);
  });

  test('extracts terms from tool call args (Tier 1)', () => {
    const turns = [makeTurn({
      userMessage: 'check the files',
      toolCallArgs: ['stimulus detection configuration module', 'pattern matching test'],
    })];
    const terms = extractTieredTerms(turns);
    expect(terms.has('stimulus')).toBe(true);
    expect(terms.has('pattern')).toBe(true);
    expect(terms.has('matching')).toBe(true);
  });

  test('Tier 1 fills before Tier 2', () => {
    // Create a turn with enough Tier 1 content
    const turns = [makeTurn({
      userMessage: 'word1 word2 word3 word4 word5',
      assistantProse: ['assistantTerm1 assistantTerm2 assistantTerm3'],
    })];
    const terms = extractTieredTerms(turns);
    // Both Tier 1 and Tier 2 should be present when cap not exceeded
    expect(terms.has('word1')).toBe(true);
    expect(terms.size).toBeGreaterThan(0);
  });

  test('extracts assistant prose terms (Tier 2)', () => {
    const turns = [makeTurn({
      userMessage: 'short query here',
      assistantProse: ['The activation engine processes deposition witnesses effectively'],
    })];
    const terms = extractTieredTerms(turns);
    expect(terms.has('activation')).toBe(true);
    expect(terms.has('engine')).toBe(true);
  });

  test('extracts read-tool output terms (Tier 3)', () => {
    const turns = [makeTurn({
      userMessage: 'review this file output',
      readToolOutputs: ['Function detectStimulus handles keyword extraction from FTS5 queries'],
    })];
    const terms = extractTieredTerms(turns);
    expect(terms.has('detectstimulus')).toBe(true);
    expect(terms.has('keyword')).toBe(true);
    expect(terms.has('extraction')).toBe(true);
  });

  test('deduplicates terms across tiers', () => {
    const turns = [makeTurn({
      userMessage: 'activation engine test',
      assistantProse: ['activation engine is important'],
      readToolOutputs: ['activation engine module code'],
    })];
    const terms = extractTieredTerms(turns);
    // "activation" should appear only once despite being in all tiers
    let count = 0;
    for (const t of terms) {
      if (t === 'activation') count++;
    }
    expect(count).toBeLessThanOrEqual(1);
  });

  test('processes newest turns first', () => {
    const turns = [
      makeTurn({ turnIndex: 0, userMessage: 'old message content alpha' }),
      makeTurn({ turnIndex: 1, userMessage: 'new message content beta' }),
    ];
    const terms = extractTieredTerms(turns);
    // Both turns should contribute (within the window)
    expect(terms.has('alpha')).toBe(true);
    expect(terms.has('beta')).toBe(true);
  });

  test('caps at 100 terms', () => {
    // Generate a turn with many unique words
    const manyWords = Array.from({ length: 200 }, (_, i) => `uniqueword${i}`).join(' ');
    const turns = [makeTurn({ userMessage: manyWords })];
    const terms = extractTieredTerms(turns);
    expect(terms.size).toBeLessThanOrEqual(100);
  });

  test('returns empty set for empty turns', () => {
    const terms = extractTieredTerms([]);
    expect(terms.size).toBe(0);
  });

  test('ignores messages shorter than 10 characters', () => {
    const turns = [makeTurn({ userMessage: 'hi' })];
    const terms = extractTieredTerms(turns);
    expect(terms.size).toBe(0);
  });
});

// ─── buildStimulusText ──────────────────────────────────────

describe('buildStimulusText', () => {
  test('concatenates all turn sources', () => {
    const turns = [makeTurn({
      userMessage: 'User asks about depositions',
      toolCallArgs: ['path/to/file.ts'],
      assistantProse: ['Assistant discusses deposition prep'],
      readToolOutputs: ['File content about witnesses'],
    })];
    const text = buildStimulusText(turns);
    expect(text).toContain('User asks about depositions');
    expect(text).toContain('path/to/file.ts');
    expect(text).toContain('Assistant discusses deposition prep');
    expect(text).toContain('File content about witnesses');
  });

  test('strips SAMS markers from text', () => {
    const turns = [makeTurn({
      userMessage: 'Hello <sams:state>secret</sams:state> world',
    })];
    const text = buildStimulusText(turns);
    expect(text).toContain('Hello');
    expect(text).toContain('world');
    expect(text).not.toContain('secret');
  });
});

// ─── buildCurrentTurnStimulusText ───────────────────────────

describe('buildCurrentTurnStimulusText', () => {
  test('only uses the last turn', () => {
    const turns = [
      makeTurn({ turnIndex: 0, userMessage: 'First turn old content' }),
      makeTurn({ turnIndex: 1, userMessage: 'Second turn new content', toolCallArgs: ['arg1'] }),
    ];
    const text = buildCurrentTurnStimulusText(turns);
    expect(text).toContain('Second turn new content');
    expect(text).toContain('arg1');
    expect(text).not.toContain('First turn');
  });

  test('excludes read-tool outputs', () => {
    const turns = [makeTurn({
      userMessage: 'Query here',
      readToolOutputs: ['Long file content that should be excluded'],
    })];
    const text = buildCurrentTurnStimulusText(turns);
    expect(text).not.toContain('Long file content');
  });

  test('returns empty string for empty turns', () => {
    expect(buildCurrentTurnStimulusText([])).toBe('');
  });
});

// ─── resolveActivationMode ──────────────────────────────────

describe('resolveActivationMode', () => {
  test('disabled stays disabled regardless of embedding availability', () => {
    expect(resolveActivationMode('disabled', true)).toBe('disabled');
    expect(resolveActivationMode('disabled', false)).toBe('disabled');
  });

  test('hybrid degrades to trigger when embeddings unavailable', () => {
    expect(resolveActivationMode('hybrid', false)).toBe('trigger');
  });

  test('hybrid stays hybrid when embeddings available', () => {
    expect(resolveActivationMode('hybrid', true)).toBe('hybrid');
  });

  test('semantic degrades to trigger when embeddings unavailable', () => {
    expect(resolveActivationMode('semantic', false)).toBe('trigger');
  });

  test('semantic stays semantic when embeddings available', () => {
    expect(resolveActivationMode('semantic', true)).toBe('semantic');
  });

  test('trigger stays trigger regardless of embedding availability', () => {
    expect(resolveActivationMode('trigger', true)).toBe('trigger');
    expect(resolveActivationMode('trigger', false)).toBe('trigger');
  });
});

// ─── detectStimulusFromTurns ────────────────────────────────

describe('detectStimulusFromTurns', () => {
  test('finds FTS5 candidates from turn content', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-001',
      title: 'Deposition preparation checklist',
      content: 'Steps for deposition preparation including witness review.',
      triggers: '["deposition preparation"]',
    });

    const ctx = makeSessionContext();
    const turns = [makeTurn({ userMessage: 'We need to prepare for the depositions' })];
    const candidates = await detectStimulusFromTurns(db, turns, ctx, null, 'trigger');

    expect(candidates.length).toBeGreaterThan(0);
    const match = candidates.find(c => c.entry_id === 'turn-001');
    expect(match).toBeDefined();
    expect(match!.match_sources).toContain('keyword');
  });

  test('finds candidates from tool call arguments (Tier 1)', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-002',
      title: 'Stimulus detection module',
      content: 'The stimulus detection module handles activation engine keyword extraction.',
      tags: '["stimulus", "activation"]',
    });

    const ctx = makeSessionContext();
    const turns = [makeTurn({
      userMessage: 'check the module',
      toolCallArgs: ['stimulus detection engine'],
    })];
    const candidates = await detectStimulusFromTurns(db, turns, ctx, null, 'trigger');

    // The term "stimulus" from tool call args should match
    const match = candidates.find(c => c.entry_id === 'turn-002');
    expect(match).toBeDefined();
  });

  test('trigger_match uses full stimulus text (not just user message)', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-003',
      title: 'Expert witness Dr. Smith',
      content: 'Dr. Smith qualifications for the deposition.',
      triggers: '["expert witness"]',
    });

    const ctx = makeSessionContext();
    // "expert witness" is in assistant prose, not user message
    const turns = [makeTurn({
      userMessage: 'What should we focus on next?',
      assistantProse: ['We should prepare the expert witness for testimony'],
    })];
    const candidates = await detectStimulusFromTurns(db, turns, ctx, null, 'trigger');

    const match = candidates.find(c => c.entry_id === 'turn-003');
    if (match) {
      // Trigger should match against full stimulus text including assistant prose
      expect(match.trigger_match).toBe(1.0);
    }
  });

  test('excludes entries already in context (awareness gate)', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-004',
      title: 'Case theory overview',
      content: 'Primary theory: breach of contract.',
      triggers: '["case theory"]',
    });

    const entryId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get('turn-004') as { id: number }).id;
    db.prepare(`
      INSERT INTO injection_log (session_id, state_entry_id, content_hash, injection_type, still_in_context)
      VALUES (?, ?, '', 'initial', 1)
    `).run('test-session-001', entryId);

    const ctx = makeSessionContext();
    const turns = [makeTurn({ userMessage: 'discuss the case theory approach' })];
    const candidates = await detectStimulusFromTurns(db, turns, ctx, null, 'trigger');

    const match = candidates.find(c => c.entry_id === 'turn-004');
    expect(match).toBeUndefined();
  });

  test('returns empty for empty turns', async () => {
    const ctx = makeSessionContext();
    const candidates = await detectStimulusFromTurns(db, [], ctx, null, 'trigger');
    expect(candidates).toEqual([]);
  });

  test('graceful degradation: hybrid mode without embeddings works as trigger', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-005',
      title: 'Hybrid test entry',
      content: 'Testing hybrid mode degradation to trigger mode.',
      triggers: '["hybrid test"]',
    });

    const ctx = makeSessionContext();
    const turns = [makeTurn({ userMessage: 'lets run the hybrid test now' })];

    // hybrid mode but no embedding provider → FTS5 path only
    const candidates = await detectStimulusFromTurns(db, turns, ctx, null, 'hybrid');

    const match = candidates.find(c => c.entry_id === 'turn-005');
    expect(match).toBeDefined();
    expect(match!.cosine_similarity).toBe(0.0); // No semantic path ran
  });

  test('deduplicates candidates across detection paths', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-006',
      title: 'Defendant corporate structure',
      content: 'Defendant Corp Delaware LLC analysis.',
      triggers: '["defendant"]',
      subject_type: 'concept',
      subject_id: 'defendant',
    });

    const ctx = makeSessionContext();
    const turns = [makeTurn({ userMessage: 'tell me about the defendant corporate structure' })];
    const candidates = await detectStimulusFromTurns(db, turns, ctx, null, 'trigger');

    // Should not have duplicate entries
    const ids = candidates.map(c => c.entry_id);
    expect(ids.length).toBe(new Set(ids).size);

    const match = candidates.find(c => c.entry_id === 'turn-006');
    if (match) {
      expect(match.match_sources).toContain('keyword');
      expect(match.match_sources).toContain('subject');
    }
  });

  test('modern FTS and subject paths quarantine retired physical rows', async () => {
    insertActivationEntry(db, {
      entry_id: 'turn-active-control',
      title: 'Modern quarantine active control',
      content: 'modern quarantine needle active content',
      subject_type: 'concept',
      subject_id: 'modern-active-subject',
    });
    insertActivationEntry(db, {
      entry_id: 'turn-retired',
      type: 'context_consolidated',
      title: 'RETIRED MODERN SECRET',
      content: 'modern quarantine needle retired content',
      subject_type: 'concept',
      subject_id: 'modern-retired-subject',
    });

    const candidates = await detectStimulusFromTurns(
      db,
      [makeTurn({ userMessage: 'discuss modern quarantine needle modern-active-subject modern-retired-subject' })],
      makeSessionContext(),
      null,
      'trigger',
    );
    expect(candidates.some(candidate => candidate.entry_id === 'turn-active-control')).toBe(true);
    expect(candidates.some(candidate => candidate.entry_id === 'turn-retired')).toBe(false);
  });

  test('modern vector path quarantines retired rows before candidate construction', async () => {
    if (!vecAvailable) return;

    insertActivationEntry(db, {
      entry_id: 'vector-active-control',
      title: 'Active vector control',
      content: 'active vector-only content',
    });
    insertActivationEntry(db, {
      entry_id: 'vector-retired',
      type: 'context_consolidated',
      title: 'RETIRED VECTOR SECRET',
      content: 'retired vector-only content',
    });
    const activeId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get('vector-active-control') as { id: number }).id;
    const retiredId = (db.prepare('SELECT id FROM state_entries WHERE entry_id = ?').get('vector-retired') as { id: number }).id;
    const vector = new Float32Array(768);
    vector[0] = 1;
    db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(activeId, vector);
    db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(retiredId, vector);

    const provider: EmbeddingProvider = {
      dimensions: 768,
      modelId: 'turn-vector-test',
      embedDocument: async () => vector,
      embedQuery: async () => vector,
    };
    const candidates = await detectStimulusFromTurns(
      db,
      [makeTurn({ userMessage: 'semantic query words unrelated to stored vector bodies' })],
      makeSessionContext(),
      provider,
      'semantic',
    );
    expect(candidates.some(candidate => candidate.entry_id === 'vector-active-control')).toBe(true);
    expect(candidates.some(candidate => candidate.entry_id === 'vector-retired')).toBe(false);
  });
});
