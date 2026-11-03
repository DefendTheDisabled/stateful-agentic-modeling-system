/**
 * CP-stm-085 Stage 1 lineage file, retargeted at the composed Stage 2 selection (CP §6.2, §9.2).
 *
 * Retired with B7/B10/B12: the scored Tier-2 fill, the cap-driven listed-pin allocation and its
 * estimates, the previous-session delta and the private reintroduction lane. Kept and shared by
 * Stage 2: addressed raw-body containment (A1/DD18), event-based ages (E1), replacement-aware change
 * lines (A2, now B7), eligible-only pins and the newest status (A4/A5), one measured footer and
 * wrapper (A6/W1), delivery without use credit (A7) and bounded chosen anchors (A8). Representation
 * is one global decision under the advisory held-model allotment, the second `select` argument.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatInjection, formatStateBlock } from '../../src/injection/formatting.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { confirmNoticeRows } from '../../src/injection/held-state.js';
import { eventAgeDays, eventTimeMs, projectEntryEventDates } from '../../src/core/entry-events.js';
import { buildInjectionCTE, buildSearchCTE } from '../../src/scoring/cte.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { MessageHandler } from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { rateRetrieval } from '../../src/read/feedback.js';
import type { CTEParams, InjectionState, SnapshotRepresentation } from '../../src/types.js';

const T = '2026-10-14T12:00:00.000Z';
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T));
  db = createTestDb().db;
  seedProjectMeta(db);
  db.exec(`INSERT INTO sessions(id, started_at, last_activity_at, session_index)
    VALUES ('current', '2026-10-14 11:59:00', '2026-10-14 12:00:00', 25)`);
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

function seed(n: number, options: {
  id?: string; type?: string; section?: string | null; title?: string | null; content?: string;
  priority?: string; status?: string; confidence?: number; tokens?: number;
  summary?: string | null; source?: string | null; created?: string; modified?: string;
  invalid?: string | null; parent?: number | null; metadata?: string | null;
} = {}): number {
  const result = db.prepare(`INSERT INTO state_entries(
    entry_id, type, section, title, content, injection_priority, epistemic_status,
    confidence, estimated_tokens, compact_summary, metadata, actor_type,
    created_at, modified_at, invalid_at, supersedes_id, storage_strength, access_count, last_accessed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, ?, 1.49, 7, '2026-09-01 00:00:00')`).run(
    options.id ?? `test-project:${n}`, options.type ?? 'observation', options.section ?? null,
    options.title === undefined ? `Title ${n}` : options.title, options.content ?? `Raw body ${n}`,
    options.priority ?? 'ALWAYS_LOADED', options.status ?? 'asserted', options.confidence ?? 0.8,
    options.tokens ?? 20, options.summary === undefined ? `Summary ${n}` : options.summary,
    options.metadata ?? JSON.stringify({ compact_summary_source: options.source ?? 'agent_generated' }),
    options.created ?? '2026-10-01 00:00:00', options.modified ?? '2026-10-13 12:00:00',
    options.invalid ?? null, options.parent ?? null,
  );
  return Number(result.lastInsertRowid);
}

function history(row: number, field: string, at: string, seq: number, old = 'old', next = 'new'): void {
  db.prepare(`INSERT INTO state_history(state_entry_id, sequence_number, field_changed,
    old_value, new_value, actor_type, created_at) VALUES (?, ?, ?, ?, ?, 'agent', ?)`)
    .run(row, seq, field, old, next, at);
}

// Stage 2: `max` is the ADVISORY held-model allotment (B10) and alone decides whether a standing pin is a full
// delivered body or a yielded navigation line. `cap` only feeds the retired tier1_budget_cap key, which cannot
// change a selection (pipeline.test.ts); tests that do not mean it pass `undefined`.
async function select(cap = 6000, max = 25000, start?: string): Promise<InjectionState> {
  return getContext(db, { session_id: 'current', max_tokens: max }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, tier1_budget_ratio: 1, tier1_budget_cap: cap },
    start ? { noticeKey: start } : undefined);
}

/** The ID a plan item represents, whether the pin is finally full or yielded to its summary line. */
const pinId = (item: SnapshotRepresentation): string => item.kind === 'full' ? item.entry_id : item.entry.entry_id;

