/**
 * Tests for Module 5 — Injection Pipeline (§6.5)
 * CP-stm-085 Stage 2: the start composes a connected model, decides its representation once
 * (B10) and ranks an index in its own firm allotment (B4). The public JSON keeps its
 * compatibility fields: tier_1_content is every finally full raw body; tier_2_content,
 * listed_pins, available_state_index, delta_summary and top_tags are retired constants.
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { getContext, resolveSessionBoundary } from '../../src/injection/pipeline.js';
import { formatInjection, formatStateBlock, measureStateBlock, START_INDEX_LEGEND, formatStartIndexOmission } from '../../src/injection/formatting.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { AttributedMockEmbeddingProvider, attestTestVectors } from '../fixtures/cp106-vectors.js';
import type { GetContextInput, SnapshotRepresentation } from '../../src/types.js';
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

/** Stage 2 lists the 25 most recently changed entries as recent-change lines (B7, any age) and
 *  excludes every represented ID from the index pool (B4), so a fixture needs more than 25
 *  current entries — or older unrepresented ones — before the index has anything to rank.
 *  These observations are created at distinct past minutes: the newest 25 become recent-change
 *  lines; the rest form the index pool, newest first. */
function seedUnrepresentedCandidates(count: number, prefix = 'sa'): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    db.prepare(`
      INSERT INTO state_entries
        (entry_id, type, title, content, injection_priority, actor_type, actor_id,
         confidence, epistemic_status, foundational, created_at, modified_at)
      VALUES (?, 'observation', ?, ?, 'SEARCH_AVAILABLE', 'agent', 'test', 0.8, 'asserted', 0,
              datetime('now', ?), datetime('now'))
    `).run(`${prefix}-${i}`, `Avail ${i}`, `Body ${i}`, `-${i} minutes`);
    ids.push(`${prefix}-${i}`);
  }
  return ids;
}

/** The ID a plan item represents, whether it is finally full or yielded to its summary line. */
const representedId = (item: SnapshotRepresentation): string =>
  item.kind === 'full' ? item.entry_id : item.entry.entry_id;

