/** CP-stm-088: session-start field-test fixes (A1 index evidence, B1/B2 limit origin, C1-C7 display). */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, InjectionState } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock, LIMIT_FRAMING, RECENT_COUNT_LEGEND, START_INDEX_LEGEND } from '../../src/injection/formatting.js';
import { limitOrigin, readSnapshotData } from '../../src/injection/snapshot-data.js';
import { readStartIndexEvidence } from '../../src/injection/start-index.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';

const T = '2026-10-14T12:00:00.000Z';
const known: ConfiguredRoster = { status: 'known', agents: [] };
let db: Database;
beforeEach(() => {
  setSystemTime(new Date(T)); db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
});
afterEach(() => { cleanupDb(db); setSystemTime(); });

function seed(n: number, options: Partial<{
  type: string; section: string; title: string; content: string; summary: string; status: string;
  priority: string; subject: string; created: string; invalid: string; parent: number; confidence: number; tags: string[];
}> = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,
    epistemic_status,injection_priority,subject_id,created_at,modified_at,invalid_at,supersedes_id,confidence,tags,actor_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'agent')`).run(
    `p:${n}`, options.type ?? 'observation', options.section ?? null, options.title ?? `Title ${n}`,
    options.content ?? `Body ${n}`, options.summary ?? `Summary ${n}`, JSON.stringify({ compact_summary_source: 'agent_generated' }),
    options.status ?? 'asserted', options.priority ?? 'SEARCH_AVAILABLE', options.subject ?? null,
    options.created ?? '2026-10-01 00:00:00', '2026-10-13 00:00:00', options.invalid ?? null, options.parent ?? null,
    options.confidence ?? 0.8, options.tags ? JSON.stringify(options.tags) : null,
  ).lastInsertRowid);
}
/** Newer filler entries take the 25 recent-change lines, so older entries stay in the index pool. */
function fillRecent(): void { for (let n = 900; n < 926; n++) seed(n, { created: '2026-10-13 00:00:00' }); }
async function select(options: { budget?: number; roster?: ConfiguredRoster; index?: number } = {}): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: options.budget ?? 100000 }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: options.index ?? 8000 }, undefined, { roster: options.roster ?? known });
}
const indexLine = (block: string, id: string) => block.split('\n').find(line => line.startsWith(`- ${id} · `));

describe('CP-stm-088 A1 withdrawn - a standing decision\'s citations stay cited evidence', () => {
  test('checked sources and plain mentions in a limit count with every other owner\'s citations', async () => {
    seed(1, { type: 'project_state', section: 'project-status', content: 'Fronts rest on p:20 and p:21.' });
    seed(2, { type: 'constraint', section: 'standing-decisions',
      content: 'Limit.\nSources: [p:20 · checked 2026-10-12T00:00Z], [p:22 · checked 2026-10-12T00:00Z]. Not to be confused with p:23.' });
    for (const n of [20, 21, 22, 23, 24]) seed(n);
    fillRecent();
    const data = readSnapshotData(db, T);
    const universe = data.rows.filter(row => [20, 21, 22, 23, 24].includes(Number(row.entry_id.split(':')[1])));
    const owners = data.rows.filter(row => row.entry_id === 'p:1' || row.entry_id === 'p:2');
    const evidence = readStartIndexEvidence(db, data, universe, owners, 'p', null, new Map(), []);
    expect(Object.fromEntries(evidence.cited)).toEqual({ 'p:20': 2, 'p:21': 1, 'p:22': 1, 'p:23': 1 });
    const block = formatStateBlock(await select());
    for (const id of ['p:20', 'p:22', 'p:23']) expect(indexLine(block, id)).toContain('(cited, revised');
    expect(indexLine(block, 'p:24')).not.toContain('cited');
  });
});

describe('CP-stm-088 B1/B2/C5 - limit framing, origin and qualifiers in the heading', () => {
  test('exactly one distinct exact origin tag names the origin; none, several or near-misses name nothing', () => {
    expect(limitOrigin('["origin-user"]')).toBe('user');
    expect(limitOrigin('["x","origin-user-approved"]')).toBe('user-approved');
    expect(limitOrigin('["origin-agent-derived","origin-agent-derived"]')).toBe('agent-derived');
    for (const tags of [null, '[]', '["origin-user","origin-agent-derived"]', '["Origin-user"]', '["origin-users"]',
      '[{"tag":"origin-user"}]', '{"origin-user":true}', 'not json']) expect(limitOrigin(tags)).toBeNull();
  });

  test('the framing names the three origins once; each limit heading carries its origin then its qualifiers', async () => {
    seed(1, { type: 'constraint', section: 'standing-decisions', tags: ['standing-limit', 'origin-user'], confidence: 0.95, created: '2026-10-01 00:00:01' });
    seed(2, { type: 'constraint', section: 'standing-decisions', tags: ['origin-user-approved'], created: '2026-10-01 00:00:02' });
    seed(3, { type: 'constraint', section: 'standing-decisions', tags: ['origin-agent-derived'], status: 'hypothesis', confidence: 0.5, created: '2026-10-01 00:00:03' });
    seed(4, { type: 'constraint', section: 'standing-decisions', created: '2026-10-01 00:00:04' });
    seed(5, { type: 'constraint', section: 'standing-decisions', tags: ['origin-user', 'origin-agent-derived'], created: '2026-10-01 00:00:05' });
    const state = await select(); const block = formatStateBlock(state);
    expect(state.snapshot!.limits.map(limit => limit.origin)).toEqual(['user', 'user-approved', null, null, 'agent-derived']);
    expect(block.split(LIMIT_FRAMING)).toHaveLength(2);
    expect(LIMIT_FRAMING).toContain('(user decision)'); expect(LIMIT_FRAMING).toContain('(user-approved)');
    expect(LIMIT_FRAMING).toContain('(agent-derived)');
    expect(block).toContain('### p:1 · Title 1 · user decision · confidence 0.95\n<entry id="p:1">');
    expect(block).toContain('### p:2 · Title 2 · user-approved\n<entry id="p:2">');
    expect(block).toContain('### p:4 · Title 4\n<entry id="p:4">');
    expect(block).toContain('### p:5 · Title 5\n<entry id="p:5">');
    expect(block).toContain('**Open questions on authority**\n\n### p:3 · Title 3 · agent-derived · open question · confidence 0.5\nSummary: Summary 3\n<entry id="p:3">');
    // No separate qualifier line remains anywhere in the limits section.
    expect(block).not.toMatch(/\n(hypothesis|confidence 0\.95)( · [^\n]*)?\n/);
  });
});

describe('CP-stm-088 C1 - replacement rows describe the current entry once', () => {
  test('the current entry\'s title, type, qualifiers and summary replace the predecessor\'s; held or repeated entries say shown above', async () => {
    const old = seed(10, { title: 'Old title', summary: 'Old summary', invalid: '2026-10-12 00:00:00', confidence: 0.4 });
    db.prepare("UPDATE state_entries SET epistemic_status = 'superseded' WHERE id = ?").run(old);
    seed(11, { title: 'New title', summary: 'New summary', parent: old, created: '2026-10-12 00:00:00', type: 'decision', confidence: 0.95 });
    const older = seed(12, { title: 'Older title', summary: 'Older summary', invalid: '2026-10-11 00:00:00' });
    db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE id = ?').run(older, old);
    seed(13, { priority: 'ALWAYS_LOADED', summary: 'Pinned summary', created: '2026-10-10 00:00:00' });
    seed(14, { title: 'Gone', summary: 'Gone summary', invalid: '2026-10-09 00:00:00' });
    const block = formatStateBlock(await select());
    // CP-stm-117 C2: the converged chain is one line for p:11 (p:10 and p:12, creation + retirement each, and p:11's creation).
    expect(block).toContain('· changed ×5 · p:11 New title (decision) · confidence 0.95 — New summary (replaces 2 entries)');
    expect(block.split('p:11 New title').length - 1).toBe(1);
    expect(block).not.toContain('p:10 → '); expect(block).not.toContain('p:12 → ');
    expect(block).toContain('· created · p:13 Title 13 (observation) — (shown above)');
    expect(block).toContain('· invalidated ×2 · p:14 Gone (observation) — summary when retired: Gone summary');
    for (const absent of ['Old title', 'Old summary', 'Older title', 'confidence 0.4', ' · superseded · ']) expect(block).not.toContain(absent);
    expect(block).toContain(`## Recent changes\n${RECENT_COUNT_LEGEND}\n`);
  });

  test('the change-count legend appears only when some line carries a count', async () => {
    seed(1);
    const block = formatStateBlock(await select());
    expect(block).toContain('## Recent changes\n- 2026-10-01 · created · p:1');
    expect(block).not.toContain(RECENT_COUNT_LEGEND);
  });
});