describe('CP-stm-085 A1 / E1 — addressed raw bodies and frozen event age', () => {
  test('full and yielded-pin titles collapse newline/hash/tab positions without changing stored values', async () => {
    const title = 'Line one\n## Injected heading\t# trailing';
    seed(1, { title, content: '## Raw body heading\nUnchanged\ttext' });
    seed(2, { title, tokens: 10000 });
    // Roomy allotment: both standing pins are finally full, so each carries the addressed heading.
    const roomy = await select();
    const full = formatStateBlock(roomy);
    expect(full).toContain('### test-project:1 · Line one ## Injected heading # trailing · observation · 13d ago');
    expect(full).toContain('### test-project:2 · Line one ## Injected heading # trailing · observation · 13d ago');
    expect(full).not.toContain('\n## Injected heading');
    expect(full).toContain('<entry id="test-project:1">\n## Raw body heading\nUnchanged\ttext\n</entry>');
    expect(roomy.tier_1_content[0]!.title).toBe(title);
    // Tiny allotment (B10): the same pins yield together to navigation lines, which collapse the title the same way.
    const tight = await select(undefined, 20);
    const yielded = formatStateBlock(tight);
    expect(tight.tier_1_content).toEqual([]);
    expect(yielded).toContain('- test-project:1 · Line one ## Injected heading # trailing · observation · 13d ago');
    expect(yielded).toContain('- test-project:2 · Line one ## Injected heading # trailing · observation · 13d ago');
    expect(yielded).not.toContain('\n## Injected heading');
    const pin = tight.snapshot!.pins[1]!;
    expect(pin.kind === 'summary' ? pin.entry.title : null).toBe(title);
    expect(db.query('SELECT title FROM state_entries ORDER BY id').all()).toEqual([{ title }, { title }]);
  });

  test('every active type keeps title, type, status, confidence, raw content/hash/revision', async () => {
    const types = ['project_state', 'constraint', 'working_model', 'decision', 'observation', 'agent_state', 'todo', 'guide'];
    types.forEach((type, i) => seed(i + 1, { type, title: i === 0 ? null : `Title ${i + 1}`,
      content: '# Body title\nUncut body', status: 'hypothesis', confidence: 0.7 }));
    const state = await select();
    const body = formatInjection(state);
    // Stage 2 orders full bodies by model section (backbone, then pins by type), not by seed position.
    expect(state.tier_1_content).toHaveLength(types.length);
    for (const [i, type] of types.entries()) {
      const entry = state.tier_1_content.find(e => e.entry_id === `test-project:${i + 1}`)!;
      expect(body).toContain(`### test-project:${i + 1} · ${i === 0 ? 'Untitled' : `Title ${i + 1}`} · ${type} · 13d ago · hypothesis · confidence 0.7`);
      expect(entry.epistemic_status).toBe('hypothesis');
      expect(entry.content).toBe('# Body title\nUncut body');
      expect(entry.canonical_hash).toBe(computeContentHash(entry.content));
      expect(entry.observed_revision).toBe(computeObservedRevision(entry.content, 'hypothesis', null));
    }
    expect(body).toContain('<entry id="test-project:1">\n# Body title\nUncut body\n</entry>');
    for (let i = 1; i <= types.length; i++) expect(body).toContain(`<entry id="test-project:${i}">`);
    expect(body.match(/^<\/entry>$/gm)).toHaveLength(types.length);
    expect(body).toContain('Summary: Summary');
    expect(db.query('SELECT content FROM state_entries').all()).toEqual(types.map(() => ({ content: '# Body title\nUncut body' })));
  });

  test('content/status events, not metadata touches, govern full/yielded/index age', async () => {
    const ids = [seed(1), seed(2),
      seed(3, { priority: 'SEARCH_AVAILABLE' }),
      seed(4, { priority: 'SEARCH_AVAILABLE', summary: null })];
    for (const row of ids) {
      history(row, 'content', '2026-10-05 23:59:59', 1);
      history(row, 'tags', '2026-10-14 11:59:59', 2);
      history(row, 'compact_summary', '2026-10-14 11:59:59', 3);
    }
    history(ids[0]!, 'epistemic_status', '2026-10-10 00:00:00', 4);
    // Twenty-five newer entries fill the 25 recent-change lines, so entries 3 and 4 fall to the index pool.
    for (let n = 5; n < 30; n++) seed(n, { priority: 'SEARCH_AVAILABLE', created: '2026-10-13 00:00:00' });
    const state = await select();
    // Full pins (B6 order: latest recorded event first): the status event, not the tag touch, sets 4d and 9d.
    expect(state.tier_1_content.map(e => e.entry_id)).toEqual(['test-project:1', 'test-project:2']);
    expect(state.tier_1_content[0]!.staleness_days).toBe(4);
    expect(state.tier_1_content[1]!.staleness_days).toBe(9);
    // Index lines age by the same event; the missing summary stays explicit.
    expect(state.snapshot!.index.find(e => e.entry_id === 'test-project:3')!.staleness_days).toBe(9);
    expect(state.snapshot!.index.find(e => e.entry_id === 'test-project:4')!.staleness_days).toBe(9);
    expect(formatInjection(state)).toContain('- test-project:4 · Title 4 · observation · 9d ago — Summary unavailable (revised 9d ago)');
    // A tiny allotment yields the pins together; their navigation lines carry the same ages.
    const tight = await select(undefined, 20);
    expect(tight.snapshot!.pins.map(item => item.kind)).toEqual(['summary', 'summary']);
    expect(tight.snapshot!.pins.map(item => item.kind === 'summary' ? item.entry.staleness_days : null)).toEqual([4, 9]);
    expect(formatInjection(tight)).toContain('- test-project:1 · Title 1 · observation · 4d ago — Summary 1');
    expect(formatInjection(tight)).toContain('- test-project:2 · Title 2 · observation · 9d ago — Summary 2');
  });

  test('the retained public event-date projection caches by entry ID, so a repeated or duplicated request rereads nothing', () => {
    // Stage 1 asserted two grouped history reads over disjoint final-ID sets. Stage 2 reads history ONCE for the whole
    // selection (cp085-snapshot.test.ts: 'one real semantic history read is reused for view, sorting and every model
    // budget pass'). What remains here is the exported helper's own cache contract, with row ids unlike display suffixes.
    seed(1000, { id: 'test-project:99' });
    seed(99, { id: 'test-project:1000', priority: 'SEARCH_AVAILABLE' });
    const cache = new Map<string, string | null>();
    projectEntryEventDates(db, ['test-project:99'], T, cache);
    expect(cache.get('test-project:99')).toBe('2026-10-01T00:00:00.000Z');
    const second = spyOn(db, 'query');
    projectEntryEventDates(db, ['test-project:99', 'test-project:99'], T, cache);
    expect(second).not.toHaveBeenCalled();
    second.mockRestore();
  });

  test('valid creation is fallback; malformed/future history cannot claim freshness or hide a valid older event', async () => {
    const row = seed(1);
    history(row, 'content', '2026-10-04T23:00:00-02:00', 1); // Oct 5 UTC
    history(row, 'content', '2026-10-15 00:00:00', 2);
    history(row, 'content', '2026-02-30 00:00:00', 3);
    history(row, 'content', 'garbage', 4);
    seed(2, { created: 'invalid creation', modified: '2026-10-14 11:59:59' });
    const state = await select();
    expect(state.tier_1_content.find(e => e.entry_id === 'test-project:1')!.staleness_days).toBe(9);
    expect(state.tier_1_content.find(e => e.entry_id === 'test-project:2')!.staleness_days).toBeUndefined();
    expect(formatInjection(state)).toContain('age unavailable');
  });

  test('fractional event instants retain UTC precision instead of admitting same-second future events', () => {
    const selected = Date.parse(T);
    expect(eventTimeMs(T)).toBe(selected);
    expect(eventTimeMs('2026-10-14T12:00:00.500Z')).toBe(selected + 500);
    expect(eventTimeMs('2026-10-14 12:00:00.125')).toBe(selected + 125);
    expect(eventTimeMs('2026-10-14T07:00:00.500-05:00')).toBe(selected + 500);
    expect(eventTimeMs('2026-10-14T12:00:00.0005Z')).toBe(selected + 0.5);
    expect(eventTimeMs('2026-10-14')).toBe(Date.parse('2026-10-14T00:00:00Z'));
    expect(eventTimeMs('2026-02-30T12:00:00.500Z')).toBeNull();
    expect(eventTimeMs('2026-10-14T12:00:00.500+25:00')).toBeNull();
    expect(eventAgeDays('2026-10-14T12:00:00.500Z', T)).toBeUndefined();
    expect(eventAgeDays('2026-10-14T12:00:00.125Z', '2026-10-14T12:00:00.250Z')).toBe(0);
    expect(eventAgeDays('2026-10-14T12:00:00.125Z', '2026-10-14T12:00:00.125Z')).toBe(0);
  });

  test('same-second future history leaves the older age; a valid fractional history stays exact', async () => {
    const old = seed(1);
    history(old, 'content', '2026-10-05T23:59:59.125Z', 1);
    history(old, 'epistemic_status', '2026-10-14T12:00:00.500Z', 2);
    seed(2, { created: '2026-10-14T12:00:00.500Z' });
    seed(3, { created: T });
    const equal = seed(4);
    history(equal, 'content', T, 1);
    const state = await select();
    expect(state.tier_1_content.find(e => e.entry_id === 'test-project:1')!.staleness_days).toBe(9);
    expect(state.tier_1_content.find(e => e.entry_id === 'test-project:2')!.staleness_days).toBeUndefined();
    expect(state.tier_1_content.find(e => e.entry_id === 'test-project:3')!.staleness_days).toBe(0);
    expect(state.tier_1_content.find(e => e.entry_id === 'test-project:4')!.staleness_days).toBe(0);
    const cache = new Map<string, string | null>();
    projectEntryEventDates(db, ['test-project:1', 'test-project:2', 'test-project:3', 'test-project:4'], T, cache);
    expect(cache.get('test-project:1')).toBe('2026-10-05T23:59:59.125Z');
    expect(cache.get('test-project:2')).toBeNull();
    expect(cache.get('test-project:3')).toBe(T);
    expect(cache.get('test-project:4')).toBe(T);
  });

  test('fractional event cache retains the UTC day on both sides of the Unix epoch', () => {
    const beforeEpoch = '1969-12-31T23:59:59.9995Z';
    const afterEpoch = '1970-01-01T00:00:00.0005Z';
    const before = seed(1, { created: '1960-01-01 00:00:00' });
    const after = seed(2, { created: '1960-01-01 00:00:00' });
    history(before, 'content', beforeEpoch, 1);
    history(after, 'content', afterEpoch, 1);
    const cache = new Map<string, string | null>();
    projectEntryEventDates(db, ['test-project:1', 'test-project:2'], T, cache);
    expect(cache.get('test-project:1')).toBe('1969-12-31T23:59:59.999Z');
    expect(cache.get('test-project:2')).toBe('1970-01-01T00:00:00.000Z');
    expect(eventAgeDays(cache.get('test-project:1')!, T)).toBe(eventAgeDays(beforeEpoch, T));
    expect(eventAgeDays(cache.get('test-project:2')!, T)).toBe(eventAgeDays(afterEpoch, T));
  });
});

