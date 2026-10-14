import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatInjection, formatListedPins, formatStateBlock } from '../../src/injection/formatting.js';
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
import type { CTEParams, InjectionState } from '../../src/types.js';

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

async function select(cap = 6000, max = 25000, start?: string): Promise<InjectionState> {
  return getContext(db, { session_id: 'current', max_tokens: max }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, tier1_budget_ratio: 1, tier1_budget_cap: cap },
    start ? { noticeKey: start } : undefined);
}

describe('CP-stm-085 A1 / E1 — addressed raw bodies and frozen event age', () => {
  test('full and listed titles collapse newline/hash/tab positions without changing stored values', async () => {
    const title = 'Line one\n## Injected heading\t# trailing';
    seed(1, { title, content: '## Raw body heading\nUnchanged\ttext' });
    seed(2, { title, tokens: 10000 });
    const state = await select(20);
    const block = formatStateBlock(state);
    expect(block).toContain('### test-project:1 · Line one ## Injected heading # trailing · observation · 13d ago');
    expect(block).toContain('- test-project:2 · Line one ## Injected heading # trailing · observation · 13d ago');
    expect(block).not.toContain('\n## Injected heading');
    expect(block).toContain('<entry id="test-project:1">\n## Raw body heading\nUnchanged\ttext\n</entry>');
    expect(state.tier_1_content[0]!.title).toBe(title);
    expect(state.listed_pins![0]!.title).toBe(title);
    expect(db.query('SELECT title FROM state_entries ORDER BY id').all()).toEqual([{ title }, { title }]);
  });

  test('every active type keeps title, type, status, confidence, raw content/hash/revision', async () => {
    const types = ['project_state', 'constraint', 'working_model', 'decision', 'observation', 'agent_state', 'todo', 'guide'];
    types.forEach((type, i) => seed(i + 1, { type, title: i === 0 ? null : `Title ${i + 1}`,
      content: '# Body title\nUncut body', status: 'hypothesis', confidence: 0.7 }));
    const state = await select();
    const body = formatInjection(state);
    for (const [i, type] of types.entries()) {
      const entry = state.tier_1_content[i]!;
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

  test('content/status events, not metadata touches, govern full/listed/scored/index age', async () => {
    const ids = [seed(1), seed(2, { tokens: 10000 }),
      seed(3, { priority: 'SEARCH_AVAILABLE', tokens: 10 }),
      seed(4, { priority: 'SEARCH_AVAILABLE', tokens: 10000, summary: null })];
    for (const row of ids) {
      history(row, 'content', '2026-10-05 23:59:59', 1);
      history(row, 'tags', '2026-10-14 11:59:59', 2);
      history(row, 'compact_summary', '2026-10-14 11:59:59', 3);
    }
    history(ids[0]!, 'epistemic_status', '2026-10-10 00:00:00', 4);
    const state = await select(100, 1000);
    expect(state.tier_1_content[0]!.staleness_days).toBe(4);
    expect(state.listed_pins![0]!.staleness_days).toBe(9);
    expect(state.tier_2_content.find(e => e.entry_id === 'test-project:3')!.staleness_days).toBe(9);
    expect(state.available_state_index.find(e => e.entry_id === 'test-project:4')!.staleness_days).toBe(9);
    expect(formatInjection(state)).toContain('test-project:4: Title 4 (~10000 tokens, 9d ago)');
  });

  test('one grouped history read per disjoint final-ID set; rendering and cached projection do not reread', async () => {
    seed(1000, { id: 'test-project:99', tokens: 10000 });
    seed(99, { id: 'test-project:1000', priority: 'SEARCH_AVAILABLE' });
    const query = spyOn(db, 'query');
    const state = await select(10, 2000);
    const historyQueries = query.mock.calls.filter(args => String(args[0]).includes('LEFT JOIN state_history'));
    expect(historyQueries).toHaveLength(2);
    expect(historyQueries.every(args => !String(args[0]).includes('old_value') && !String(args[0]).includes('new_value'))).toBe(true);
    const before = query.mock.calls.length;
    expect(formatStateBlock(state)).toBe(formatStateBlock(state));
    formatInjection(state);
    expect(query.mock.calls.length).toBe(before);
    query.mockRestore();
    const cache = new Map<string, string | null>();
    projectEntryEventDates(db, ['test-project:99'], T, cache);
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

describe('CP-stm-085 A2 — actual replacement routes and strict delta boundary', () => {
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
    expect(body).toContain('SUPERSEDED: test-project:1 Title 1 → test-project:3');
    expect(body).toContain('MERGED: test-project:4 Title 4 → into test-project:5');
    expect(body).toContain('INVALIDATED: test-project:6 Title 6');
    expect(body).toContain('SUPERSEDED: test-project:7 Title 7 (no current successor)');
    expect(body).toContain('SUPERSEDED: test-project:9 Title 9 (no current successor)');
    expect(body).not.toContain('replaced by unknown');
    expect(body).not.toContain('fields changed:');
    expect(state.delta_summary!.details.find(e => e.entry_id === 'test-project:1')!.state_entry_id).toBe(old);
    expect(state.delta_summary!.details.some(e => e.entry_id === 'test-project:11')).toBe(true);
    expect(state.delta_summary!.details.some(e => e.entry_id === 'test-project:12')).toBe(false);
    const times = state.delta_summary!.details.map(e => e.event_at!);
    expect(times).toEqual([...times].sort().reverse());
  });
});

describe('CP-stm-085 A3 / A4 / A5 — full status and no hidden eligible pins', () => {
  test('oversized middle pin is listed, later small pin fits; missing/extractive summaries remain explicit', async () => {
    seed(1, { tokens: 20, modified: '2026-10-14 11:59:59' });
    seed(2, { tokens: 10000, source: 'extractive', modified: '2026-10-14 11:59:58' });
    seed(3, { tokens: 20, modified: '2026-10-14 11:59:57' });
    seed(4, { tokens: 10000, summary: null });
    const state = await select(40, 1000);
    expect(state.tier_1_content.map(e => e.entry_id)).toEqual(['test-project:1', 'test-project:3']);
    expect(state.listed_pins!.map(e => e.entry_id)).toEqual(['test-project:2', 'test-project:4']);
    const body = formatInjection(state);
    expect(body).toContain('Extract: Summary 2');
    expect(body).toContain('Summary unavailable');
    expect(body.indexOf('Raw body 3')).toBeLessThan(body.indexOf('## Listed pins'));
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(2);
  });

  test('actual complete listed-section charge displaces fill; exhaustion and overrun never omit lines/status', async () => {
    seed(1, { type: 'project_state', section: 'project-status', priority: 'SEARCH_AVAILABLE', tokens: 30 });
    seed(2, { tokens: 10000 });
    seed(3, { priority: 'SEARCH_AVAILABLE', tokens: 10 });
    const preview = await select(30, 1000);
    const listedCost = formatListedPins(preview.listed_pins!, 'Test Project').length / 4;
    expect(preview.metadata.listed_pins_tokens).toBe(listedCost);
    const exact = await select(30, 30 + listedCost);
    expect(exact.metadata.scored_allowance).toBe(0);
    expect(exact.metadata.allocation_overage).toBe(0);
    expect(exact.tier_2_content).toEqual([]);
    const over = await select(30, 30 + listedCost - 0.25);
    expect(over.metadata.allocation_overage).toBe(0.25);
    expect(over.listed_pins).toHaveLength(1);
    expect(over.tier_1_content[0]!.content).toBe('Raw body 1');
    expect(formatStateBlock(over)).toContain('Stage-1 pre-fill allocation overage: 0.25 tokens.');
    expect(over.metadata.tokens_used).toBe(formatStateBlock(over).length / 4);
  });

  test('only genuine eligible pins survive; invalidated/eliminated/superseded-null/inactive twins do not', async () => {
    seed(1); seed(2, { invalid: '2026-10-13 00:00:00' }); seed(3, { status: 'eliminated' });
    seed(4, { status: 'superseded' }); seed(5, { type: 'context_consolidated' });
    const state = await select();
    expect(state.tier_1_content.map(e => e.entry_id)).toEqual(['test-project:1']);
    expect(state.listed_pins).toEqual([]);
    expect(db.query('SELECT state_entry_id FROM injection_log').all()).toEqual([{ state_entry_id: 1 }]);
  });

  test('status is newest-created/numeric row, unpinned, charged once and full despite oversize', async () => {
    seed(1, { id: 'test-project:99', type: 'project_state', section: 'project-status', created: '2026-10-03 00:00:00' });
    seed(2, { id: 'test-project:1000', type: 'project_state', section: 'project-status',
      priority: 'SEARCH_AVAILABLE', created: '2026-10-03 00:00:00', tokens: 2000, content: '# Whole status\n' + 'x'.repeat(10000) });
    seed(3, { type: 'project_state', section: 'project-status', created: '2026-10-02 00:00:00', modified: '2026-10-14 11:59:59' });
    seed(4, { type: 'project_state', section: 'project-status', created: '2026-10-04 00:00:00', priority: 'ARCHIVE' });
    seed(5, { type: 'working_model', section: 'project-status', created: '2026-10-05 00:00:00' });
    const state = await select(100, 500);
    expect(state.metadata.status_entry_id).toBe('test-project:1000');
    expect(state.tier_1_content[0]!.entry_id).toBe('test-project:1000');
    expect(state.metadata.full_pin_estimated_tokens).toBe(2000);
    expect(state.metadata.scored_allowance).toBe(0);
    expect(state.listed_pins!.map(e => e.entry_id)).toContain('test-project:99');
    expect(state.available_state_index.map(e => e.entry_id)).not.toContain('test-project:1000');
    expect(state.tier_2_content).toEqual([]);
    expect(formatInjection(state)).toContain('x'.repeat(10000));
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
        const printed = /complete\. ([\d.]+) rendered tokens/.exec(block)![1]!;
        expect(Number(printed)).toBe(block.length / 4);
        expect(formatStateBlock(state)).toBe(block);
        return { printed, tokens: block.length / 4 };
      });
      const before = variants.filter(row => row.tokens < threshold).at(-1)!;
      const after = variants.find(row => row.tokens >= threshold)!;
      expect(before).toBeDefined();
      expect(after).toBeDefined();
      expect(after.printed.length).toBe(before.printed.length + 1);
      expect(after.tokens - before.tokens).toBe(0.5); // One payload char plus one footer digit.
    }
  });

  test('shared footer has no divider while a literal body divider remains contained', async () => {
    seed(1, { content: 'Literal paragraph\n---\nStill inside the entry' });
    const state = await select();
    const block = formatStateBlock(state);
    expect(block).toContain('<entry id="test-project:1">\nLiteral paragraph\n---\nStill inside the entry\n</entry>');
    expect(block).toContain('</entry>\n\n*SAMS injection complete.');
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
    seed(1, { content: '# Small\n###### Deep\nText' });
    seed(2, { tokens: 10000 });
    const state = await select(20);
    state.notifications.push({ from_project: 'other', type: 'info', content: 'Long notification'.repeat(30), created_at: T });
    // The real selection measures at return; independent rendering also measures any supplied fixture.
    const block = formatStateBlock(state);
    expect(block).toStartWith(`<sams:state project="&amp;&lt;&gt;&quot;&apos;" selected="${T}" entries="1">`);
    expect(block).not.toContain(' session=');
    expect(block).toContain('<entry id="test-project:1">\n# Small\n###### Deep\nText\n</entry>');
    const printed = /complete\. ([\d.]+) rendered tokens/.exec(block)![1]!;
    expect(Number(printed)).toBe(block.length / 4);
    setSystemTime(new Date('2026-12-31T23:59:59Z'));
    expect(formatStateBlock(state)).toBe(block);
    expect(formatInjection(state)).toBe(block.slice(block.indexOf('\n') + 1, -'\n</sams:state>'.length));
    const selected = await select(20);
    expect(selected.metadata.tokens_used).toBe(formatStateBlock(selected).length / 4);
  });

  test('both host wrapper methods share section presence including zero-full, while genuine empty sentinel survives', async () => {
    seed(1, { tokens: 10000 });
    const state = await select(0);
    const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
      projectPath: '/isolated/cp085', resolvedConfig: CONFIG_DEFAULTS });
    const host = handler as unknown as { formatStartBlock(s: InjectionState): string; formatInjectionPayload(s: InjectionState): string | null };
    expect(host.formatStartBlock(state)).toBe(formatStateBlock(state));
    expect(host.formatInjectionPayload(state)).toBe(formatStateBlock(state));
    for (const kind of ['delta', 'index', 'notification'] as const) {
      const variant: InjectionState = { ...state, listed_pins: [], available_state_index: [], delta_summary: null, notifications: [],
        metadata: { ...state.metadata, cold_start: false } };
      if (kind === 'delta') variant.delta_summary = { since: T, new_entries: 1, updated_entries: 0, superseded_entries: 0,
        details: [{ entry_id: 'test-project:1', change_type: 'NEW', type: 'observation', title: 'Delta only' }] };
      if (kind === 'index') variant.available_state_index = [{ entry_id: 'test-project:1', title: 'Index only', section: null,
        preview: '', estimated_tokens: 1, staleness_days: 2, relevance_score: 0, compact_summary: null, compact_summary_source: null }];
      if (kind === 'notification') variant.notifications = [{ from_project: 'other', type: 'info', content: 'Notice only', created_at: T }];
      expect(host.formatInjectionPayload(variant)).toBe(formatStateBlock(variant));
    }
    expect(host.formatInjectionPayload({ ...state, listed_pins: [], metadata: { ...state.metadata, cold_start: false } })).toBeNull();
  });
});