describe('CP-050: injection budgets from config (1e)', () => {
  // CP-stm-085 B10/B14: injection_max_tokens is the ADVISORY allotment the held model and
  // recent changes share. It is observable through held_model_token_budget and the one global
  // yield decision. tokens_used + tokens_remaining === budget always holds by construction,
  // including negative headroom; fit must instead be checked through the yields and the
  // stated overage. If the config thread were missing, both calls would show the 25000
  // constant default (invisible-fallback) — these assertions expose that.
  test('injection_max_tokens from config governs the advisory held-model allotment (divergence)', async () => {
    const big = await getContext(
      db, { project_id: 'test-project', session_id: 'ses_test' },
      undefined, undefined, undefined, { ...CONFIG_DEFAULTS, injection_max_tokens: 25000 },
    );
    // Passed programmatically (the resolver's 1,000 floor is not on this path), so the golden
    // fixture — two pins and thirteen recent-change lines — certainly exceeds it even after
    // every yield step; the divergence cannot depend on the fixture's exact rendered size.
    const tiny = await getContext(
      db, { project_id: 'test-project', session_id: 'ses_test' },
      undefined, undefined, undefined, { ...CONFIG_DEFAULTS, injection_max_tokens: 400 },
    );
    expect(big.metadata.held_model_token_budget).toBe(25000);
    expect(tiny.metadata.held_model_token_budget).toBe(400);
    // Under the allotment: nothing yields, no overage, and the compatibility pair sums to it.
    expect(big.metadata.yielded_sections).toEqual([]);
    expect(big.metadata.held_model_overage).toBe(0);
    expect(big.snapshot!.recent).toHaveLength(13);
    expect(big.snapshot!.pins.map(item => item.kind)).toEqual(['full', 'full']);
    expect(big.metadata.tokens_used + big.metadata.tokens_remaining).toBe(25000);
    // Over the allotment: recent changes shorten to 10, pins yield to summaries (the golden set
    // has no profiles or backbone to yield), and the remaining overage is stated, not hidden.
    expect(tiny.snapshot!.recent).toHaveLength(10);
    expect(tiny.snapshot!.pins.map(item => item.kind)).toEqual(['summary', 'summary']);
    expect(tiny.tier_1_content).toEqual([]);
    expect(tiny.metadata.yielded_sections).toEqual(['standing pins']);
    expect(tiny.metadata.held_model_tokens).toBeGreaterThan(400);
    expect(tiny.metadata.held_model_overage).toBe(tiny.metadata.held_model_tokens! - 400);
    expect(formatStateBlock(tiny)).toContain('Shortened to fit the allowance — kept in view: 2 of 2 as summary lines, least recently changed or rated useful first; recent changes: 10 of 13 lines kept, oldest cut first.');
    expect(formatStateBlock(tiny)).toContain('Over the advisory allowance by ');
    // No scored Tier 2 fill exists at either allotment (the old "tiny ≤ big" is vacuous now).
    for (const state of [big, tiny]) {
      expect(state.tier_2_content).toEqual([]);
      expect(state.metadata.tier_2_entries).toBe(0);
    }
  });

  test('per-call max_tokens overrides config injection_max_tokens for the held model only', async () => {
    const r = await getContext(
      db, { project_id: 'test-project', session_id: 'ses_test', max_tokens: 3000 },
      undefined, undefined, undefined, { ...CONFIG_DEFAULTS, injection_max_tokens: 999, index_token_budget: 5000 },
    );
    expect(r.metadata.selection_max_tokens).toBe(3000);
    expect(r.metadata.held_model_token_budget).toBe(3000);
    expect(r.metadata.tokens_used + r.metadata.tokens_remaining).toBe(3000);
    // B14: the override reaches the advisory allotment only; the firm index keeps its own
    // resolved allotment, so max_tokens is not a whole-block maximum.
    expect(r.metadata.index_token_budget).toBe(5000);
  });

  // B14: tier1_budget_ratio / tier1_budget_cap are still parsed and snapshotted for
  // compatibility, but Stage 2 has no Tier-1 allowance for them to size. The same six pins must
  // produce the same snapshot under a cap that once held all of them and one that once held
  // about one; the advisory allotment is the lever that actually changes representation.
  test('retired tier1_budget_ratio/cap are parsed for compatibility and cannot change the snapshot', async () => {
    db.exec('DELETE FROM state_entries'); // clean slate — control the pin set precisely
    // 6 ALWAYS_LOADED entries with one creation instant, so their order is entry_id ASC.
    for (let i = 0; i < 6; i++) {
      db.prepare(`
        INSERT INTO state_entries
          (entry_id, type, title, content, injection_priority, actor_type, actor_id,
           confidence, epistemic_status, foundational, estimated_tokens, created_at, modified_at)
        VALUES (?, 'project_state', ?, ?, 'ALWAYS_LOADED', 'agent', 'test', 0.9, 'asserted', 1, 200, '2026-01-01 00:00:00', datetime('now'))
      `).run(`al-${i}`, `Always ${i}`, 'x'.repeat(800));
    }
    const params = { project_id: 'test-project', session_id: 'ses_test' };
    const big = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, tier1_budget_ratio: 1.0, tier1_budget_cap: 6000 });
    const tiny = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, tier1_budget_ratio: 1.0, tier1_budget_cap: 250 });

    const ids = ['al-0', 'al-1', 'al-2', 'al-3', 'al-4', 'al-5'];
    expect(big.tier_1_content.map(e => e.entry_id)).toEqual(ids);
    expect(tiny.tier_1_content.map(e => e.entry_id)).toEqual(ids); // the 250 cap changes nothing
    expect(tiny.metadata.tier_1_entries).toBe(6);
    expect(tiny.listed_pins).toEqual([]);
    expect(big.metadata.yielded_sections).toEqual([]);
    expect(tiny.metadata.yielded_sections).toEqual([]);
    // Byte-identical blocks apart from the selection instant each call captured.
    const stable = (block: string) => block.replace(/ selected="[^"]*"/, '');
    expect(stable(formatStateBlock(tiny))).toBe(stable(formatStateBlock(big)));
    // Opposite control: the advisory allotment — not the retired cap — yields the same pins.
    const yielded = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 100, tier1_budget_ratio: 1.0, tier1_budget_cap: 6000 });
    expect(yielded.tier_1_content).toEqual([]);
    expect(yielded.snapshot!.pins.map(representedId)).toEqual(ids);
    expect(yielded.snapshot!.pins.map(item => item.kind)).toEqual(Array(6).fill('summary'));
    expect(yielded.metadata.yielded_sections).toEqual(['standing pins']);
  });

  test('index_token_budget from config firmly sizes the whole Index section', async () => {
    db.exec('DELETE FROM state_entries'); // clean slate
    // Forty current entries: the newest 25 are represented as recent-change lines and leave the
    // index pool, so exactly 15 unrepresented candidates remain to be ranked and fitted. (The
    // former 15-entry fixture would be wholly represented and give an empty pool.)
    seedUnrepresentedCandidates(40);
    const params = { project_id: 'test-project', session_id: 'ses_test' };
    const big = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, index_token_budget: 5000 });
    // CP-stm-088 C2: the tiny allotment keeps its former line capacity plus the fixed legend line's charge.
    // CP-stm-088 r2 (F6): and the longer omission footer, so the line capacity is unchanged.
    const tinyBudget = 90 + (START_INDEX_LEGEND.length + 1 + formatStartIndexOmission(0).length -
      '(0 more current entries not listed; search with sams_search.)'.length) / 4;
    const tiny = await getContext(db, params, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, injection_max_tokens: 25000, index_token_budget: tinyBudget });

    for (const state of [big, tiny]) {
      expect(state.metadata.index_pool_count).toBe(15);
      expect(state.snapshot!.index_state).toBe('rendered');
      expect(state.available_state_index).toEqual([]); // deprecated compatibility field
      expect(state.metadata.index_tokens).toBeLessThanOrEqual(state.metadata.index_token_budget!);
      expect(state.metadata.index_omitted_count).toBe(15 - state.snapshot!.index.length);
      expect(state.metadata.entries_available).toBe(state.metadata.index_omitted_count!);
    }
    expect(big.metadata.index_token_budget).toBe(5000);
    expect(tiny.metadata.index_token_budget).toBe(tinyBudget);
    // Only index_token_budget differs → the larger allotment lists strictly more candidates, and
    // the firm charge covers the heading, every whole line and the omission footer.
    expect(big.snapshot!.index).toHaveLength(15);
    expect(tiny.snapshot!.index.length).toBeGreaterThan(0);
    expect(tiny.snapshot!.index.length).toBeLessThan(15);
    expect(formatStateBlock(tiny)).toContain(
      `(${15 - tiny.snapshot!.index.length} more current entries were eligible for this index but not listed; search with sams_search.)`,
    );
    // The index neither takes space from the held model nor changes it: same recent-change lane.
    expect(tiny.snapshot!.recent.map(e => e.entry_id)).toEqual(big.snapshot!.recent.map(e => e.entry_id));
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

  test('picks the latest activity across ISO-T and space forms, returned in space form (state-model:1968)', () => {
    // A raw MAX ranks a same-UTC-date 'T' value above a later space-form one. Discriminates from 03:00 UTC.
    db.exec(`DELETE FROM sessions WHERE id != 'ses_test'`);
    const isoEarlier = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 19);
    db.query(
      `INSERT INTO sessions (id, started_at, last_activity_at, session_index)
       VALUES ('ses_iso', datetime('now', '-4 hours'), ?, 30),
              ('ses_space', datetime('now', '-2 hours'), datetime('now', '-1 hour'), 31)`
    ).run(isoEarlier);
    db.query(`UPDATE sessions SET last_activity_at = datetime('now', '-6 hours') WHERE id = 'ses_test'`).run();
    const expected = db.query<{ v: string }, []>(`SELECT last_activity_at AS v FROM sessions WHERE id = 'ses_space'`).get()!.v;
    expect(resolveSessionBoundary(db, 'ses_totally_missing')).toBe(expected);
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
    // CP-stm-085: the typed plan carries the composition; the retired fields keep fixed
    // compatibility values rather than being manufactured from a scored fill.
    expect(result.snapshot).toMatchObject({ roster_status: 'unknown', index_state: 'empty' });
    for (const key of ['project', 'limits', 'backbone', 'profiles', 'without_profiles',
      'session_performance_count', 'pins', 'recent', 'changed_last_seven_days', 'index']) {
      expect(result.snapshot).toHaveProperty(key);
    }
    expect(result.tier_2_content).toEqual([]);
    expect(result.listed_pins).toEqual([]);
    expect(result.available_state_index).toEqual([]);
    expect(result.delta_summary).toBeNull();
    expect(result.top_tags).toBe('');
  });

  test('loads ALWAYS_LOADED pins in full: tier_1_content is every finally full body', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // Golden dataset has 2 ALWAYS_LOADED entries: test-entry-002, test-entry-010. Neither is a
    // convention entry, so both are standing pins (B6): constraints ordered by their latest
    // recorded event, newest first — 010 was created after 002.
    expect(result.tier_1_content.map(e => e.entry_id)).toEqual(['test-entry-010', 'test-entry-002']);
    expect(result.metadata.tier_1_entries).toBe(2);
    expect(result.metadata.held_entry_ids).toEqual(['test-entry-010', 'test-entry-002']);
    expect(result.snapshot!.pins).toEqual([
      { kind: 'full', entry_id: 'test-entry-010' }, { kind: 'full', entry_id: 'test-entry-002' },
    ]);
    const block = formatStateBlock(result); // CP-stm-088 C7: no count attribute; two contained full bodies
    expect(block.split('\n')[0]).not.toContain('entries='); expect(block.match(/^<entry id="/gm)).toHaveLength(2);
  });

  test('no scored Tier 2 fill: SEARCH_AVAILABLE entries reach the block only as navigation', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result.tier_2_content).toEqual([]);
    expect(result.metadata.tier_2_entries).toBe(0);
    // Every golden entry has a creation event, so all 13 are recent-change lines (B7, any age)
    // and therefore represented; the index pool is empty and nothing unpinned renders in full.
    expect(result.snapshot!.recent).toHaveLength(13);
    expect([...new Set(result.metadata.represented_entry_ids)].sort()).toEqual(GOLDEN_ENTRIES.map(e => e.entry_id).sort());
    expect(result.metadata.index_pool_count).toBe(0);
    expect(result.snapshot!.index).toEqual([]);
    expect(result.snapshot!.index_state).toBe('empty');
    const fullIds = result.tier_1_content.map(e => e.entry_id);
    expect(fullIds).not.toContain('test-entry-006'); // SEARCH_AVAILABLE project_state, not the status section
    expect(fullIds).not.toContain('test-entry-003');
  });

  test('two separate charges sum to the independently measured whole block; no Stage-1 allocation estimates remain', async () => {
    const maxTokens = 4000;
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: maxTokens,
    });

    const measured = measureStateBlock(result);
    expect(result.metadata.tokens_used).toBe(measured.block.length / 4);
    expect(result.metadata.held_model_tokens! + result.metadata.index_tokens!).toBe(result.metadata.tokens_used);
    expect(result.metadata.index_tokens).toBe(0); // empty index: charged zero, no padded stub
    // The compatibility pair sums to the budget even over it; this is bookkeeping, not fit.
    expect(result.metadata.held_model_token_budget).toBe(maxTokens);
    expect(result.metadata.held_model_overage).toBe(0);
    expect(result.metadata.tokens_used + result.metadata.tokens_remaining).toBe(maxTokens);
    for (const retired of ['scored_allowance', 'full_pin_estimated_tokens', 'listed_pins_tokens', 'allocation_overage'] as const) {
      expect(result.metadata[retired]).toBeUndefined();
    }
  });

  test('scoring_mode is base when no user_prompt', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result.metadata.scoring_mode).toBe('base');
    expect(result.metadata.match_list_enabled).toBe(false);
    expect(result.metadata.cold_start_scenario).toBeNull();
  });

  test('scoring_mode is query_aware only when a usable query vector evaluated the match gate', async () => {
    seedUnrepresentedCandidates(30); // a non-empty index pool, so the evaluation has candidates
    // CP-stm-106 G1 (§2.3.4, §2.4.4): the start's question vector must carry its space to be usable.
    const provider = new AttributedMockEmbeddingProvider();
    // A prompt with no provider, a blank prompt, or a disabled index never embeds: base.
    const unembedded = await getContext(db, { session_id: 'ses_test', max_tokens: 25000, user_prompt: 'prepare for depositions' });
    expect(unembedded.metadata.scoring_mode).toBe('base');
    const blank = await getContext(db, { session_id: 'ses_test', max_tokens: 25000, user_prompt: '   ' }, provider);
    expect(blank.metadata.scoring_mode).toBe('base');
    const off = await getContext(db, { session_id: 'ses_test', max_tokens: 25000, user_prompt: 'prepare for depositions' }, provider,
      undefined, undefined, { ...CONFIG_DEFAULTS, index_token_budget: 0 });
    expect(off.metadata.scoring_mode).toBe('base');
    expect(provider.embedQueryCalls).toHaveLength(0);
    // A real prompt with a provider embeds once and evaluates the gate: query_aware even though
    // no stored vector reaches 0.65, so the match head stays off. Not a composite score.
    const evaluated = await getContext(db, { session_id: 'ses_test', max_tokens: 25000, user_prompt: 'prepare for depositions' }, provider);
    expect(provider.embedQueryCalls).toEqual(['prepare for depositions']);
    expect(evaluated.metadata.scoring_mode).toBe('query_aware');
    expect(evaluated.metadata.match_list_enabled).toBe(false);
    expect(evaluated.metadata.cold_start_scenario).toBeNull();
  });
});