describe('CP-stm-085 A2 / B7 — actual replacement routes in recorded recent changes', () => {
  test('superseded, merged, dead/cyclic chains, fake lineage and invalidation stay distinct', async () => {
    db.exec(`INSERT INTO sessions(id, started_at, ended_at, session_index)
      VALUES ('previous', '2026-10-01 00:00:00', '2026-10-02 00:00:00', 24)`);
    const old = seed(1, { invalid: '2026-10-06 00:00:00' });
    seed(2, { parent: old, invalid: '2026-10-07 00:00:00' });
    const middle = db.query<{ id: number }, []>('SELECT id FROM state_entries WHERE entry_id = \'test-project:2\'').get()!.id;
    seed(3, { parent: middle });
    const merged = seed(4, { invalid: '2026-10-08 00:00:00' });
    const mergedInto = seed(5, { metadata: JSON.stringify({ merge_sources: ['test-project:4'] }) });
    const fake = seed(6, { invalid: '2026-10-09 00:00:00' });
    const dead = seed(7, { invalid: '2026-10-10 00:00:00' });
    seed(8, { parent: dead, invalid: '2026-10-11 00:00:00' });
    const cycleA = seed(9, { invalid: '2026-10-12 00:00:00' });
    const cycleB = seed(10, { parent: cycleA, invalid: '2026-10-13 00:00:00' });
    db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE id = ?').run(cycleB, cycleA);
    db.prepare(`INSERT INTO state_lineage(synthesized_state_entry_id, source_state_entry_id, contribution_type)
      VALUES (?, ?, 'primary')`).run(mergedInto, merged);
    db.prepare(`INSERT INTO state_lineage(synthesized_state_entry_id, source_state_entry_id, contribution_type)
      VALUES (?, ?, 'primary')`).run(mergedInto, fake); // witness names a different predecessor
    seed(11, { type: 'project_state', section: 'project-status', priority: 'SEARCH_AVAILABLE', created: '2026-10-03 00:00:00' });
    seed(12, { created: '2026-10-02 00:00:00', modified: '2026-10-02 00:00:00' });
    const state = await select();
    const body = formatInjection(state);
    // B7 renders every retirement from the shared replacement helper: kind, event count (creation + retirement), destination.
    // CP-stm-088 C1: a replacement row describes the current entry; the retired ID is only the arrow's origin, and a
    // current entry already shown above (here the pinned destinations) is not summarized again.
    // CP-stm-117 C2: a chain converges on one line for its current endpoint, counting every member's events (1 and 2:
    // creation + retirement each; 3: its creation) and the replaced entries; no arrow or predecessor ID is printed.
    expect(body).toContain('· changed ×5 · test-project:3 Title 3 (observation) — (shown above) (replaces 2 entries)');
    expect(body).toContain('· changed ×3 · test-project:5 Title 5 (observation) — (shown above) (replaces 1 entry)');
    expect(body).not.toContain('test-project:2 → '); expect(body).not.toContain('test-project:1 → '); expect(body).not.toContain('test-project:4 → ');
    expect(body).not.toContain('test-project:1 Title 1'); expect(body).not.toContain('test-project:4 Title 4');
    expect(body).toContain('invalidated ×2 · test-project:6 Title 6 (observation)');
    expect(body).toContain('superseded ×2 · test-project:7 Title 7 (no current successor) (observation)');
    expect(body).toContain('superseded ×2 · test-project:9 Title 9 (no current successor) (observation)');
    expect(body).not.toContain('replaced by unknown');
    expect(body).not.toContain('fields changed:');
    const recent = state.snapshot!.recent;
    expect(recent.find(e => e.entry_id === 'test-project:3')).toMatchObject({
      event_kind: 'changed', event_count: 5, replaced_entries: 2, has_replacement_route: false, current_replacement: null });
    expect(recent.some(e => e.entry_id === 'test-project:1' || e.entry_id === 'test-project:2' || e.entry_id === 'test-project:4')).toBe(false);
    expect(recent.find(e => e.entry_id === 'test-project:6')).toMatchObject({
      event_kind: 'invalidated', has_replacement_route: false, current_replacement: null });
    expect(recent.find(e => e.entry_id === 'test-project:7')).toMatchObject({
      event_kind: 'superseded', has_replacement_route: true, current_replacement: null });
    // B7 ignores the previous-session boundary: :12, created exactly at it, is listed like :11 (Stage 1 omitted it).
    expect(state.delta_summary).toBeNull();
    expect(recent.some(e => e.entry_id === 'test-project:11')).toBe(true);
    expect(recent.some(e => e.entry_id === 'test-project:12')).toBe(true);
    const times = recent.map(e => e.event_at);
    expect(times).toEqual([...times].sort().reverse());
    // The old-shape delta renderer (public raw format; no Stage 2 producer) keeps A2's truthful grammar for hand-assembled results.
    const oldShape: InjectionState = { ...state, snapshot: undefined, delta_summary: { since: T, new_entries: 0, updated_entries: 0,
      superseded_entries: 2, merged_entries: 1, invalidated_entries: 1, details: [
        { entry_id: 'test-project:1', change_type: 'SUPERSEDED', type: 'observation', title: 'Title 1', current_replacement: 'test-project:3',
          immediate_replacement: { id: 2, entry_id: 'test-project:2', via: 'supersede' } },
        { entry_id: 'test-project:4', change_type: 'MERGED', type: 'observation', title: 'Title 4', current_replacement: 'test-project:5',
          immediate_replacement: { id: 5, entry_id: 'test-project:5', via: 'merge' } },
        { entry_id: 'test-project:7', change_type: 'SUPERSEDED', type: 'observation', title: 'Title 7', current_replacement: null,
          immediate_replacement: { id: 8, entry_id: 'test-project:8', via: 'supersede' } },
        { entry_id: 'test-project:6', change_type: 'INVALIDATED', type: 'observation', title: 'Title 6' },
      ] } };
    const oldBody = formatInjection(oldShape);
    expect(oldBody).toContain('- SUPERSEDED: test-project:1 Title 1 → test-project:3');
    expect(oldBody).toContain('- MERGED: test-project:4 Title 4 → into test-project:5');
    expect(oldBody).toContain('- SUPERSEDED: test-project:7 Title 7 (no current successor)');
    expect(oldBody).toContain('- INVALIDATED: test-project:6 Title 6');
    expect(oldBody).not.toContain('replaced by unknown');
  });
});