describe('CP-stm-085 A7 — delivery rows without reinforcement, real use unchanged', () => {
  for (const keyed of [false, true]) {
    test(`${keyed ? 'notice' : 'older'} initial and reintroduction keep counters/time/SS unchanged and correct held states`, async () => {
      seed(1); seed(2, { priority: 'SEARCH_AVAILABLE' }); seed(3, { tokens: 10000 });
      const before = db.query('SELECT entry_id, access_count, last_accessed_at, storage_strength FROM state_entries ORDER BY id').all();
      await select(100, 25000, keyed ? 'start-one' : undefined);
      const initial = db.query<{ state_entry_id: number; still_in_context: number; carrier_saved: number; observed_revision: string | null }, []>(
        'SELECT state_entry_id, still_in_context, carrier_saved, observed_revision FROM injection_log ORDER BY id').all();
      expect(initial).toHaveLength(2);
      expect(initial.every(r => r.still_in_context === (keyed ? 0 : 1))).toBe(true);
      if (keyed) {
        expect(initial.every(r => r.carrier_saved === 0 && r.observed_revision !== null)).toBe(true);
        expect(confirmNoticeRows(db, 'current', 'start-one')).toBe(2);
      }
      db.exec(`UPDATE injection_log SET still_in_context = 0 WHERE session_id = 'current'`);
      await select(100, 25000, keyed ? 'start-two' : undefined);
      expect(db.query('SELECT entry_id, access_count, last_accessed_at, storage_strength FROM state_entries ORDER BY id').all()).toEqual(before);
      expect(db.query<{ n: number }, []>(`SELECT COUNT(*) n FROM injection_log WHERE injection_type = 'reintroduction'`).get()!.n).toBeGreaterThan(0);
      expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log WHERE state_entry_id = 3').get()!.n).toBe(0);
    });
  }

  test('a mixed inactive batch fails whole-batch preflight without partial log writes', async () => {
    seed(1); seed(2, { priority: 'SEARCH_AVAILABLE' });
    const provider = new MockEmbeddingProvider();
    provider.embedQuery = async () => { db.exec(`UPDATE state_entries SET type = 'context_consolidated' WHERE id = 1`); return new Float32Array(768); };
    await expect(getContext(db, { session_id: 'current', user_prompt: 'a substantive query' }, provider)).rejects.toThrow();
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM injection_log').get()!.n).toBe(0);
    expect(db.query<{ access_count: number }, []>('SELECT access_count FROM state_entries WHERE id = 2').get()!.access_count).toBe(7);
  });

  test('actual successful GET and positive/context/marginal/negative ratings preserve their distinct effects', async () => {
    seed(1, { type: 'guide', content: 'A real guide for the work.' });
    const manager = new SessionManager();
    const tools = createOpenCodeTools({ db, readDb: db, federationDb: null, embeddingProvider: null,
      sessionManager: manager, projectPath: '/isolated/cp085', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS });
    const ctx: any = { sessionID: 'current', messageID: 'carrier', agent: 'associate-gpt', abort: new AbortController().signal,
      metadata() {}, ask: async () => {} };
    await select();
    expect(db.query<{ storage_strength: number }, []>('SELECT storage_strength FROM state_entries WHERE id=1').get()!.storage_strength).toBe(1.49);
    const got = JSON.parse(await tools.sams_get_state.execute({ entry_ids: ['test-project:1', 'test-project:999'] }, ctx));
    expect(got.entries).toHaveLength(2);
    expect(got.entries.filter((entry: { error?: unknown }) => !entry.error)).toHaveLength(1);
    expect(got.entries[1].error).toBeDefined();
    const used = db.query<{ access_count: number; storage_strength: number; last_accessed_at: string }, []>(
      'SELECT access_count, storage_strength, last_accessed_at FROM state_entries WHERE id=1').get()!;
    expect(used.access_count).toBe(8);
    expect(used.storage_strength).toBeCloseTo(1.59, 8);
    expect(used.last_accessed_at).not.toBe('2026-09-01 00:00:00');
    const context = manager.getOrCreateSession(db, 'current', '/isolated/cp085').context;
    rateRetrieval(db, { entry_id: 'test-project:1', useful_score: 0.8, retrieval_mode: 'context' }, context);
    const high = db.query<{ storage_strength: number; twu: number; twem: number }, []>('SELECT storage_strength,twu,twem FROM state_entries WHERE id=1').get()!;
    expect(high.storage_strength).toBeGreaterThan(used.storage_strength);
    expect(high.twu).toBeGreaterThan(0); expect(high.twem).toBeGreaterThan(0);
    rateRetrieval(db, { entry_id: 'test-project:1', useful_score: 0.2, retrieval_mode: 'context' }, context);
    expect(db.query<{ storage_strength: number }, []>('SELECT storage_strength FROM state_entries WHERE id=1').get()!.storage_strength).toBe(high.storage_strength);
    rateRetrieval(db, { entry_id: 'test-project:1', useful_score: 0.05, retrieval_mode: 'context' }, context);
    const negative = db.query<{ storage_strength: number; negative_feedback_count: number }, []>('SELECT storage_strength,negative_feedback_count FROM state_entries WHERE id=1').get()!;
    expect(negative.storage_strength).toBeLessThan(high.storage_strength);
    expect(negative.negative_feedback_count).toBe(1);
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
    expect(block).toStartWith(`<sams:state project="&amp;&lt;&gt;&quot;&apos;" selected="${T}" entries="1">`);
  });

  test('forced status is contained; Summary precedes its body; overflow lines have no entry tags', async () => {
    seed(1, { type: 'project_state', section: 'project-status', priority: 'SEARCH_AVAILABLE',
      content: '## Status body', status: 'disputed', summary: 'Qualified summary' });
    seed(2, { tokens: 10000, content: '## Listed only body' });
    const state = await select(20, 1000);
    const block = formatStateBlock(state);
    expect(block).toContain('Summary: Qualified summary\n<entry id="test-project:1">\n## Status body\n</entry>');
    expect(block.indexOf('<entry id="test-project:1">')).toBeLessThan(block.indexOf('## Listed pins'));
    expect(block).not.toContain('<entry id="test-project:2">');
    expect(block).not.toContain('## Listed only body');
    expect(block.match(/^<\/entry>$/gm)).toHaveLength(1);
  });
});

