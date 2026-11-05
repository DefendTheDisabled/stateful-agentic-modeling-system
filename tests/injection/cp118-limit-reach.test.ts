/**
 * CP-stm-118 §2.2–2.3, §5: standing limits full when they apply to all work, pointer lines when they apply to particular
 * work; promotion by a named ID; held versus represented; the footer line; change notices; the curation report.
 * Trigger promotion has its own file (cp118-trigger-promotion.test.ts).
 * Author: Partner-Opus 2026-10-31T19:20-05:00 (ses_e6bb62b75ffebjL8IyYoQMySAr)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { InjectionState, SessionContext } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import {
  formatStateBlock, hasInjectionSections, heldSectionLength, LIMIT_FRAMING, LIMIT_FRAMING_GROUPED, LIMIT_POINTER_FRAMING,
  limitFormsLine, TASK_HEADING,
} from '../../src/injection/formatting.js';
import { limitReach, limitReachTag, triggerPhrases } from '../../src/injection/snapshot-data.js';
import { namedOpeningNumbers } from '../../src/injection/start-index.js';
import { getMaintenanceCandidates } from '../../src/lifecycle/maintenance.js';
import { computeChangeList } from '../../src/activation/change-monitor.js';
import { updateEntry } from '../../src/write/tools.js';
import { confirmNoticeRows } from '../../src/injection/held-state.js';
import { getContext } from '../../src/injection/pipeline.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { LIMIT_REACH_ALL_TAG, LIMIT_REACH_SCOPED_TAG, LONG_LIMIT_TOKENS } from '../../src/constants.js';
import { CP118_T, prepareProject, seedEntry, seedLimit, selectStart, supersedeEntry } from './cp118-fixture.js';

const SCOPED = ['origin-user', LIMIT_REACH_SCOPED_TAG];
let db: Database;
beforeEach(() => { setSystemTime(new Date(CP118_T)); db = createTestDb().db; seedProjectMeta(db, 'p'); prepareProject(db); });
afterEach(() => { cleanupDb(db); setSystemTime(); });

/** The limits section's text: from its heading to the next section heading. */
function limitsSection(block: string): string {
  const start = block.indexOf('\n## Standing decisions and limits\n');
  const next = block.indexOf('\n## ', start + 5);
  return block.slice(start, next < 0 ? undefined : next);
}
const logged = () => db.query<{ entry_id: string }, []>(`SELECT s.entry_id FROM injection_log l JOIN state_entries s ON s.id = l.state_entry_id
  ORDER BY s.id`).all().map(row => row.entry_id);
const forms = (state: InjectionState) => state.snapshot!.limits.map(limit => [limit.entry_id, limit.pointer ? 'pointer' : 'full']);

/** Identity, status, two all-reach limits, three scoped limits with phrases, one scoped without, an open question. */
function seedMixed(): void {
  seedEntry(db, 1, { type: 'project_state', section: 'project-identity', title: 'Project identity: p', content: 'Identity.' });
  seedEntry(db, 2, { type: 'project_state', section: 'project-status', title: 'Project status: p', content: 'Status.' });
  seedLimit(db, 3, { created: '2026-09-01 00:00:00', tags: ['origin-user', LIMIT_REACH_ALL_TAG], content: 'Never delete user files. '.repeat(10) });
  seedLimit(db, 4, { created: '2026-09-02 00:00:00', tags: SCOPED, title: 'Run each production cleanup only at Sean\'s chosen time',
    triggers: ['production cleanup run', 'Clean opencode.db.bat', 'v2 cutover acquisition'], content: 'Cleanup rule body. '.repeat(30) });
  seedLimit(db, 5, { created: '2026-09-03 00:00:00', tags: ['origin-agent-derived', LIMIT_REACH_SCOPED_TAG], confidence: 0.95,
    title: 'Keep the fork release path', triggers: ['ACF fork releases', 'publish ACF plugins'], content: 'Fork rule body. '.repeat(30) });
  seedLimit(db, 6, { created: '2026-09-04 00:00:00', tags: [LIMIT_REACH_SCOPED_TAG], status: 'disputed',
    title: 'Hold provider cache across idle time', triggers: ['provider cache hold'], content: 'Cache rule body citing p:30. '.repeat(30) });
  seedLimit(db, 7, { created: '2026-09-05 00:00:00', tags: SCOPED, title: 'Scoped limit with no phrases', content: 'No phrases. '.repeat(10) });
  seedLimit(db, 8, { created: '2026-09-06 00:00:00', tags: ['origin-user', LIMIT_REACH_ALL_TAG], content: 'Ask before downloading. '.repeat(10) });
  seedLimit(db, 9, { created: '2026-08-01 00:00:00', tags: SCOPED, triggers: ['open scope'], status: 'hypothesis', title: 'Whether the scope extends' });
  seedEntry(db, 30, { type: 'decision', title: 'Old source', created: '2026-08-01 00:00:00' });
  seedEntry(db, 31, { type: 'decision', title: 'New source', created: '2026-10-02 00:00:00' });
  supersedeEntry(db, 30, 31);
}