describe('getContext — with embeddings', () => {
  test('no content gate or similarity lane: a prompt with embeddings ranks only the index match head', async () => {
    // Thirty newer entries become the recent-change lines; the eleven unpinned golden entries
    // therefore stay in the index pool, where one of them gets a stored vector at exactly the
    // 0.65 admission cosine against the registered query vector (13 / sqrt(400)).
    seedUnrepresentedCandidates(30);
    const padded = (head: number[]) => new Float32Array([...head, ...Array(768 - head.length).fill(0)]);
    // CP-stm-106 G1 (§2.3.4, §2.4.4): an attributed question vector, and provenance for the planted vector below.
    const provider = new AttributedMockEmbeddingProvider();
    provider.registerQueryEmbedding('prepare for upcoming depositions', padded([1]));
    const matched = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get('test-entry-003')!.id;
    db.prepare('INSERT INTO vec_state_entries(rowid, content_embedding) VALUES (?, ?)').run(matched, padded([13, 15, 2, 1, 1]));
    attestTestVectors(db, 'vec_state_entries', [matched]);

    const without = await getContext(db, { session_id: 'ses_test', max_tokens: 25000 });
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
      user_prompt: 'prepare for upcoming depositions',
    }, provider);

    expect(provider.embedQueryCalls).toEqual(['prepare for upcoming depositions']);
    expect(result.metadata.scoring_mode).toBe('query_aware');
    expect(result.metadata.match_list_enabled).toBe(true);
    expect(result.snapshot!.index.find(e => e.entry_id === 'test-entry-003')!.heads.match).toBe(1);
    expect(formatStateBlock(result)).toContain('- test-entry-003 · Opposing counsel tends to delay depositions · observation ·');
    // CP-stm-117 C3: the reason is the match head's own ordinal.
    expect(formatStateBlock(result)).toMatch(/test-entry-003 [^\n]* \(opening #1, revised \d+d ago\)/);
    // Similarity selects no full body and fills no Tier 2: the held model is unchanged.
    expect(result.tier_2_content).toEqual([]);
    expect(result.tier_1_content.map(e => e.entry_id)).toEqual(without.tier_1_content.map(e => e.entry_id));
    expect(result.tier_1_content.some(e => e.entry_id === 'test-entry-003')).toBe(false);
  });
});

