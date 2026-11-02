/**
 * CP-stm-117 C2 (§7 Recent): one recent-change line per current endpoint, with lifetime counts and replaced entries.
 * Author: Partner-Opus 2026-11-01T20:20-06:00 (CP-stm-117 implementation owner)
 */
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, InjectionState, RecordedEventKind, SnapshotEvent } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock, RECENT_COUNT_LEGEND, recentFooter } from '../../src/injection/formatting.js';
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

function seed(n: number, options: Partial<{ title: string; summary: string; content: string; priority: string; created: string;
  status: string }> = {}): number {
  return Number(db.prepare(`INSERT INTO state_entries(entry_id,type,section,title,content,compact_summary,metadata,
    epistemic_status,injection_priority,created_at,modified_at,estimated_tokens,actor_type)
    VALUES (?,'observation',NULL,?,?,?,?,?,?,?,?,100,'agent')`).run(
    `${P}:${n}`, options.title ?? `Title ${n}`, options.content ?? `Body ${n}`, options.summary ?? `Summary ${n}`,
    JSON.stringify({ compact_summary_source: 'agent_generated' }), options.status ?? 'asserted', options.priority ?? 'SEARCH_AVAILABLE',
    options.created ?? '2026-09-01 00:00:00', '2026-09-01 00:00:00').lastInsertRowid);
}
const rowId = (n: number) => (db.query('SELECT id FROM state_entries WHERE entry_id = ?').get(`${P}:${n}`) as { id: number }).id;
function retire(n: number, at: string): void {
  db.prepare("UPDATE state_entries SET invalid_at = ?, epistemic_status = 'superseded' WHERE entry_id = ?").run(at, `${P}:${n}`);
}
/** n is superseded by m at `at` (m's creation time is its own). */
function supersede(n: number, m: number, at: string): void {
  retire(n, at);
  db.prepare('UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?').run(rowId(n), `${P}:${m}`);
}
function merge(sources: number[], head: number, at: string): void {
  for (const n of sources) {
    retire(n, at);
    db.prepare('INSERT INTO state_lineage(source_state_entry_id, synthesized_state_entry_id) VALUES (?, ?)').run(rowId(n), rowId(head));
  }
  db.prepare('UPDATE state_entries SET metadata = ? WHERE entry_id = ?').run(
    JSON.stringify({ compact_summary_source: 'agent_generated', merge_sources: sources.map(n => `${P}:${n}`) }), `${P}:${head}`);
}
let sequence = 0;
function revise(n: number, at: string): void {
  db.prepare(`INSERT INTO state_history(state_entry_id, sequence_number, field_changed, old_value, new_value, actor_type, created_at)
    VALUES (?, ?, 'content', 'old', 'new', 'agent', ?)`).run(rowId(n), ++sequence + 100, at);
}
async function select(budget = 100000): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: budget }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: 8000 }, undefined, { roster: known });
}
const recent = async (budget?: number) => (await select(budget)).snapshot!.recent;
const line = (block: string, id: string) => block.split('\n').find(l => / · (changed|created|revised|superseded|merged|invalidated|status changed)( ×\d+)? · /.test(l) && l.includes(` · ${id} `));