describe('CP-stm-118 reach parser and trigger phrases', () => {
  test('scoped only when exactly one of the two reach tags is present and it is scoped; everything else is full', () => {
    const tags = (value: unknown) => JSON.stringify(value);
    expect(limitReach(tags([LIMIT_REACH_SCOPED_TAG]))).toBe('scoped');
    expect(limitReach(tags(['origin-user', LIMIT_REACH_SCOPED_TAG, 'x']))).toBe('scoped');
    expect(limitReach(tags([LIMIT_REACH_SCOPED_TAG, LIMIT_REACH_SCOPED_TAG]))).toBe('scoped');
    for (const value of [tags([]), tags([LIMIT_REACH_ALL_TAG]), tags([LIMIT_REACH_SCOPED_TAG, LIMIT_REACH_ALL_TAG]),
      tags(['Limit-Reach-Scoped']), tags([' limit-reach-scoped']), tags(['limit-reach-scope']), tags({ 0: LIMIT_REACH_SCOPED_TAG }),
      tags(LIMIT_REACH_SCOPED_TAG), tags([1, null]), 'not json', '', null]) expect(limitReach(value)).toBe('full');
    expect(limitReachTag(tags([LIMIT_REACH_ALL_TAG]))).toBe('all');
    expect(limitReachTag(tags([LIMIT_REACH_SCOPED_TAG]))).toBe('scoped');
    for (const value of [tags([]), tags([LIMIT_REACH_SCOPED_TAG, LIMIT_REACH_ALL_TAG]), 'not json', null]) expect(limitReachTag(value)).toBeNull();
  });

  test('trigger phrases: the non-blank strings of a JSON array, trimmed and on one line', () => {
    expect(triggerPhrases(JSON.stringify(['  a b ', 'c\n d', '', '   ', 7, null]))).toEqual(['a b', 'c d']);
    for (const value of [null, '', 'not json', '"a"', '{"a":1}', '[]']) expect(triggerPhrases(value)).toEqual([]);
  });

  test('the opening-number parse is CP-100\'s: distinct own-project numbers in order of first mention', () => {
    expect(namedOpeningNumbers('see p:4, P:5 and p:4 again; q:6 and xp:7 are not ours', 'p', null)).toEqual(['4', '5']);
    expect(namedOpeningNumbers(undefined, 'p', null)).toEqual([]);
  });
});

