/**
 * CP-stm-117 C1 (§7 Hop and Fit): one outgoing citation hop from the named entries this start does not show in full.
 * Author: Partner-Opus 2026-11-01T20:05-06:00 (CP-stm-117 implementation owner)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import * as tools from '../../src/read/tools.js';
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, InjectionState } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock, TASK_HEADING, TASK_HOP_HEADING } from '../../src/injection/formatting.js';
import { readSnapshotData } from '../../src/injection/snapshot-data.js';
import { selectTaskBlock, readHopEvidence, hopCandidates, appendHop, startIndexCapacity, TASK_HOP_LINES, TASK_HOP_SHARE,
  TASK_BLOCK_SHARE, TASK_NAMED_CAP } from '../../src/injection/start-index.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

const T = '2026-10-14T12:00:00.000Z';
const P = 'state-model';
const known: ConfiguredRoster = { status: 'known', agents: [{ name: 'agent-a', models: ['p/m'], keys: [{ model: 'p/m' }] }] };
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, P);
  db.exec(`UPDATE project_meta SET value = '${P}' WHERE key = 'project_name'`);
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

function seed(n: number, options: Partial<{
  type: string; section: string; title: string; content: string; summary: string | null; status: string;
  priority: string; created: string; invalid: string; parent: number; subject: string;
}> = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,
    epistemic_status,injection_priority,subject_id,created_at,modified_at,invalid_at,supersedes_id,estimated_tokens,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,100,'agent')`).run(
    `${P}:${n}`, options.type ?? 'observation', options.section ?? null, options.title ?? `Title ${n}`,
    options.content ?? `Body ${n}`, options.summary === undefined ? `Summary ${n}` : options.summary,
    JSON.stringify({ compact_summary_source: 'agent_generated' }), options.status ?? 'asserted',
    options.priority ?? 'SEARCH_AVAILABLE', options.subject ?? null, options.created ?? '2026-09-01 00:00:00',
    '2026-09-01 00:00:00', options.invalid ?? null, options.parent ?? null).lastInsertRowid);
}
const rowId = (n: number) => (db.query('SELECT id FROM state_entries WHERE entry_id = ?').get(`${P}:${n}`) as { id: number }).id;
function supersede(n: number, m: number): void {
  db.prepare('UPDATE state_entries SET invalid_at = ?, epistemic_status = ? WHERE entry_id = ?').run('2026-09-02 00:00:00', 'superseded', `${P}:${n}`);
  db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?').run(rowId(n), `${P}:${m}`);
}
/**
 * Newer entries outrank the entries under test in the index (revised head), and 26 newest take the recent-change lines,
 * so the hop's targets are in the pool but neither in Recent changes nor in the index a start without the hop lists.
 */
function world(fillers = 80): void {
  for (let n = 900; n < 926; n++) seed(n, { created: '2026-10-13 00:00:00' });
  for (let n = 500; n < 500 + fillers; n++) seed(n, { created: '2026-10-10 00:00:00' });
}
async function select(prompt: string, options: { index?: number; budget?: number } = {}): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: options.budget ?? 100000, user_prompt: prompt }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: options.index ?? 1200 }, undefined, { roster: known });
}
const taskLines = (state: InjectionState) => state.snapshot!.task?.lines ?? [];
const hopLines = (state: InjectionState) => { const lines = taskLines(state); const i = lines.indexOf(TASK_HOP_HEADING); return i < 0 ? [] : lines.slice(i + 1); };
const hopIds = (state: InjectionState) => hopLines(state).map(line => /^- (\S+) · /.exec(line)![1]);
const indexIds = (state: InjectionState) => state.snapshot!.index.map(entry => entry.entry_id);