describe('CP-stm-117 C2 - one line per current endpoint', () => {
  test('a 50-predecessor chain is one endpoint line: N = 102, K = 50, no arrow, whatever the old events\' ages', async () => {
    for (let n = 1; n <= 50; n++) seed(n, { created: `2025-0${1 + (n % 9)}-0${1 + (n % 8)} 00:00:00` });
    seed(51, { created: '2025-10-01 00:00:00' });
    for (let n = 1; n < 50; n++) supersede(n, n + 1, `2025-10-01 00:00:00`);
    supersede(50, 51, '2025-10-01 00:00:00');
    revise(51, '2026-10-12 00:00:00');
    const state = await select(); const block = formatStateBlock(state);
    const lines = state.snapshot!.recent;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ entry_id: `${P}:51`, event_kind: 'changed', event_count: 102, replaced_entries: 50,
      current_replacement: null, has_replacement_route: false, event_at: '2026-10-12T00:00:00.000Z' });
    expect(line(block, 'state-model:51')).toBe('- 2026-10-12 · changed ×102 · state-model:51 Title 51 (observation) — Summary 51 (replaces 50 entries)');
    expect(block).not.toContain(' → ');
    expect(block).toContain(`## Recent changes\n${RECENT_COUNT_LEGEND}\n`);
  });

  test('an ARCHIVE endpoint described by retired sources: N = 100, K = 50; it adds no own event', async () => {
    for (let n = 1; n <= 50; n++) seed(n, { created: '2025-01-01 00:00:00' });
    seed(51, { priority: 'ARCHIVE', created: '2025-10-01 00:00:00' });
    for (let n = 1; n < 50; n++) supersede(n, n + 1, '2025-10-01 00:00:00');
    supersede(50, 51, '2025-10-02 00:00:00');
    revise(51, '2026-10-12 00:00:00');   // the record's own revision is not an eligible source row
    const lines = await recent();
    expect(lines).toEqual([expect.objectContaining({ entry_id: `${P}:51`, event_kind: 'changed', event_count: 100, replaced_entries: 50,
      event_at: '2025-10-02T00:00:00.000Z' })]);
  });

  test('chains and branching merges converge once; the endpoint\'s creation and revision count once, never suppressed away', async () => {
    seed(1, { created: '2026-10-01 00:00:00' }); seed(2, { created: '2026-10-03 00:00:00' }); seed(3, { created: '2026-10-05 00:00:00' });
    supersede(1, 2, '2026-10-03 00:00:00'); supersede(2, 3, '2026-10-05 00:00:00');
    revise(3, '2026-10-06 00:00:00');
    seed(10, { created: '2026-10-01 00:00:00' }); seed(11, { created: '2026-10-01 00:00:00' }); seed(12, { created: '2026-10-04 00:00:00' });
    merge([10, 11], 12, '2026-10-04 00:00:00');
    const lines = await recent();
    expect(lines.map(event => [event.entry_id, event.event_kind, event.event_count, event.replaced_entries])).toEqual([
      [`${P}:3`, 'changed', 2 + 2 + 2, 2],       // 1 and 2: creation + retirement; 3: creation + revision
      [`${P}:12`, 'changed', 2 + 2 + 1, 2],      // 10 and 11 merged: creation + retirement each; 12: creation
    ]);
    expect(lines[0].event_at).toBe('2026-10-06T00:00:00.000Z');   // the newest member's event
  });

  test('order: newest member event, then endpoint ID; singletons and terminal retirements keep their incumbent lines', async () => {
    seed(5, { created: '2026-10-08 00:00:00' }); seed(6, { created: '2026-10-08 00:00:00' }); supersede(5, 6, '2026-10-08 00:00:00');
    seed(4, { created: '2026-10-08 00:00:00' });                                   // singleton, same instant
    seed(7, { created: '2026-10-02 00:00:00' }); retire(7, '2026-10-07 00:00:00');   // retired, no successor
    db.prepare("UPDATE state_entries SET epistemic_status = 'asserted' WHERE entry_id = ?").run(`${P}:7`);
    const state = await select(); const block = formatStateBlock(state);
    expect(state.snapshot!.recent.map(event => event.entry_id)).toEqual([`${P}:4`, `${P}:6`, `${P}:7`]);
    expect(line(block, 'state-model:4')).toBe('- 2026-10-08 · created · state-model:4 Title 4 (observation) — Summary 4');
    expect(line(block, 'state-model:6')).toBe('- 2026-10-08 · changed ×3 · state-model:6 Title 6 (observation) — Summary 6 (replaces 1 entry)');
    expect(line(block, 'state-model:7')).toBe('- 2026-10-07 · invalidated ×2 · state-model:7 Title 7 (observation) — summary when retired: Summary 7');
    expect(state.snapshot!.recent.find(event => event.entry_id === `${P}:4`)).not.toHaveProperty('replaced_entries');
  });

  test('a chain ending in a retired row with no current successor keeps its own key and retirement wording', async () => {
    seed(1, { created: '2026-10-01 00:00:00' }); seed(2, { created: '2026-10-02 00:00:00' });
    supersede(1, 2, '2026-10-02 00:00:00'); retire(2, '2026-10-03 00:00:00');
    const state = await select(); const block = formatStateBlock(state);
    expect(state.snapshot!.recent.map(event => [event.entry_id, event.event_kind])).toEqual([[`${P}:2`, 'invalidated'], [`${P}:1`, 'superseded']]);
    expect(block).toContain('· superseded ×2 · state-model:1 Title 1 (no current successor) (observation) · superseded — summary when retired: Summary 1');
    expect(block).not.toContain('changed ×');
  });

  test('grouping comes before the 25-line cap and its 10-line floor; the seven-day count stays one of source entries', async () => {
    // 30 recent chains of two entries each (60 source rows changed this week) are 30 lines, not 60, before the cap.
    for (let i = 0; i < 30; i++) {
      const a = 100 + 2 * i, b = a + 1;
      seed(a, { created: '2026-10-12 00:00:00' }); seed(b, { created: `2026-10-13 00:${String(i).padStart(2, '0')}:00` });
      supersede(a, b, `2026-10-13 00:${String(i).padStart(2, '0')}:00`);
    }
    const state = await select(); const block = formatStateBlock(state);
    expect(state.snapshot!.recent).toHaveLength(25);
    expect(new Set(state.snapshot!.recent.map(event => event.entry_id)).size).toBe(25);
    expect(state.snapshot!.recent.every(event => event.event_kind === 'changed' && event.replaced_entries === 1)).toBe(true);
    expect(state.snapshot!.changed_last_seven_days).toBe(60);
    expect(block).toContain(recentFooter(25, '2026-10-13', 60));
    const tight = await select(1);
    expect(tight.snapshot!.recent).toHaveLength(10);
  });

  test('the floor is at most the groups there are', async () => {
    for (let i = 0; i < 4; i++) { seed(10 + 2 * i, { created: '2026-10-12 00:00:00' }); seed(11 + 2 * i, { created: '2026-10-13 00:00:00' }); supersede(10 + 2 * i, 11 + 2 * i, '2026-10-13 00:00:00'); }
    expect(await recent(1)).toHaveLength(4);
  });

  test('only represented endpoints are held: the index pool excludes the endpoint, not its retired sources (never in the pool)', async () => {
    seed(1, { created: '2026-10-01 00:00:00' }); seed(2, { created: '2026-10-02 00:00:00' }); supersede(1, 2, '2026-10-02 00:00:00');
    for (let n = 900; n < 910; n++) seed(n, { created: '2025-01-01 00:00:00' });
    const state = await select();
    expect(state.metadata.represented_entry_ids).toContain(`${P}:2`);
    expect(state.metadata.represented_entry_ids).not.toContain(`${P}:1`);
    expect(state.snapshot!.index.map(entry => entry.entry_id)).not.toContain(`${P}:2`);
  });

  test('singular suffix; no predecessor ID is printed, so a grouped line raises no cue of its own; the type stays snapshot-only', async () => {
    seed(1, { created: '2026-10-01 00:00:00' }); seed(2, { created: '2026-10-02 00:00:00', summary: 'Current summary' });
    supersede(1, 2, '2026-10-02 00:00:00');
    const block = formatStateBlock(await select());
    expect(block).toContain('(replaces 1 entry)');
    expect(block).not.toContain('state-model:1');
    expect(block).not.toContain('\n  Cited here');   // no cue line under the recent line
    // A recorded event kind can never be 'changed'; only the snapshot line can.
    // @ts-expect-error 'changed' is not a recorded event kind
    const recorded: RecordedEventKind = 'changed';
    const line: SnapshotEvent['event_kind'] = 'changed';
    expect([recorded, line]).toEqual(['changed', 'changed']);
  });

  test('a grouped endpoint already shown above says so; the summary is not repeated', async () => {
    seed(1, { created: '2026-10-01 00:00:00' }); seed(2, { created: '2026-10-02 00:00:00', priority: 'ALWAYS_LOADED' });
    supersede(1, 2, '2026-10-02 00:00:00');
    expect(line(formatStateBlock(await select()), 'state-model:2')).toBe('- 2026-10-02 · changed ×3 · state-model:2 Title 2 (observation) — (shown above) (replaces 1 entry)');
  });

  test('retired rows resolve in one findReplacements pass, each route identical to findReplacement and kept in the memo', async () => {
    // A long chain plus a merge and a retirement with no successor: the batch must give every retired row the route the
    // per-row resolver gives, and recentEvents must not fall back to per-row walks.
    for (let n = 1; n <= 30; n++) seed(n, { created: '2026-09-01 00:00:00' });
    for (let n = 1; n < 20; n++) supersede(n, n + 1, `2026-10-0${1 + (n % 9)} 00:00:00`);
    merge([21, 22], 23, '2026-10-05 00:00:00');
    retire(24, '2026-10-06 00:00:00');
    const replacementModule = await import('../../src/core/replacement.js');
    const { readSnapshotData, recentEvents } = await import('../../src/injection/snapshot-data.js');
    const data = readSnapshotData(db, T);
    const batch = spyOn(replacementModule, 'findReplacements');
    const single = spyOn(replacementModule, 'findReplacement');
    try {
      const events = recentEvents(db, data, () => true).events;
      expect(single).not.toHaveBeenCalled();
      expect(batch).toHaveBeenCalledTimes(1);
      expect(events.find(e => e.entry_id === `${P}:20`)?.replaced_entries).toBe(19);
    } finally { batch.mockRestore(); single.mockRestore(); }
    const retired = data.rows.filter((row: { invalid_at: string | null }) => row.invalid_at !== null);
    expect(retired.length).toBe(22);
    for (const row of retired) expect(data.evidence.get(row.id)!.replacement).toEqual(replacementModule.findReplacement(db, row.id));
  });
});