describe('CP-stm-118 session-start display', () => {
  test('pointer lines: form, order, framing and the open question last; every limit represented exactly once', async () => {
    seedMixed();
    const state = await selectStart(db, { prompt: 'hi' });
    expect(forms(state)).toEqual([['p:3', 'full'], ['p:7', 'full'], ['p:8', 'full'], ['p:4', 'pointer'], ['p:5', 'pointer'],
      ['p:6', 'pointer'], ['p:9', 'full']]);
    const section = limitsSection(formatStateBlock(state));
    // Every current limit's ID appears exactly once as a heading or a line.
    for (const n of [3, 4, 5, 6, 7, 8, 9]) expect(section.split(new RegExp(`(?:### |- )p:${n} · `)).length - 1).toBe(1);
    expect(section).toContain(LIMIT_FRAMING_GROUPED);
    expect(section).not.toContain(`${LIMIT_FRAMING}`);
    expect(section).toContain(`\n\n${LIMIT_POINTER_FRAMING}\n` +
      "- p:4 · Run each production cleanup only at Sean's chosen time · user decision — engages: production cleanup run, Clean opencode.db.bat, v2 cutover acquisition\n" +
      '- p:5 · Keep the fork release path · agent-derived · confidence 0.95 — engages: ACF fork releases, publish ACF plugins\n' +
      '- p:6 · Hold provider cache across idle time · disputed — engages: provider cache hold\n\n**Open questions on authority**\n');
    // Full limits keep the base heading form; pointer bodies are not shown.
    expect(section).toContain('### p:3 · Limit 3 rule · user decision\n<entry id="p:3">');
    expect(section).not.toContain('Cleanup rule body'); expect(section).not.toContain('Fork rule body');
    expect(section.indexOf('### p:8 ')).toBeLessThan(section.indexOf(LIMIT_POINTER_FRAMING));
    expect(section.indexOf('### p:9 · Whether the scope extends · user decision · open question')).toBeGreaterThan(section.indexOf('- p:6 · '));
    // A pointer carries no currency cue (p:6 cites a superseded entry).
    expect(section).not.toContain('p:30 →');
  });

  test('pointers are represented, reserved and unheld: no body, no delivery row, not in the index pool', async () => {
    seedMixed();
    for (let n = 50; n < 70; n++) seedEntry(db, n, { content: `Observation ${n}.` });
    const state = await selectStart(db, { prompt: 'hi', budget: 25000 });
    const pointers = ['p:4', 'p:5', 'p:6'];
    expect(state.tier_1_content.map(entry => entry.entry_id)).toEqual(['p:1', 'p:2', 'p:3', 'p:7', 'p:8', 'p:9']);
    expect(state.metadata.held_entry_ids).toEqual(['p:1', 'p:2', 'p:3', 'p:7', 'p:8', 'p:9']);
    expect(state.metadata.tier_1_entries).toBe(6);
    for (const id of pointers) {
      expect(state.metadata.represented_entry_ids).toContain(id);
      expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain(id);
    }
    expect(logged()).toEqual(['p:1', 'p:2', 'p:3', 'p:7', 'p:8', 'p:9']);
    expect(state.metadata.limit_pointer_count).toBe(3);
    expect(state.metadata.limit_promoted_count).toBeUndefined();
    // The index pool is the same as when every limit is full: pointers stay reserved.
    db.exec("UPDATE state_entries SET tags = '[\"origin-user\"]' WHERE section = 'standing-decisions'");
    db.exec('DELETE FROM injection_log');
    const allFull = await selectStart(db, { prompt: 'hi', budget: 25000 });
    expect(forms(allFull).every(([, form]) => form === 'full')).toBe(true);
    expect(state.metadata.index_pool_count).toBe(allFull.metadata.index_pool_count);
    expect(state.snapshot!.index.map(entry => entry.entry_id)).toEqual(allFull.snapshot!.index.map(entry => entry.entry_id));
  });

  test('a pointer is its declared form: limits are never shortened, and the planner charges the lines it renders', async () => {
    seedMixed();
    for (let n = 40; n < 46; n++) seedEntry(db, n, { type: 'working_model', priority: 'ALWAYS_LOADED', content: 'w'.repeat(3000) });
    for (const budget of [25000, 3000, 800]) {
      const state = await selectStart(db, { prompt: 'hi', budget });
      const accounts = Object.fromEntries(state.metadata.held_sections!.map(account => [account.section, account]));
      expect(accounts.limits.shortened).toBe(0);
      expect(accounts.limits.used).toBe(heldSectionLength(state, 'limits') / 4);
      expect(accounts.limits.need).toBe(accounts.limits.used);
      expect(forms(state).filter(([, form]) => form === 'pointer')).toHaveLength(3);
    }
  });

  test('a limit named by the opening message is promoted: full, held, delivered, and "in full below" in the task block', async () => {
    seedMixed();
    const state = await selectStart(db, { prompt: 'Before the cleanup, check p:4 and p:7.' });
    expect(forms(state)).toEqual([['p:3', 'full'], ['p:4', 'full'], ['p:7', 'full'], ['p:8', 'full'], ['p:5', 'pointer'],
      ['p:6', 'pointer'], ['p:9', 'full']]);
    expect(state.snapshot!.limits.find(limit => limit.entry_id === 'p:4')!.promoted).toBe(true);
    expect(state.snapshot!.limits.find(limit => limit.entry_id === 'p:7')!.promoted).toBeUndefined();
    expect(state.metadata.held_entry_ids).toContain('p:4');
    expect(logged()).toContain('p:4');
    const block = formatStateBlock(state);
    expect(block).toContain("### p:4 · Run each production cleanup only at Sean's chosen time · user decision\n<entry id=\"p:4\">");
    expect(block).toContain("- p:4 · current · Run each production cleanup only at Sean's chosen time — in full below");
    expect(block).toContain(`\n${limitFormsLine(2, 1)}\n`);
    expect(limitFormsLine(2, 1)).toBe('Limits on particular work: 2 as pointer lines, 1 in full because the opening message names it.');
    expect(state.metadata.limit_promoted_count).toBe(1);
  });

  test('named-ID promotion does not depend on the index or task block being rendered', async () => {
    seedMixed();
    const state = await selectStart(db, { prompt: 'p:4', index: 0 });
    expect(state.snapshot!.task).toBeUndefined();
    expect(forms(state).find(([id]) => id === 'p:4')![1]).toBe('full');
  });

  test('naming a superseded limit promotes its current successor (session 4 review, ISC 14108)', async () => {
    seedMixed();
    seedLimit(db, 20, { created: '2026-07-01 00:00:00', tags: SCOPED, triggers: ['old phrase'] });
    supersedeEntry(db, 20, 5);
    const state = await selectStart(db, { prompt: 'what did p:20 say?' });
    expect(forms(state).find(([id]) => id === 'p:5')![1]).toBe('full');
    expect(state.snapshot!.limits.find(limit => limit.entry_id === 'p:5')!.promoted).toBe(true);
    expect(forms(state).find(([id]) => id === 'p:4')![1]).toBe('pointer');
    const block = formatStateBlock(state);
    expect(block.split('\n').find(text => text.startsWith('- p:20 · '))).toBe('- p:20 · superseded by p:5 · Limit 20 rule — p:5 is in full below');
    // A chain: p:21 superseded by p:20, itself superseded by p:5, promotes the endpoint p:5 only.
    seedLimit(db, 21, { created: '2026-06-01 00:00:00', tags: SCOPED, triggers: ['older phrase'] });
    db.prepare("UPDATE state_entries SET invalid_at = '2026-10-02 00:00:00', epistemic_status = 'superseded' WHERE entry_id = 'p:21'").run();
    db.prepare("UPDATE state_entries SET supersedes_id = (SELECT id FROM state_entries WHERE entry_id = 'p:21') WHERE entry_id = 'p:20'").run();
    const chained = await selectStart(db, { prompt: 'p:21' });
    expect(chained.snapshot!.limits.filter(limit => limit.promoted).map(limit => limit.entry_id)).toEqual(['p:5']);
  });

  test('footer: absent with no pointer or promoted limit; singular and plural forms', async () => {
    expect(limitFormsLine(1, 0)).toBe('Limits on particular work: 1 as a pointer line, 0 in full because the opening message names them.');
    expect(limitFormsLine(0, 2)).toBe('Limits on particular work: 0 as pointer lines, 2 in full because the opening message names them.');
    seedLimit(db, 3, { tags: ['origin-user', LIMIT_REACH_ALL_TAG] });
    const plain = formatStateBlock(await selectStart(db, { prompt: 'hi' }));
    expect(plain).not.toContain('Limits on particular work');
    expect(plain).toContain(LIMIT_FRAMING); expect(plain).not.toContain(LIMIT_FRAMING_GROUPED);
    seedLimit(db, 4, { tags: SCOPED, triggers: ['production cleanup run'] });
    expect(formatStateBlock(await selectStart(db, { prompt: 'hi' }))).toContain(`\n${limitFormsLine(1, 0)}\n`);
    // Promoted only: the footer line, but no pointer group and the base framing.
    const promoted = formatStateBlock(await selectStart(db, { prompt: 'p:4' }));
    expect(promoted).toContain(`\n${limitFormsLine(0, 1)}\n`);
    expect(promoted).not.toContain(LIMIT_POINTER_FRAMING); expect(promoted).toContain(LIMIT_FRAMING);
  });

  test('a start whose only content is pointer limits is not taken for empty (N3)', async () => {
    seedLimit(db, 4, { tags: SCOPED, triggers: ['production cleanup run'] });
    const state = await selectStart(db, { prompt: 'hi', index: 0 });
    expect(state.tier_1_content).toEqual([]);
    expect(state.metadata.cold_start).toBe(false);
    expect(formatStateBlock(state)).toContain('- p:4 · Limit 4 rule · user decision — engages: production cleanup run');
    // Through composition the missing identity/status already mark sections present, so hasInjectionSections is tested
    // directly (audit round 1, C1): the same plan with and without its pointer limit, every other signal cleared.
    const bare = { ...state, notifications: [], metadata: { ...state.metadata, missing_model_sections: [] },
      snapshot: { ...state.snapshot!, recent: [], index: [] } };
    expect(bare.snapshot.limits.map(limit => !!limit.pointer)).toEqual([true]);
    expect(hasInjectionSections(bare)).toBe(true);
    expect(hasInjectionSections({ ...bare, snapshot: { ...bare.snapshot, limits: [] } })).toBe(false);
  });

  test('cold_start counts a pointer limit even when nothing else, not even a recent change, is shown (N3)', async () => {
    // Created after the selection instant (clock skew): current, but with no event, so Recent changes stays empty.
    seedLimit(db, 4, { tags: SCOPED, triggers: ['production cleanup run'], created: '2026-10-20 00:00:00' });
    const state = await selectStart(db, { prompt: 'hi', index: 0 });
    expect(state.tier_1_content).toEqual([]);
    expect(state.snapshot!.recent).toEqual([]);
    expect(state.snapshot!.limits.map(limit => !!limit.pointer)).toEqual([true]);
    expect(state.metadata.cold_start).toBe(false);
  });

  test('a recent change to a pointer limit says "(shown above)" rather than summarising it', async () => {
    seedLimit(db, 4, { tags: SCOPED, triggers: ['production cleanup run'], created: '2026-10-13 00:00:00', summary: 'A lossy summary of limit 4.' });
    const block = formatStateBlock(await selectStart(db, { prompt: 'hi' }));
    expect(block.split('\n').find(line => line.includes('· created · p:4 '))).toContain('(shown above)');
    expect(block).not.toContain('A lossy summary of limit 4.');
  });

  test('CP-104: a pointer limit\'s body citations leave the held stale-pointer counts', async () => {
    seedMixed();
    const pointer = await selectStart(db, { prompt: 'hi' });
    expect((pointer.metadata.held_stale_pointers ?? []).map(([unit]) => unit)).not.toContain('p:6');
    const promoted = await selectStart(db, { prompt: 'p:6', session: 's' });
    expect((promoted.metadata.held_stale_pointers ?? []).map(([unit]) => unit)).toContain('p:6');
  });
});