describe('CP-stm-085 A3 / A4 / A5 — full status and no hidden eligible pins', () => {
  test('every eligible pin is full or a yielded navigation line under one global decision; missing/extractive summaries stay explicit', async () => {
    seed(1, { tokens: 20, modified: '2026-10-14 11:59:59' });
    seed(2, { tokens: 10000, source: 'extractive', modified: '2026-10-14 11:59:58' });
    seed(3, { tokens: 20, modified: '2026-10-14 11:59:57' });
    seed(4, { tokens: 10000, summary: null });
    // Stage 2 (B10) has no per-pin first fit: a tiny allotment yields every standing pin together, none silently lost.
    const yielded = await select(undefined, 20);
    expect(yielded.tier_1_content).toEqual([]);
    expect(yielded.snapshot!.pins.map(pinId)).toEqual(['test-project:1', 'test-project:2', 'test-project:3', 'test-project:4']);
    expect(yielded.snapshot!.pins.every(item => item.kind === 'summary')).toBe(true);
    const body = formatInjection(yielded);
    expect(body).toContain('Extract: Summary 2');
    expect(body).toContain('Summary unavailable');
    expect(body).not.toContain('<entry id=');
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(0);
    // A roomy allotment delivers all four in full: the oversized estimated_tokens no longer demotes a pin.
    const roomy = await select();
    expect(roomy.tier_1_content.map(e => e.entry_id)).toEqual(['test-project:1', 'test-project:2', 'test-project:3', 'test-project:4']);
    expect(roomy.snapshot!.pins.every(item => item.kind === 'full')).toBe(true);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(4);
  });

  test('an exhausted held-model allotment still renders the full status and every pin line, states the overage and measures the whole block', async () => {
    seed(1, { type: 'project_state', section: 'project-status', priority: 'SEARCH_AVAILABLE' });
    seed(2);
    seed(3, { priority: 'SEARCH_AVAILABLE' });
    const roomy = await select();
    expect(roomy.snapshot!.pins.map(item => item.kind)).toEqual(['full']);
    expect(roomy.metadata.yielded_sections).toEqual([]);
    expect(roomy.metadata.held_model_overage).toBe(0);
    // Exhausted (B10): the status never yields, the pin keeps its line, and the overage is stated rather than hidden.
    const exhausted = await select(undefined, 20);
    expect(exhausted.tier_1_content.map(e => e.entry_id)).toEqual(['test-project:1']);
    expect(exhausted.tier_1_content[0]!.content).toBe('Raw body 1');
    expect(exhausted.snapshot!.pins.map(item => item.kind)).toEqual(['summary']);
    expect(exhausted.metadata.yielded_sections).toEqual(['standing pins']);
    expect(exhausted.metadata.held_model_overage).toBeGreaterThan(0);
    const block = formatStateBlock(exhausted);
    expect(block).toContain('- test-project:2 · Title 2 · observation · 13d ago — Summary 2');
    expect(block).toContain('Shortened to fit the allowance — kept in view: 1 of 1 as summary lines, least recently changed or rated useful first.');
    expect(block).toContain('Over the advisory allowance by ');
    expect(exhausted.metadata.tokens_used).toBe(block.length / 4);
    expect(exhausted.metadata.held_model_tokens! + exhausted.metadata.index_tokens!).toBe(exhausted.metadata.tokens_used);
  });

  test('only genuine eligible pins survive; invalidated/eliminated/superseded-null/inactive twins do not', async () => {
    seed(1); seed(2, { invalid: '2026-10-13 00:00:00' }); seed(3, { status: 'eliminated' });
    seed(4, { status: 'superseded' }); seed(5, { type: 'context_consolidated' });
    const state = await select();
    expect(state.tier_1_content.map(e => e.entry_id)).toEqual(['test-project:1']);
    expect(state.listed_pins).toEqual([]);
    expect(db.query('SELECT state_entry_id FROM injection_log').all()).toEqual([{ state_entry_id: 1 }]);
  });

  test('status is newest-created/numeric row, unpinned and full despite oversize; an older status row stays an ordinary pin', async () => {
    seed(1, { id: 'test-project:99', type: 'project_state', section: 'project-status', created: '2026-10-03 00:00:00' });
    seed(2, { id: 'test-project:1000', type: 'project_state', section: 'project-status',
      priority: 'SEARCH_AVAILABLE', created: '2026-10-03 00:00:00', tokens: 2000, content: '# Whole status\n' + 'x'.repeat(10000) });
    seed(3, { type: 'project_state', section: 'project-status', created: '2026-10-02 00:00:00', modified: '2026-10-14 11:59:59' });
    seed(4, { type: 'project_state', section: 'project-status', created: '2026-10-04 00:00:00', priority: 'ARCHIVE' });
    seed(5, { type: 'working_model', section: 'project-status', created: '2026-10-05 00:00:00' });
    const state = await select(undefined, 500);
    expect(state.metadata.status_entry_id).toBe('test-project:1000');
    expect(state.tier_1_content[0]!.entry_id).toBe('test-project:1000');
    // B2: only the winning row is the singleton. The older ALWAYS_LOADED status row and the working model sharing the
    // section keep their ordinary pin/backbone roles (here yielded to summaries by the exhausted allotment).
    expect(state.snapshot!.pins.map(pinId)).toEqual(['test-project:99', 'test-project:3']);
    expect(state.snapshot!.backbone.map(pinId)).toEqual(['test-project:5']);
    expect(state.metadata.represented_entry_ids).toContain('test-project:1000');
    expect(state.tier_2_content).toEqual([]);
    // The oversize status is never shortened or yielded: its whole body renders once and the overage is stated.
    const body = formatInjection(state);
    expect(body).toContain('x'.repeat(10000));
    expect(body.split('x'.repeat(10000))).toHaveLength(2);
    expect(state.metadata.held_model_overage).toBeGreaterThan(0);
    expect(state.metadata.tokens_used).toBe(formatStateBlock(state).length / 4);
  });
});