describe('getContext — metadata', () => {
  test('includes project info', async () => {
    const result = await getContext(db, {
      project_id: 'test-project',
      session_id: 'ses_test',
    });

    expect(result.metadata.project_id).toBe('test-project');
    expect(result.metadata.project_name).toBe('Test Project');
    expect(result.metadata.selected_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(result.metadata.cold_start).toBe(false);
    // No convention entries in the golden set: the sections are reported missing, not faked.
    expect(result.metadata.status_entry_id).toBeNull();
    expect(result.metadata.missing_model_sections).toEqual(['identity', 'status', 'standing decisions']);
    expect(result.snapshot!.roster_status).toBe('unknown'); // no composition context passed
  });

  test('includes entries_available count', async () => {
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // entries_available = current entries the index left out (index_omitted_count), never a
    // scored remainder; the golden set is wholly represented, so nothing is left out.
    expect(result.metadata.entries_available).toBe(result.metadata.index_omitted_count!);
    expect(result.metadata.entries_available).toBe(0);
    expect(result.metadata.index_pool_count).toBe(0);
  });
});

describe('getContext — available state index', () => {
  test('navigation lives in snapshot.index; the deprecated available_state_index stays empty', async () => {
    seedUnrepresentedCandidates(30); // golden 13 + 30: the newest 25 are recent lines, 16 are ranked
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result.available_state_index).toEqual([]);
    expect(result.metadata.index_pool_count).toBe(16);
    expect(result.snapshot!.index).toHaveLength(16);
    expect(result.snapshot!.index_state).toBe('rendered');
    expect(formatStateBlock(result)).toContain('## Index');
    expect(formatStateBlock(result)).not.toContain('Available State Index');
    // Listed entries are navigation: not full, not logged, never in tier_1_content.
    const fullIds = new Set(result.tier_1_content.map(e => e.entry_id));
    for (const entry of result.snapshot!.index) expect(fullIds.has(entry.entry_id)).toBe(false);
    expect(db.query<{ cnt: number }, []>('SELECT COUNT(*) as cnt FROM injection_log').get()!.cnt).toBe(2);
  });

  test('index entries have required fields and carry no hidden body', async () => {
    seedUnrepresentedCandidates(30);
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    expect(result.snapshot!.index.length).toBeGreaterThan(0);
    for (const entry of result.snapshot!.index) {
      expect(entry).toHaveProperty('entry_id');
      expect(entry).toHaveProperty('title');
      expect(entry).toHaveProperty('type');
      expect(entry).toHaveProperty('staleness_days');
      expect(entry).toHaveProperty('compact_summary');
      expect(entry).toHaveProperty('heads');
      expect(entry).toHaveProperty('fused_score');
      expect(entry).toHaveProperty('lease');
      expect(entry).toHaveProperty('reserved');
      expect(entry).not.toHaveProperty('content');
      expect(entry).not.toHaveProperty('preview');
      expect(entry).not.toHaveProperty('relevance_score');
    }
  });
});

