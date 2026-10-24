/** CP-stm-100: currency cues and footer (A-start), the named-entry task block (B) and the shared citation pattern. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, InjectionState } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import {
  formatStateBlock, CURRENCY_SCOPE_LINE, CURRENCY_FAILED_LINE, TASK_HEADING, currencyCue, heldCitationStats,
} from '../../src/injection/formatting.js';
import { readSnapshotData } from '../../src/injection/snapshot-data.js';
import { readStartIndexEvidence, TASK_NAMED_CAP } from '../../src/injection/start-index.js';
import { resolveHeldCurrency } from '../../src/injection/snapshot.js';
import { ownCitationPattern } from '../../src/core/citations.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

const T = '2026-10-14T12:00:00.000Z';
const P = 'state-model';
const known: ConfiguredRoster = { status: 'known', agents: [] };
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, P);
  db.exec(`UPDATE project_meta SET value = '${P}' WHERE key = 'project_name'`);
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

function seed(n: number, options: Partial<{
  type: string; section: string; title: string; content: string; summary: string; status: string; tokens: number;
  priority: string; created: string; invalid: string; parent: number; metadata: Record<string, unknown>;
}> = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,
    epistemic_status,injection_priority,created_at,modified_at,invalid_at,supersedes_id,estimated_tokens,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'agent')`).run(
    `${P}:${n}`, options.type ?? 'observation', options.section ?? null, options.title ?? `Title ${n}`,
    options.content ?? `Body ${n}`, options.summary ?? `Summary ${n}`,
    JSON.stringify({ compact_summary_source: 'agent_generated', ...(options.metadata ?? {}) }),
    options.status ?? 'asserted', options.priority ?? 'SEARCH_AVAILABLE',
    options.created ?? '2026-10-01 00:00:00', '2026-10-01 00:00:00', options.invalid ?? null, options.parent ?? null,
    options.tokens ?? 100,
  ).lastInsertRowid);
}
const rowId = (n: number) => (db.query('SELECT id FROM state_entries WHERE entry_id = ?').get(`${P}:${n}`) as { id: number }).id;
/** n is superseded by m (both seeded; n invalidated). */
function supersede(n: number, m: number): void {
  db.prepare('UPDATE state_entries SET invalid_at = ?, epistemic_status = ? WHERE entry_id = ?').run('2026-10-02 00:00:00', 'superseded', `${P}:${n}`);
  db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?').run(rowId(n), `${P}:${m}`);
}
function mergeInto(n: number, m: number): void {
  db.prepare('UPDATE state_entries SET invalid_at = ?, epistemic_status = ? WHERE entry_id = ?').run('2026-10-02 00:00:00', 'superseded', `${P}:${n}`);
  db.prepare('UPDATE state_entries SET metadata = ? WHERE entry_id = ?').run(JSON.stringify({ compact_summary_source: 'agent_generated', merge_sources: [`${P}:${n}`] }), `${P}:${m}`);
  db.prepare('INSERT INTO state_lineage(source_state_entry_id, synthesized_state_entry_id) VALUES (?, ?)').run(rowId(n), rowId(m));
}
/** Newer filler entries take the recent-change lines, so the entries under test are not shown there. */
function fillRecent(): void { for (let n = 900; n < 926; n++) seed(n, { created: '2026-10-13 00:00:00' }); }
async function select(options: { prompt?: string; index?: number; budget?: number } = {}): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: options.budget ?? 100000, user_prompt: options.prompt }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: options.index ?? 8000 }, undefined, { roster: known });
}
const linesAfter = (block: string, start: string) => { const lines = block.split('\n'); const i = lines.findIndex(l => l.startsWith(start)); return lines.slice(i); };