describe('CP-stm-085 A6 / A7 — older reintroduction representations versus full counts', () => {
  test('older same-body reference remains navigation/logged reintroduction, with zero full count and live section presence', async () => {
    seed(1, { priority: 'SEARCH_AVAILABLE', content: '## Stored source body' });
    await select();
    db.exec(`UPDATE injection_log SET still_in_context=0 WHERE session_id='current'`);
    const state = await select();
    expect(state.tier_2_content).toHaveLength(1);
    expect(state.tier_2_content[0]!.injection_reason).toBe('reintroduction_reference');
    const block = formatStateBlock(state);
    expect(block).toStartWith(`<sams:state project="Test Project" selected="${T}" entries="0">`);
    expect(block).toContain('- test-project:1 · Title 1 · observation · 13d ago — [Previously injected');
    expect(block).not.toContain('<entry id=');
    expect(block).not.toContain('## Stored source body');
    const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
      projectPath: '/isolated/cp085', resolvedConfig: CONFIG_DEFAULTS });
    const host = handler as unknown as { formatInjectionPayload(s: InjectionState): string | null };
    expect(host.formatInjectionPayload(state)).toBe(block);
    const rows = db.query<{ injection_type: string; still_in_context: number; content_hash: string; observed_revision: string }, []>(
      'SELECT injection_type,still_in_context,content_hash,observed_revision FROM injection_log ORDER BY id').all();
    expect(rows).toHaveLength(2);
    expect(rows[1]!.injection_type).toBe('reintroduction');
    expect(rows[1]!.still_in_context).toBe(1); // Legacy bookkeeping is deliberately retained.
    expect(rows[1]!.content_hash).toBe(computeContentHash('## Stored source body'));
    expect(rows[1]!.observed_revision).toBeNull(); // Unkeyed legacy rows never captured this field.
    expect(state.tier_2_content[0]!.observed_revision).toBe(computeObservedRevision('## Stored source body', 'asserted', null));
    expect(state.metadata.tokens_used).toBe(block.length / 4);
  });

  test('older changed-body delta is full raw source, with its update cue outside the container', async () => {
    seed(1, { priority: 'SEARCH_AVAILABLE', content: 'Old body' });
    await select();
    db.exec(`UPDATE state_entries SET content='## Changed raw body' WHERE id=1`);
    const state = await select();
    const entry = state.tier_2_content[0]!;
    expect(entry.injection_reason).toBe('reintroduction_delta');
    expect(entry.content).toBe('## Changed raw body');
    expect(formatStateBlock(state)).toContain('[Updated since last injection]\n<entry id="test-project:1">\n## Changed raw body\n</entry>');
    expect(formatStateBlock(state)).toStartWith(`<sams:state project="Test Project" selected="${T}" entries="1">`);
    expect(entry.canonical_hash).toBe(computeContentHash('## Changed raw body'));
    expect(entry.observed_revision).toBe(computeObservedRevision('## Changed raw body', 'asserted', null));
  });

  test('keyed stored start keeps full rendering for unchanged and changed prior bodies, with reintroduction categories', async () => {
    seed(1, { priority: 'SEARCH_AVAILABLE', content: '## Original raw body' });
    await select(6000, 25000, 'first-start');
    confirmNoticeRows(db, 'current', 'first-start');
    const unchanged = await select(6000, 25000, 'second-start');
    expect(unchanged.tier_2_content[0]!.injection_reason).toBe('start_full_render');
    expect(formatStateBlock(unchanged)).toContain('<entry id="test-project:1">\n## Original raw body\n</entry>');
    expect(formatStateBlock(unchanged)).toStartWith(`<sams:state project="Test Project" selected="${T}" entries="1">`);
    db.exec(`UPDATE state_entries SET content='## Revised raw body' WHERE id=1`);
    const changed = await select(6000, 25000, 'third-start');
    expect(changed.tier_2_content[0]!.content).toBe('## Revised raw body');
    expect(changed.tier_2_content[0]!.injection_type).toBe('reintroduction');
    expect(formatStateBlock(changed)).toContain('<entry id="test-project:1">\n## Revised raw body\n</entry>');
    expect(formatStateBlock(changed)).not.toContain('[Updated since last injection]');
  });
});