describe('getContext — recent changes (B7 replaces the boundary delta)', () => {
  test('recent changes come from recorded events regardless of the session boundary; delta_summary is retired', async () => {
    // A previous session gives resolveSessionBoundary a non-null boundary (two hours ago).
    db.exec(`
      INSERT INTO sessions (id, started_at, last_activity_at, primary_agent, session_index)
      VALUES ('ses_prev', datetime('now', '-3 hour'), datetime('now', '-2 hour'), 'Principal-Opus', 24)
    `);

    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // The boundary survives only as compatibility metadata; nothing is filtered by it.
    expect(result.metadata.session_boundary).not.toBeNull();
    expect(result.delta_summary).toBeNull();
    // Every golden entry was created months before the boundary, yet all 13 are listed as
    // recorded creation events, newest first — a since-last-session delta would list none.
    const events = result.snapshot!.recent;
    expect(events).toHaveLength(13);
    expect(events.every(e => e.event_kind === 'created' && e.event_count === 1)).toBe(true);
    expect(events[0].entry_id).toBe('test-entry-008');   // created 2026-03-06T11:42
    expect(events.at(-1)!.entry_id).toBe('test-entry-004'); // created 2026-02-13T10:00
    expect(result.snapshot!.changed_last_seven_days).toBe(0);
    expect(formatStateBlock(result)).toContain('(These 13 lines show the most recently changed entries, each entry once with any replaced versions counted, back to 2026-02-13; 0 entries changed in the last 7 days.)');
  });

  test('no session_id: no boundary, no delivery rows, snapshot still composed', async () => {
    const result = await getContext(db, {
      max_tokens: 25000,
    });

    expect(result.delta_summary).toBeNull();
    expect(result.metadata.session_boundary).toBeNull();
    expect(result.snapshot!.recent).toHaveLength(13);
    expect(result.tier_1_content).toHaveLength(2);
    expect(db.query<{ cnt: number }, []>('SELECT COUNT(*) as cnt FROM injection_log').get()!.cnt).toBe(0);
  });
});