describe('CP-stm-100 C-A6 - one own-project citation pattern', () => {
  test('the name and UUID match case-insensitively with the cited lane\'s boundaries; confusable forms do not', () => {
    const numbers = (text: string, uuid?: string) => [...text.matchAll(ownCitationPattern(P, uuid))].map(m => m[1]);
    expect(numbers('State-model:1234. STATE-MODEL:1235 and state-model:1236')).toEqual(['1234', '1235', '1236']);
    for (const negative of ['xState-model:1234', 'sub-state-model:1234', 'opencode-pr:1234', 'State-model:0123', 'State-model:12a',
      'State-model: 1234', 'state-model.x:1234', 'State-model:1234_']) expect(numbers(negative)).toEqual([]);
    const uuid = 'ce0182a2-5f0f-46a0-b1e6-f595542ca501';
    expect(numbers(`${uuid}:7 and ${uuid.toUpperCase()}:8`, uuid)).toEqual(['7', '8']);
    expect(numbers(`${uuid}:7`)).toEqual([]);   // the lane's name-only form has no UUID alternative
    expect(numbers('state-model:9', '')).toEqual(['9']);
  });

  test('state-model:1517 - the cited lane counts a sentence-initial capitalized pointer like the lowercase one', () => {
    seed(1, { type: 'project_state', section: 'project-status', content: 'State-model:20 owns the front. See state-model:21; State-model:22 and state-model:22.' });
    for (const n of [20, 21, 22, 23]) seed(n);
    const data = readSnapshotData(db, T);
    const universe = data.rows.filter(row => [20, 21, 22, 23].includes(Number(row.entry_id.split(':')[1])));
    const owners = data.rows.filter(row => row.entry_id === `${P}:1`);
    const evidence = readStartIndexEvidence(db, data, universe, owners, P, null, new Map(), []);
    // Distinct per owner, as before: two forms of :22 in one owner count once.
    expect(Object.fromEntries(evidence.cited)).toEqual({ [`${P}:20`]: 1, [`${P}:21`]: 1, [`${P}:22`]: 1 });
  });
});