describe('CP-stm-117 C1 - the hop', () => {
  test('a named entry shown only as a named line hops to what its content cites: ordinary listed form, provenance, not in the index', async () => {
    world();
    seed(20, { content: 'Depends on state-model:40; see also State-model:41 and again state-model:40.' });
    seed(40); seed(41);
    const state = await select('Continue state-model:20.');
    const block = formatStateBlock(state);
    expect(hopLines(state)).toEqual([
      '- state-model:40 · Title 40 · observation · 43d ago — Summary 40 (cited by state-model:20)',
      '- state-model:41 · Title 41 · observation · 43d ago — Summary 41 (cited by state-model:20)',
    ]);
    // After the named block's own lines, under its heading, with the one-line subheading.
    expect(block).toContain(`## ${TASK_HEADING}\n- state-model:20 · current · Title 20 · observation · 43d ago · 100 tokens — Summary 20\n${TASK_HOP_HEADING}\n- state-model:40 · `);
    expect(indexIds(state)).not.toContain(`${P}:40`);
    expect(indexIds(state)).not.toContain(`${P}:41`);
    expect(state.metadata.represented_entry_ids).toEqual(expect.arrayContaining([`${P}:40`, `${P}:41`]));
    expect(TASK_HOP_HEADING.length + 1).toBe(67);
  });

  test('provenance names the current seed; a cited superseded address gives its current successor, never the retired row', async () => {
    world();
    seed(30, { content: 'Old version cites state-model:42.' });
    seed(31, { content: 'Uses state-model:43 (was state-model:44).' }); supersede(30, 31);
    seed(42); seed(43); seed(44); seed(45); supersede(44, 45);
    const state = await select('Pick up state-model:30.');
    expect(hopLines(state)).toEqual([
      '- state-model:43 · Title 43 · observation · 43d ago — Summary 43 (cited by state-model:31)',
      '- state-model:45 · Title 45 · observation · 43d ago — Summary 45 (cited by state-model:31)',
    ]);
    // The retired seed's own content (state-model:42) is not read; the retired target (44) never appears.
    expect(hopIds(state)).not.toContain('state-model:42');
    expect(hopIds(state)).not.toContain('state-model:44');
  });

  test('seeds: name, UUID and case forms; duplicates, current-and-old and converged names give one seed; first mention orders it', async () => {
    const uuid = 'ce0182a2-5f0f-46a0-b1e6-f595542ca501';
    db.prepare("INSERT INTO project_meta(key, value) VALUES ('project_uuid', ?)").run(uuid);
    world();
    seed(20, { content: 'cites state-model:40' });
    seed(21, { content: 'cites state-model:41' });
    seed(30); seed(32); seed(31, { content: 'cites state-model:42' }); supersede(30, 31);
    db.prepare('UPDATE state_entries SET invalid_at = ?, epistemic_status = ? WHERE entry_id = ?').run('2026-09-02 00:00:00', 'superseded', `${P}:32`);
    db.prepare('INSERT INTO state_lineage(source_state_entry_id, synthesized_state_entry_id) VALUES (?, ?)').run(rowId(32), rowId(31));
    db.prepare('UPDATE state_entries SET metadata = ? WHERE entry_id = ?').run(JSON.stringify({ compact_summary_source: 'agent_generated', merge_sources: [`${P}:32`] }), `${P}:31`);
    seed(40); seed(41); seed(42);
    const state = await select(`${uuid.toUpperCase()}:21 then STATE-MODEL:31, state-model:30 and state-model:32; state-model:20 and again state-model:21`);
    expect(hopLines(state).map(line => line.replace(/^- (\S+) .*\(cited by (\S+)\)$/, '$1<-$2'))).toEqual([
      'state-model:41<-state-model:21', 'state-model:42<-state-model:31', 'state-model:40<-state-model:20',
    ]);
  });

  test('named entries that are missing, ruled out, records or retired without a successor give no seeds', async () => {
    world();
    seed(20, { status: 'eliminated', content: 'cites state-model:40' });
    seed(21, { priority: 'ARCHIVE', content: 'cites state-model:41' });
    seed(22, { invalid: '2026-09-03 00:00:00', content: 'cites state-model:42' });
    seed(40); seed(41); seed(42);
    const state = await select('state-model:20 state-model:21 state-model:22 state-model:99');
    expect(taskLines(state).length).toBeGreaterThan(0);
    expect(hopLines(state)).toEqual([]);
    expect(taskLines(state)).not.toContain(TASK_HOP_HEADING);
  });

  test('a seed this start shows in full does not hop; the same seed shown as a summary line does (the representation chosen)', async () => {
    // A collaborator profile (CP-stm-126: per agent:model pair): held in full when there is room, a summary line when there is not, and (unlike the backbone,
    // kept-in-view and standing sections) not an owner the cited lane counts, so only the hop can show what it cites.
    world();
    seed(20, { type: 'agent_state', section: 'Performance Patterns', subject: 'agent-a:p/m', content: `Profile cites state-model:40. ${'x'.repeat(3000)}` });
    seed(40);
    const roomy = await select('About state-model:20.');
    expect(roomy.metadata.held_entry_ids).toContain(`${P}:20`);
    expect(hopLines(roomy)).toEqual([]);
    const tight = await select('About state-model:20.', { budget: 900 });
    expect(tight.metadata.held_entry_ids).not.toContain(`${P}:20`);
    expect(tight.snapshot!.profiles[0].representation.kind).toBe('summary');
    expect(hopLines(tight)).toEqual(['- state-model:40 · Title 40 · observation · 43d ago — Summary 40 (cited by state-model:20)']);
    // A standing pin is an owner: the cited lane already ranks what it cites, so the start lists it without the hop.
    seed(21, { priority: 'ALWAYS_LOADED', content: 'Pinned, cites state-model:41.' }); seed(41);
    const pinned = await select('About state-model:21.');
    expect(indexIds(pinned)).toContain(`${P}:41`);
    expect(hopIds(pinned)).not.toContain('state-model:41');
  });
  test('targets: never another named endpoint (full or compact line), never already shown, and only current pool entries', async () => {
    world();
    seed(20, { content: 'cites state-model:21, state-model:40, state-model:41, state-model:42, state-model:43, state-model:901, state-model:44' });
    seed(21);                                   // named itself
    seed(40, { priority: 'ALWAYS_LOADED' });   // kept in view, shown in full
    seed(41, { status: 'eliminated' });         // ruled out: not current
    seed(42, { priority: 'ARCHIVE' });          // record: not in the pool
    seed(43, { invalid: '2026-09-03 00:00:00' }); // retired, no successor
    seed(44);                                   // eligible
    const state = await select('state-model:20 and state-model:21');
    expect(hopIds(state)).toEqual(['state-model:44']);   // 901 is a Recent changes line
    // A compact named line is an endpoint too: state-model:600's long line takes the named share, so state-model:22 shows
    // compactly; it is still no target although state-model:20 cites it and its own line would fit the hop (44 is listed).
    seed(22); seed(600);
    db.prepare('UPDATE state_entries SET content = ? WHERE entry_id = ?').run('cites state-model:22 and state-model:44', `${P}:20`);
    const opening = 'state-model:20 state-model:600 state-model:22';
    const probe = await select(opening);
    // Size 600's summary so its full line ends 40 characters short of the named share: 22's full line (88) cannot follow.
    const share = 0.4 * startIndexCapacity(probe.metadata.index_pool_count!, 1200);
    const [line20, line600] = taskLines(probe);
    const room = Math.floor(share) - `\n\n## ${TASK_HEADING}\n`.length - (line20.length + 1) - 1 - 40;
    db.prepare('UPDATE state_entries SET compact_summary = ? WHERE entry_id = ?').run('L'.repeat(room - (line600.length - 'Summary 600'.length)), `${P}:600`);
    const compact = await select(opening);
    expect(taskLines(compact)[1].length).toBeGreaterThan(200);   // 600's full line
    expect(taskLines(compact)).toContain('- state-model:22 · current');
    expect(hopIds(compact)).toEqual(['state-model:44']);
  });

  test('no summary, foreign, shorthand, incoming or second-hop edges; a cycle stops at one hop', async () => {
    world();
    seed(20, { summary: 'Summary cites state-model:46', content: 'cites opencode-pr:40, :41, state-model:42 and nothing else' });
    seed(42, { content: 'second hop: state-model:43' });
    seed(43); seed(46);
    seed(47, { content: 'incoming: cites state-model:20' });
    seed(40); seed(41);
    seed(50, { content: 'cycle to state-model:51' }); seed(51, { content: 'cycle back to state-model:50, and state-model:52' }); seed(52);
    const state = await select('state-model:20 and state-model:50');
    expect(hopIds(state)).toEqual(['state-model:42', 'state-model:51']);
  });

  test('at most five lines in first-mention order; a high-degree seed, a missing summary and a long summary', async () => {
    world(300);
    seed(20, { content: Array.from({ length: 20 }, (_, i) => `state-model:${40 + i}`).join(', ') });
    for (let n = 40; n < 60; n++) seed(n, n === 40 ? { summary: 'L'.repeat(2000) } : n === 41 ? { summary: null } : {});
    const state = await select('state-model:20', { index: 2400 });
    // The 2,000-character summary does not fit the hop's share and is skipped; the next candidates are tried.
    expect(hopIds(state)).toEqual(['state-model:41', 'state-model:42', 'state-model:43', 'state-model:44', 'state-model:45']);
    expect(hopLines(state)[0]).toContain('— Summary unavailable (cited by state-model:20)');
    expect(TASK_HOP_LINES).toBe(5);
  });

  test('no read, rating or write side effects; hop targets get no delivery row', async () => {
    world();
    seed(20, { content: 'cites state-model:40' }); seed(40);
    const snapshot = () => ({
      entries: db.query('SELECT entry_id, content, version, modified_at, invalid_at, access_count FROM state_entries ORDER BY id').all(),
      feedback: db.query('SELECT COUNT(*) AS n FROM retrieval_feedback').get(),
      history: db.query('SELECT COUNT(*) AS n FROM state_history').get(),
    });
    const before = snapshot();
    const state = await select('state-model:20');
    expect(hopIds(state)).toEqual(['state-model:40']);
    expect(snapshot()).toEqual(before);
    const logged = db.query<{ entry_id: string }, []>('SELECT s.entry_id FROM injection_log l JOIN state_entries s ON s.id = l.state_entry_id').all();
    expect(logged.map(row => row.entry_id)).not.toContain(`${P}:40`);
  });
});

