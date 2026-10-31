/**
 * CP-stm-114 I1 (redesign 1, F1): the search page phase's memo (src/read/search-page-memo.ts). A computation-only revision, so
 * every check compares output with the unmemoised path: the page rows (every field, provenance and successor included), the
 * sink (lane entries and spans, windows, counts), the presentation facts (cited-not-current items) and the rendered text.
 * Three groups: (1) warm against reference on a world with long supersession chains, a real merge, a cycle, a branch, a
 * dead end and a citer; (2) freshness after every kind of write, each with a confusable stale negative (the memo's own
 * 'stale-control' seam must give a DIFFERENT page, so the equality checks can see staleness) and the lineage-only writes the token
 * does not see; (3) the edge cases (transaction, reopened handle, TEMP shadow, counter-reset attempts, no token, capacity,
 * eviction); plus a differential check of the three read seams on random graphs.
 * Author: Assistant-Sonnet (ses_e6e2c20c5ffeMeGlRcnYSUXIHM) 2026-10-31T07:53-05:00
 * Edited by: Assistant-Sonnet (ses_e6dc372b6ffeF3Y83tirtHXIS2) 2026-10-31T09:02-05:00 - audit S2: the replay test now has to succeed, show the replay route and show no memo use
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { findReplacement, findReplacements } from '../../src/core/replacement.js';
import { searchStateProject, type EntryPresentationFacts } from '../../src/read/search.js';
import { citedCurrencyFields, citedCurrencyNoteClauses, citedNotCurrent } from '../../src/read/cited-currency.js';
import { OWL_CORPUS, owlCorpusReset, type OwlCorpusMode } from '../../src/read/search-owl-corpus.js';
import { PAGE_MEMO, pageMemoFor, pageMemoReset, pageMemoSizeOf, type PageMemoMode } from '../../src/read/search-page-memo.js';
import { findLatestSearchSuccessor } from '../../src/read/search-successor.js';
import { owlEntryModel, OWL_ALL_ON, validateOwlParams } from '../../src/read/search-owl.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { presentSearchPage } from '../../src/plugin/search-page.js';
import { mergeEntries, supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import type { MergeInput, SessionContext, SupersedeInput, UpdateInput, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const UUID = 'c1140000-0000-4000-8000-0000000000d1', NAME = 'pgm';
const CTX = { session_index: 25, current_phase: null, project_id: NAME, project_uuid: UUID };
const WRITER: SessionContext = {
  session_id: 'ses_cp114_pagememo', project_path: 'cp114-pagememo', session_index: 7, session_injected: true, agent_name: 'cp114-pagememo',
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-31T08:00:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const PARAMS = validateOwlParams({ lambda: 0.135, c0: 0.15, wP: 1, sigmaFloor: null, t: 0.38, reference: { mu: 0.36, sigma: 0.058 }, switches: { ...OWL_ALL_ON } });
/** Every fixture row that matters holds 'zephyr' and 'roadmap'; the fillers hold neither word together. */
const Q = 'zephyr roadmap';
const LORE = 'routine filler text about meetings and schedules. '.repeat(3);
const rev = (k: number) => `Zephyr roadmap revision ${k}: the zephyr roadmap for the quillon gantry. ${LORE}`;
const num = (id: string) => id.split(':').at(-1)!;
const show = (id: string) => `${NAME}:${num(id)}`;