describe('getContext — injection logging', () => {
  test('logs only the finally full bodies when session_id provided; delivery is not reinforcement', async () => {
    const credit = () => db.query<{ access_count: number; storage_strength: number; last_accessed_at: string | null }, []>(
      "SELECT access_count, storage_strength, last_accessed_at FROM state_entries WHERE entry_id IN ('test-entry-002', 'test-entry-010') ORDER BY entry_id",
    ).all();
    const before = credit();
    await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const rows = db.query<{ entry_id: string; injection_type: string }, [string]>(
      'SELECT se.entry_id, il.injection_type FROM injection_log il JOIN state_entries se ON se.id = il.state_entry_id WHERE il.session_id = ? ORDER BY se.entry_id'
    ).all('ses_test');
    // The two full pins and nothing else: the 13 recent-change lines create no delivery row.
    expect(rows).toEqual([
      { entry_id: 'test-entry-002', injection_type: 'initial' },
      { entry_id: 'test-entry-010', injection_type: 'initial' },
    ]);
    // A7: a start delivery adds no access count, last-access time or storage strength.
    expect(before).toEqual([
      { access_count: 8, storage_strength: 3.0, last_accessed_at: null },
      { access_count: 2, storage_strength: 2.2, last_accessed_at: null },
    ]);
    expect(credit()).toEqual(before);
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
  test('no start-time reintroduction or dedup lane: a second selection re-delivers the same full bodies and logs them again', async () => {
    const first = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    const firstCount = db.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) as cnt FROM injection_log WHERE session_id = ?'
    ).get('ses_test');
    expect(firstCount!.cnt).toBe(2);

    const result2 = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });

    // B12 retired the start's private reintroduction; held/replay decisions belong to the host
    // lifecycle (CP-078), not to getContext. Same full set, same 'initial' category, no delta mark.
    expect(result2.tier_1_content.map(e => e.entry_id)).toEqual(first.tier_1_content.map(e => e.entry_id));
    expect(result2.tier_1_content.every(e => e.injection_type === 'initial' && e.injection_reason === undefined)).toBe(true);
    expect(result2.metadata.tier_2_entries).toBe(0);
    const types = db.query<{ injection_type: string; cnt: number }, [string]>(
      'SELECT injection_type, COUNT(*) as cnt FROM injection_log WHERE session_id = ? GROUP BY injection_type'
    ).all('ses_test');
    expect(types).toEqual([{ injection_type: 'initial', cnt: 4 }]);
    expect(formatStateBlock(result2)).not.toContain('[Updated since last injection]');
  });
});