describe('CP-stm-118 change notices for pointer limits', () => {
  const BOUND = Date.parse('2026-10-14T11:59:00Z');
  function context(): SessionContext {
    return { session_id: 's', project_path: '/test/cp118', session_index: 1, session_injected: false,
      agent_name: 'state-manager', entries_created: 0, entries_modified: 0, entries_accessed: 0,
      queries_executed: 0, entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-14T11:59:00', recent_term_windows: new Map(),
      recentTurns: [], last_critical_check_at: '2026-10-14T11:59:00', message_count: 1 };
  }
  const changes = () => computeChangeList(db, 's', BOUND).map(line => [line.entry.entryId, line.kind]);

  test('tag-only and trigger-only edits stay quiet; a body edit arrives as a critical entry', async () => {
    seedMixed();
    const state = await getContext(db, { session_id: 's', max_tokens: 25000, user_prompt: 'hi' }, undefined, undefined, undefined,
      { ...CONFIG_DEFAULTS, index_token_budget: 8000 }, { noticeKey: 'cp118:start' }, { roster: { status: 'known', agents: [] } });
    confirmNoticeRows(db, 's', 'cp118:start');
    expect(forms(state).find(([id]) => id === 'p:4')![1]).toBe('pointer');
    expect(changes()).toEqual([]);
    let version = 1;
    const tagged = await updateEntry(db, { entry_id: 'p:4', version, tags: [...SCOPED, 'extra'] }, null, context());
    expect(tagged.fields_changed).toContain('tags'); version = tagged.version;
    const triggered = await updateEntry(db, { entry_id: 'p:4', version, triggers: ['production cleanup run', 'cleanup window'] }, null, context());
    expect(triggered.fields_changed).toContain('triggers'); version = triggered.version;
    // A full, delivered limit's tag edit is quiet too.
    const full = await updateEntry(db, { entry_id: 'p:3', version: 1, tags: ['origin-user', LIMIT_REACH_SCOPED_TAG] }, null, context());
    expect(full.fields_changed).toContain('tags');
    expect(changes()).toEqual([]);
    // Recent changes record no tag or trigger edit (read in another session: a second start in this one would log new rows).
    db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s2','2026-10-14 11:59:30','2026-10-14 11:59:30')");
    const after = formatStateBlock(await selectStart(db, { prompt: 'hi', session: 's2' }));
    expect(after).not.toContain('revised · p:4');
    await updateEntry(db, { entry_id: 'p:4', version, content: 'Cleanup rule, materially corrected.' }, null, context());
    expect(changes()).toEqual([['p:4', 'critical']]);
  });
});