describe('CP-stm-100 A-start - currency cues in held content', () => {
  test('one cue line per unit: redirects first, in first-citation order; own predecessors last; current and records unmarked', async () => {
    seed(30); seed(31); supersede(30, 31);                       // superseded, successor current
    seed(32); seed(33); mergeInto(32, 33);                       // merged
    seed(34); db.prepare('UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?').run('2026-10-02 00:00:00', `${P}:34`);   // retired
    seed(35); seed(36); supersede(35, 36);
    db.prepare('UPDATE state_entries SET invalid_at = ? WHERE entry_id = ?').run('2026-10-03 00:00:00', `${P}:36`);           // replaced
    seed(37, { status: 'eliminated' });                          // ruled out
    seed(38, { priority: 'ARCHIVE' });                           // record, not marked
    seed(39);                                                    // current, not marked
    seed(10, { type: 'project_state', section: 'project-status', created: '2026-09-01 00:00:00' });
    seed(11, { type: 'project_state', section: 'project-status',
      content: 'Front A: State-model:31 now, was state-model:30. Merged state-model:32; retired state-model:34; state-model:35; state-model:37; ' +
        'missing state-model:99; record state-model:38; current state-model:39; again state-model:30; earlier state-model:10.' });
    supersede(10, 11);
    fillRecent();
    const state = await select();
    const block = formatStateBlock(state);
    expect(block).toContain('\nCited here, no longer current: state-model:30 → state-model:31; state-model:32 → state-model:33; ' +
      'state-model:34 → retired; no successor recorded; state-model:35 → replaced; current successor not found; state-model:37 → ruled out; ' +
      'state-model:99 → no such entry; earlier version of this entry: state-model:10.\n<entry id="state-model:11">');
    expect(state.metadata.held_cited_not_current).toEqual({ citations: 8, entries: 7,
      by_state: { superseded: 3, merged: 1, retired: 1, replaced: 1, ruled_out: 1, not_found: 1 }, checked: true });
    // DD18: the body is unchanged; the cue sits outside it.
    const content = (db.query('SELECT content FROM state_entries WHERE entry_id = ?').get(`${P}:11`) as { content: string }).content;
    expect(block).toContain(`<entry id="state-model:11">\n${content}\n</entry>`);
  });

  test('a unit whose only marks are its own predecessors; plural earlier versions; merged into this entry', () => {
    const currency = { checked: true, uuid: null, states: {
      '5': { state: 'superseded' as const, current_successor: `${P}:7` }, '6': { state: 'superseded' as const, current_successor: `${P}:7` },
      '8': { state: 'merged' as const, current_successor: `${P}:7` } } };
    expect(currencyCue('see state-model:5 and state-model:6, state-model:8', '7', new Set(), false, currency, P))
      .toBe('Cited here, earlier versions of this entry: state-model:5, state-model:6; merged into this entry: state-model:8.');
    // On a Recent changes line "this entry" is never said: the successor is named.
    expect(currencyCue('- 2026-10-01 · revised · state-model:9 X — state-model:5', null, new Set(['9']), true, currency, P))
      .toBe('Cited here, no longer current: state-model:5 → state-model:7.');
    // A Source check line's IDs are excluded; a failed check marks nothing.
    expect(currencyCue('state-model:5', '1', new Set(['5']), false, currency, P)).toBeNull();
    expect(currencyCue('state-model:5', '1', new Set(), false, { ...currency, checked: false }, P)).toBeNull();
  });

  test('a limit\'s Source check IDs, summary lines and Recent changes lines; cue after the Agent line on a profile summary', async () => {
    seed(40); seed(41); supersede(40, 41);
    seed(42); seed(43); supersede(42, 43);
    seed(12, { type: 'constraint', section: 'standing-decisions', priority: 'ALWAYS_LOADED',
      content: 'Limit. Sources: [state-model:40 · checked 2026-10-01T00:00Z]. Also state-model:42.' });
    seed(13, { type: 'working_model', priority: 'ALWAYS_LOADED', summary: 'Model resting on state-model:40.', content: 'x'.repeat(200) + ' state-model:42' });
    fillRecent();
    seed(70, { created: '2026-10-14 00:00:00', title: 'Newest', summary: 'Rests on State-model:40 and state-model:70.' });
    const block = formatStateBlock(await select());
    const limit = linesAfter(block, '### state-model:12');
    expect(limit[1]).toBe('Source check: state-model:40 — source superseded by state-model:41');
    expect(limit[2]).toBe('Cited here, no longer current: state-model:42 → state-model:43.');
    expect(limit[3]).toBe('<entry id="state-model:12">');
    expect(block).toContain('Cited here, no longer current: state-model:42 → state-model:43.\n<entry id="state-model:13">');
    // Recent changes: the line's own entry (and an arrow target) are excluded; the cue follows, indented.
    const recent = linesAfter(block, '- 2026-10-14 · created · state-model:70 ');
    expect(recent[1]).toBe('  Cited here, no longer current: state-model:40 → state-model:41.');
  });

  test('a summary line\'s cue follows it, and on a profile summary it follows the Agent line', () => {
    const currency = { checked: true, uuid: null, states: { '40': { state: 'superseded' as const, current_successor: `${P}:41` } } };
    expect(currencyCue('- state-model:13 · M · working_model · 1d ago — rests on state-model:40', '13', new Set(), false, currency, P))
      .toBe('Cited here, no longer current: state-model:40 → state-model:41.');
  });

  test('footer: the scope line and the status size follow the first line (or the overage line); counts stay in metadata', async () => {
    seed(10, { type: 'project_state', section: 'project-status', content: 'a'.repeat(11999) + '\u{1F600}' });   // 12,001 UTF-16 units
    fillRecent();
    const state = await select();
    const lines = linesAfter(formatStateBlock(state), '*End of SAMS snapshot');
    expect(lines[1]).toBe(CURRENCY_SCOPE_LINE);
    expect(lines[2]).toBe('Project status: 3,001 tokens.');
    expect(state.metadata.status_tokens).toBe(3001);
    expect(formatStateBlock(state)).not.toMatch(/aim|at most 3,000/);
    const over = await select({ budget: 10 });
    const overLines = linesAfter(formatStateBlock(over), '*End of SAMS snapshot');
    expect(overLines[1]).toMatch(/^Over the advisory allowance by /);
    expect(overLines[2]).toBe(CURRENCY_SCOPE_LINE);
    expect(overLines[3]).toMatch(/^Project status: \d[\d,]* tokens\.$/);
  });

  test('a failed resolution marks nothing and the footer says the check did not run', async () => {
    seed(10, { type: 'project_state', section: 'project-status', content: 'state-model:99' });
    const data = readSnapshotData(db, T);
    const broken = { query: () => { throw new Error('closed'); } } as unknown as Database;
    expect(resolveHeldCurrency(broken, data, ['state-model:99'], P, null)).toEqual({ checked: false, uuid: null, states: {} });
    const state = await select();
    state.snapshot!.currency = { checked: false, uuid: null, states: {} };
    const block = formatStateBlock(state);
    expect(block).not.toContain('Cited here, no longer current');
    expect(linesAfter(block, '*End of SAMS snapshot')[1]).toBe(CURRENCY_FAILED_LINE);
    expect(heldCitationStats(state).checked).toBe(false);
  });
});