describe('CP-stm-117 C1 - fitting the hop', () => {
  test('budgets: 0 disables it; a tiny allotment gives no hop and no failure; a normal one fits', async () => {
    world();
    seed(20, { content: 'cites state-model:40' }); seed(40);
    const off = await select('state-model:20', { index: 0 });
    expect(off.snapshot!.task).toBeUndefined();
    const tiny = await select('state-model:20', { index: 300 });
    expect(hopLines(tiny)).toEqual([]);
    expect(formatStateBlock(tiny)).toBeString();
    expect(hopIds(await select('state-model:20'))).toEqual(['state-model:40']);
  });

  test('charges: the subheading with the first line, every character by UTF-16 length, within 15% and the half-capacity block', async () => {
    world();
    seed(20, { content: 'cites state-model:40 and state-model:41' });
    seed(40, { title: 'Emoji \u{1F600}\u{1F600} title' }); seed(41);
    const state = await select('state-model:20');
    const lines = taskLines(state);
    const charged = `\n\n## ${TASK_HEADING}\n`.length + lines.reduce((sum, line) => sum + line.length + 1, 0);
    expect(state.metadata.task_block_chars).toBe(charged);
    const capacity = startIndexCapacity(state.metadata.index_pool_count!, 1200);
    const hopChars = TASK_HOP_HEADING.length + 1 + hopLines(state).reduce((sum, line) => sum + line.length + 1, 0);
    expect(hopLines(state)[0]).toContain('\u{1F600}\u{1F600}');
    expect(hopChars).toBeLessThanOrEqual(Math.floor(capacity * TASK_HOP_SHARE));
    expect(charged).toBeLessThanOrEqual(Math.floor(capacity * TASK_BLOCK_SHARE));
    // The navigation count is the task block and the index together, within the firm allotment.
    expect(state.metadata.index_tokens!).toBeLessThanOrEqual(1200);
  });

  test('a line that does not fit is skipped and the next tried, until five lines or the share is spent', () => {
    world(0);
    seed(20); seed(40, { summary: 'S'.repeat(400) }); seed(41); seed(42);
    const data = readSnapshotData(db, T);
    const block = { state: 'rendered' as const, lines: ['- state-model:20 · current'], chars: 40, rendered: [], named: 1, endpoints: [`${P}:20`] };
    const candidates = [40, 41, 42].map(n => ({ target: `${P}:${n}`, seed: `${P}:20` }));
    const result = appendHop(block, candidates, data, P, 2000);   // share: 300 characters
    expect(result.lines.slice(2).map(line => line.split(' · ')[0])).toEqual(['- state-model:41', '- state-model:42']);
    expect(result.hop).toBe(2);
    expect(result.chars).toBe(40 + TASK_HOP_HEADING.length + 1 + result.lines.slice(2).reduce((sum, line) => sum + line.length + 1, 0));
    // The named lines are kept exactly; with nothing fitting, the block is returned unchanged.
    expect(result.lines.slice(0, 1)).toEqual(block.lines);
    expect(appendHop(block, candidates.slice(0, 1), data, P, 2000)).toBe(block);
  });

  test('without a hop the start is exactly what it is when the cited target is already listed (no-hop identity)', async () => {
    // Two databases differing only in the seed's body, which this start never shows: in A the seed cites an entry the
    // index already lists, so there is no hop; B's seed cites nothing. Their starts must be byte-identical.
    const render = async (content: string) => {
      world(5);
      seed(20, { content }); seed(40, { created: '2026-10-11 00:00:00' });
      const state = await select('state-model:20', { index: 8000 });
      const block = formatStateBlock(state).replace(/selected="[^"]+"/, '');
      cleanupDb(db); db = createTestDb().db; seedProjectMeta(db, P);
      db.exec(`UPDATE project_meta SET value = '${P}' WHERE key = 'project_name'`);
      db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
      return { state, block };
    };
    const a = await render('cites state-model:40');
    const b = await render('cites nothing');
    expect(a.state.snapshot!.index.map(entry => entry.entry_id)).toContain(`${P}:40`);
    expect(hopLines(a.state)).toEqual([]);
    expect(a.block).toBe(b.block);
  });

  test('one represented set: no entry is shown twice; the omission count is the pool set difference; the curated prefix is untouched', async () => {
    world();
    seed(20, { content: 'cites state-model:40, state-model:41' });
    seed(40); seed(41);
    db.prepare('UPDATE state_entries SET tags = ? WHERE entry_id = ?').run(JSON.stringify(['startindex-20261014T0000Z']), `${P}:41`);
    const state = await select('state-model:20');
    const plan = state.snapshot!;
    const curated = plan.index.filter(entry => entry.reserved).map(entry => entry.entry_id);
    expect(curated).toEqual([`${P}:41`]);                // the curated reservation keeps its entry ...
    expect(hopIds(state)).toEqual(['state-model:40']);   // ... so the hop does not show it again
    const shown = [...hopIds(state), ...indexIds(state)];
    expect(new Set(shown).size).toBe(shown.length);
    const pool = state.metadata.index_pool_count!;
    // The pool entries the task block renders substantively: state-model:20's named line and the hop's line.
    expect(state.metadata.index_omitted_count).toBe(pool - plan.index.length - 1 - hopIds(state).length);
    expect(shown).not.toContain(`${P}:20`);
  });
});