describe('CP-stm-088 C2/C3/C6/C7 - legend, opening, footer and wrapper', () => {
  test('the index legend is inside the firm charge; the opening names only present sections; footer labels both allotments', async () => {
    seed(1, { type: 'project_state', section: 'project-status' });
    for (let n = 20; n < 30; n++) seed(n);
    fillRecent();
    const state = await select(); const block = formatStateBlock(state);
    expect(block).toContain(`\n\n## Index\n${START_INDEX_LEGEND}\n- `);
    expect(block.split(START_INDEX_LEGEND)).toHaveLength(2);
    const index = block.slice(block.indexOf('\n\n## Index\n'), block.indexOf('\n\n*End of SAMS snapshot:'));
    expect(state.metadata.index_tokens).toBe(index.length / 4);
    expect(block).toStartWith(`<sams:state project="p" selected="${T}">\nThis is a snapshot of this project's state at session start: its status, recent changes, and an index of further entries ranked for this session. Read any listed ID`);
    expect(block).toMatch(/\*End of SAMS snapshot: [\d.]+ rendered tokens \(characters ÷ 4\)\. Everything except the index: [\d.]+ of 100000 \(advisory; any overage is stated below\)\. Index: [\d.]+ of 8000 \(firm\)\.\*/);
    const off = formatStateBlock(await select({ index: 0 }));
    expect(off).not.toContain(START_INDEX_LEGEND);
    expect(off).toContain('at session start: its status and recent changes. Read any listed ID');
    expect(block.split('\n')[0]).not.toContain('entries=');
  });

  test('identity alone, and every section together, are named in section order', async () => {
    seed(1, { type: 'project_state', section: 'project-identity' });
    expect(formatStateBlock(await select())).toContain('at session start: its identity and recent changes.');
    seed(2, { type: 'project_state', section: 'project-status' });
    seed(3, { type: 'constraint', section: 'standing-decisions' });
    seed(4, { type: 'working_model', priority: 'ALWAYS_LOADED' });
    seed(5, { type: 'agent_state', section: 'Performance Patterns', subject: 'a' });
    seed(6, { type: 'guide', priority: 'ALWAYS_LOADED' });
    for (let n = 20; n < 25; n++) seed(n);
    fillRecent();
    const state = await select({ roster: { status: 'known', agents: [{ name: 'a', models: ['x/y'] }] } });
    state.notifications.push({ from_project: 'other', type: 'info', content: 'Hello', created_at: T });
    expect(formatStateBlock(state)).toContain("at session start: its identity and status, standing decisions and limits, how it works, its collaborators, entries kept in view, recent changes, an index of further entries ranked for this session, and notifications from other projects. Read any listed ID");
  });
});