describe('CP-stm-085 A6 / W1 — one frozen wrapper and independent whole-size oracle', () => {
  test('footer own digit-width boundaries converge to independently measured size, not supplied metadata', async () => {
    seed(1, { content: '' });
    const selected = await select();
    const fixture = (length: number): InjectionState => ({ ...selected,
      tier_1_content: [{ ...selected.tier_1_content[0]!, content: 'x'.repeat(length) }],
      metadata: { ...selected.metadata, tokens_used: 99999999 },
    });
    const emptyLength = formatStateBlock(fixture(0)).length;
    for (const threshold of [1000, 10000]) {
      const center = threshold * 4 - emptyLength;
      const variants = Array.from({ length: 17 }, (_, i) => {
        const state = fixture(center - 8 + i);
        const block = formatStateBlock(state);
        const printed = /End of SAMS snapshot: ([\d.]+) rendered tokens/.exec(block)![1]!;
        expect(Number(printed)).toBe(block.length / 4);
        expect(formatStateBlock(state)).toBe(block);
        return { printed, tokens: block.length / 4 };
      });
      const before = variants.filter(row => row.tokens < threshold).at(-1)!;
      const after = variants.find(row => row.tokens >= threshold)!;
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      expect(after.printed.length).toBe(before.printed.length + 1);
      expect(after.tokens - before.tokens).toBe(0.75); // One payload char plus two footer digits: the whole-block and held-model sizes print alike (no index).
    }
  });

  test('shared footer has no divider while a literal body divider remains contained', async () => {
    seed(1, { content: 'Literal paragraph\n---\nStill inside the entry' });
    const state = await select();
    const block = formatStateBlock(state);
    expect(block).toContain('<entry id="test-project:1">\nLiteral paragraph\n---\nStill inside the entry\n</entry>');
    const footerAt = block.indexOf('\n\n*End of SAMS snapshot: ');
    expect(footerAt).toBeGreaterThan(block.indexOf('</entry>'));
    expect(block.slice(0, footerAt).split('\n').at(-1)).not.toBe('---');
    expect(block.match(/^---$/gm)).toHaveLength(1);
    const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
      projectPath: '/isolated/cp085', resolvedConfig: CONFIG_DEFAULTS });
    const host = handler as unknown as { formatStartBlock(s: InjectionState): string; formatInjectionPayload(s: InjectionState): string | null };
    expect(host.formatStartBlock(state)).toBe(block);
    expect(host.formatInjectionPayload(state)).toBe(block);
    expect(state.metadata.tokens_used).toBe(block.length / 4);
  });

  test('escaped project/UTC selection/full count/contained bodies/notifications/footer measured exactly', async () => {
    db.prepare('UPDATE project_meta SET value = ? WHERE key = \'project_name\'').run('&<>"\'');
    seed(1, { type: 'project_state', section: 'project-status', content: '# Small\n###### Deep\nText' }); // the status is always finally full
    seed(2, { tokens: 10000 });
    const state = await select(undefined, 20); // tiny allotment: the pin below yields to a navigation line and is not a full entry
    state.notifications.push({ from_project: 'other', type: 'info', content: 'Long notification'.repeat(30), created_at: T });
    // The real selection measures at return; independent rendering also measures any supplied fixture.
    const block = formatStateBlock(state);
    expect(block).toStartWith(`<sams:state project="&amp;&lt;&gt;&quot;&apos;" selected="${T}">\n`); // CP-stm-088 C7: no count attribute
    expect(block).not.toContain(' session='); expect(block.split('\n')[0]).not.toContain('entries=');
    expect(state.tier_1_content).toHaveLength(1);
    expect(block).toContain('<entry id="test-project:1">\n# Small\n###### Deep\nText\n</entry>');
    const printed = /End of SAMS snapshot: ([\d.]+) rendered tokens/.exec(block)![1]!;
    expect(Number(printed)).toBe(block.length / 4);
    setSystemTime(new Date('2026-12-31T23:59:59Z'));
    expect(formatStateBlock(state)).toBe(block);
    expect(formatInjection(state)).toBe(block.slice(block.indexOf('\n') + 1, -'\n</sams:state>'.length));
    const selected = await select(undefined, 20);
    expect(selected.metadata.tokens_used).toBe(formatStateBlock(selected).length / 4);
  });

  test('both host wrapper methods share section presence including zero-full, while genuine empty sentinel survives', async () => {
    seed(1, { tokens: 10000 });
    const state = await select(undefined, 20); // tiny allotment: the only pin yields to a navigation line, so nothing is finally full
    expect(state.tier_1_content).toEqual([]);
    expect(formatStateBlock(state)).toStartWith(`<sams:state project="Test Project" selected="${T}">\n`);
    const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
      projectPath: '/isolated/cp085', resolvedConfig: CONFIG_DEFAULTS });
    const host = handler as unknown as { formatStartBlock(s: InjectionState): string; formatInjectionPayload(s: InjectionState): string | null };
    expect(host.formatStartBlock(state)).toBe(formatStateBlock(state));
    expect(host.formatInjectionPayload(state)).toBe(formatStateBlock(state));
    // Stage 2 no longer produces delta_summary/available_state_index/listed_pins, but the shared host seam still reads a
    // sectionless old-shape DTO by those sections: only a result with none of them is the empty sentinel.
    const legacy: InjectionState = { ...state, snapshot: undefined, tier_1_content: [], tier_2_content: [], listed_pins: [],
      available_state_index: [], delta_summary: null, notifications: [], metadata: { ...state.metadata, cold_start: false } };
    for (const kind of ['delta', 'index', 'notification', 'listed'] as const) {
      const variant: InjectionState = { ...legacy };
      if (kind === 'delta') variant.delta_summary = { since: T, new_entries: 1, updated_entries: 0, superseded_entries: 0,
        details: [{ entry_id: 'test-project:1', change_type: 'NEW', type: 'observation', title: 'Delta only' }] };
      if (kind === 'index') variant.available_state_index = [{ entry_id: 'test-project:1', title: 'Index only', section: null,
        preview: '', estimated_tokens: 1, staleness_days: 2, relevance_score: 0, compact_summary: null, compact_summary_source: null }];
      if (kind === 'notification') variant.notifications = [{ from_project: 'other', type: 'info', content: 'Notice only', created_at: T }];
      if (kind === 'listed') variant.listed_pins = [{ entry_id: 'test-project:1', type: 'observation', section: null, title: 'Listed only',
        confidence: 0.8, compact_summary: 'Summary 1', compact_summary_source: 'agent_generated', staleness_days: 3 }];
      expect(host.formatInjectionPayload(variant)).toBe(formatStateBlock(variant));
      // The old-shape listed-pin renderer (formatListedPins) is a public raw-format contract and still runs.
      if (kind === 'listed') expect(formatStateBlock(variant)).toContain('## Listed pins\n- test-project:1 · Listed only · observation · 3d ago — Summary 1');
    }
    expect(host.formatInjectionPayload(legacy)).toBeNull();
  });
});