describe('CP-stm-117 C1 - building blocks', () => {
  test('the named block reports the current endpoints of its first 40 addresses, in opening order, wherever they show', () => {
    world(0);
    for (let n = 100; n < 142; n++) seed(n);
    supersede(100, 141);
    const data = readSnapshotData(db, T);
    const opening = Array.from({ length: 42 }, (_, i) => `state-model:${100 + i}`).join(' ');
    const block = selectTaskBlock({ db, data, project: P, uuid: null, opening, budget: 1200, capacity: 600, poolIds: new Set(),
      heldFull: new Set(), summaryShown: new Set(), recentShown: new Set(), curated: new Set() });
    expect(TASK_NAMED_CAP).toBe(40);
    // 100 is superseded by 141 (beyond the cap as a name, but its endpoint); 140 and 141 as names are beyond the cap.
    expect(block.endpoints).toEqual([`${P}:141`, ...Array.from({ length: 39 }, (_, i) => `${P}:${101 + i}`)]);
    expect(block.lines.some(line => line.endsWith('more named IDs not listed.)'))).toBe(true);   // compact/omitted lines still count
    const off = selectTaskBlock({ db, data, project: P, uuid: null, opening, budget: 0, capacity: 600, poolIds: new Set(),
      heldFull: new Set(), summaryShown: new Set(), recentShown: new Set(), curated: new Set() });
    expect(off.endpoints).toEqual([]);
  });

  test('evidence is read once per selection from raw content; candidates follow the representation passed in', () => {
    world(0);
    seed(20, { content: 'state-model:40 state-model:41' }); seed(21, { content: 'state-model:41 state-model:42' });
    for (const n of [40, 41, 42]) seed(n);
    const data = readSnapshotData(db, T);
    const evidence = readHopEvidence(db, data, P, null, [`${P}:20`, `${P}:21`]);
    expect(evidence.seeds).toEqual([{ seed: `${P}:20`, targets: [`${P}:40`, `${P}:41`] }, { seed: `${P}:21`, targets: [`${P}:41`, `${P}:42`] }]);
    const pool = new Set([40, 41, 42].map(n => `${P}:${n}`));
    expect(hopCandidates(evidence, new Set(), pool, new Set())).toEqual([
      { target: `${P}:40`, seed: `${P}:20` }, { target: `${P}:41`, seed: `${P}:20` }, { target: `${P}:42`, seed: `${P}:21` }]);
    // A named endpoint is never a target, even where nothing else shows it (21 names 20's citation 41 ... and 20 itself).
    const named = readHopEvidence(db, data, P, null, [`${P}:21`, `${P}:41`]);
    expect(hopCandidates(named, new Set(), pool, new Set())).toEqual([{ target: `${P}:42`, seed: `${P}:21` }]);
    // With 20 shown in full, 41's provenance moves to 21, the first remaining seed that cites it.
    expect(hopCandidates(evidence, new Set([`${P}:20`]), pool, new Set())).toEqual([
      { target: `${P}:41`, seed: `${P}:21` }, { target: `${P}:42`, seed: `${P}:21` }]);
  });

  test('a failed citation read keeps the named block and gives a start without a hop', async () => {
    world();
    seed(20, { content: 'cites state-model:40' }); seed(40);
    const withHop = await select('state-model:20');
    expect(hopIds(withHop)).toEqual(['state-model:40']);
    // Only the hop's batch names state-model:40; the named block and the cited lane resolve other addresses.
    const real = tools.resolveEntryIds;
    const spy = spyOn(tools, 'resolveEntryIds').mockImplementation((handle, ids) => {
      if (ids.includes('state-model:40')) throw new Error('simulated read failure');
      return real(handle, ids);
    });
    try {
      const failed = await select('state-model:20');
      expect(spy).toHaveBeenCalled();
      expect(hopLines(failed)).toEqual([]);
      expect(taskLines(failed)).toEqual(taskLines(withHop).slice(0, taskLines(withHop).indexOf(TASK_HOP_HEADING)));
      expect(failed.metadata.task_block_chars!).toBeLessThan(withHop.metadata.task_block_chars!);
    } finally { spy.mockRestore(); }
  });
});