let dir = '', base = '', path = '', nScen = 0;
function fresh(): void { path = join(dir, `s${++nScen}.db`); const b = new Database(base, { readonly: true }); b.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`); b.close(); }
function open(readonly = false): Database {
  const db = new Database(path, readonly ? { readonly: true } : { create: true });
  if (!readonly) { db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA busy_timeout = 5000'); }
  return db;
}
const resetAll = () => { owlCorpusReset(); pageMemoReset(); };
const h = (s: string) => { let x = 2166136261; for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619) >>> 0; return x / 4294967296; };
/** Test vectors that follow the CURRENT row text (as production vectors follow content). */
function vectorsFor(db: Database, query: string) {
  const text = (id: number) => db.query<any, [number]>('SELECT entry_id, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries WHERE id = ?').get(id);
  return {
    space: 'test',
    leadCosines(rows: readonly { id: number }[]) { const m = new Map<number, number>(); for (const r of rows) { const t = text(r.id); m.set(r.id, 0.25 + 0.25 * h(`${query}|${t.title}|${t.content.slice(0, 64)}`)); } return m; },
    pieceCosines(rows: readonly { id: number }[]) {
      const m = new Map<number, number[]>();
      for (const r of rows) {
        const t = text(r.id), n = owlEntryModel({ entry_id: t.entry_id, title: t.title, summary: t.compact_summary, subject: t.subject_id, section: t.section, tags: t.tags, triggers: t.triggers, content: t.content }, NAME).spans.length;
        if (n >= 2) m.set(r.id, Array.from({ length: n }, (_, k) => 0.25 + 0.3 * h(`${query}|${r.id}|${k}|${t.content.length}`)));
      }
      return m;
    },
  };
}

interface RunOpts { memo?: PageMemoMode; corpus?: OwlCorpusMode; tuning?: Record<string, unknown> }
/**
 * One OWL search, everything the delivery carries: page rows, sink (lane, windows, counts), presentation facts and the rendered
 * page text. `staleness_days` (wall-clock) is blanked before both the comparison and the rendering.
 */
async function run(db: Database, query: string, extra: Record<string, unknown> = {}, o: RunOpts = {}): Promise<string> {
  PAGE_MEMO.mode = o.memo ?? 'on'; OWL_CORPUS.mode = o.corpus ?? 'token';
  try {
    const presentation = new Map<string, EntryPresentationFacts>();
    let sink: any = null;
    const res = await searchStateProject(db, { query, max_results: 40, include_archived: true, ...extra } as any, null, CTX, true, null, undefined, undefined,
      { family: 'b2c', owl: { params: PARAMS, vectors: vectorsFor(db, query) as any, sink: (s: unknown) => { sink = s; } }, ...o.tuning } as any, { presentation });
    const rows = res.results.map((r: any) => ({ ...r, staleness_days: 0 }));
    const facts = [...presentation].sort(([a], [b]) => (a < b ? -1 : 1));
    const page = presentSearchPage({ results: rows, total_matches: res.total_matches } as any, {
      query, route: 'ranked', offset: 0, facts: presentation, budget: 51_200, fullMax: 16_384, noteClauses: citedCurrencyNoteClauses,
      owl: { passages: new Map((sink?.page_windows ?? []).map((w: any) => [w.entry_id, { start: w.start, end: w.end }])), lane: sink?.lane ?? [], laneLabel: 'Also relevant' },
    });
    return JSON.stringify({ rows, total: res.total_matches, sink, facts, rendered: formatSearchOutputText(page.value), delivered: page.returnedRows.length });
  } finally { PAGE_MEMO.mode = 'on'; OWL_CORPUS.mode = 'token'; }
}
const parsed = (out: string) => JSON.parse(out) as { rows: any[]; facts: [string, any][]; rendered: string; total: number; sink: any; delivered: number };
const rowOf = (out: string, id: string) => parsed(out).rows.find(r => r.entry_id === id);
const citedOf = (out: string, id: string): any[] | undefined => parsed(out).facts.find(([k]) => k === id)?.[1]?.cited?.cited_not_current;

async function create(db: Database, title: string, content: string, extra: Partial<WriteInput> = {}): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title, content, ...extra } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: ${out.action}`);
  return out.entry_id;
}
async function supersede(db: Database, entryId: string, content: string): Promise<string> {
  const out = await supersedeEntry(db, { entry_id: entryId, new_content: content, reason: 'cp114 i1 test' } as SupersedeInput, null, WRITER);
  return out.new_entry_id;
}
const versionOf = (db: Database, entryId: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;
async function update(db: Database, entryId: string, over: Partial<UpdateInput>) {
  await updateEntry(db, { entry_id: entryId, version: versionOf(db, entryId), reason: 'cp114 i1 test', ...over } as UpdateInput, null, WRITER);
}
const archive = (db: Database, entryId: string) => { db.query("UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(entryId); };
const link = (db: Database, child: string, parent: string) => { db.query('UPDATE state_entries SET supersedes_id = (SELECT id FROM state_entries WHERE entry_id = ?) WHERE entry_id = ?').run(parent, child); };

/** The fixture's named rows. */
const W = { chain: [] as string[], head: '', chain2: [] as string[], m1: '', m2: '', merged: '', retired: '', ruled: '', current: '', citer: '',
  cyc: [] as string[], branchRoot: '', branchKids: [] as string[], dead: '' };

beforeAll(async () => {
  dir = createIsolatedTestDir('cp114-page-memo'); mkdirSync(join(dir, '.state'), { recursive: true }); base = join(dir, '.state', 'sams.db'); path = base;
  const db = open(); applySchema(db);
  for (const [k, v] of [['project_id', NAME], ['project_uuid', UUID], ['project_name', NAME], ['entry_sequence', '0'], ['session_counter', '25']]) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k, v);
  for (let i = 0; i < 20; i++) await create(db, `Filler ${i} ledger`, `Short note ${i}: meetings about the harbour and schedules${i % 4 === 0 ? ', and the roadmap' : ''}.`);
  // a long supersession chain: 13 versions, 12 of them archived with the head as their current successor
  W.chain.push(await create(db, 'Zephyr roadmap', rev(0)));
  for (let k = 1; k <= 12; k++) W.chain.push(await supersede(db, W.chain[k - 1]!, rev(k)));
  W.head = W.chain[12]!;
  W.chain2.push(await create(db, 'Zephyr ledger roadmap', 'Zephyr roadmap ledger, first. ' + LORE));
  for (let k = 1; k <= 2; k++) W.chain2.push(await supersede(db, W.chain2[k - 1]!, `Zephyr roadmap ledger, revision ${k}. ${LORE}`));
  // a real merge: two archived sources whose successor is found through lineage and the audit witness
  W.m1 = await create(db, 'Zephyr merge source one', 'Zephyr roadmap merge source one. ' + LORE);
  W.m2 = await create(db, 'Zephyr merge source two', 'Zephyr roadmap merge source two. ' + LORE);
  W.merged = (await mergeEntries(db, { source_entry_ids: [W.m1, W.m2], content: 'Zephyr roadmap merged from two sources. ' + LORE } as MergeInput, null, WRITER)).new_entry_id;
  W.retired = await create(db, 'Zephyr retired note', 'Zephyr roadmap retired note. ' + LORE); archive(db, W.retired);
  W.ruled = await create(db, 'Zephyr hypothesis', 'Zephyr roadmap hypothesis. ' + LORE); db.query("UPDATE state_entries SET epistemic_status = 'eliminated' WHERE entry_id = ?").run(W.ruled);
  W.current = await create(db, 'Zephyr current note', 'Zephyr roadmap current note. ' + LORE);
  // the data model allows what the write paths never make: a supersession cycle, a branch, a dead end
  for (const s of ['a', 'b', 'c']) { const id = await create(db, `Zephyr cycle ${s}`, `Zephyr roadmap cycle ${s}. ` + LORE); archive(db, id); W.cyc.push(id); }
  link(db, W.cyc[1]!, W.cyc[0]!); link(db, W.cyc[2]!, W.cyc[1]!); link(db, W.cyc[0]!, W.cyc[2]!);
  W.branchRoot = await create(db, 'Zephyr branch root', 'Zephyr roadmap branch root. ' + LORE); archive(db, W.branchRoot);
  for (const s of ['one', 'two']) { const id = await create(db, `Zephyr branch ${s}`, `Zephyr roadmap branch ${s}. ` + LORE); link(db, id, W.branchRoot); W.branchKids.push(id); }
  W.dead = await create(db, 'Zephyr dead end', 'Zephyr roadmap dead end. ' + LORE); archive(db, W.dead);
  // the citer: an old chain version, the head, a merged source, a retired entry, a ruled-out entry, a current entry, an ID never made,
  // a cycle member, a branch root, a dead end, a repeat, and its own ID
  W.citer = await create(db, 'Zephyr index', 'Zephyr roadmap index placeholder.');
  const text = `Zephyr roadmap index. Old ${NAME}:${num(W.chain[3]!)}; head ${NAME}:${num(W.head)}; merged ${NAME}:${num(W.m1)}; ${NAME}:${num(W.retired)}; ${NAME}:${num(W.ruled)}; `
    + `current ${NAME}:${num(W.current)}; never made ${NAME}:99999; cycle ${NAME}:${num(W.cyc[0]!)}; branch ${NAME}:${num(W.branchRoot)}; dead ${NAME}:${num(W.dead)}; `
    + `again ${NAME}:${num(W.chain[3]!)}; itself ${NAME}:${num(W.citer)}. ${LORE}`;
  await update(db, W.citer, { content: text });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
});
afterAll(() => { resetAll(); try { rmSync(dir, { recursive: true, force: true }); } catch { /* isolation root cleanup is best effort */ } });

/** What the citer's list holds on the base world, in first-citation order. */
function baseCited(): any[] {
  const n = (id: string) => ({ id: show(id) });
  return [
    { ...n(W.chain[3]!), state: 'superseded', current_successor: show(W.head) },
    { ...n(W.m1), state: 'merged', current_successor: show(W.merged) },
    { ...n(W.retired), state: 'retired', current_successor: null },
    { ...n(W.ruled), state: 'ruled_out', current_successor: null },
    { id: `${NAME}:99999`, state: 'not_found', current_successor: null },
    { ...n(W.cyc[0]!), state: 'replaced', current_successor: null },
    { ...n(W.branchRoot), state: 'superseded', current_successor: show(W.branchKids[1]!) },
    { ...n(W.dead), state: 'retired', current_successor: null },
  ];
}

describe('CP114 I1 page memo: warm against reference', () => {
  test('cold and warm memo equal memo off and the uncached path (rows, provenance, lane, windows, facts, rendered text), and the warm call is all hits', async () => {
    fresh(); const db = open(); resetAll();
    const uncached = await run(db, Q, {}, { corpus: 'off' });
    const memoOff = await run(db, Q, {}, { memo: 'off' });
    expect(PAGE_MEMO.stats.views).toBe(0);
    const cold = await run(db, Q);
    expect(PAGE_MEMO.stats.views).toBe(1);
    expect(PAGE_MEMO.stats.misses).toBeGreaterThan(50);
    const s0 = { ...PAGE_MEMO.stats };
    const warm = await run(db, Q);
    expect(memoOff).toBe(uncached);
    expect(cold).toBe(memoOff);
    expect(warm).toBe(memoOff);
    expect(PAGE_MEMO.stats.misses).toBe(s0.misses);
    expect(PAGE_MEMO.stats.hits).toBeGreaterThan(s0.hits + 50);
    // the compared output is substantive: archived rows with their successors, a merged source, the unresolvable shapes, the citer's list
    for (const id of W.chain.slice(0, 12)) expect(rowOf(warm, id).superseded_by).toBe(W.head);
    expect(rowOf(warm, W.head).superseded_by).toBeUndefined();
    for (const id of [W.m1, W.m2]) expect(rowOf(warm, id).superseded_by).toBe(W.merged);
    for (const id of [...W.cyc, W.branchRoot, W.dead, W.retired]) { expect(rowOf(warm, id).invalid_at).toBeTruthy(); expect(rowOf(warm, id).superseded_by).toBeUndefined(); }
    expect(citedOf(warm, W.citer)).toEqual(baseCited());
    expect(parsed(warm).rendered).toContain('cited_not_current');
    expect(parsed(warm).delivered).toBeGreaterThan(30);
    db.close();
  });

  test('the same on a filtered call, a default (no archived) call and an exact-route query', async () => {
    fresh(); const db = open(); resetAll();
    for (const [q, extra] of [[Q, { type: 'observation' }], [Q, { include_archived: false }], ['zephyr', { max_results: 5 }], [`${NAME}:${num(W.chain[3]!)}`, {}], ['"Zephyr roadmap merged"', {}]] as [string, Record<string, unknown>][]) {
      const ref = await run(db, q, extra, { memo: 'off' });
      expect(await run(db, q, extra)).toBe(ref);
      expect(await run(db, q, extra)).toBe(ref);
      expect(await run(db, q, extra, { corpus: 'off' })).toBe(ref);
    }
    db.close();
  });

  test('a second connection and a read-only reopened handle start with an empty memo of their own and give the same page', async () => {
    fresh(); const a = open(); resetAll();
    const ref = await run(a, Q, {}, { memo: 'off' });
    await run(a, Q); await run(a, Q);
    const sizeA = pageMemoSizeOf(a);
    expect(sizeA).toBeGreaterThan(50);
    for (const b of [open(), open(true)]) {
      const m0 = { ...PAGE_MEMO.stats };
      expect(pageMemoSizeOf(b)).toBe(0);
      expect(await run(b, Q)).toBe(ref); // cold: the handle has its own token (the TEMP objects need no write access to main) and an empty memo
      const m1 = { ...PAGE_MEMO.stats };
      expect(m1.views).toBe(m0.views + 1);
      expect(m1.misses).toBeGreaterThan(m0.misses + 50);
      expect(await run(b, Q)).toBe(ref);
      expect(PAGE_MEMO.stats.misses).toBe(m1.misses);
      b.close();
    }
    expect(pageMemoSizeOf(a)).toBe(sizeA); // a's memo is untouched by the others
    a.close();
  });
});

/**
 * One freshness scenario: warm the memo, apply the write (by the same connection, or by another), then search. The memo-on page
 * must equal the memo-off page; the page must have changed; the stale-control page must differ from the memo-off page when the
 * write touches a fact the memo holds (`discriminating`).
 */
async function scenario(write: (w: Database) => Promise<void> | void, o: { other?: boolean; discriminating?: boolean; extra?: Record<string, unknown> } = {}) {
  fresh();
  const reader = open(), writer = o.other ? open() : reader;
  resetAll();
  const before = await run(reader, Q, o.extra);
  expect(await run(reader, Q, o.extra)).toBe(before);
  expect(PAGE_MEMO.stats.hits).toBeGreaterThan(50);
  await write(writer);
  const ref = await run(reader, Q, o.extra, { memo: 'off' });
  expect(ref).not.toBe(before); // the write changes the page (a real positive)
  expect(await run(reader, Q, o.extra, { corpus: 'off' })).toBe(ref);
  const resets0 = PAGE_MEMO.stats.resets;
  const stale = await run(reader, Q, o.extra, { memo: 'stale-control' });
  expect(PAGE_MEMO.stats.resets).toBe(resets0); // the control never invalidates
  const on = await run(reader, Q, o.extra);
  expect(on).toBe(ref);
  expect(PAGE_MEMO.stats.resets).toBe(resets0 + 1); // the token moved, the whole memo was dropped once
  if (o.discriminating !== false) expect(stale).not.toBe(ref);
  expect(await run(reader, Q, o.extra)).toBe(ref); // and it is warm again
  if (writer !== reader) writer.close();
  reader.close();
  return { before, ref, stale };
}

for (const other of [false, true]) describe(`CP114 I1 page memo: freshness after writes by ${other ? 'another connection' : 'the same connection'}`, () => {
  test('supersede: a new head appears and every old version\'s successor changes (page rows and the citer\'s list)', async () => {
    let newHead = '';
    const { ref, stale } = await scenario(async w => { newHead = await supersede(w, W.head, rev(13)); }, { other });
    for (const id of W.chain.slice(0, 12)) expect(rowOf(ref, id).superseded_by).toBe(newHead);
    expect(rowOf(ref, W.head).superseded_by).toBe(newHead);
    expect(rowOf(ref, newHead).superseded_by).toBeUndefined();
    expect(citedOf(ref, W.citer)![0]).toEqual({ id: show(W.chain[3]!), state: 'superseded', current_successor: show(newHead) });
    // the stale page keeps the old head as the old versions' tip, and the head as current
    expect(rowOf(stale, W.chain[0]!).superseded_by).toBe(W.head);
    expect(citedOf(stale, W.citer)![0].current_successor).toBe(show(W.head));
  });

  test('archive without replacement: a cited current entry becomes a retired item; the chain head archived leaves its versions without a successor', async () => {
    const one = await scenario(w => { archive(w, W.current); }, { other });
    expect(citedOf(one.ref, W.citer)!.some(i => i.id === show(W.current) && i.state === 'retired')).toBe(true);
    expect(citedOf(one.stale, W.citer)!.some(i => i.id === show(W.current))).toBe(false);
    const two = await scenario(w => { archive(w, W.head); }, { other });
    for (const id of W.chain.slice(0, 12)) expect(rowOf(two.ref, id).superseded_by).toBeUndefined();
    expect(citedOf(two.ref, W.citer)![0]).toEqual({ id: show(W.chain[3]!), state: 'replaced', current_successor: null });
    expect(rowOf(two.stale, W.chain[0]!).superseded_by).toBe(W.head);
  });

  test('status change: a cited entry set to eliminated becomes a ruled_out item (the status is read in the address fact)', async () => {
    const { ref, stale } = await scenario(w => update(w, W.current, { epistemic_status: 'eliminated' }), { other });
    expect(citedOf(ref, W.citer)!.find(i => i.id === show(W.current))).toEqual({ id: show(W.current), state: 'ruled_out', current_successor: null });
    expect(citedOf(stale, W.citer)!.some(i => i.id === show(W.current))).toBe(false);
  });

  test('citation-target change: a cited current entry superseded, then its successor superseded in turn', async () => {
    let first = '';
    const one = await scenario(async w => { first = await supersede(w, W.current, 'Zephyr roadmap current note, second. ' + LORE); }, { other });
    expect(citedOf(one.ref, W.citer)!.find(i => i.id === show(W.current))).toEqual({ id: show(W.current), state: 'superseded', current_successor: show(first) });
    expect(citedOf(one.stale, W.citer)!.some(i => i.id === show(W.current))).toBe(false);
    // a cited ARCHIVED entry whose chain grows: its item's successor moves
    const two = await scenario(async w => { await supersede(w, W.branchKids[1]!, 'Zephyr roadmap branch two, revised. ' + LORE); }, { other });
    expect(citedOf(two.ref, W.citer)!.find(i => i.id === show(W.branchRoot))!.current_successor).not.toBe(show(W.branchKids[1]!));
    expect(citedOf(two.stale, W.citer)!.find(i => i.id === show(W.branchRoot))!.current_successor).toBe(show(W.branchKids[1]!));
  });

  test('the citer itself changes (same length: two references swapped, so the cited order flips): its cited numbers are rescanned', async () => {
    // The swap keeps the content length, so the memo's length guard cannot catch it: only the token does (the stale control shows it).
    const swap = (w: Database) => {
      const content = w.query<{ content: string }, [string]>('SELECT content FROM state_entries WHERE entry_id = ?').get(W.citer)!.content;
      const a = `${NAME}:${num(W.retired)};`, b = `${NAME}:${num(W.dead)};`;
      expect(content).toContain(a); expect(content).toContain(b);
      return update(w, W.citer, { content: content.replace(a, '@@A@@').replace(b, a).replace('@@A@@', b) });
    };
    const { before, ref, stale } = await scenario(swap, { other });
    const ids = (out: string) => citedOf(out, W.citer)!.map(i => i.id);
    expect(ids(before).indexOf(show(W.retired))).toBeLessThan(ids(before).indexOf(show(W.dead)));
    expect(ids(ref).indexOf(show(W.dead))).toBeLessThan(ids(ref).indexOf(show(W.retired)));
    expect(ids(stale)).toEqual(ids(before));
  });
});

describe('CP114 I1 page memo: writes the token does not see (lineage and audit) stay exact because they are read live', () => {
  test('the audit witness of a merge edited on the same connection: the source loses its successor, the memo stays valid and hits', async () => {
    fresh(); const db = open(); resetAll();
    const before = await run(db, Q);
    expect(rowOf(before, W.m1).superseded_by).toBe(W.merged);
    await run(db, Q);
    const hits0 = PAGE_MEMO.stats.hits, resets0 = PAGE_MEMO.stats.resets;
    db.query("UPDATE write_audit_log SET decision_reason = ? WHERE action = 'DELETE' AND target_state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)").run(`Merged into ${W.merged} (confusable suffix)`, W.m1);
    const ref = await run(db, Q, {}, { memo: 'off' });
    expect(rowOf(ref, W.m1).superseded_by).toBeUndefined();
    expect(await run(db, Q)).toBe(ref);
    expect(PAGE_MEMO.stats.resets).toBe(resets0); // the token did not move: only state_entries writes move it
    expect(PAGE_MEMO.stats.hits).toBeGreaterThan(hits0 + 50);
    db.close();
  });

  test('the lineage row of a merged source deleted: the page row loses its successor and the cited item turns retired, with the memo valid throughout', async () => {
    fresh(); const db = open(); resetAll();
    await run(db, Q); await run(db, Q);
    const hits0 = PAGE_MEMO.stats.hits, resets0 = PAGE_MEMO.stats.resets;
    db.query('DELETE FROM state_lineage WHERE source_state_entry_id = (SELECT id FROM state_entries WHERE entry_id = ?)').run(W.m1);
    const ref = await run(db, Q, {}, { memo: 'off' });
    expect(rowOf(ref, W.m1).superseded_by).toBeUndefined();
    expect(citedOf(ref, W.citer)!.find(i => i.id === show(W.m1))).toEqual({ id: show(W.m1), state: 'retired', current_successor: null });
    expect(await run(db, Q)).toBe(ref);
    expect(await run(db, Q, {}, { corpus: 'off' })).toBe(ref);
    expect(PAGE_MEMO.stats.resets).toBe(resets0);
    expect(PAGE_MEMO.stats.hits).toBeGreaterThan(hits0 + 50);
    db.close();
  });
});

describe('CP114 I1 page memo: edge cases', () => {
  test('inside a caller transaction: no memo is used or filled; after ROLLBACK the memo is valid and the page is the pre-transaction page', async () => {
    fresh(); const db = open(); resetAll();
    const ref0 = await run(db, Q, {}, { memo: 'off' });
    await run(db, Q);
    const size = pageMemoSizeOf(db), v0 = PAGE_MEMO.stats.views;
    db.exec('BEGIN');
    archive(db, W.head);
    const inside = await run(db, Q, {}, { memo: 'off' });
    expect(inside).not.toBe(ref0);
    expect(await run(db, Q)).toBe(inside); // sees its own uncommitted write, as the uncached path does
    expect(PAGE_MEMO.stats.views).toBe(v0); // and used no memo
    expect(pageMemoSizeOf(db)).toBe(size);
    db.exec('ROLLBACK');
    const s1 = { ...PAGE_MEMO.stats };
    expect(await run(db, Q)).toBe(ref0);
    expect(PAGE_MEMO.stats.misses).toBe(s1.misses); // the rolled-back counter returned to its value: the memo from before still serves
    db.exec('BEGIN'); db.exec('SAVEPOINT s'); archive(db, W.head); db.exec('ROLLBACK TO s'); db.exec('RELEASE s');
    expect(await run(db, Q)).toBe(ref0); // still inside the outer transaction: no memo
    db.exec('COMMIT');
    db.query('UPDATE state_entries SET title = ? WHERE entry_id = ?').run('Zephyr current note, retitled', W.current);
    expect(await run(db, Q)).toBe(await run(db, Q, {}, { memo: 'off' }));
    db.close();
  });

  test('a TEMP table or view named state_entries (any case) shadows the table: no memo for the call, the page equals the uncached path', async () => {
    for (const spelling of ['state_entries', 'STATE_ENTRIES', 'State_Entries']) for (const kind of ['table', 'view'] as const) {
      fresh(); const db = open(); resetAll();
      await run(db, Q);
      if (kind === 'table') db.exec(`CREATE TEMP TABLE ${spelling} AS SELECT * FROM main.state_entries`);
      else { db.exec('CREATE TEMP TABLE shadow_rows AS SELECT * FROM main.state_entries'); db.exec(`CREATE TEMP VIEW ${spelling} AS SELECT * FROM temp.shadow_rows`); }
      const target = kind === 'table' ? `temp.${spelling}` : 'temp.shadow_rows';
      db.query(`UPDATE ${target} SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = ?`).run(W.head);
      const v0 = PAGE_MEMO.stats.views;
      const ref = await run(db, Q, {}, { memo: 'off' });
      expect(await run(db, Q)).toBe(ref);
      expect(await run(db, Q, {}, { corpus: 'off' })).toBe(ref);
      expect(PAGE_MEMO.stats.views).toBe(v0);
      db.close();
    }
  });

  test('counter-reset attempts (R2b A1): a reset is refused; a guard dropped, a write, a reset and the guard recreated move the token; the page follows', async () => {
    fresh(); const db = open(); resetAll();
    const before = await run(db, Q); await run(db, Q);
    const g0 = db.query<{ g: number }, []>('SELECT g FROM temp.sams_owl114_gen').get()!.g;
    db.query("UPDATE main.state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = ?").run(W.current);
    expect(() => db.exec(`UPDATE temp.sams_owl114_gen SET g = ${g0}`)).toThrow();
    expect(() => db.exec('DELETE FROM temp.sams_owl114_gen')).toThrow();
    const ref = await run(db, Q, {}, { memo: 'off' });
    expect(ref).not.toBe(before);
    expect(await run(db, Q)).toBe(ref);
    // the guard dropped, a write the counter never sees... then the counter reset and the guard recreated, all between calls
    const g1 = db.query<{ g: number }, []>('SELECT g FROM temp.sams_owl114_gen').get()!.g;
    db.exec('DROP TRIGGER temp.sams_owl114_gen_upd');
    db.query("UPDATE main.state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = ?").run(W.head);
    db.exec(`UPDATE temp.sams_owl114_gen SET g = ${g1}`);
    db.exec("CREATE TEMP TRIGGER sams_owl114_gen_upd BEFORE UPDATE ON sams_owl114_gen WHEN NEW.g IS NOT OLD.g + 1 BEGIN SELECT RAISE(ABORT, 'reserved: sams_owl114_gen'); END;");
    const ref2 = await run(db, Q, {}, { memo: 'off' });
    expect(ref2).not.toBe(ref);
    const resets0 = PAGE_MEMO.stats.resets;
    expect(await run(db, Q)).toBe(ref2);
    expect(PAGE_MEMO.stats.resets).toBe(resets0 + 1);
    db.close();
  });

  test('no token (reserved TEMP objects created by other code first): no memo, the original code, the page follows writes', async () => {
    fresh(); const db = open(); resetAll();
    db.exec('CREATE TEMP TABLE sams_owl114_gen (g INTEGER NOT NULL); INSERT INTO sams_owl114_gen (g) VALUES (0);');
    const before = await run(db, Q, {}, { memo: 'off' });
    expect(await run(db, Q)).toBe(before);
    db.query("UPDATE main.state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = ?").run(W.head);
    const ref = await run(db, Q, {}, { memo: 'off' });
    expect(ref).not.toBe(before);
    expect(await run(db, Q)).toBe(ref);
    expect(PAGE_MEMO.stats.views).toBe(0);
    expect(pageMemoSizeOf(db)).toBe(0);
    expect(OWL_CORPUS.stats.tokenless).toBeGreaterThan(0);
    // and the corpus modes without a token ('validate', 'off'): no memo either
    for (const corpus of ['validate', 'off'] as const) expect(await run(db, Q, {}, { corpus })).toBe(ref);
    expect(PAGE_MEMO.stats.views).toBe(0);
    db.close();
  });

  test('corpus mode validate or off gives no token: no memo, equal pages', async () => {
    fresh(); const db = open(); resetAll();
    const ref = await run(db, Q, {}, { memo: 'off' });
    for (const corpus of ['validate', 'off'] as const) { expect(await run(db, Q, {}, { corpus })).toBe(ref); expect(await run(db, Q, {}, { corpus })).toBe(ref); }
    expect(PAGE_MEMO.stats.views).toBe(0);
    db.close();
  });

  /**
   * Replay (asOf) gets no memo: search.ts builds no corpus call under replay, and the memo view is made only from a corpus call's token.
   * Nothing below is caught, so a replay that THROWS fails these tests. A thrown error is not the only way to fail quietly, though:
   * a fault inside the B2c evaluation is swallowed into the L1 fallback (a page, no exception, and no memo use either), so each test
   * also needs the trace to show that the call ran the replay route AND the B2c/OWL page phase, where a memo view would be made.
   * The bound lies after every fixture write, so the replay reads the stored state and the page it must deliver is known: the
   * ordinary call's rows, sink and presentation facts, except the cited-currency facts, which replay suppresses (currency there
   * would be today's, not the replayed). The measure of memo use is checked against an ordinary call (the same counters DO move there).
   */
  describe('replay (asOf)', () => {
    const asOf = '2040-01-01T00:00:00.000Z';
    async function traced(db: Database, tuning: Record<string, unknown>, o: RunOpts = {}) {
      let trace: any = null;
      const out = await run(db, Q, {}, { ...o, tuning: { ...tuning, trace: (t: unknown) => { trace = t; } } });
      return { out, trace };
    }
    const replayed = (db: Database, o: RunOpts = {}) => traced(db, { asOf }, o);
    const memoUse = (db: Database) => ({ ...PAGE_MEMO.stats, size: pageMemoSizeOf(db) });
    function expectReplayRan(db: Database, r: { out: string; trace: any }) {
      expect(r.trace).not.toBeNull();
      expect(r.trace.as_of).toBe(asOf); // the bound it was asked for ...
      expect(r.trace.reconstruction.entries_created_by_as_of).toBe(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_entries').get()!.n); // ... reconstructed for every row
      expect(r.trace.gathering).toMatchObject({ applied: 'exhaustive', complete: true, degraded_reason: null }); // B2c, not the L1 fallback
      expect(r.trace.owl).toBeDefined(); // the OWL page phase ran
      expect(parsed(r.out).delivered).toBeGreaterThan(30);
      expect(citedOf(r.out, W.citer)).toBeUndefined(); // the citer is on the page with real citations, and replay delivers no currency for them
      for (const id of W.chain.slice(0, 12)) expect(rowOf(r.out, id).superseded_by).toBe(W.head); // while its successor walks ran (live, under replay)
    }

    test('a cold connection: the replay succeeds on the replay route, and no memo view is made, read or filled', async () => {
      fresh(); const db = open(); resetAll();
      const r = await replayed(db);
      expectReplayRan(db, r);
      expect(memoUse(db)).toEqual({ views: 0, resets: 0, evictions: 0, hits: 0, misses: 0, size: 0 });
      expect((await replayed(db, { memo: 'off' })).out).toBe(r.out); // the page is the unmemoised path's
      db.close();
    });

    test('a warm connection: the replay reads nothing from the memo and adds nothing to it, and delivers the ordinary call\'s page', async () => {
      fresh(); const db = open(); resetAll();
      // an ordinary call fills this connection's memo, which shows what the measure and the trace look like when the memo IS used and the route is NOT replay
      const ordinary = await traced(db, {});
      expect(ordinary.trace.as_of).toBeNull(); expect(ordinary.trace.reconstruction).toBeNull();
      expect(citedOf(ordinary.out, W.citer)).toEqual(baseCited());
      const warm = memoUse(db);
      expect(warm.views).toBe(1); expect(warm.misses).toBeGreaterThan(50); expect(warm.size).toBeGreaterThan(50);
      const r = await replayed(db);
      expectReplayRan(db, r);
      expect(memoUse(db)).toEqual(warm); // no view, no hit, no miss, no fill, no reset, no eviction
      const [o, p] = [parsed(ordinary.out), parsed(r.out)];
      expect(p.rows).toEqual(o.rows); expect(p.sink).toEqual(o.sink); expect(p.total).toBe(o.total); expect(p.delivered).toBe(o.delivered);
      expect(p.facts).toEqual(o.facts.map(([id, f]) => [id, (({ cited: _cited, ...rest }) => rest)(f)]));
      db.close();
    });
  });

  test('capacity per connection: over the limit the next call starts the memo again (counted), the page is unchanged, and a population above the limit refills every call', async () => {
    fresh(); const db = open(); resetAll();
    const ref = await run(db, Q, {}, { memo: 'off' });
    await run(db, Q);
    const size = pageMemoSizeOf(db);
    expect(size).toBeGreaterThan(60);
    const saved = PAGE_MEMO.limitPerDb;
    try {
      PAGE_MEMO.limitPerDb = size - 1;
      const e0 = PAGE_MEMO.stats.evictions, m0 = PAGE_MEMO.stats.misses;
      expect(await run(db, Q)).toBe(ref);
      expect(PAGE_MEMO.stats.evictions).toBe(e0 + 1);
      expect(PAGE_MEMO.stats.misses).toBeGreaterThan(m0 + 50); // refilled from the database
      expect(pageMemoSizeOf(db)).toBe(size);
      expect(await run(db, Q)).toBe(ref);
      expect(PAGE_MEMO.stats.evictions).toBe(e0 + 2);
      PAGE_MEMO.limitPerDb = size; // exactly at the limit: no eviction (the bound is on strictly more entries)
      const m1 = PAGE_MEMO.stats.misses;
      expect(await run(db, Q)).toBe(ref);
      expect(PAGE_MEMO.stats.evictions).toBe(e0 + 2);
      expect(PAGE_MEMO.stats.misses).toBe(m1);
    } finally { PAGE_MEMO.limitPerDb = saved; }
    db.close();
  });

  test('capacity across connections: when all memos together exceed the limit, the next call on any connection drops every memo', async () => {
    fresh(); const a = open(), b = open(); resetAll();
    const ref = await run(a, Q, {}, { memo: 'off' });
    await run(a, Q); await run(b, Q);
    const sa = pageMemoSizeOf(a), sb = pageMemoSizeOf(b);
    expect(sa).toBeGreaterThan(60); expect(sb).toBeGreaterThan(60);
    const saved = PAGE_MEMO.limitTotal;
    try {
      PAGE_MEMO.limitTotal = sa + sb - 1;
      const e0 = PAGE_MEMO.stats.evictions;
      expect(await run(a, Q)).toBe(ref);
      expect(PAGE_MEMO.stats.evictions).toBe(e0 + 1);
      expect(pageMemoSizeOf(b)).toBe(0); // b was dropped though it was not the connection searching
      expect(pageMemoSizeOf(a)).toBe(sa);  // a refilled during its own call
    } finally { PAGE_MEMO.limitTotal = saved; }
    a.close(); b.close();
  });

  test('the memo lives with its handle: a closed and reopened connection starts empty', async () => {
    fresh(); let db = open(); resetAll();
    await run(db, Q); await run(db, Q);
    expect(pageMemoSizeOf(db)).toBeGreaterThan(60);
    db.close(); db = open();
    expect(pageMemoSizeOf(db)).toBe(0);
    const ref = await run(db, Q, {}, { memo: 'off' });
    expect(await run(db, Q)).toBe(ref);
    db.close();
  });

  test('the cited numbers of an entry are rescanned when the project name forms or the content length differ (the input guard)', () => {
    fresh(); const db = open();
    const view = pageMemoFor(db, 'unit-token')!;
    const content = `Cites ${NAME}:${num(W.retired)} and ${NAME}:${num(W.dead)}.`;
    const off = citedNotCurrent(db, W.citer, content);
    expect(citedNotCurrent(db, W.citer, content, view)).toEqual(off);
    expect(citedNotCurrent(db, W.citer, content, view)).toEqual(off);
    const longer = `${content} Also ${NAME}:${num(W.ruled)}.`;
    expect(citedNotCurrent(db, W.citer, longer, view)).toEqual(citedNotCurrent(db, W.citer, longer));
    expect(citedNotCurrent(db, W.citer, longer, view).length).toBe(off.length + 1);
    db.query("UPDATE project_meta SET value = 'renamed' WHERE key = 'project_name'").run();
    const renamed = pageMemoFor(db, 'unit-token')!; // a maintenance rename moves no token; the forms are read per view, and the key holds them
    expect(citedNotCurrent(db, W.citer, longer, renamed)).toEqual(citedNotCurrent(db, W.citer, longer));
    db.close();
  });
});

describe('CP114 I1 page memo: the three read seams equal the original reads on random graphs (cycles, branches, merges, missing rows)', () => {
  const lcg = (seed: number) => { let s = seed >>> 0; return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296; };
  const U2 = 'c1140000-0000-4000-8000-0000000000e2';
  function graph(seed: number, n = 120) {
    const db = new Database(':memory:'); applySchema(db);
    db.exec('PRAGMA foreign_keys = OFF');
    for (const [k, v] of [['project_id', 'dg'], ['project_uuid', U2], ['project_name', 'dg'], ['entry_sequence', '0'], ['session_counter', '1']]) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k, v);
    const r = lcg(seed);
    const eid = (k: number) => (k % 2 ? `${U2}:${k}` : `dg:${k}`);
    const parent: (number | null)[] = Array.from({ length: n + 1 }, () => null);
    // planted, so every seed holds the shapes: a 3-cycle 3 -> 4 -> 5 -> 3, a branch 7 -> {8, 9}, a chain 11 -> 12 -> 13 into an invalid dead end,
    // merge sources 15-19 (below); then random chains, branches and later-row links (possible cycles) among rows 20 to n - 6
    parent[4] = 3; parent[5] = 4; parent[3] = 5; parent[8] = 7; parent[9] = 7; parent[12] = 11; parent[13] = 12;
    for (let k = 21; k <= n - 6; k++) {
      const p = r();
      if (p < 0.55) parent[k] = 20 + Math.floor(r() * (k - 20)); // an earlier random row: chains and branches
      else if (p < 0.6 && k < n - 7) parent[k] = k + 1 + Math.floor(r() * (n - 6 - k)); // a LATER row: a possible cycle
    }
    const hasChild = new Set<number>(); for (let k = 1; k <= n; k++) if (parent[k]) hasChild.add(parent[k]!);
    const planted = new Map<number, boolean>([[3, true], [4, true], [5, true], [7, true], [8, false], [9, false], [11, true], [12, true], [13, true],
      [15, true], [16, true], [17, true], [18, true], [19, true], [n - 5, false], [n - 4, false]]);
    const invalid = (k: number) => planted.has(k) ? planted.get(k)! : k > n - 6 ? false : hasChild.has(k) ? r() < 0.9 : r() < 0.35;
    const flags = Array.from({ length: n + 1 }, (_, k) => (k >= 1 ? invalid(k) : false));
    const ins = db.query("INSERT INTO state_entries (id, entry_id, type, title, content, actor_type, invalid_at, epistemic_status, injection_priority, supersedes_id, metadata) VALUES (?, ?, 'observation', ?, ?, 'agent', ?, ?, ?, ?, ?)");
    // two merge groups: A (15, 16, 17 -> n - 5) has the metadata witness for all three and the audit witness for 15 and 16; B (18, 19 -> n - 4) has the
    // metadata witness for 18 only and the audit witness for 19 only, so the two walks disagree on both
    const meta = new Map<number, string>([[n - 5, JSON.stringify({ merge_sources: [15, 16, 17].map(eid) })], [n - 4, JSON.stringify({ merge_sources: [eid(18)] })]]);
    for (let k = 1; k <= n; k++) {
      ins.run(k, eid(k), `Row ${k}`, `Row ${k} body`, flags[k] ? '2026-01-01 00:00:00' : null, flags[k] ? 'superseded' : (r() < 0.1 ? 'eliminated' : 'asserted'),
        flags[k] ? 'ARCHIVE' : 'SEARCH_AVAILABLE', parent[k], meta.get(k) ?? null);
    }
    let witnessed = 0;
    for (const [src, target, audit] of [[15, n - 5, true], [16, n - 5, true], [17, n - 5, false], [18, n - 4, false], [19, n - 4, true]] as [number, number, boolean][]) {
      db.query("INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id, created_at) VALUES (?, ?, '2026-01-02 00:00:00')").run(target, src);
      if (audit) { witnessed++; db.query("INSERT INTO write_audit_log (action, target_state_entry_id, decision_reason, actor_type, created_at) VALUES ('DELETE', ?, ?, 'agent', '2026-01-02 00:00:00')").run(src, `Merged into ${eid(target)}`); }
    }
    return { db, n, eid, witnessed };
  }
  const forms = (n: number, eid: (k: number) => string, r: () => number) => {
    const names = ['dg', 'Dg', U2, 'DG', 'xdg', 'dg-', `${U2.toUpperCase()}`];
    const parts: string[] = [];
    const total = 1 + Math.floor(r() * 14);
    for (let i = 0; i < total; i++) {
      const k = 1 + Math.floor(r() * (n + 3));
      parts.push(r() < 0.8 ? `${names[Math.floor(r() * 4)]}:${k}` : `${names[Math.floor(r() * names.length)]}:${r() < 0.2 ? '0' : ''}${k}`, 'and some prose');
    }
    return parts.join(' ');
  };

  for (const seed of [11, 202, 3033]) test(`seed ${seed}: findLatestSearchSuccessor, findReplacement(s) and citedNotCurrent/citedCurrencyFields, cold then warm`, () => {
    const { db, n, eid, witnessed } = graph(seed);
    const ids = Array.from({ length: n + 4 }, (_, i) => i + 1); // the last four do not exist
    const refS = ids.map(id => findLatestSearchSuccessor(db, id));
    const refR = findReplacements(db, ids);
    const r = lcg(seed + 1);
    const contents = new Map<number, string>(); for (let k = 1; k <= n; k++) contents.set(k, forms(n, eid, r));
    const refC = [...contents].map(([k, text]) => citedNotCurrent(db, eid(k), text));
    const refF = [...contents].map(([k, text]) => citedCurrencyFields(db, eid(k), text));
    // the graph really exercises the shapes: successors found, none found, merge routes, cycles
    expect(refS.filter(x => x !== null).length).toBeGreaterThan(5);
    expect(refS.filter(x => x === null).length).toBeGreaterThan(8);
    expect(witnessed).toBeGreaterThan(2);
    expect([...refR.values()].some(x => x.immediate?.via === 'merge')).toBe(true);
    expect([...refR.values()].some(x => x.immediate && x.current === null)).toBe(true); // a cycle or a dead merge
    expect(refC.some(items => items.some(i => i.state === 'merged')) || refC.some(items => items.some(i => i.state === 'replaced'))).toBe(true);
    for (const pass of ['cold', 'warm', 'warm again']) {
      const view = pageMemoFor(db, `unit-${seed}`)!;
      expect(ids.map(id => findLatestSearchSuccessor(db, id, view.successor))).toEqual(refS);
      expect(findReplacements(db, ids, { reads: view.replacement })).toEqual(refR);
      for (const id of [1, 5, n, n + 2]) expect(findReplacement(db, id)).toEqual(findReplacements(db, [id], { reads: view.replacement }).get(id)!);
      expect([...contents].map(([k, text]) => citedNotCurrent(db, eid(k), text, view))).toEqual(refC);
      expect([...contents].map(([k, text]) => citedCurrencyFields(db, eid(k), text, view))).toEqual(refF);
      if (pass === 'cold') expect(PAGE_MEMO.stats.misses).toBeGreaterThan(0);
    }
    db.close();
  });

  test('a failed read throws as the original does and stores nothing; the unverified flag is the same with and without the memo', () => {
    const { db, eid } = graph(5);
    const broken = { query() { throw new Error('database is locked'); } } as unknown as Database; // a handle whose every read fails
    const view = pageMemoFor(broken, 'unit-fail')!;
    expect(() => findLatestSearchSuccessor(broken, 3, view.successor)).toThrow('database is locked');
    expect(() => findLatestSearchSuccessor(broken, 3)).toThrow('database is locked');
    expect(() => findReplacements(broken, [3], { reads: view.replacement })).toThrow('database is locked');
    expect(pageMemoSizeOf(broken)).toBe(0);
    expect(citedCurrencyFields(broken, eid(3), 'dg:7 dg:8', view)).toEqual({ cited_currency_unverified: true });
    expect(citedCurrencyFields(broken, eid(3), 'dg:7 dg:8')).toEqual({ cited_currency_unverified: true });
    db.close();
  });
});