describe('CP-stm-085 A7 — delivery rows without reinforcement, real use unchanged', () => {
  for (const keyed of [false, true]) {
    test(`${keyed ? 'notice' : 'older'} initial and repeated full deliveries keep counters/time/SS unchanged and correct held states`, async () => {
      seed(1); seed(2, { priority: 'SEARCH_AVAILABLE' }); seed(3, { tokens: 10000 });
      const before = db.query('SELECT entry_id, access_count, last_accessed_at, storage_strength FROM state_entries ORDER BY id').all();
      const rows = () => db.query<{ state_entry_id: number; injection_type: string; still_in_context: number; carrier_saved: number | null; observed_revision: string | null }, []>(
        'SELECT state_entry_id, injection_type, still_in_context, carrier_saved, observed_revision FROM injection_log ORDER BY id').all();
      await select(undefined, 25000, keyed ? 'start-one' : undefined);
      const initial = rows();
      // Stage 2 delivers the finally-full pins (1 and 3, whatever their estimated_tokens); unpinned 2 is navigation.
      expect(initial.map(r => r.state_entry_id)).toEqual([1, 3]);
      expect(initial.every(r => r.still_in_context === (keyed ? 0 : 1))).toBe(true);
      if (keyed) {
        expect(initial.every(r => r.carrier_saved === 0 && r.observed_revision !== null)).toBe(true);
        expect(confirmNoticeRows(db, 'current', 'start-one')).toBe(2);
      }
      db.exec(`UPDATE injection_log SET still_in_context = 0 WHERE session_id = 'current'`);
      await select(undefined, 25000, keyed ? 'start-two' : undefined);
      expect(db.query('SELECT entry_id, access_count, last_accessed_at, storage_strength FROM state_entries ORDER BY id').all()).toEqual(before);
      // B12 retired the private reintroduction lane: a repeated selection writes fresh 'initial' rows for the same full pins.
      const repeated = rows();
      expect(repeated.map(r => [r.state_entry_id, r.injection_type])).toEqual([[1, 'initial'], [3, 'initial'], [1, 'initial'], [3, 'initial']]);
      expect(db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM injection_log WHERE injection_type = 'reintroduction'`).get()!.n).toBe(0);
      expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log WHERE state_entry_id = 2').get()!.n).toBe(0);
      const second = repeated.slice(2);
      expect(second.every(r => r.still_in_context === (keyed ? 0 : 1))).toBe(true);
      if (keyed) expect(second.every(r => r.carrier_saved === 0 && r.observed_revision !== null)).toBe(true);
    });
  }

  test('a mixed inactive batch fails whole-batch preflight without partial log writes', async () => {
    // Two pinned entries form one delivery batch; entry 3 stays unpinned so the match head embeds the opening message.
    seed(1); seed(2); seed(3, { priority: 'SEARCH_AVAILABLE' });
    const provider = new MockEmbeddingProvider();
    // Entry 2, the LAST of the batch, turns inactive after selection read it: a per-entry check would already have logged entry 1.
    // CP-stm-106 G1: the opening message is embedded only through embedQueryAttributed (src/embedding/query.ts),
    // so the mid-selection mutation hooks that call (it still returns an unusable all-zero vector, as before).
    Object.assign(provider, { embedQueryAttributed: async () => {
      db.exec(`UPDATE state_entries SET type = 'context_consolidated' WHERE id = 2`);
      return { vector: new Float32Array(768), binding: null, attribution: null };
    } });
    await expect(getContext(db, { session_id: 'current', user_prompt: 'a substantive query' }, provider)).rejects.toThrow();
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(0);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM state_entries WHERE access_count = 7').get()!.n).toBe(3);
  });

  test('actual successful GET and positive/context/marginal/low ratings record use without changing legacy counters (CP-stm-090)', async () => {
    seed(1, { type: 'guide', content: 'A real guide for the work.' });
    const manager = new SessionManager();
    const tools = createOpenCodeTools({ db, readDb: db, federationDb: null, embeddingProvider: null,
      sessionManager: manager, projectPath: '/isolated/cp085', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS });
    const ctx: any = { sessionID: 'current', messageID: 'carrier', agent: 'associate-gpt', abort: new AbortController().signal,
      metadata() {}, ask: async () => {} };
    const counters = () => db.query<{ access_count: number; storage_strength: number; last_accessed_at: string; twu: number; twem: number;
      negative_feedback_count: number }, []>(
      'SELECT access_count, storage_strength, last_accessed_at, twu, twem, negative_feedback_count FROM state_entries WHERE id=1').get()!;
    const seeded = { access_count: 7, storage_strength: 1.49, last_accessed_at: '2026-09-01 00:00:00', twu: 0, twem: 0, negative_feedback_count: 0 };
    await select();
    expect(counters()).toEqual(seeded);
    const got = JSON.parse(await tools.sams_get_state.execute({ entry_ids: ['test-project:1', 'test-project:999'] }, ctx));
    expect(got.entries).toHaveLength(2);
    expect(got.entries.filter((entry: { error?: unknown }) => !entry.error)).toHaveLength(1);
    expect(got.entries[1].error).toBeDefined();
    // The successful GET is still recorded as a Mode-3 delivery; the entry's counters are not bumped (A-W1).
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM injection_log WHERE state_entry_id = 1 AND injection_type = 'mode3_retrieval'").get()!.n).toBe(1);
    expect(counters()).toEqual(seeded);
    const context = manager.getOrCreateSession(db, 'current', '/isolated/cp085').context;
    for (const score of [0.8, 0.2, 0.05]) {
      rateRetrieval(db, { entry_id: 'test-project:1', useful_score: score, retrieval_mode: 'context' }, context);
      expect(counters()).toEqual(seeded);
    }
    expect(db.query<{ scores: string }, []>('SELECT group_concat(useful_score) AS scores FROM retrieval_feedback WHERE state_entry_id = 1 ORDER BY id').get()!.scores)
      .toBe('0.8,0.2,0.05');
  });
});

const cteParams: CTEParams = { current_session_index: 25, current_phase: null, w_session: 1, w_calendar: 0.3,
  stability_base: 8, stability_min: 3, stability_max: 100, spacing_bonus_factor: 0.5,
  spacing_normalization: 3, spacing_clamp: 10, rs_floor: 0.05,
  utility_decay_rate: 0.04, stability_decay_rate: 0.02, utility_prior_strength: 2, utility_prior_mean: 0.3 };
function rs(search = false): number {
  const sql = (search ? buildSearchCTE : buildInjectionCTE)(cteParams);
  return db.query<{ current_retrieval_strength: number }, Record<string, number | null>>(sql).all({
    $current_session_index: 25, $current_phase: null, $utility_decay_rate: 0.04,
    $stability_decay_rate: 0.02, $utility_prior_strength: 2, $utility_prior_mean: 0.3,
  })[0]!.current_retrieval_strength;
}

describe('CP-stm-085 A8 — unavailable chosen anchors use calendar, not zero gap', () => {
  test('future creation/useful anchors equal the both-NULL calendar control, valid useful takes precedence', () => {
    seed(1, { priority: 'SEARCH_AVAILABLE' });
    db.exec(`UPDATE state_entries SET created_at=datetime('now','-10 days'), last_accessed_at=datetime('now','-8 days')`);
    const calendar = rs();
    db.exec('UPDATE state_entries SET created_session_index=1000000');
    expect(rs()).toBeCloseTo(calendar, 8);
    expect(rs(true)).toBe(1); // Accepted CP081 search's zero-distance cap is intentionally separate.
    db.exec('UPDATE state_entries SET created_session_index=25, last_useful_accessed_session_index=1000000');
    expect(rs()).toBeCloseTo(calendar, 8); // Never silently fall back to valid creation after invalid useful.
    db.exec(`UPDATE state_entries SET last_useful_accessed_session_index=24, last_useful_accessed_at=datetime('now','-2 days')`);
    const valid = rs();
    expect(valid).toBeGreaterThan(calendar);
    db.exec('UPDATE state_entries SET created_session_index=1000000');
    expect(rs()).toBeCloseTo(valid, 8);
    expect(valid).toBeGreaterThanOrEqual(0.05); expect(valid).toBeLessThanOrEqual(1);
  });

  test('both-NULL calendar/NULL useful-time fallback still follow real retrieval, not start display', async () => {
    seed(1, { priority: 'SEARCH_AVAILABLE' });
    db.exec(`UPDATE state_entries SET created_at=datetime('now','-20 days'), last_accessed_at=datetime('now','-8 days')`);
    const before = rs();
    await select();
    expect(rs()).toBeCloseTo(before, 8);
    db.exec(`UPDATE state_entries SET last_accessed_at=datetime('now')`);
    expect(rs()).toBeGreaterThan(before);
    db.exec(`UPDATE state_entries SET last_useful_accessed_session_index=24, last_useful_accessed_at=datetime('now','-2 days')`);
    const useful = rs();
    db.exec(`UPDATE state_entries SET last_accessed_at=datetime('now','-15 days')`);
    expect(rs()).toBeCloseTo(useful, 8);
    db.exec('UPDATE state_entries SET last_useful_accessed_at=NULL');
    expect(rs()).toBeLessThan(useful);
  });
});

describe('CP-stm-085 R1 / DD18 — verbatim full-body containment, no Markdown parser', () => {
  const bodies = [
    '# H1\n## H2\n### H3\n###### H6', '## Starts at two\n### Next',
    'Title\n=====\n\nOther\n-----', '---\n\n# Real',
    '#1 priority\n#hashtag\n####### literal\n\\# escaped\n\n## Real',
    '```md\n# Code\nTitle\n---\n```\n\n## Real', '    # Code\n\t## Code\n\n## Real',
    '> # Quote\n> ## Child\n\n- ### Item\n  #### Item child', '<pre>\n# Code\n</pre>\n\n## Real',
    'No headings\r\nunchanged.', '# Trailing ###\r\n## Child\r\n',
    '- > ```\n  > # Code\n  > ```\n\n## Real', '-     # Code\n\n## Real',
    '<custom>\n# Literal HTML\n</custom>\n\n## Real', '[ref]: /url\n---\n\n## Real',
    '```yaml\n- a: 1\n# comment\n```\n\n## Real', '10. item\n    - ### Nested heading\n\n## Real',
    '> foo\nbar\n===', '# Top\n#### Deep\n---', '# Top\n####\n',
    'Issue #\n---', 'Title  \ncontinuation\n---', '  \tLeading\r\n\r\nTrailing  \r', '',
  ];
  for (const raw of bodies) test(`body bytes ${JSON.stringify(raw)}`, async () => {
    seed(1, { content: raw });
    const state = await select();
    const block = formatStateBlock(state);
    expect(block).toContain(`<entry id="test-project:1">\n${raw}\n</entry>`);
    expect(state.tier_1_content[0]!.content).toBe(raw);
    expect(state.tier_1_content[0]!.canonical_hash).toBe(computeContentHash(raw));
    expect(state.tier_1_content[0]!.observed_revision).toBe(computeObservedRevision(raw, 'asserted', null));
    expect(db.query<{ content: string }, []>('SELECT content FROM state_entries').get()!.content).toBe(raw);
    expect(state.metadata.tokens_used).toBe(block.length / 4);
  });

  test('only the exact literal closing prefix is escaped, at line start/mid-line/repeated and incomplete', async () => {
    const raw = '</entry>\nmid </entry more>\n</entry</entry\n<\\/entry>\n</ENTRY>\n</entr';
    const view = '<\\/entry>\nmid <\\/entry more>\n<\\/entry<\\/entry\n<\\/entry>\n</ENTRY>\n</entr';
    seed(1, { content: raw });
    const state = await select();
    expect(formatStateBlock(state)).toContain(`<entry id="test-project:1">\n${view}\n</entry>`);
    expect(state.tier_1_content[0]!.content).toBe(raw);
    expect(state.tier_1_content[0]!.canonical_hash).toBe(computeContentHash(raw));
    expect(state.tier_1_content[0]!.observed_revision).toBe(computeObservedRevision(raw, 'asserted', null));
  });

  test('entry display-ID attribute is escaped once; body-looking tags/headings never determine full counts', async () => {
    db.prepare('UPDATE project_meta SET value = ? WHERE key = \'project_name\'').run('&<>"\'');
    seed(1, { id: '12345678-1234-1234-1234-123456789abc:1', content: '<entry id="spoof">\n### Fake full\n## Fake section' });
    const state = await select();
    const block = formatStateBlock(state);
    expect(block).toContain('<entry id="&amp;&lt;&gt;&quot;&apos;:1">\n<entry id="spoof">\n### Fake full\n## Fake section\n</entry>');
    expect(block).toStartWith(`<sams:state project="&amp;&lt;&gt;&quot;&apos;" selected="${T}">\n`);
    expect(state.tier_1_content).toHaveLength(1); expect(block.match(/^<\/entry>$/gm)).toHaveLength(1);
  });

  test('forced status is contained; Summary precedes its body; yielded pin lines have no entry tags', async () => {
    seed(1, { type: 'project_state', section: 'project-status', priority: 'SEARCH_AVAILABLE',
      content: '## Status body', status: 'disputed', summary: 'Qualified summary' });
    seed(2, { tokens: 10000, content: '## Listed only body' });
    const state = await select(undefined, 20);
    const block = formatStateBlock(state);
    expect(block).toContain('Summary: Qualified summary\n<entry id="test-project:1">\n## Status body\n</entry>');
    expect(block.indexOf('<entry id="test-project:1">')).toBeLessThan(block.indexOf('## Kept in view'));
    expect(block).toContain('- test-project:2 · Title 2 · observation · 13d ago — Summary 2');
    expect(block).not.toContain('<entry id="test-project:2">');
    expect(block).not.toContain('## Listed only body');
    expect(block.match(/^<\/entry>$/gm)).toHaveLength(1);
  });
});

describe('CP-stm-085 A6 / A7 / B11 — navigation versus full counts; a repeated selection is a fresh delivery', () => {
  test('an unpinned entry is navigation only: zero full count, no delivery rows, live section presence and host equality', async () => {
    seed(1, { priority: 'SEARCH_AVAILABLE', content: '## Stored source body' });
    await select();
    const state = await select(); // a repeated selection has nothing held to reintroduce: navigation never delivers
    expect(state.tier_1_content).toEqual([]);
    expect(state.tier_2_content).toEqual([]);
    const block = formatStateBlock(state);
    expect(block).toStartWith(`<sams:state project="Test Project" selected="${T}">\n`);
    expect(block).toContain('- 2026-10-01 · created · test-project:1 Title 1 (observation) — Summary 1');
    expect(block).not.toContain('<entry id=');
    expect(block).not.toContain('## Stored source body');
    const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
      projectPath: '/isolated/cp085', resolvedConfig: CONFIG_DEFAULTS });
    const host = handler as unknown as { formatInjectionPayload(s: InjectionState): string | null };
    expect(host.formatInjectionPayload(state)).toBe(block);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(0);
    expect(state.metadata.tokens_used).toBe(block.length / 4);
    // Old-shape renderer contract kept (no Stage 2 producer): a hand-assembled reintroduction_reference entry is a
    // navigation line, never a container, and does not count as a full entry.
    const reference: InjectionState = { ...state, snapshot: undefined, tier_2_content: [{ entry_id: 'test-project:1', type: 'observation',
      section: null, title: 'Title 1', content: '[Previously injected: read it with sams_get_state]', confidence: 0.8, staleness_days: 13,
      injection_reason: 'reintroduction_reference' }] };
    const oldShape = formatStateBlock(reference);
    expect(oldShape).toStartWith(`<sams:state project="Test Project" selected="${T}">\n`);
    expect(oldShape).toContain('- test-project:1 · Title 1 · observation · 13d ago — [Previously injected: read it with sams_get_state]');
    expect(oldShape).not.toContain('<entry id=');
    expect(host.formatInjectionPayload(reference)).toBe(oldShape);
  });

  test('a changed pinned body is re-delivered in full from the stored raw source as a fresh initial delivery, with no private delta lane or update cue', async () => {
    seed(1, { content: 'Old body' });
    const first = await select();
    db.exec(`UPDATE state_entries SET content='## Changed raw body' WHERE id=1`);
    const state = await select();
    const entry = state.tier_1_content[0]!;
    expect(entry.injection_type).toBe('initial');
    expect(entry.injection_reason).toBeUndefined();
    expect(entry.content).toBe('## Changed raw body');
    const block = formatStateBlock(state);
    expect(block).toContain('<entry id="test-project:1">\n## Changed raw body\n</entry>');
    expect(block).not.toContain('[Updated since last injection]');
    expect(block).toStartWith(`<sams:state project="Test Project" selected="${T}">\n`);
    expect(entry.canonical_hash).toBe(computeContentHash('## Changed raw body'));
    expect(entry.canonical_hash).not.toBe(first.tier_1_content[0]!.canonical_hash);
    expect(entry.observed_revision).toBe(computeObservedRevision('## Changed raw body', 'asserted', null));
    expect(db.query('SELECT injection_type, content_hash FROM injection_log ORDER BY id').all()).toEqual([
      { injection_type: 'initial', content_hash: computeContentHash('Old body') },
      { injection_type: 'initial', content_hash: computeContentHash('## Changed raw body') },
    ]);
    // Old-shape renderer contract kept (no Stage 2 producer): a hand-assembled reintroduction_delta entry still puts
    // its update cue OUTSIDE the container, ahead of the raw body.
    const legacy: InjectionState = { ...state, tier_1_content: [{ ...entry, injection_reason: 'reintroduction_delta' }] };
    expect(formatStateBlock(legacy)).toContain('[Updated since last injection]\n<entry id="test-project:1">\n## Changed raw body\n</entry>');
  });

  test('keyed stored starts re-render full pinned bodies, unchanged and changed alike, as fresh initial deliveries', async () => {
    seed(1, { content: '## Original raw body' });
    await select(undefined, 25000, 'first-start');
    confirmNoticeRows(db, 'current', 'first-start');
    const unchanged = await select(undefined, 25000, 'second-start');
    expect(unchanged.tier_1_content[0]!.injection_type).toBe('initial');
    expect(unchanged.tier_1_content[0]!.injection_reason).toBeUndefined();
    expect(unchanged.tier_2_content).toEqual([]);
    expect(formatStateBlock(unchanged)).toContain('<entry id="test-project:1">\n## Original raw body\n</entry>');
    expect(formatStateBlock(unchanged)).toStartWith(`<sams:state project="Test Project" selected="${T}">\n`);
    db.exec(`UPDATE state_entries SET content='## Revised raw body' WHERE id=1`);
    const changed = await select(undefined, 25000, 'third-start');
    expect(changed.tier_1_content[0]!.content).toBe('## Revised raw body');
    expect(changed.tier_1_content[0]!.injection_type).toBe('initial');
    expect(formatStateBlock(changed)).toContain('<entry id="test-project:1">\n## Revised raw body\n</entry>');
    expect(formatStateBlock(changed)).not.toContain('[Updated since last injection]');
    expect(db.query('SELECT notice_key, injection_type, still_in_context, carrier_saved FROM injection_log ORDER BY id').all()).toEqual([
      { notice_key: 'first-start', injection_type: 'initial', still_in_context: 1, carrier_saved: 1 },
      { notice_key: 'second-start', injection_type: 'initial', still_in_context: 0, carrier_saved: 0 },
      { notice_key: 'third-start', injection_type: 'initial', still_in_context: 0, carrier_saved: 0 },
    ]);
  });
});
