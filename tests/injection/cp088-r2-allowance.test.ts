/** CP-stm-088 round 2: minimum shares of the held allowance, graded shortening, and the r2 display fixes. */
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { ConfiguredRoster, HeldSection, InjectionState, SnapshotRepresentation } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { getContext } from '../../src/injection/pipeline.js';
import { formatStateBlock, heldSectionLength } from '../../src/injection/formatting.js';
import { allotHeldSections, HELD_SHARES, RECENT_FLOOR } from '../../src/injection/snapshot.js';
import { readAgentActivity } from '../../src/injection/snapshot-data.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { confirmNoticeRows } from '../../src/injection/held-state.js';

const T = '2026-10-14T12:00:00.000Z';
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
function session(id: string, agent: string, started: string): void {
  db.prepare('INSERT INTO sessions(id,started_at,last_activity_at,primary_agent) VALUES (?,?,?,?)').run(id, started, started, agent);
}
async function select(budget: number, roster: ConfiguredRoster = { status: 'known', agents: [] }): Promise<InjectionState> {
  return getContext(db, { session_id: 's', max_tokens: budget }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: 0 }, undefined, { roster });
}
const id = (item: SnapshotRepresentation) => item.kind === 'full' ? item.entry_id : item.entry.entry_id;
const summarized = (items: SnapshotRepresentation[]) => items.filter(item => item.kind === 'summary').map(id);
const sections = (values: Partial<Record<HeldSection, number>>): Record<HeldSection, number> =>
  ({ project: 0, limits: 0, backbone: 0, collaborators: 0, pins: 0, recent: 0, ...values });
/** Each budget's shortened set is the first k of `order` (in any display order), growing as the budget falls; some budget is partial. */
function expectPrefixes(sets: string[][], order: string[]): void {
  let previous = 0; let partial = false;
  for (const set of sets) {
    expect([...set].sort((a, b) => order.indexOf(a) - order.indexOf(b))).toEqual(order.slice(0, set.length));
    expect(set.length).toBeGreaterThanOrEqual(previous);
    previous = set.length; partial ||= set.length > 0 && set.length < order.length;
  }
  expect(partial).toBe(true);
}
const budgets = Array.from({ length: 60 }, (_, i) => 4000 - i * 65);

