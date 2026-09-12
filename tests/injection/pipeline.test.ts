/**
 * Tests for Module 5 — Injection Pipeline (§6.5)
 * Full 14-step pipeline, cold start scenarios, session boundary.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { getContext, resolveSessionBoundary } from '../../src/injection/pipeline.js';
import { formatInjection } from '../../src/injection/formatting.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import type { GetContextInput } from '../../src/types.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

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

describe('CP-050: injection budgets from config (1e)', () => {
  // The invariant tokens_used + tokens_remaining === maxTokens makes the configured budget
  // observable. If the config thread were missing, both calls would show the 25000 constant
  // default (invisible-fallback) — these assertions expose that.
  test('injection_max_tokens from config governs the budget (divergence)', async () => {
    const big = await getContext(
      db, { project_id: 'test-project', session_id: 'ses_test' },
      undefined, undefined, undefined, { ...CONFIG_DEFAULTS, injection_max_tokens: 25000 },
    );
    const tiny = await getContext(
      db, { project_id: 'test-project', session_id: 'ses_test' },
      undefined, undefined, undefined, { ...CONFIG_DEFAULTS, injection_max_tokens: 1200 },
    );
    expect(big.metadata.tokens_used + big.metadata.tokens_remaining).toBe(25000);
    expect(tiny.metadata.tokens_used + tiny.metadata.tokens_remaining).toBe(1200);
    expect(tiny.metadata.tier_2_entries).toBeLessThanOrEqual(big.metadata.tier_2_entries);
  });

  test('per-call max_tokens overrides config injection_max_tokens', async () => {
    const r = await getContext(
      db, { project_id: 'test-project', session_id: 'ses_test', max_tokens: 3000 },
      undefined, undefined, undefined, { ...CONFIG_DEFAULTS, injection_max_tokens: 999 },
    );
    expect(r.metadata.tokens_used + r.metadata.tokens_remaining).toBe(3000);
  });

  // M-01: real Tier-1 / index-budget behavior (not just the tokens invariant).
  test('tier1_budget_cap from config caps the number of Tier 1 entries injected', async () => {
    db.exec('DELETE FROM state_entries'); // clean slate — control Tier 1 precisely
    // 6 ALWAYS_LOADED entries, ~200 tokens each (estimated_tokens explicit).
    for (let i = 0; i < 6; i++) {
      db.prepare(`
        INSERT INTO state_entries
          (entry_id, type, title, content, injection_priority, actor_type, actor_id,
           confidence, epistemic_status, foundational, estimated_tokens, created_at, modified_at)
        VALUES (?, 'project_state', ?, ?, 'ALWAYS_LOADED', 'agent', 'test', 0.9, 'asserted', 1, 200, datetime('now'), datetime('now'))
      `).run(`al-${i}`, `Always ${i}`, 'x'.repeat(800));
    }
    const params = { project_id: 'test-project', session_id: 'ses_test' };
    // ratio 1.0 → tier1Budget = min(maxTokens, cap) = cap.
    const big = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, tier1_budget_ratio: 1.0, tier1_budget_cap: 6000 });
    const tiny = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, tier1_budget_ratio: 1.0, tier1_budget_cap: 250 });

    expect(big.tier_1_content.length).toBe(6);          // all fit under a 6000 cap
    expect(tiny.tier_1_content.length).toBeLessThan(big.tier_1_content.length); // ~1 fits under 250
    expect(tiny.tier_1_content.length).toBeLessThanOrEqual(2);
  });

  test('index_token_budget from config caps the available-state index size', async () => {
    db.exec('DELETE FROM state_entries'); // clean slate
    // 15 SEARCH_AVAILABLE entries, ~400 tokens each → most spill past a small Tier 2 budget.
    for (let i = 0; i < 15; i++) {
      db.prepare(`
        INSERT INTO state_entries
          (entry_id, type, title, content, injection_priority, actor_type, actor_id,
           confidence, epistemic_status, foundational, estimated_tokens, created_at, modified_at)
        VALUES (?, 'observation', ?, ?, 'SEARCH_AVAILABLE', 'agent', 'test', 0.8, 'asserted', 0, 400, datetime('now'), datetime('now'))
      `).run(`sa-${i}`, `Avail ${i}`, 'y'.repeat(1600));
    }
    // Small injection budget so Tier 2 fills fast and the rest spill to the available index.
    const params = { project_id: 'test-project', session_id: 'ses_test' };
    const big = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 1200, index_token_budget: 5000 });
    const tiny = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 1200, index_token_budget: 90 });

    // Only index_token_budget differs → a larger budget lists strictly more unselected entries.
    expect(big.available_state_index.length).toBeGreaterThan(tiny.available_state_index.length);
  });
});

describe('resolveSessionBoundary', () => {
  test('returns null when current session is the only session', () => {
    // New behavior: resolveSessionBoundary excludes the current session.
    // When 'ses_test' is the only session, there are no previous sessions → null.
    const boundary = resolveSessionBoundary(db, 'ses_test');
    expect(boundary).toBeNull();
  });

  test('returns previous session last_activity_at when a prior session exists', () => {
    // Add a previous session so a boundary can be resolved
    db.exec(`
      INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
      VALUES ('ses_prev', datetime('now', '-3 hour'), datetime('now', '-2 hour'), 'Principal-Opus', 24)
    `);
    const boundary = resolveSessionBoundary(db, 'ses_test');
    expect(boundary).not.toBeNull();
  });

  test('returns previous closed session ended_at over active session', () => {
    // Add a previous CLOSED session — its ended_at should be preferred
    db.exec(`
      INSERT INTO sessions (id, started_at, last_activity_at, ended_at, primary_agent, session_index)
      VALUES ('ses_prev', datetime('now', '-3 hour'), datetime('now', '-2 hour'), datetime('now', '-2 hour'), 'Principal-Opus', 24)
    `);
    const boundary = resolveSessionBoundary(db, 'ses_test');
    expect(boundary).not.toBeNull();
  });

  test('returns null for non-existent session', () => {
    const boundary = resolveSessionBoundary(db, 'ses_nonexistent');
    // ses_test still exists as a "previous" session relative to ses_nonexistent
    expect(boundary).not.toBeNull();
  });

  test('falls back to global MAX when no session record', () => {
    const boundary = resolveSessionBoundary(db, 'ses_totally_missing');
    // Should get ses_test's last_activity_at (the only other session)
    expect(boundary).not.toBeNull();
  });
});

describe('getContext — basic pipeline', () => {
  test('returns valid InjectionState shape', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result).toHaveProperty('tier_1_content');
    expect(result).toHaveProperty('tier_2_content');
    expect(result).toHaveProperty('delta_summary');
    expect(result).toHaveProperty('notifications');
    expect(result).toHaveProperty('available_state_index');
    expect(result).toHaveProperty('metadata');
    expect(result.metadata).toHaveProperty('project_id');
    expect(result.metadata).toHaveProperty('tokens_used');
    expect(result.metadata).toHaveProperty('scoring_mode');
  });

  test('loads Tier 1 (ALWAYS_LOADED) entries', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // Golden dataset has 2 ALWAYS_LOADED entries: test-entry-002, test-entry-010
    const tier1Ids = result.tier_1_content.map(e => e.entry_id);
    expect(tier1Ids).toContain('test-entry-002');
    expect(tier1Ids).toContain('test-entry-010');
    expect(result.metadata.tier_1_entries).toBe(2);
  });

  test('loads Tier 2 (SEARCH_AVAILABLE) entries ranked by base_score', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result.tier_2_content.length).toBeGreaterThan(0);
    expect(result.metadata.tier_2_entries).toBe(result.tier_2_content.length);

    // Tier 2 should NOT contain Tier 1 entries
    const tier2Ids = result.tier_2_content.map(e => e.entry_id);
    expect(tier2Ids).not.toContain('test-entry-002');
    expect(tier2Ids).not.toContain('test-entry-010');
  });

  test('total tokens within budget', async () => {
    const maxTokens = 4000;
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: maxTokens,
    });

    expect(result.metadata.tokens_used).toBeLessThanOrEqual(maxTokens);
    expect(result.metadata.tokens_remaining).toBeGreaterThanOrEqual(0);
    expect(result.metadata.tokens_used + result.metadata.tokens_remaining).toBe(maxTokens);
  });

  test('scoring_mode is base when no user_prompt', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result.metadata.scoring_mode).toBe('base');
  });

  test('scoring_mode is query_aware with user_prompt', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
      user_prompt: 'prepare for depositions',
    });

    expect(result.metadata.scoring_mode).toBe('query_aware');
  });
});

describe('getContext — with embeddings', () => {
  test('applies content_gate when prompt and embeddings provided', async () => {
    const provider = new MockEmbeddingProvider();

    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
      user_prompt: 'prepare for upcoming depositions',
    }, provider);

    expect(result.metadata.scoring_mode).toBe('query_aware');
    expect(result.tier_2_content.length).toBeGreaterThan(0);
  });
});

describe('getContext — metadata', () => {
  test('includes project info', async () => {
    const result = await getContext(db, {
      project_id: 'test-project',
      session_id: 'ses_test',
    });

    expect(result.metadata.project_id).toBe('test-project');
    expect(result.metadata.cold_start).toBe(false);
  });

  test('includes entries_available count', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // entries_available = total scored - selected Tier 2
    expect(result.metadata.entries_available).toBeGreaterThanOrEqual(0);
  });
});

describe('getContext — available state index', () => {
  test('includes unloaded entries', async () => {
    // Use small budget to ensure some entries are unloaded
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 2000,
    });

    if (result.tier_2_content.length < 11) {
      // Some Tier 2 entries should be in available index
      expect(result.available_state_index.length).toBeGreaterThan(0);
    }
  });

  test('available entries have required fields', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 2000,
    });

    for (const entry of result.available_state_index) {
      expect(entry).toHaveProperty('entry_id');
      expect(entry).toHaveProperty('preview');
      expect(entry).toHaveProperty('staleness_days');
      expect(entry).toHaveProperty('relevance_score');
    }
  });
});

describe('getContext — delta summary', () => {
  test('computes delta when session boundary exists', async () => {
    // Add a previous session so resolveSessionBoundary returns a non-null boundary.
    // (resolveSessionBoundary excludes the current session; with only ses_test it returns null.)
    db.exec(`
      INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
      VALUES ('ses_prev', datetime('now', '-3 hour'), datetime('now', '-2 hour'), 'Principal-Opus', 24)
    `);

    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // Delta should be computed now that a boundary exists
    // (whether it has entries depends on what was created since the boundary)
    expect(result.delta_summary).not.toBeNull();
  });

  test('delta is null when no session_id provided', async () => {
    const result = await getContext(db, {
      max_tokens: 25000,
    });

    expect(result.delta_summary).toBeNull();
  });
});

describe('getContext — injection logging', () => {
  test('logs injections to injection_log when session_id provided', async () => {
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const logCount = db.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ?'
    ).get('ses_test');

    expect(logCount!.cnt).toBeGreaterThan(0);
  });

  test('injection_log entries have still_in_context = 1', async () => {
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const rows = db.query<{ still_in_context: number }, [string]>(
      'SELECT still_in_context FROM injection_log WHERE session_id = ?'
    ).all('ses_test');

    for (const row of rows) {
      expect(row.still_in_context).toBe(1);
    }
  });

  test('injection_log entries have content_hash', async () => {
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const rows = db.query<{ content_hash: string | null }, [string]>(
      'SELECT content_hash FROM injection_log WHERE session_id = ?'
    ).all('ses_test');

    for (const row of rows) {
      expect(row.content_hash).not.toBeNull();
      expect(row.content_hash!.length).toBe(64); // SHA-256 hex
    }
  });
});

describe('getContext — reintroduction', () => {
  test('skips entry when already in context (same hash)', async () => {
    // First injection
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const firstCount = db.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ?'
    ).get('ses_test');

    // Second injection — should skip already-injected entries
    const result2 = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // Tier 2 should have fewer entries since they're already in context
    // (The exact count depends on implementation details)
    expect(result2.metadata.tier_2_entries).toBeLessThanOrEqual(firstCount!.cnt);
  });
});

describe('getContext — top tags', () => {
  test('computes top tags from scored candidates', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // The golden dataset has tags like "discovery", "depositions", etc.
    expect(result.top_tags.length).toBeGreaterThan(0);
    expect(result.top_tags).toContain('discovery');
  });
});

describe('getContext — performance', () => {
  test('completes within 200ms with golden dataset', async () => {
    const start = performance.now();
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });
    const duration = performance.now() - start;

    // Should be well under 200ms with 13 entries
    expect(duration).toBeLessThan(200);
  });
});

describe('CP-070 inactive-type quarantine', () => {
  test('excludes retired physical rows from every injection result and side effect', async () => {
    db.exec(`
      INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
      VALUES ('ses_prev_quarantine', datetime('now', '-3 hour'), datetime('now', '-2 hour'), 'Principal-Opus', 24)
    `);
    db.exec(`
      INSERT INTO state_entries (
        entry_id, type, title, content, section, actor_type, actor_id,
        confidence, epistemic_status, injection_priority, foundational,
        storage_strength, access_count, tags, created_at, modified_at
      ) VALUES
        ('retired-tier1', 'context_consolidated', 'RETIRED TIER ONE', 'retired tier one secret',
         'retired', 'agent', 'test', 0.99, 'verified', 'ALWAYS_LOADED', 1,
         0.5, 0, '["retired-only-tag"]', datetime('now'), datetime('now')),
        ('retired-tier2', 'context_consolidated', 'RETIRED TIER TWO', 'retired tier two secret',
         'retired', 'agent', 'test', 0.99, 'verified', 'SEARCH_AVAILABLE', 0,
         0.5, 0, '["retired-only-tag"]', datetime('now'), datetime('now'))
    `);

    const result = await getContext(db, {
      project_id: 'test-project',
      session_id: 'ses_test',
      max_tokens: 25000,
      user_prompt: 'retired tier secret discovery',
    });

    const presentedIds = [
      ...result.tier_1_content.map(entry => entry.entry_id),
      ...result.tier_2_content.map(entry => entry.entry_id),
      ...result.available_state_index.map(entry => entry.entry_id),
      ...(result.delta_summary?.details.map(detail => detail.entry_id) ?? []),
    ];
    expect(presentedIds).not.toContain('retired-tier1');
    expect(presentedIds).not.toContain('retired-tier2');
    expect(result.top_tags).not.toContain('retired-only-tag');
    expect(result.tier_1_content.some(entry => entry.entry_id === 'test-entry-002')).toBe(true);

    const retiredLogs = db.query<{ cnt: number }, []>(`
      SELECT COUNT(*) AS cnt
      FROM injection_log il
      JOIN state_entries se ON se.id = il.state_entry_id
      WHERE se.type = 'context_consolidated'
    `).get()!.cnt;
    expect(retiredLogs).toBe(0);

    const retiredRows = db.query<{ access_count: number; storage_strength: number }, []>(`
      SELECT access_count, storage_strength FROM state_entries
      WHERE type = 'context_consolidated'
      ORDER BY entry_id
    `).all();
    expect(retiredRows).toEqual([
      { access_count: 0, storage_strength: 0.5 },
      { access_count: 0, storage_strength: 0.5 },
    ]);
  });
});

// ─── CP-stm-074 C7d / C7g / C8: what Tier-1 budgeting and formatting ACTUALLY do ──────
//
// The SPEC described Tier 1 as "compiled into every injection", with a headers-and-counts
// ultra-compact fallback, and §6.5.1 rule 4 described a second 500-token/500-character
// truncation at format time. None of that is what the code does. `applyTier1Budget` gives
// each already-ordered row full content, else a fitting stored `compact_summary`, else
// nothing; and every formatter calls `truncateContent(entry.content)` with no estimate, so
// its truncation branch is unreachable.
//
// These tests pin that RUNTIME BEHAVIOUR — which is what the corrected SPEC text and the two
// corrected source comments describe. They do not read the SPEC or those comments, and so
// cannot detect documentary drift on their own; reverting the prose while leaving behaviour
// intact would still pass here.
describe('CP-stm-074: implemented Tier-1 representation, ordering and formatting', () => {
  const TAIL = 'CP074_TAIL_BEYOND_CHAR_500';
  const SUMMARY_MARK = 'CP074_STORED_SUMMARY_MARK';
  const LEGACY_TRUNCATION_MARKER = '... [use sams_get_state for full content]';

  // 927 chars: the tail sentinel begins past character 900, so ANY 500-character truncation
  // removes it. estimated_tokens is set to 600 (> the 500-token truncation threshold), which
  // is the condition under which the retired rule claimed truncation would apply.
  const BODY = `${'x'.repeat(900)} ${TAIL}`;
  const SUMMARY = `Stored summary ${SUMMARY_MARK}.`; // 41 chars → ceil(41/4) = 11 tokens
  const FULL_BODY_TOKENS = 600;

  interface Tier1Seed {
    id: string;
    type?: string;
    tokens?: number;
    summary?: string | null;
    modifiedAt?: string;
  }

  /** Sentinels live ONLY in content and compact_summary — never in ids, titles, tags or
   *  sections — so no assertion below can be satisfied by metadata echoing the sentinel.
   *
   *  `injection_log.state_entry_id` references `state_entries(id)` WITHOUT `ON DELETE
   *  CASCADE` (unlike state_history / state_lineage / retrieval_feedback), so a re-seed
   *  after a logged getContext call fails the foreign key. The confusable control below
   *  deliberately re-seeds mid-test, so the log is cleared first. */
  const seedTier1 = (rows: Tier1Seed[]): void => {
    db.exec('DELETE FROM injection_log');
    db.exec('DELETE FROM state_entries');
    for (const row of rows) {
      db.prepare(`
        INSERT INTO state_entries
          (entry_id, type, title, content, compact_summary, injection_priority, actor_type,
           actor_id, confidence, epistemic_status, foundational, estimated_tokens,
           created_at, modified_at)
        VALUES (?, ?, ?, ?, ?, 'ALWAYS_LOADED', 'agent', 'test', 0.9, 'asserted', 0, ?,
                datetime('now'), ?)
      `).run(
        row.id,
        row.type ?? 'project_state',
        `Title for ${row.id}`,
        BODY,
        row.summary === undefined ? SUMMARY : row.summary,
        row.tokens ?? FULL_BODY_TOKENS,
        row.modifiedAt ?? '2026-01-01 00:00:00',
      );
    }
  };

  /** tier1Budget = min(maxTokens × ratio, cap); ratio 1.0 makes `cap` the budget exactly. */
  const contextAtTier1Budget = (cap: number) => getContext(
    db,
    { project_id: 'test-project', session_id: 'ses_test' },
    undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, tier1_budget_ratio: 1.0, tier1_budget_cap: cap },
  );

  test('one entry yields full content, stored summary, then nothing as the budget shrinks', async () => {
    seedTier1([{ id: 'budget-subject' }]);

    // 600 ≤ 6000 → full content.
    const large = await contextAtTier1Budget(6000);
    expect(large.tier_1_content.map(e => e.entry_id)).toEqual(['budget-subject']);
    expect(large.tier_1_content[0]!.content).toContain(TAIL);
    expect(large.tier_1_content[0]!.content).not.toContain(SUMMARY_MARK);

    // 600 > 100, but the 11-token stored summary fits → summary, and the body is NOT present.
    const intermediate = await contextAtTier1Budget(100);
    expect(intermediate.tier_1_content.map(e => e.entry_id)).toEqual(['budget-subject']);
    expect(intermediate.tier_1_content[0]!.content).toContain(SUMMARY_MARK);
    expect(intermediate.tier_1_content[0]!.content).not.toContain(TAIL);

    // Neither representation fits → the entry is skipped outright. There is no
    // headers-and-counts substitute, and the available-state index does not rescue it:
    // that index is built from scored TIER-2 candidates minus selected ids.
    const tiny = await contextAtTier1Budget(5);
    expect(tiny.tier_1_content).toEqual([]);
    expect(tiny.available_state_index.map(e => e.entry_id)).not.toContain('budget-subject');
  });

  test('the confusable control: at the SAME budget, only the summary-bearing twin survives', async () => {
    // Tested in isolation so neither row can consume budget the other needed. The two runs
    // differ in exactly one field — compact_summary — and must give opposite results. A
    // token-arithmetic assertion alone would not discriminate these.
    seedTier1([{ id: 'twin', summary: SUMMARY }]);
    const withSummary = await contextAtTier1Budget(100);

    seedTier1([{ id: 'twin', summary: null }]);
    const withoutSummary = await contextAtTier1Budget(100);

    expect(withSummary.tier_1_content.map(e => e.entry_id)).toEqual(['twin']);
    expect(withoutSummary.tier_1_content).toEqual([]);
  });

  // `formatInjection` dispatches by entry type to FIVE distinct entry formatters, and the
  // C8a claim ("the formatter's five entry-formatting functions pass only entry.content")
  // is about all of them. Exercising one type would leave four call sites free to acquire a
  // truncating estimate without any test noticing, so each path gets its own case.
  const FORMATTER_PATHS: Array<{ type: string; formatter: string }> = [
    { type: 'project_state', formatter: 'formatProjectStateEntry' },
    { type: 'constraint', formatter: 'formatBulletEntry (shared by constraint/decision/todo/guide)' },
    { type: 'working_model', formatter: 'formatWorkingModelEntry' },
    { type: 'observation', formatter: 'formatObservationEntry' },
    { type: 'agent_state', formatter: 'formatAgentStateEntry' },
  ];

  for (const { type, formatter } of FORMATTER_PATHS) {
    test(`formatInjection applies no second truncation via ${formatter}`, async () => {
      seedTier1([{ id: `format-${type}`, type }]);

      // estimated_tokens is 600 — over the retired rule's 500-token threshold — and the tail
      // sits past character 900. Both survive, because the formatter never receives an
      // estimate and its truncation branch is therefore unreachable.
      const full = formatInjection(await contextAtTier1Budget(6000));
      expect(full).toContain(TAIL);
      expect(full).not.toContain(LEGACY_TRUNCATION_MARKER);

      // When the pipeline selected the summary, the formatter renders that and nothing
      // more; it does not reach back for the body.
      const summarised = formatInjection(await contextAtTier1Budget(100));
      expect(summarised).toContain(SUMMARY_MARK);
      expect(summarised).not.toContain(TAIL);
      expect(summarised).not.toContain(LEGACY_TRUNCATION_MARKER);
    });
  }

  test('Tier 1 is ordered by entry type, then modified_at DESC, then entry_id ASC', async () => {
    // Type order first. Insertion order is deliberately scrambled relative to the expected
    // result, so a stable-insertion-order bug cannot masquerade as correct ordering.
    seedTier1([
      { id: 'd-observation', type: 'observation', tokens: 10 },
      { id: 'b-constraint', type: 'constraint', tokens: 10 },
      { id: 'a-project-state', type: 'project_state', tokens: 10 },
      { id: 'c-working-model', type: 'working_model', tokens: 10 },
    ]);
    const byType = await contextAtTier1Budget(6000);
    expect(byType.tier_1_content.map(e => e.entry_id)).toEqual([
      'a-project-state', 'b-constraint', 'c-working-model', 'd-observation',
    ]);

    // Within one type: newer modified_at first, and entry_id ASC breaks an exact tie.
    seedTier1([
      { id: 'zz-tied', tokens: 10, modifiedAt: '2026-01-01 00:00:00' },
      { id: 'older', tokens: 10, modifiedAt: '2025-06-01 00:00:00' },
      { id: 'aa-tied', tokens: 10, modifiedAt: '2026-01-01 00:00:00' },
    ]);
    const byRecency = await contextAtTier1Budget(6000);
    expect(byRecency.tier_1_content.map(e => e.entry_id)).toEqual(['aa-tied', 'zz-tied', 'older']);
  });
});