describe('CP-stm-118 curation report', () => {
  test('long all-reach or untagged limits, untagged count and scoped limits without phrases', async () => {
    const long = 'x'.repeat((LONG_LIMIT_TOKENS + 1) * 4);
    seedLimit(db, 3, { tags: [LIMIT_REACH_ALL_TAG], content: long, tokens: LONG_LIMIT_TOKENS + 1 });
    seedLimit(db, 4, { tags: ['origin-user'], content: long, tokens: LONG_LIMIT_TOKENS + 400 });
    seedLimit(db, 5, { tags: [LIMIT_REACH_ALL_TAG], tokens: LONG_LIMIT_TOKENS });
    seedLimit(db, 6, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['a phrase'], content: long, tokens: 5000 });
    seedLimit(db, 7, { tags: [LIMIT_REACH_SCOPED_TAG], tokens: 900 });
    seedLimit(db, 8, { tags: [LIMIT_REACH_SCOPED_TAG, LIMIT_REACH_ALL_TAG], tokens: 700 });
    seedLimit(db, 9, { tags: [LIMIT_REACH_SCOPED_TAG], triggers: ['  '], status: 'hypothesis', tokens: 50 });
    seedLimit(db, 10, { tags: ['origin-user'], tokens: 9000, invalid: '2026-10-02 00:00:00' });
    seedLimit(db, 11, { tags: ['origin-user'], tokens: 9000, priority: 'ARCHIVE' });
    seedLimit(db, 12, { tags: ['origin-user'], tokens: 9000, status: 'eliminated' });
    seedEntry(db, 13, { type: 'constraint', section: 'other', tokens: 9000 });
    seedEntry(db, 14, { type: 'decision', section: 'standing-decisions', tokens: 9000 });
    const report = await getMaintenanceCandidates(db);
    expect(report.long_limits).toEqual({ count: 3, items: [
      { entry_id: 'p:4', title: 'Limit 4 rule', estimated_tokens: LONG_LIMIT_TOKENS + 400 },
      { entry_id: 'p:8', title: 'Limit 8 rule', estimated_tokens: 700 },
      { entry_id: 'p:3', title: 'Limit 3 rule', estimated_tokens: LONG_LIMIT_TOKENS + 1 },
    ] });
    expect(report.untagged_limits).toBe(2);           // p:4 (no reach tag) and p:8 (both)
    expect(report.scoped_without_triggers).toBe(2);   // p:7 and p:9
    // LONG_BY_DESIGN is unchanged (state-model ISC 14020): standing-decisions rows over 2,000 tokens are counted there
    // (p:6, p:11, p:12, p:14 by its unchanged section predicate) and never listed as oversized; p:13 is.
    expect(report.long_by_design).toBe(4);
    const oversized = 'items' in report.oversized ? report.oversized.items.map(item => item.entry_id) : [];
    expect(oversized).toEqual(['p:13']);
  });

  test('at most ten listed, every one counted', async () => {
    for (let n = 3; n < 18; n++) seedLimit(db, n, { tags: ['origin-user'], tokens: 600 + n });
    const report = await getMaintenanceCandidates(db);
    expect(report.long_limits).toMatchObject({ count: 15 });
    expect('items' in report.long_limits! ? report.long_limits.items.map(item => item.entry_id) : null)
      .toEqual(Array.from({ length: 10 }, (_, i) => `p:${17 - i}`));
  });
});