describe('CP-stm-088 r2 allotHeldSections - minimum shares, spare by priority, never-shortened excess', () => {
  test('shares are fixed fractions of the room, summing to 1, in priority order', () => {
    expect(Object.keys(HELD_SHARES)).toEqual(['project', 'limits', 'backbone', 'collaborators', 'pins', 'recent']);
    expect(Object.values(HELD_SHARES).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  test('everything fits: each section is allotted exactly what it needs', () => {
    const need = sections({ project: 100, limits: 200, backbone: 100, collaborators: 150, pins: 50, recent: 80 });
    const allot = allotHeldSections(1000, need, sections({}));
    for (const key of Object.keys(need) as HeldSection[]) expect(allot[key].allotted).toBe(need[key]);
  });

  test('spare room from a section needing less than its share goes to the next sections still short, in priority order', () => {
    const need = sections({ project: 100, limits: 200, backbone: 400, collaborators: 400, pins: 0, recent: 50 });
    const allot = allotHeldSections(1000, need, sections({}));
    expect(allot.backbone.allotted).toBe(400); expect(allot.collaborators.allotted).toBe(250);
    expect(allot.pins.allotted).toBe(0); expect(allot.recent.allotted).toBe(50);
    expect(allot.backbone.minimum).toBeCloseTo(150, 9); expect(allot.collaborators.minimum).toBeCloseTo(200, 9);
  });

  test('never-shortened excess comes first out of recent changes down to their floor, then the model sections in proportion', () => {
    const big = { backbone: 1000, collaborators: 1000, pins: 1000, recent: 1000 };
    const allot = allotHeldSections(1000, sections({ project: 200, limits: 400, ...big }), sections({ recent: 40 }));
    expect(allot.project.allotted).toBe(200); expect(allot.limits.allotted).toBe(400);
    expect(allot.limits.minimum).toBe(300);
    expect(allot.recent.allotted).toBe(40);
    expect(allot.backbone.allotted).toBeCloseTo(120, 9); expect(allot.collaborators.allotted).toBeCloseTo(160, 9);
    expect(allot.pins.allotted).toBeCloseTo(80, 9);
  });

  test('an excess recent changes can absorb alone leaves the model sections their full shares', () => {
    const allot = allotHeldSections(1000, sections({ project: 150, limits: 320, backbone: 1000, collaborators: 1000, pins: 1000, recent: 1000 }),
      sections({ recent: 40 }));
    expect(allot.recent.allotted).toBeCloseTo(80, 9);
    expect([allot.backbone.allotted, allot.collaborators.allotted, allot.pins.allotted].map(v => Math.round(v * 1e9) / 1e9)).toEqual([150, 200, 100]);
  });

  test('a section that cannot shrink to its share is raised to its floor from spare room; what is left goes by priority', () => {
    const allot = allotHeldSections(1000, sections({ project: 100, limits: 200, backbone: 1000, collaborators: 1000, pins: 1000, recent: 1000 }),
      sections({ collaborators: 300 }));
    // project and limits use 300 of their 450: collaborators' floor takes 100 of the 150 released, backbone the other 50.
    expect(allot.collaborators.allotted).toBe(300);
    expect(allot.pins.allotted).toBeCloseTo(100, 9); expect(allot.recent.allotted).toBeCloseTo(100, 9);
    expect(allot.backbone.allotted).toBeCloseTo(200, 9);
  });

  test('floors that do not fit are paid for by recent changes first, then the model sections in proportion', () => {
    const allot = allotHeldSections(1000, sections({ project: 150, limits: 300, backbone: 1000, collaborators: 1000, pins: 1000, recent: 1000 }),
      sections({ collaborators: 300, recent: 40 }));
    // left 550; minimums 150 + 300 (floor) + 100 + 100 = 650: recent gives 60, then backbone and pins 40 in proportion 15:10.
    expect(allot.collaborators.allotted).toBe(300); expect(allot.recent.allotted).toBeCloseTo(40, 9);
    expect(allot.backbone.allotted).toBeCloseTo(126, 9); expect(allot.pins.allotted).toBeCloseTo(84, 9);
  });

  test('no room: never-shortened sections keep their need and the rest sit at their floors', () => {
    const floor = sections({ backbone: 10, collaborators: 20, pins: 5, recent: 30 });
    const allot = allotHeldSections(-50, sections({ project: 100, limits: 200, backbone: 90, collaborators: 90, pins: 90, recent: 90 }), floor);
    expect(allot.project.allotted).toBe(100); expect(allot.limits.allotted).toBe(200); expect(allot.limits.minimum).toBe(0);
    for (const key of ['backbone', 'collaborators', 'pins', 'recent'] as const) expect(allot[key].allotted).toBe(floor[key]);
  });

  test('invariants over many inputs: bounds, minimums, spare only after every earlier section is satisfied', () => {
    let seedValue = 7;
    const random = () => { seedValue = (seedValue * 1103515245 + 12345) % 2147483648; return seedValue / 2147483648; };
    const short = ['backbone', 'collaborators', 'pins', 'recent'] as const;
    for (let i = 0; i < 2000; i++) {
      const room = Math.round(random() * 30000) - 1000;
      const need = sections(Object.fromEntries(Object.keys(HELD_SHARES).map(key => [key, Math.round(random() * 12000)])));
      const floor = sections(Object.fromEntries(short.map(key => [key, Math.round(need[key] * random() * 0.6)])));
      const allot = allotHeldSections(room, need, floor);
      const left = Math.max(0, Math.max(0, room) - need.project - need.limits);
      expect(allot.project.allotted).toBe(need.project); expect(allot.limits.allotted).toBe(need.limits);
      let earlierSatisfied = true;
      for (const key of short) {
        const a = allot[key];
        expect(a.allotted).toBeLessThanOrEqual(need[key] + 1e-6);
        expect(a.allotted).toBeGreaterThanOrEqual(Math.min(need[key], a.minimum) - 1e-6);
        expect(a.minimum).toBeGreaterThanOrEqual(floor[key] - 1e-6);
        if (a.allotted > Math.min(need[key], a.minimum) + 1e-6) expect(earlierSatisfied).toBe(true);
        earlierSatisfied &&= a.allotted >= need[key] - 1e-6;
      }
      const total = short.reduce((sum, key) => sum + allot[key].allotted, 0);
      expect(total).toBeLessThanOrEqual(Math.max(left, short.reduce((sum, key) => sum + floor[key], 0)) + 1e-6);
    }
  });

  test('a cut never leaves a section below its share while another sits above its own (a section needing less releases its share first)', () => {
    // The shortfall from over-share standing decisions is 50. Pins need nothing and the backbone less than its share:
    // counting their unused shares as demand would cut recent changes to 50 and then hand the spare to collaborators.
    const allot = allotHeldSections(1000, sections({ project: 150, limits: 350, backbone: 100, collaborators: 1000, pins: 0, recent: 200 }),
      sections({ recent: 40 }));
    expect(allot.recent.allotted).toBeCloseTo(100, 9); expect(allot.collaborators.allotted).toBeCloseTo(300, 9);
    expect(allot.backbone.allotted).toBe(100); expect(allot.pins.allotted).toBe(0);
  });

  test('a section whose summary form is longer than its full form is charged its full form, not its summary floor', () => {
    // Code audit counterexample: charging the backbone its 300-character floor while it needs 100 cut recent changes
    // to 40 and handed the difference to collaborators above their share.
    const allot = allotHeldSections(1000, sections({ project: 150, limits: 350, backbone: 100, collaborators: 1000, pins: 0, recent: 200 }),
      sections({ backbone: 300, recent: 40 }));
    expect(allot.backbone.allotted).toBe(100); expect(allot.backbone.minimum).toBe(100);
    expect(allot.recent.allotted).toBeCloseTo(100, 9); expect(allot.collaborators.allotted).toBeCloseTo(300, 9);
  });

  test('over many inputs, no section is held below its share-based minimum while another sits above its own', () => {
    let seedValue = 11;
    const random = () => { seedValue = (seedValue * 1103515245 + 12345) % 2147483648; return seedValue / 2147483648; };
    const short = ['backbone', 'collaborators', 'pins', 'recent'] as const;
    let cuts = 0;
    for (let i = 0; i < 4000; i++) {
      const room = Math.round(random() * 30000);
      // Some sections need little or nothing, as real projects do (no pins; a short backbone).
      const need = sections(Object.fromEntries(Object.keys(HELD_SHARES).map(key => [key, random() < 0.25 ? 0 : Math.round(random() * 12000)])));
      // Some summary forms are longer than the full form (short bodies, long summaries).
      const floor = sections(Object.fromEntries(short.map(key => [key, Math.round(need[key] * random() * (random() < 0.2 ? 3 : 0.6))])));
      const allot = allotHeldSections(room, need, floor);
      const base = (key: typeof short[number]) => Math.max(HELD_SHARES[key] * room, Math.min(floor[key], need[key]));
      const below = short.filter(key => allot[key].allotted < Math.min(need[key], base(key)) - 1e-6);
      const above = short.filter(key => allot[key].allotted > base(key) + 1e-6);
      if (below.length) cuts++;
      expect(below.length && above.length ? { i, below, above } : null).toBeNull();
    }
    expect(cuts).toBeGreaterThan(100);
  });
});

describe('CP-stm-088 r2 graded shortening - least important entries first, one at a time, never dropped', () => {
  test('collaborator profiles shorten least recently active in this project first; never active first of all', async () => {
    // CP-stm-126: profiles are per agent:model pair and order least recently assessed first, then by the agent's activity;
    // with no assessments recorded, activity alone decides, as it did for CP-088's per-agent profiles.
    const agents = ['a', 'b', 'c'];
    for (const [i, name] of agents.entries()) {
      seed(10 + i, { type: 'agent_state', section: 'Performance Patterns', subject: `${name}:p/m`, content: 'x'.repeat(3000) });
    }
    session('sa', 'a', '2026-10-02 00:00:00'); session('sc1', 'c', '2026-10-03 00:00:00'); session('sc2', 'c', '2026-10-12 00:00:00');
    session('future', 'b', '2026-10-15 00:00:00'); // after selection: does not count
    expect(Object.fromEntries(readAgentActivity(db, Date.parse(T)))).toEqual({ a: Date.parse('2026-10-02T00:00:00Z'), c: Date.parse('2026-10-12T00:00:00Z') });
    const roster: ConfiguredRoster = { status: 'known', agents: agents.map(name => ({ name, models: ['p/m'], keys: [{ model: 'p/m' }] })) };
    const sets: string[][] = [];
    for (const budget of budgets) {
      const state = await select(budget, roster);
      const short = state.snapshot!.profiles.filter(p => p.representation.kind === 'summary').map(p => p.name);
      sets.push(short);
      expect(state.snapshot!.profiles.map(p => p.name)).toEqual(agents.map(name => `${name}:p/m`)); // shortened profiles stay in place
      const block = formatStateBlock(state);
      for (const name of agents) expect(block).toContain(`Agent: ${name} · m (p) · not yet assessed here`);
      if (short.length) expect(block).toContain(`collaborator profiles: ${short.length} of 3 as summary lines, least recently assessed first`);
    }
    expectPrefixes(sets, ['b:p/m', 'a:p/m', 'c:p/m']);
  });

  test('standing pins shorten least recently changed or rated useful first', async () => {
    const big = 'y'.repeat(3000);
    const old = seed(20, { type: 'guide', priority: 'ALWAYS_LOADED', content: big, created: '2026-09-01 00:00:00' });
    seed(21, { type: 'guide', priority: 'ALWAYS_LOADED', content: big, created: '2026-09-02 00:00:00' });
    seed(22, { type: 'constraint', priority: 'ALWAYS_LOADED', content: big, created: '2026-10-10 00:00:00' });
    db.prepare("INSERT INTO retrieval_feedback(state_entry_id,session_id,useful_score,retrieval_mode,feedback_actor_type,created_at) VALUES (?,?,?,?,'agent',?)")
      .run(old, 's', 0.9, 'search', '2026-10-13 00:00:00'); // recent use outranks an older change
    const sets: string[][] = [];
    for (const budget of budgets) sets.push(summarized((await select(budget)).snapshot!.pins));
    expectPrefixes(sets, ['p:21', 'p:22', 'p:20']);
  });

  test('backbone models shorten least cited by the held model first, then oldest', async () => {
    const big = 'z'.repeat(3000);
    seed(1, { type: 'project_state', section: 'project-status', content: 'Rests on p:30.' });
    seed(30, { type: 'working_model', priority: 'ALWAYS_LOADED', content: big, created: '2026-09-01 00:00:00' });
    seed(31, { type: 'working_model', priority: 'ALWAYS_LOADED', content: big, created: '2026-10-05 00:00:00' });
    seed(32, { type: 'working_model', priority: 'ALWAYS_LOADED', content: big, created: '2026-09-10 00:00:00' });
    const sets: string[][] = [];
    for (const budget of budgets) {
      const state = await select(budget);
      sets.push(summarized(state.snapshot!.backbone));
      expect(state.snapshot!.backbone.map(id)).toEqual(['p:31', 'p:32', 'p:30']); // display order unchanged
    }
    expectPrefixes(sets, ['p:32', 'p:31', 'p:30']);
  });

  test('recent changes keep between 10 and 25 lines and lose their oldest lines first', async () => {
    for (let n = 100; n < 140; n++) seed(n, { created: `2026-10-13 00:${String(n - 100).padStart(2, '0')}:00`, summary: 'w'.repeat(400) });
    const counts = new Set<number>();
    for (const budget of budgets) {
      const state = await select(budget);
      const lines = state.snapshot!.recent;
      expect(lines.length).toBeGreaterThanOrEqual(RECENT_FLOOR); expect(lines.length).toBeLessThanOrEqual(25);
      expect(lines.map(event => event.entry_id)).toEqual(Array.from({ length: lines.length }, (_, i) => `p:${139 - i}`));
      counts.add(lines.length);
    }
    expect([...counts].some(count => count > RECENT_FLOOR && count < 25)).toBe(true);
  });

  test('identity, status and standing decisions never shorten; over their share the footer says so and the metadata records it', async () => {
    seed(1, { type: 'project_state', section: 'project-identity', content: 'i'.repeat(4000) });
    seed(2, { type: 'project_state', section: 'project-status', content: 's'.repeat(4000) });
    for (let n = 3; n < 8; n++) seed(n, { type: 'constraint', section: 'standing-decisions', content: 'l'.repeat(3000), tags: ['origin-user'] });
    seed(40, { type: 'working_model', priority: 'ALWAYS_LOADED', content: 'b'.repeat(3000) });
    const state = await select(3000);
    expect(state.tier_1_content.map(entry => entry.entry_id)).toEqual(['p:1', 'p:2', 'p:3', 'p:4', 'p:5', 'p:6', 'p:7']);
    expect(summarized(state.snapshot!.backbone)).toEqual(['p:40']);
    const accounts = Object.fromEntries(state.metadata.held_sections!.map(a => [a.section, a]));
    expect(accounts.limits.used).toBe(heldSectionLength(state, 'limits') / 4);
    expect(accounts.limits.used).toBeGreaterThan(accounts.limits.minimum);
    expect(state.metadata.standing_decisions_over_share).toBeCloseTo(accounts.limits.used - accounts.limits.minimum, 9);
    const block = formatStateBlock(state);
    // Whole rendered tokens with thousands separators, as the Start fit notice prints them (CP §11.10 follow-up).
    const whole = (value: number) => Math.round(value).toLocaleString('en-US');
    expect(block).toContain(`\nStanding decisions take ${whole(accounts.limits.used)} rendered tokens, more than their minimum share of ` +
      `${whole(accounts.limits.minimum)} (30% of the room planned for sections after the block's opening, footer and notifications); ` +
      'they are never shortened, so other sections give way when the allowance is full.\n');
    const overShareLine = block.split('\n').find(line => line.startsWith('Standing decisions take '))!;
    expect(overShareLine).not.toMatch(/\d\.\d/);
    expect(Math.round(accounts.limits.used)).toBeGreaterThanOrEqual(1000);
    expect(overShareLine).toContain(`take ${Math.floor(Math.round(accounts.limits.used) / 1000)},`);
    expect(block).toMatch(/\nOver the advisory allowance by [\d.]+ rendered tokens\.\n/);
    // Within its share: no line, zero recorded.
    const roomy = await select(100000);
    expect(roomy.metadata.standing_decisions_over_share).toBe(0);
    expect(formatStateBlock(roomy)).not.toContain('Standing decisions take');
  });

  test('the planner measures what is rendered, and a shortened entry stays short only when it could not be restored', async () => {
    for (let n = 50; n < 56; n++) seed(n, { type: 'working_model', priority: 'ALWAYS_LOADED', content: 'q'.repeat(2500) });
    for (let n = 60; n < 66; n++) seed(n, { type: 'guide', priority: 'ALWAYS_LOADED', content: 'r'.repeat(2500) });
    for (const budget of [6000, 4000, 2500]) {
      const state = await select(budget);
      for (const account of state.metadata.held_sections!) expect(account.used).toBe(heldSectionLength(state, account.section) / 4);
      expectFinalInvariant(state);
      expect(state.metadata.held_model_tokens).toBeLessThanOrEqual(budget);
    }
  });

  test('delivery accounting with mixed full and summary profiles: only full bodies are logged, nothing is reinforced', async () => {
    // CP-stm-126: per agent:model pair profiles; with no assessments the most recently active agents keep full profiles.
    const agents = ['ag-1', 'ag-2', 'ag-3', 'ag-4'].map(name => ({ name, models: ['p/m'], keys: [{ model: 'p/m' }] }));
    agents.forEach((agent, i) => {
      seed(80 + i, { type: 'agent_state', section: 'Performance Patterns', subject: `${agent.name}:p/m`, content: `${agent.name} `.repeat(400) });
      session(`s-${i}`, agent.name, `2026-10-1${i} 00:00:00`);
    });
    const credit = () => db.query('SELECT entry_id,access_count,last_accessed_at,storage_strength FROM state_entries ORDER BY id').all();
    const logged = () => db.query<{ entry_id: string; still_in_context: number }, []>(`SELECT s.entry_id, l.still_in_context FROM injection_log l
      JOIN state_entries s ON s.id = l.state_entry_id ORDER BY s.entry_id`).all();
    const before = credit();
    for (const key of ['cp088:mixed-key', null]) {
      db.exec('DELETE FROM injection_log');
      const state = await getContext(db, { session_id: 's', max_tokens: 2200 }, undefined, undefined, undefined,
        { ...CONFIG_DEFAULTS, index_token_budget: 0 }, key ? { noticeKey: key } : undefined, { roster: { status: 'known', agents } });
      const profiles = state.snapshot!.profiles;
      const full = profiles.filter(p => p.representation.kind === 'full').map(p => id(p.representation));
      const summary = profiles.filter(p => p.representation.kind === 'summary').map(p => id(p.representation));
      expect(full.length).toBeGreaterThan(0); expect(summary.length).toBeGreaterThan(0);
      // The most recently active agents keep full profiles.
      expect([...full].sort()).toEqual(['p:83', 'p:82', 'p:81', 'p:80'].slice(0, full.length).sort());
      expect(state.tier_1_content.map(entry => entry.entry_id).sort()).toEqual([...full].sort());
      const rows = logged();
      expect(rows.map(row => row.entry_id)).toEqual([...full].sort());
      if (key) {
        expect(rows.every(row => row.still_in_context === 0)).toBe(true);
        confirmNoticeRows(db, 's', key);
        expect(logged().every(row => row.still_in_context === 1)).toBe(true);
      }
      expect(credit()).toEqual(before);
    }
  });

  test('an entry whose summary line is longer than its full form stays full and costs no more than its full form', async () => {
    seed(1, { type: 'project_state', section: 'project-identity', content: 'i'.repeat(400) });
    seed(70, { type: 'guide', priority: 'ALWAYS_LOADED', content: 'x', summary: 'long summary '.repeat(40) });
    seed(71, { type: 'guide', priority: 'ALWAYS_LOADED', content: 'g'.repeat(3000) });
    const state = await select(1200);
    expect(summarized(state.snapshot!.pins)).toEqual(['p:71']);
    const pins = state.metadata.held_sections!.find(a => a.section === 'pins')!;
    // The floor is the cheapest whole-entry form: p:70 full and p:71 as its summary line, which is what is shown here.
    expect(pins.floor).toBe(pins.used); expect(pins.floor).toBeLessThan(pins.need);
    expectFinalInvariant(state);
  });

  test('over randomized projects, no section is left below its share-based minimum when the room others hold above theirs could restore it', async () => {
    let seedValue = 23;
    const random = () => { seedValue = (seedValue * 1103515245 + 12345) % 2147483648; return seedValue / 2147483648; };
    const agents = Array.from({ length: 6 }, (_, i) => ({ name: `agent-${i}`, models: ['m'] }));
    let shortenedSeen = 0;
    for (let project = 0; project < 40; project++) {
      cleanupDb(db); db = createTestDb().db; seedProjectMeta(db, 'p');
      db.exec("UPDATE project_meta SET value = 'p' WHERE key = 'project_name'");
      db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s','2026-10-14 11:59:00','2026-10-14 11:59:00')");
      const size = (max: number) => 1 + Math.floor(random() * max);
      seed(1, { type: 'project_state', section: 'project-identity', content: 'i'.repeat(size(1500)) });
      seed(2, { type: 'project_state', section: 'project-status', content: 's'.repeat(size(3000)) });
      for (let n = 3; n < 3 + size(8); n++) seed(n, { type: 'constraint', section: 'standing-decisions', content: 'l'.repeat(size(1500)) });
      for (let n = 20; n < 20 + size(5); n++) seed(n, { type: 'working_model', priority: 'ALWAYS_LOADED', content: 'b'.repeat(size(2500)),
        summary: random() < 0.2 ? 'w'.repeat(size(600)) : undefined, created: `2026-10-0${1 + (n % 9)} 00:00:00` });
      for (let n = 30; n < 30 + size(6); n++) seed(n, { type: 'guide', priority: 'ALWAYS_LOADED',
        content: random() < 0.2 ? 'x' : 'g'.repeat(size(2500)), summary: random() < 0.3 ? 'y'.repeat(size(600)) : undefined });
      agents.forEach((agent, i) => {
        seed(40 + i, { type: 'agent_state', section: 'Performance Patterns', subject: agent.name, content: 'a'.repeat(size(2500)) });
        if (random() < 0.7) session(`s-${i}`, agent.name, `2026-10-1${Math.floor(random() * 4)} 0${i}:00:00`);
      });
      for (const budget of [1500, 2000, 2600, 3200, 3800, 4500, 5200, 6000, 7000, 9000]) {
        const state = await select(budget, { status: 'known', agents });
        expectFinalInvariant(state);
        shortenedSeen += state.metadata.held_sections!.filter(a => a.shortened > 0).length;
      }
    }
    expect(shortenedSeen).toBeGreaterThan(10);
  });
});

/**
 * The design invariant on the final representation, with whole entries: a section left below its share-based minimum,
 * whose next shortened entry would fit within that minimum, could not have had it restored even with all the room
 * left unused plus all the room other sections hold above their own minimums.
 */
function expectFinalInvariant(state: InjectionState): void {
  const accounts = state.metadata.held_sections!;
  const of = (key: HeldSection) => accounts.find(a => a.section === key)!;
  const space = of('limits').minimum / HELD_SHARES.limits;
  const shortenable = accounts.filter(a => a.section !== 'project' && a.section !== 'limits');
  const shareMinimum = (a: typeof accounts[number]) => Math.min(a.need, Math.max(a.share * space, a.floor));
  const unused = Math.max(0, space - of('project').used - of('limits').used - shortenable.reduce((t, a) => t + a.used, 0));
  for (const a of shortenable) {
    expect(a.used).toBeLessThanOrEqual(a.need + 1e-9);
    // The restore cost is the section's own measurement: it must be positive and no more than the rest of its full form.
    if (a.shortened) { expect(a.next_restore).toBeGreaterThan(0); expect(a.used + a.next_restore).toBeLessThanOrEqual(a.need + 1e-9); }
    if (!a.shortened || a.used + a.next_restore > shareMinimum(a) + 1e-9) continue;
    const overShare = shortenable.filter(b => b !== a).reduce((t, b) => t + Math.max(0, b.used - shareMinimum(b)), 0);
    expect({ section: a.section, restore: a.next_restore, available: unused + overShare, holds: a.next_restore > unused + overShare + 1e-9 })
      .toMatchObject({ holds: true });
  }
}

describe('CP-stm-088 r2 display fixes', () => {
  test('section names, order statements, cue wording, retired rows, footer lines and counts', async () => {
    seed(1, { type: 'project_state', section: 'project-status', content: 'Status' });
    const replaced = seed(40, { invalid: '2026-10-12 00:00:00' });
    seed(2, { type: 'constraint', section: 'standing-decisions', parent: replaced, created: '2026-10-12 00:00:00',
      content: 'Limit. [p:40 · checked 2026-10-11T00:00Z] [other:9 · checked 2026-10-11T00:00Z]' });
    seed(3, { type: 'working_model', priority: 'ALWAYS_LOADED' });
    seed(4, { type: 'guide', priority: 'ALWAYS_LOADED' });
    seed(5, { invalid: '2026-10-13 00:00:00', summary: 'Old claim' });
    seed(6, { type: 'agent_state', section: 'Session Performance', priority: 'ARCHIVE' });
    seed(7, { type: 'agent_state', section: 'Session Performance' });
    const state = await select(100000, { status: 'known', agents: [{ name: 'x', models: ['a: p/m (variant max)'] }] });
    const block = formatStateBlock(state);
    expect(state.snapshot!.limits[0].source_checks).toEqual([
      'Source check: p:40 — source superseded by this entry',
      "Source check: other:9 — another project's entry, not rechecked at session start",
    ]);
    expect(block).toContain("at session start: its status, standing decisions and limits, how it works, its collaborators, entries kept in view, and recent changes. Read any listed ID with sams_get_state, another project's included; search with sams_search.");
    expect(block).toContain('each with its scope and source, listed oldest first. Each comes from');
    expect(block).toContain('\n\n## How the project works\nMost recently changed first.\n\n### p:3 · ');
    expect(block).toContain('\n\n## Kept in view\n### p:4 · ');
    expect(block).not.toContain('Standing pins');
    expect(block).toMatch(/· invalidated ×2 · p:5 Title 5 \(observation\) — summary when retired: Old claim\n/);
    expect(block).toContain('**x**\n- a: p/m (variant max)'); // CP-stm-126: each roster agent heads its block; without structured keys, no card
    expect(block).toContain('Session Performance records (assessments of single sessions): 2;');
    expect(block).toMatch(/\(These \d+ lines show the most recently changed entries, each entry once with any replaced versions counted, back to \d{4}-\d{2}-\d{2}; \d+ entries changed in the last 7 days\.\)/);
    expect(block).toContain('\nStatus is shown unless it is asserted or verified; confidence is shown unless it is 0.8.\n');
    const kinds = /Current entries by kind, not counting archived entries or Session Performance records: (.+)\.\n/.exec(block)![1];
    expect(kinds).not.toContain('agent_state'); // the only agent_state rows are Session Performance records
    expect(block).toMatch(/^\*End of SAMS snapshot: [\d.]+ rendered tokens \(characters ÷ 4\)\. Everything except the index: [\d.]+ of 100000 \(advisory; any overage is stated below\)\. Index: 0\.00 of 0 \(firm\)\.\*$/m);
  });
});