describe('CP-stm-088 C4 - each collaborator once, with its configured name and models', () => {
  // CP-stm-126 replaces C4's per-agent form: profiles are per agent:model pair, each roster agent heads its own block (no
  // separate list of agents without a profile), and the Agent line carries the pair's model and evidence card.
  test('full and summary profiles carry an Agent line under their own heading; each roster agent heads its own block', async () => {
    seed(1, { type: 'agent_state', section: 'Performance Patterns', subject: 'associate:p/m', title: 'Associate-X' });
    seed(2, { type: 'agent_state', section: 'Performance Patterns', subject: 'associate:p/m', title: 'Older X', created: '2026-09-01 00:00:00' });
    const roster: ConfiguredRoster = { status: 'known', agents: [{ name: 'associate', models: ['a: p/m (variant max)', 'b: p/n'],
      keys: [{ model: 'p/m', alias: 'a', variant: 'max' }, { model: 'p/n', alias: 'b' }] },
      { name: 'no-profile', models: ["inherits the session's model"], keys: [] }, { name: 'also-none', models: ['p/q'], keys: [{ model: 'p/q' }] }] };
    const full = formatStateBlock(await select({ roster }));
    expect(full).toContain('**associate**\n### p:1 · Associate-X · agent_state · 13d ago\nAgent: associate · a = m (p, variant max) · not yet assessed here\n<entry id="p:1">');
    expect(full).toContain('</entry>\nalso: p:2 Older X');
    expect(full).toContain('- not yet assessed here: b = n (p)');
    expect(full).toContain("**no-profile**\n- inherits the session's model\n**also-none**\n- not yet assessed here: q (p)\n\nSession Performance records (assessments of single sessions): 0;");
    expect(full).not.toContain('Configured agents without a profile');
    const summary = formatStateBlock(await select({ roster, budget: 1 }));
    expect(summary).toContain('- p:1 · Associate-X · agent_state · 13d ago — Summary 1\nAgent: associate · a = m (p, variant max) · not yet assessed here\nalso: p:2 Older X');
    const unknown = formatStateBlock(await select({ roster: { status: 'unknown' } }));
    expect(unknown).toContain('- associate: no rated attributed assessments · per-model profiles p:1 (m)');
    expect(unknown).not.toContain('<entry id="p:1">');
  });
});