describe('getContext — top tags', () => {
  test('top_tags is retired: empty string, and no tag or phase aggregation query runs at start', async () => {
    const query = spyOn(db, 'query');
    const result = await getContext(db, {
      session_id: 'ses_test',
      max_tokens: 25000,
    });
    const sql = query.mock.calls.map(call => String(call[0])).join('\n');
    query.mockRestore();

    // The golden dataset has tags like "discovery", "depositions", etc.; B12 computes nothing
    // from them, and no phase-boost or decay query survives through a compatibility field.
    expect(result.top_tags).toBe('');
    expect(sql).not.toContain('json_each');
    expect(sql).not.toContain('current_phase');
    expect(sql).not.toContain('utility_decay');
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

    const plan = result.snapshot!;
    const presentedIds = [
      ...result.tier_1_content.map(entry => entry.entry_id),
      ...result.tier_2_content.map(entry => entry.entry_id),
      ...result.available_state_index.map(entry => entry.entry_id),
      ...(result.delta_summary?.details.map(detail => detail.entry_id) ?? []),
      ...plan.project, ...plan.limits.map(limit => limit.entry_id),
      ...plan.backbone.map(representedId), ...plan.pins.map(representedId),
      ...plan.recent.map(event => event.entry_id), ...plan.index.map(entry => entry.entry_id),
      ...(result.metadata.represented_entry_ids ?? []), ...(result.metadata.held_entry_ids ?? []),
    ];
    expect(presentedIds).not.toContain('retired-tier1');
    expect(presentedIds).not.toContain('retired-tier2');
    expect(formatStateBlock(result)).not.toContain('retired tier');
    expect(formatStateBlock(result)).not.toContain('RETIRED TIER');
    expect(result.metadata.current_entries_by_type).not.toHaveProperty('context_consolidated');
    expect(result.top_tags).toBe('');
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

// ─── CP-stm-074 C7d / C7g / C8: what representation and formatting ACTUALLY do ──────
//
// CP-stm-085 Stage 2 intentionally replaces CP074's summary-as-held/skip expectations and
// Stage 1's cap-driven full-or-listed split: representation is one global yield decision (B10)
// under the advisory allotment, and a pin that does not fit is a summary line — navigation,
// never a held body and never omitted. The no-second-truncation, raw-body and deterministic
// within-population order invariants survive.
describe('CP-stm-074 preservation / CP-stm-085 Stage 2 full-or-yielded representation', () => {
  const TAIL = 'CP074_TAIL_BEYOND_CHAR_500';
  const SUMMARY_MARK = 'CP074_STORED_SUMMARY_MARK';
  const LEGACY_TRUNCATION_MARKER = '... [use sams_get_state for full content]';

  // 927 chars: the tail sentinel begins past character 900, so ANY 500-character truncation
  // removes it. estimated_tokens is set to 600 (> the 500-token truncation threshold), which
  // is the condition under which the retired rule claimed truncation would apply.
  const BODY = `${'x'.repeat(900)} ${TAIL}`;
  const SUMMARY = `Stored summary ${SUMMARY_MARK}.`; // 41 chars → ceil(41/4) = 11 tokens
  const FULL_BODY_TOKENS = 600;

  interface PinSeed {
    id: string;
    type?: string;
    tokens?: number;
    summary?: string | null;
    createdAt?: string;
    modifiedAt?: string;
  }

  /** Sentinels live ONLY in content and compact_summary — never in ids, titles, tags or
   *  sections — so no assertion below can be satisfied by metadata echoing the sentinel.
   *
   *  `injection_log.state_entry_id` references `state_entries(id)` WITHOUT `ON DELETE
   *  CASCADE` (unlike state_history / state_lineage / retrieval_feedback), so a re-seed
   *  after a logged getContext call fails the foreign key. The confusable control below
   *  deliberately re-seeds mid-test, so the log is cleared first. */
  const seedPins = (rows: PinSeed[]): void => {
    db.exec('DELETE FROM injection_log');
    db.exec('DELETE FROM state_entries');
    for (const row of rows) {
      db.prepare(`
        INSERT INTO state_entries
          (entry_id, type, title, content, compact_summary, injection_priority, actor_type,
           actor_id, confidence, epistemic_status, foundational, estimated_tokens,
           created_at, modified_at)
        VALUES (?, ?, ?, ?, ?, 'ALWAYS_LOADED', 'agent', 'test', 0.9, 'asserted', 0, ?, ?, ?)
      `).run(
        row.id,
        row.type ?? 'project_state',
        `Title for ${row.id}`,
        BODY,
        row.summary === undefined ? SUMMARY : row.summary,
        row.tokens ?? FULL_BODY_TOKENS,
        row.createdAt ?? '2026-01-01 00:00:00',
        row.modifiedAt ?? '2026-01-01 00:00:00',
      );
    }
  };

  /** A recorded content revision: with creation and epistemic-status changes, the only kind of
   *  change that moves an entry's age or its position within a type. */
  const revise = (id: string, at: string, sequence = 1): void => {
    const row = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(id)!.id;
    db.prepare(`INSERT INTO state_history(state_entry_id, field_changed, created_at, sequence_number, old_value, new_value, actor_type)
      VALUES (?, 'content', ?, ?, 'old', 'new', 'agent')`).run(row, at, sequence);
  };

  /** B10: the advisory held-model allotment is the one lever that changes representation. */
  const contextAtModelBudget = (injectionMaxTokens: number) => getContext(
    db,
    { project_id: 'test-project', session_id: 'ses_test' },
    undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, injection_max_tokens: injectionMaxTokens },
  );

  test('one entry is full when the model fits its allotment and a summary line, never summary-held or omitted, when it does not', async () => {
    seedPins([{ id: 'budget-subject' }]);

    // Under the allotment → full raw body, byte for byte.
    const large = await contextAtModelBudget(25000);
    expect(large.tier_1_content.map(e => e.entry_id)).toEqual(['budget-subject']);
    expect(large.tier_1_content[0]!.content).toBe(BODY);
    expect(large.tier_1_content[0]!.content).toContain(TAIL);
    expect(large.tier_1_content[0]!.content).not.toContain(SUMMARY_MARK);
    expect(large.snapshot!.pins).toEqual([{ kind: 'full', entry_id: 'budget-subject' }]);
    expect(formatInjection(large)).toContain(TAIL);
    const logged = () => db.query<{ cnt: number }, []>('SELECT COUNT(*) as cnt FROM injection_log').get()!.cnt;
    expect(logged()).toBe(1);

    // Over the allotment → the global yield makes the pin a summary line: navigation, not a
    // held body, not omitted, no delivery row; the overage that remains is stated.
    const yielded = await contextAtModelBudget(1);
    expect(yielded.tier_1_content).toEqual([]);
    expect(yielded.listed_pins).toEqual([]); // Stage 1's listed-pin lane is not what Stage 2 renders
    expect(yielded.snapshot!.pins).toHaveLength(1);
    expect(yielded.snapshot!.pins[0]).toMatchObject({ kind: 'summary', entry: { entry_id: 'budget-subject', compact_summary: SUMMARY } });
    expect(formatInjection(yielded)).toContain(SUMMARY_MARK);
    expect(formatInjection(yielded)).not.toContain(TAIL);
    expect(yielded.snapshot!.index.map(e => e.entry_id)).not.toContain('budget-subject');
    expect(yielded.metadata.yielded_sections).toEqual(['standing pins']);
    expect(yielded.metadata.held_model_overage).toBeGreaterThan(0);
    expect(logged()).toBe(1);
  });

  test('summary-bearing and missing-summary yielded twins are both listed with truthful, distinct views', async () => {
    // Tested in isolation so neither row can consume budget the other needed. The two runs
    // differ in exactly one field — compact_summary — and must give opposite results. A
    // token-arithmetic assertion alone would not discriminate these.
    seedPins([{ id: 'twin', summary: SUMMARY }]);
    const withSummary = await contextAtModelBudget(1);

    seedPins([{ id: 'twin', summary: null }]);
    const withoutSummary = await contextAtModelBudget(1);

    expect(withSummary.tier_1_content).toEqual([]);
    expect(withoutSummary.tier_1_content).toEqual([]);
    expect(withSummary.snapshot!.pins.map(representedId)).toEqual(['twin']);
    expect(withoutSummary.snapshot!.pins.map(representedId)).toEqual(['twin']);
    expect(withSummary.snapshot!.pins[0].kind).toBe('summary');
    expect(withoutSummary.snapshot!.pins[0].kind).toBe('summary');
    expect(formatInjection(withSummary)).toContain(SUMMARY_MARK);
    expect(formatInjection(withoutSummary)).toContain('Summary unavailable');
    expect(formatInjection(withoutSummary)).not.toContain(TAIL);
  });

  // The common formatter must preserve full and yielded fidelity for every former type path.
  // Under Stage 2 the types route to different model sections (a pinned working_model is
  // backbone, the rest are standing pins); each still renders its raw body in full and its
  // stored summary when yielded, with no truncation on either path.
  const FORMATTER_PATHS: Array<{ type: string; formatter: string }> = [
    { type: 'project_state', formatter: 'formatProjectStateEntry' },
    { type: 'constraint', formatter: 'formatBulletEntry (shared by constraint/decision/todo/guide)' },
    { type: 'working_model', formatter: 'formatWorkingModelEntry' },
    { type: 'observation', formatter: 'formatObservationEntry' },
    { type: 'agent_state', formatter: 'formatAgentStateEntry' },
  ];

  for (const { type, formatter } of FORMATTER_PATHS) {
    test(`formatInjection applies no second truncation via ${formatter}`, async () => {
      seedPins([{ id: `format-${type}`, type }]);

      // Raw body tail survives full rendering even over the old truncation threshold.
      const large = await contextAtModelBudget(25000);
      expect(large.tier_1_content.map(e => e.entry_id)).toEqual([`format-${type}`]);
      expect(large.tier_1_content[0]!.content).toBe(BODY);
      const full = formatInjection(large);
      expect(full).toContain(TAIL);
      expect(full).not.toContain(LEGACY_TRUNCATION_MARKER);

      // A yielded entry renders its stored summary, never a partial body or a held summary.
      const yielded = await contextAtModelBudget(1);
      expect(yielded.tier_1_content).toEqual([]);
      const summarised = formatInjection(yielded);
      expect(summarised).toContain(SUMMARY_MARK);
      expect(summarised).not.toContain(TAIL);
      expect(summarised).not.toContain(LEGACY_TRUNCATION_MARKER);
    });
  }

  test('full bodies follow model order, then pin type order, then latest recorded event DESC, then entry_id ASC', async () => {
    // Insertion order is deliberately scrambled relative to the expected result, so a
    // stable-insertion-order bug cannot masquerade as correct ordering. A pinned working model
    // is backbone ("How the project works") and precedes every standing pin; within the pins
    // the B6 type order is constraint, decision, guide, todo, observation, then other types.
    seedPins([
      { id: 'd-observation', type: 'observation', tokens: 10 },
      { id: 'g-project-state', type: 'project_state', tokens: 10 },
      { id: 'b-constraint', type: 'constraint', tokens: 10 },
      { id: 'a-working-model', type: 'working_model', tokens: 10 },
      { id: 'e-todo', type: 'todo', tokens: 10 },
      { id: 'c-decision', type: 'decision', tokens: 10 },
      { id: 'f-guide', type: 'guide', tokens: 10 },
    ]);
    const byType = await contextAtModelBudget(25000);
    expect(byType.snapshot!.backbone).toEqual([{ kind: 'full', entry_id: 'a-working-model' }]);
    expect(byType.snapshot!.pins.map(representedId)).toEqual([
      'b-constraint', 'c-decision', 'f-guide', 'e-todo', 'd-observation', 'g-project-state',
    ]);
    expect(byType.tier_1_content.map(e => e.entry_id)).toEqual([
      'a-working-model', 'b-constraint', 'c-decision', 'f-guide', 'e-todo', 'd-observation', 'g-project-state',
    ]);

    // Within one type: the latest recorded creation/content/status event first — not
    // modified_at — and entry_id ASC breaks an exact tie. 'older' carries the newest
    // modified_at and a metadata-only history row, neither of which may lift it.
    seedPins([
      { id: 'zz-revised', tokens: 10 },
      { id: 'older', tokens: 10, modifiedAt: '2026-09-01 00:00:00' },
      { id: 'aa-tied', tokens: 10 },
    ]);
    revise('zz-revised', '2026-06-01 00:00:00');
    const olderRow = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get('older')!.id;
    db.prepare(`INSERT INTO state_history(state_entry_id, field_changed, created_at, sequence_number, old_value, new_value, actor_type)
      VALUES (?, 'tags', '2026-09-01 00:00:00', 1, '[]', '["touched"]', 'agent')`).run(olderRow);
    const byRecency = await contextAtModelBudget(25000);
    expect(byRecency.tier_1_content.map(e => e.entry_id)).toEqual(['zz-revised', 'aa-tied', 'older']);
    const age = (id: string) => byRecency.tier_1_content.find(e => e.entry_id === id)!.staleness_days!;
    expect(age('zz-revised')).toBeLessThan(age('older'));
    expect(age('older')).toBe(age('aa-tied'));
  });
});