describe('CP-stm-100 Part B - the named-entry task block', () => {
  test('named IDs in order of first mention, each with its currency and where it shows; pool entries full with their size', async () => {
    seed(10, { type: 'project_state', section: 'project-status', content: 'Status.' });
    seed(50, { title: 'Pool entry', summary: 'Pool summary.', tokens: 321 });
    seed(51); seed(52, { title: 'Successor' }); supersede(51, 52);
    seed(53, { priority: 'ARCHIVE', title: 'A record' });
    seed(54, { type: 'working_model', priority: 'ALWAYS_LOADED' });
    fillRecent();
    const state = await select({ prompt: 'Update State-model:50, then state-model:51, state-model:53, state-model:54, state-model:777 and state-model:50 again.' });
    const block = formatStateBlock(state);
    const lines = linesAfter(block, `## ${TASK_HEADING}`);
    expect(lines[1]).toBe('- state-model:50 · current · Pool entry · observation · 13d ago · 321 tokens — Pool summary.');
    expect(lines[2]).toBe('- state-model:51 · superseded by state-model:52 · Title 51 — state-model:52: Successor · observation · 13d ago · 100 tokens — Summary 52');
    expect(lines[3]).toBe('- state-model:53 · record · A record · observation · 13d ago · 100 tokens — Summary 53');
    expect(lines[4]).toBe('- state-model:54 · current · Title 54 — in full below');
    expect(lines[5]).toBe('- state-model:777 · no entry with this ID in this project');
    expect(lines[6]).toBe('');
    // C1: after the block, "its status" would read as the task's (this project has a status and no identity).
    expect(block).toContain("at session start: entries named in this session's opening message, the project's status, how it works");
    expect(block.indexOf(`## ${TASK_HEADING}`)).toBeLessThan(block.indexOf('## The project'));
    // Rendered pool entries are not listed again in the index, and count as represented.
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain(`${P}:50`);
    expect(state.metadata.represented_entry_ids).toEqual(expect.arrayContaining([`${P}:50`, `${P}:52`]));
    expect(state.metadata.task_state).toBe('rendered');
    expect(state.metadata.task_named_count).toBe(5);
    expect(block).toMatch(/Everything except the task block and the index: [\d.]+ of 100000 \(advisory; any overage is stated below\)\. Task block and index: [\d.]+ of 8000 \(firm\)\.\*/);
    expect(state.metadata.index_tokens! * 4).toBe(
      block.slice(block.indexOf(`\n\n## ${TASK_HEADING}`), block.indexOf('\n\n## The project')).length +
      (block.includes('\n\n## Index\n') ? block.slice(block.indexOf('\n\n## Index\n'), block.indexOf('\n\n', block.indexOf('\n\n## Index\n') + 3)).length : 0));
  });

  test('a later line for an entry already rendered points "above"; no named ID or budget 0 gives no block', async () => {
    seed(60, { title: 'Head' }); seed(61); supersede(61, 60);
    fillRecent();
    const lines = linesAfter(formatStateBlock(await select({ prompt: 'state-model:60 and state-model:61' })), `## ${TASK_HEADING}`);
    expect(lines[2]).toBe('- state-model:61 · superseded by state-model:60 · Title 61 — state-model:60 is above');
    const plain = await select({ prompt: 'nothing named here' });
    const none = await select();
    expect(formatStateBlock(plain)).toBe(formatStateBlock(none));
    expect(plain.metadata.task_state).toBe('none');
    const off = await select({ prompt: 'state-model:60', index: 0 });
    expect(formatStateBlock(off)).not.toContain(TASK_HEADING);
    expect(off.metadata.task_state).toBe('disabled');
  });

  test('a small allotment falls back to compact lines and one count line; the block stays within half the capacity', async () => {
    seed(10, { type: 'project_state', section: 'project-status', content: 'Status.' });
    for (let n = 100; n < 100 + TASK_NAMED_CAP + 5; n++) seed(n, { title: `A fairly long title for entry number ${n}`, summary: 'S'.repeat(80) });
    fillRecent();
    const prompt = Array.from({ length: TASK_NAMED_CAP + 5 }, (_, i) => `state-model:${100 + i}`).join(' ');
    const state = await select({ prompt, index: 600 });
    const block = formatStateBlock(state);
    const section = block.slice(block.indexOf(`\n\n## ${TASK_HEADING}`), block.indexOf('\n\n## The project'));
    const lines = section.split('\n').slice(3);
    expect(lines.some(line => / · current$/.test(line))).toBe(true);
    expect(lines.at(-1)).toMatch(/^\(\d+ more named IDs not listed\.\)$/);
    expect(state.metadata.task_block_chars!).toBeLessThanOrEqual(Math.floor((600 * 4) / 2));
    expect(state.metadata.index_tokens! * 4).toBeLessThanOrEqual(600 * 4);
  });
});
