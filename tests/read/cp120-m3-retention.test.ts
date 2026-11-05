/**
 * CP-stm-120 M3: archived rows are retained apart from the current corpus. Every page, lane and rendered field equals the uncached
 * path ('off') before and after each write; the 'stale-control' negative (trust whatever is cached) differs where a write touches
 * something the cache holds, so the equality checks can see staleness. Retention: an include_archived call leaves the current
 * corpus holding exactly the current rows and the archived partition the archived rows; the partition is warm within the idle
 * interval, released after it, dropped alone over its budget; a population refresh drops rows no longer current; a cross-project
 * phase 1 defers budget eviction to its phase 2 (no rebuild between the phases of one call), and the dispatcher settles at call
 * end whatever phase 2 did not reach.
 * Author: Partner-Opus (CP-stm-120 M3 owner, ses_e57e701b6ffeN5qkjxFHI0a6rJ) 2026-11-04T14:10-06:00
 * Edited by: Partner-Opus 2026-11-04T17:43-06:00 — the dispatcher-settle test (mutation H survived the unit-level settle test)
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import * as accessor from '../../src/embedding/state-vectors.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { collectOwlPhase1, hybridSearch, searchStateProject } from '../../src/read/search.js';
import * as pageMemo from '../../src/read/search-page-memo.js';
import { owlUnitQuery, requireOwlParamsForSpace, type StateSearchPlan } from '../../src/read/search-owl-production.js';
import { OWL_CORPUS, OWL_CORPUS_REMOTE_IDLE_MS, owlCorpusMemory, owlCorpusReset, owlCorpusSettle, owlCorpusStatus, owlCorpusSweep,
  __testOnlyOwlCorpusBudgets, __testOnlyOwlCorpusPartitions, __testOnlyOwlCorpusRemoteIdle, type OwlCorpusMode } from '../../src/read/search-owl-corpus.js';
import { owlEntryModel, OWL_ALL_ON, validateOwlParams } from '../../src/read/search-owl.js';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import type { SessionContext, SupersedeInput, UpdateInput, WriteInput } from '../../src/types.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, resolverFor } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const CTX = { session_index: 25, current_phase: null, project_id: 'owlm3', project_uuid: 'c1200000-0000-4000-8000-0000000000a3' };
const WRITER: SessionContext = {
  session_id: 'ses_cp120_m3', project_path: 'cp120-m3', session_index: 7, session_injected: true, agent_name: 'cp120-m3',
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-11-04T15:40:00-06:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const PARAMS = validateOwlParams({ lambda: 0.135, c0: 0.15, wP: 1, sigmaFloor: null, t: 0.38, reference: { mu: 0.36, sigma: 0.058 }, switches: { ...OWL_ALL_ON } });
const ARCHIVED = { include_archived: true };
/** Four terms no base entry holds together: page rows have partial coverage, so frequencies show in their scores. */
const Q4 = 'quillon gantry calibration harbour';

let dir = '', base = '', path = '', nScen = 0;
const ids: string[] = [];
function fresh(): void { path = join(dir, `s${++nScen}.db`); const b = new Database(base, { readonly: true }); b.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`); b.close(); }
function open(): Database { const db = new Database(path, { create: true }); db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA busy_timeout = 5000'); return db; }
const h = (s: string) => { let x = 2166136261; for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619) >>> 0; return x / 4294967296; };
/** Test vectors that follow the CURRENT row text, as production vectors follow content: a lead and one cosine per piece. */
function vectorsFor(db: Database, query: string) {
  const text = (id: number) => db.query<any, [number]>('SELECT entry_id, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries WHERE id = ?').get(id);
  return {
    space: 'test',
    leadCosines(rows: readonly { id: number }[]) { const m = new Map<number, number>(); for (const r of rows) { const t = text(r.id); m.set(r.id, 0.25 + 0.25 * h(`${query}|${t.title}|${t.content.slice(0, 64)}`)); } return m; },
    pieceCosines(rows: readonly { id: number }[]) {
      const m = new Map<number, number[]>();
      for (const r of rows) {
        const t = text(r.id), n = owlEntryModel({ entry_id: t.entry_id, title: t.title, summary: t.compact_summary, subject: t.subject_id, section: t.section, tags: t.tags, triggers: t.triggers, content: t.content }, 'owlm3').spans.length;
        if (n >= 2) m.set(r.id, Array.from({ length: n }, (_, k) => 0.25 + 0.3 * h(`${query}|${r.id}|${k}|${t.content.length}`)));
      }
      return m;
    },
  };
}
/** One OWL search under a mode: page rows (every field), the sink (lane, windows, counts, N, nulls) and total. */
async function run(db: Database, mode: OwlCorpusMode, query: string, extra: Record<string, unknown> = {}): Promise<string> {
  OWL_CORPUS.mode = mode;
  let sink: unknown = null;
  try {
    const res = await searchStateProject(db, { query, max_results: 10, ...extra } as any, null, CTX, true, null, undefined, undefined,
      { family: 'b2c', owl: { params: PARAMS, vectors: vectorsFor(db, query) as any, sink: (s: unknown) => { sink = s; } } } as any);
    return JSON.stringify({ results: res.results.map((r: any) => ({ ...r, staleness_days: undefined })), total: res.total_matches, sink });
  } finally { OWL_CORPUS.mode = 'token'; }
}
const LONG = (topic: string, k: number) => Array.from({ length: 40 }, (_, i) => `Paragraph ${i} on ${topic} ${i % 7 === k ? 'quillon gantry' : 'routine filler text about meetings and schedules'}.`).join('\n\n');
/** A long archived body over a small shared vocabulary: many pieces (explicit piece ranges), few new pool terms. */
const BIG = (k: number) => { let s = 4100 + k; const w = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return `v${s % 240}`; };
  return Array.from({ length: 2400 }, (_, i) => `${Array.from({ length: 12 }, w).join(' ')}${i % 50 === k ? ' quillon gantry' : ''}.`).join('\n\n'); };
async function create(db: Database, title: string, content: string, extra: Partial<WriteInput> = {}): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title, content, ...extra } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: ${out.action}`);
  return out.entry_id;
}
const versionOf = (db: Database, entryId: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;
const rowId = (db: Database, entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
const archive = (db: Database, entryId: string) => db.query("UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(entryId);
/** The rows each partition should hold, from the database itself (every fixture row has an active type). */
function expected(db: Database): { current: number[]; archived: number[] } {
  const all = db.query<{ id: number; invalid_at: string | null }, []>('SELECT id, invalid_at FROM state_entries ORDER BY id').all();
  return { current: all.filter(r => r.invalid_at === null).map(r => r.id), archived: all.filter(r => r.invalid_at !== null).map(r => r.id) };
}
/** The highest-ranked page row that is current in the database now. */
async function topCurrent(db: Database, extra: Record<string, unknown> = {}): Promise<string> {
  const page: { entry_id: string }[] = JSON.parse(await run(db, 'off', Q4, extra)).results;
  return page.map(r => r.entry_id).find(e => db.query<{ v: string | null }, [string]>('SELECT invalid_at AS v FROM state_entries WHERE entry_id = ?').get(e)!.v === null)!;
}
const parts = () => __testOnlyOwlCorpusPartitions().map(({ current, archived, pending }) => ({ current, archived, pending }));

beforeAll(async () => {
  dir = createIsolatedTestDir('cp120-m3-retention'); mkdirSync(join(dir, '.state'), { recursive: true }); base = join(dir, '.state', 'sams.db'); path = base;
  const db = open(); applySchema(db);
  for (const [k, v] of [['project_id', 'owlm3'], ['project_uuid', CTX.project_uuid], ['project_name', 'owlm3'], ['entry_sequence', '0'], ['session_counter', '25']]) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k, v);
  for (let i = 0; i < 24; i++) ids.push(await create(db, `Note ${i} ${i % 3 === 0 ? 'gantry' : i % 3 === 1 ? 'harbour' : 'ledger'} log`, i % 4 === 0 ? LONG(`topic ${i}`, i % 7) : `Short note ${i}: ${i % 5 === 0 ? 'calibration of the quillon' : 'unrelated text'}.`,
    { type: i % 6 === 0 ? 'decision' : 'observation' }));
  // Archived rows from the start: three superseded (their successors current) and two archived without replacement, all long,
  // so the archived partition outweighs the current corpus (the budget test needs that).
  for (const k of [2, 9, 15]) {
    await updateEntry(db, { entry_id: ids[k]!, version: versionOf(db, ids[k]!), reason: 'cp120 m3 fixture', content: BIG(k) } as UpdateInput, null, WRITER);
    await supersedeEntry(db, { entry_id: ids[k]!, new_content: `Successor of note ${k}: quillon calibration.`, reason: 'cp120 m3 fixture' } as SupersedeInput, null, WRITER);
  }
  for (const k of [6, 21]) { await updateEntry(db, { entry_id: ids[k]!, version: versionOf(db, ids[k]!), reason: 'cp120 m3 fixture', content: BIG(k) } as UpdateInput, null, WRITER); archive(db, ids[k]!); }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
});
afterEach(() => { owlCorpusReset(); __testOnlyOwlCorpusBudgets(); __testOnlyOwlCorpusRemoteIdle(); OWL_CORPUS.mode = 'token'; OWL_CORPUS.presence = 'auto'; });
afterAll(() => { owlCorpusReset(); try { rmSync(dir, { recursive: true, force: true }); } catch { /* isolation root cleanup is best effort */ } });

describe('CP-stm-120 M3: partitions and identity', () => {
  test('include_archived keeps current rows in the corpus and archived rows in their partition; default and archived calls stay warm and equal the uncached path', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const want = expected(db);
    expect(want.archived.length).toBe(5);
    for (const extra of [{}, ARCHIVED, { type: 'decision' }, ARCHIVED, {}]) expect(await run(db, 'token', Q4, extra)).toBe(await run(db, 'off', Q4, extra));
    expect(parts()).toEqual([{ current: want.current, archived: want.archived, pending: false }]);
    for (const extra of [{}, ARCHIVED]) {
      const s0 = { ...OWL_CORPUS.stats };
      expect(await run(db, 'token', Q4, extra)).toBe(await run(db, 'off', Q4, extra));
      // the token call (the off call keeps no state): trusted, nothing read or built
      expect(OWL_CORPUS.stats.trusted - s0.trusted).toBe(1);
      expect(OWL_CORPUS.stats.contentRows - s0.contentRows).toBe(0);
    }
    const st = owlCorpusStatus() as any;
    expect(st.archived_mib).toBeGreaterThan(0);
    expect(st.estimated_mib).toBeGreaterThan(st.archived_mib);
    expect(owlCorpusMemory().projects).toBe(1);
    db.close();
  });

  test('a default-only process retains no archived row', async () => {
    fresh(); const db = open(); owlCorpusReset();
    for (const q of [Q4, 'routine filler gantry']) expect(await run(db, 'token', q)).toBe(await run(db, 'off', q));
    expect(parts()).toEqual([{ current: expected(db).current, archived: null, pending: false }]);
    expect((owlCorpusStatus() as any).archived_mib).toBe(0);
    db.close();
  });
});

/**
 * Warm every mode's view (include_archived and default), write on `writer`, then search on `reader` with `extra`: token and
 * validate equal off; stale-control differs from off when `discriminating`. Returns the reader still open.
 */
async function scenario(write: (w: Database) => Promise<void> | void, o: { extra?: Record<string, unknown>; other?: boolean; discriminating?: boolean; query?: string } = {}) {
  fresh();
  const query = o.query ?? Q4, extra = o.extra ?? ARCHIVED, reader = open(), writer = o.other ? open() : reader;
  owlCorpusReset();
  for (const warm of [ARCHIVED, {}]) {
    const before = await run(reader, 'off', query, warm);
    for (const m of ['token', 'stale-control'] as const) expect(await run(reader, m, query, warm)).toBe(before);
  }
  const before = await run(reader, 'off', query, extra);
  await write(writer);
  const off = await run(reader, 'off', query, extra);
  expect(off).not.toBe(before); // the write changes the uncached page (a real positive)
  const stale = await run(reader, 'stale-control', query, extra);
  expect(await run(reader, 'token', query, extra)).toBe(off);
  expect(await run(reader, 'validate', query, extra)).toBe(off);
  if (o.discriminating !== false) expect(stale).not.toBe(off);
  if (writer !== reader) writer.close();
  return reader;
}

for (const other of [false, true]) describe(`CP-stm-120 M3 confusables: writes by ${other ? 'another connection' : 'the same connection'}`, () => {
  test('a row superseded mid-session (cached as current) revalidates in the archived partition and leaves the current corpus', async () => {
    let gone = 0;
    const db = await scenario(async w => {
      const top = await topCurrent(w, ARCHIVED);
      gone = rowId(w, top);
      await supersedeEntry(w, { entry_id: top, new_content: 'Successor: harbour ledger notes.', reason: 'cp120 m3 test' } as SupersedeInput, null, WRITER);
    }, { other });
    for (const extra of [{}, { type: 'decision' }, ARCHIVED]) expect(await run(db, 'token', Q4, extra)).toBe(await run(db, 'off', Q4, extra));
    const p = parts()[0]!, want = expected(db);
    expect(p.current).toEqual(want.current);
    expect(p.current).not.toContain(gone);
    expect(p.archived).toEqual(want.archived);
    expect(p.archived).toContain(gone);
    db.close();
  });
  test('a superseded row, the default call first: the population refresh drops it, then include_archived builds it archived', async () => {
    let gone = 0;
    const db = await scenario(async w => {
      const top = await topCurrent(w);
      gone = rowId(w, top);
      await supersedeEntry(w, { entry_id: top, new_content: 'Successor: ledger notes only.', reason: 'cp120 m3 test' } as SupersedeInput, null, WRITER);
    }, { other, extra: {} });
    expect(parts()[0]!.current).not.toContain(gone);
    expect(parts()[0]!.archived).not.toContain(gone);
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    expect(parts()[0]!.archived).toContain(gone);
    db.close();
  });
  test('an archived row edited in place, content WITHOUT a version bump: the archived partition revalidates it', async () => {
    const db = await scenario(w => { w.query("UPDATE state_entries SET content = 'Quillon gantry calibration harbour: the archived procedure, quillon gantry.' WHERE entry_id = ?").run(ids[6]!); }, { other });
    db.close();
  });
  test('an archived row retitled WITHOUT a version bump: header tokens follow', async () => {
    const db = await scenario(w => { w.query("UPDATE state_entries SET title = 'Quillon gantry calibration harbour (archived)' WHERE entry_id = ?").run(ids[21]!); }, { other });
    db.close();
  });
  test('an archived row made current again returns to the current corpus and leaves the archived partition', async () => {
    let back = 0;
    const db = await scenario(w => { back = rowId(w, ids[6]!); w.query("UPDATE state_entries SET invalid_at = NULL, epistemic_status = 'asserted', injection_priority = 'SEARCH_AVAILABLE' WHERE entry_id = ?").run(ids[6]!); },
      { other, extra: {} });
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    expect(parts()[0]!.current).toContain(back);
    expect(parts()[0]!.archived).not.toContain(back);
    db.close();
  });
  test('a current row deleted: it leaves the population and the current corpus', async () => {
    let gone = 0;
    const db = await scenario(async w => { gone = rowId(w, await topCurrent(w)); w.query('DELETE FROM state_entries WHERE id = ?').run(gone); },
      { other, extra: {} });
    expect(parts()[0]!.current).not.toContain(gone);
    db.close();
  });
});

describe('CP-stm-120 M3: archived partition retention', () => {
  test('the sweep releases the archived partition after the idle interval and keeps the current corpus; the next archived call rebuilds only archived rows', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const want = expected(db);
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    expect(owlCorpusSweep(Date.now())).toBe(0);
    expect(parts()[0]!.archived).toEqual(want.archived);
    const s0 = { ...OWL_CORPUS.stats };
    expect(owlCorpusSweep(Date.now() + OWL_CORPUS_REMOTE_IDLE_MS)).toBe(0); // no remote corpus; the partition is counted apart
    expect(OWL_CORPUS.stats.archivedIdle - s0.archivedIdle).toBe(1);
    expect(parts()).toEqual([{ current: want.current, archived: null, pending: false }]);
    expect((owlCorpusStatus() as any).evictions.archived_idle).toBe(1);
    const s1 = { ...OWL_CORPUS.stats };
    expect(await run(db, 'token', Q4)).toBe(await run(db, 'off', Q4));
    expect(OWL_CORPUS.stats.contentRows - s1.contentRows).toBe(0);
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    expect(OWL_CORPUS.stats.contentRows - s1.contentRows).toBe(want.archived.length);
    db.close();
  });
  test('each archived call restarts the idle interval (a burst stays warm)', async () => {
    fresh(); const db = open(); owlCorpusReset();
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    const t1 = Date.now();
    await Bun.sleep(80);
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    owlCorpusSweep(t1 + OWL_CORPUS_REMOTE_IDLE_MS + 40); // idle since the first call, not since the second
    expect(parts()[0]!.archived).toEqual(expected(db).archived);
    db.close();
  });
  test('the timer alone releases an idle archived partition; the home corpus stays', async () => {
    fresh(); const db = open(); owlCorpusReset();
    __testOnlyOwlCorpusRemoteIdle(40);
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    expect(parts()[0]!.archived).not.toBeNull();
    await Bun.sleep(300);
    expect(parts()).toEqual([{ current: expected(db).current, archived: null, pending: false }]);
    db.close();
  });
  test('an archived partition over its own budget is dropped alone at call end; the current corpus stays and pages equal the uncached path', async () => {
    fresh(); const db = open(); owlCorpusReset();
    expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    const { currentBytes, archivedBytes: archBytes } = __testOnlyOwlCorpusPartitions()[0]!, st = owlCorpusStatus() as any;
    expect(archBytes).toBeGreaterThan(currentBytes + 4096); // the fixture's long archived rows
    expect(Math.abs(st.archived_mib * 1024 * 1024 - archBytes)).toBeLessThan(6000); // status reports the same estimate (two decimals)
    owlCorpusReset();
    __testOnlyOwlCorpusBudgets(Math.round((archBytes + currentBytes) / 2), 1 << 30);
    const s0 = { ...OWL_CORPUS.stats };
    for (let k = 0; k < 2; k++) expect(await run(db, 'token', Q4, ARCHIVED)).toBe(await run(db, 'off', Q4, ARCHIVED));
    expect(OWL_CORPUS.stats.archivedOverBudget - s0.archivedOverBudget).toBe(2);
    expect(OWL_CORPUS.stats.evictedOverProject - s0.evictedOverProject).toBe(0);
    expect(parts()).toEqual([{ current: expected(db).current, archived: null, pending: false }]);
    const s1 = { ...OWL_CORPUS.stats };
    expect(await run(db, 'token', Q4)).toBe(await run(db, 'off', Q4));
    expect(OWL_CORPUS.stats.trusted - s1.trusted).toBe(1);
    expect(OWL_CORPUS.stats.contentRows - s1.contentRows).toBe(0);
    db.close();
  });
  test('presence strategies give the uncached page for archived calls, with the archived partition warm and cold', async () => {
    fresh(); const db = open(); owlCorpusReset();
    for (const q of [Q4, 'routine filler gantry', 'archived quillon']) for (const s of ['postings', 'rows', 'auto'] as const) {
      const off = await run(db, 'off', q, ARCHIVED);
      OWL_CORPUS.presence = s;
      try { expect(await run(db, 'token', q, ARCHIVED)).toBe(off); owlCorpusSweep(Date.now() + OWL_CORPUS_REMOTE_IDLE_MS); expect(await run(db, 'token', q, ARCHIVED)).toBe(off); }
      finally { OWL_CORPUS.presence = 'auto'; }
    }
    db.close();
  });
});

describe('CP-stm-120 M3: population pruning through a folded index, then a refold', () => {
  test('rows archived out of a folded corpus, a refold over the survivors, then an un-archive: every presence strategy equals the uncached path', async () => {
    let seed = 1201301;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = () => `w${Math.floor(rnd() * 90)}`, para = (n: number) => Array.from({ length: n }, () => Array.from({ length: 12 }, pick).join(' ')).join('. ');
    const db = migratedDb();
    try {
      for (const [k, v] of [['project_id', 'owlm3'], ['project_uuid', CTX.project_uuid], ['project_name', 'owlm3']]) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k!, v!);
      const rows = Array.from({ length: 330 }, (_, i) => {
        const id = addEntry(db, i % 9 === 0 ? para(220) : i % 4 === 0 ? para(30) : para(3), i % 7 === 0 ? 'decision' : 'observation');
        db.query('UPDATE state_entries SET title = ? WHERE id = ?').run(`note ${pick()} ${pick()}`, id);
        return id;
      });
      // Two queries and the two strategies 'auto' chooses between: each uncached call models all 330 rows, so this is kept small.
      const QS = ['w3 w17 w44', 'w61 w2 w33 w70 w5'];
      const same = async (extra: Record<string, unknown> = {}) => {
        for (const q of QS) for (const strategy of ['postings', 'rows'] as const) {
          const off = await run(db, 'off', q, extra);
          OWL_CORPUS.presence = strategy;
          try { expect(await run(db, 'token', q, extra)).toBe(off); } finally { OWL_CORPUS.presence = 'auto'; }
        }
      };
      const partitionsMatch = () => { const p = __testOnlyOwlCorpusPartitions(); expect(p).toHaveLength(1);
        const want = expected(db); expect(p[0]!.current).toEqual(want.current); expect(p[0]!.archived ?? []).toEqual(want.archived); };
      const s0 = { ...OWL_CORPUS.stats };
      await same(); await same(ARCHIVED);
      expect(OWL_CORPUS.stats.folds - s0.folds).toBe(1); // every current row is in the postings
      // Archive 20 folded rows (same connection, no version bump): the population refresh prunes them out of the folded corpus.
      const gone = rows.slice(10, 30), before = new Map(gone.map(id => [id, db.query<{ e: string | null; p: string }, [number]>(
        'SELECT epistemic_status AS e, injection_priority AS p FROM state_entries WHERE id = ?').get(id)!]));
      for (const id of gone) db.query("UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE id = ?").run(id);
      await same(); await same(ARCHIVED);
      partitionsMatch();
      // Rebuild most surviving rows: the next call refolds the postings from the pruned current corpus.
      const s1 = { ...OWL_CORPUS.stats };
      for (const id of rows.slice(40)) db.query('UPDATE state_entries SET content = content || ? WHERE id = ?').run(` ${pick()} w44`, id);
      await same(); await same(ARCHIVED);
      expect(OWL_CORPUS.stats.folds - s1.folds).toBe(1);
      partitionsMatch();
      // Un-archive half: those rows return to the current corpus (probed until the next fold) and leave the archived partition.
      for (const id of gone.slice(0, 10)) db.query('UPDATE state_entries SET invalid_at = NULL, epistemic_status = ?, injection_priority = ? WHERE id = ?').run(before.get(id)!.e, before.get(id)!.p, id);
      const s2 = { ...OWL_CORPUS.stats };
      await same(); await same(ARCHIVED);
      expect(OWL_CORPUS.stats.probedRows - s2.probedRows).toBeGreaterThan(0);
      partitionsMatch();
    } finally { db.close(); }
  });
});

// ---------- production cross-project dispatch: phase 1 defers budget eviction to phase 2 ----------
const UUID = 'c1200000-0000-4000-8000-0000000000a4', OTHER = 'c1200000-0000-4000-8000-0000000000a5';
const HCTX = { project_id: 'owlm3x', project_uuid: UUID, session_index: 25, current_phase: null };
const owned = new Set<Database>(), spies: { mockRestore(): void }[] = [];
async function vectorHome(file: string, uuid: string) {
  const db = migratedDb(file); owned.add(db);
  for (const [key, value] of [['project_id', 'owlm3x'], ['project_name', 'owlm3x'], ['project_uuid', uuid]]) db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key!, value!);
  for (let i = 0; i < 12; i++) {
    const id = addEntry(db, i === 0 ? longText('quillon gantry') : `quillon ordinary fixture ${i}`);
    db.query('UPDATE state_entries SET entry_id=?, title=? WHERE id=?').run(`${uuid}:${i + 1}`, `note ${i}`, id);
    if (i % 4 === 3) db.query("UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE id = ?").run(id);
  }
  arrange(db, 'state', 'active'); const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'cp120-m3-test', resolver: resolverFor(provider) });
  return db;
}
describe('CP-stm-120 M3: no budget eviction between the phases of a cross-project call', () => {
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); for (const db of owned) db.close(); owned.clear(); accessor.resetStateVectorCache(); resetSpaceHealthForTests(); });
  test('over-budget corpora are built once per call (phase 1), reused by phase 2, evicted at call end; the result equals an in-budget call', async () => {
    const root = createIsolatedTestDir('cp120-m3-phases-'), project = join(root, 'remote'); mkdirSync(join(project, '.state'), { recursive: true });
    const file = join(project, '.state', 'sams.db'), remote = await vectorHome(file, OTHER), home = await vectorHome(':memory:', UUID);
    const fed = openFederation(root); owned.add(fed);
    registerProject(fed, OTHER, project, 'owlm3x'); remote.close(); owned.delete(remote); Bun.gc(true);
    renameSync(file, `${file}.moved`); renameSync(`${file}.moved`, file);
    const p = fake8b(); p.embedQueryAttributed = async () => ({ vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION });
    tagSpaceProvider(p, Q.spaceId);
    spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
    for (const extra of [{}, ARCHIVED]) {
      owlCorpusReset();
      const input = { query: 'quillon gantry', cross_project: true, project_ids: [UUID, OTHER], ...extra };
      const roomy = await hybridSearch(home, input, p, HCTX, true, fed);
      expect(roomy.results.length).toBeGreaterThan(0); expect(roomy.sources!.not_searched).toBeUndefined();
      const n = roomy.sources!.searched.length;
      expect(n).toBe(2);
      owlCorpusReset();
      __testOnlyOwlCorpusBudgets(1024, 1 << 30);
      for (let k = 0; k < 2; k++) {
        const s0 = { ...OWL_CORPUS.stats };
        expect(await hybridSearch(home, input, p, HCTX, true, fed)).toEqual(roomy);
        // two projects: one cold build each in phase 1; phase 2 finds them (no rebuild); both over budget, evicted at call end
        expect(OWL_CORPUS.stats.coldCalls - s0.coldCalls).toBe(n);
        expect(OWL_CORPUS.stats.evictedOverProject - s0.evictedOverProject).toBe(n);
        expect(owlCorpusMemory().projects).toBe(0);
      }
      __testOnlyOwlCorpusBudgets();
    }
  });
  test('when phase 2 never opens a corpus that phase 1 built, the dispatcher settles it at call end', async () => {
    const root = createIsolatedTestDir('cp120-m3-settle-'), project = join(root, 'remote'); mkdirSync(join(project, '.state'), { recursive: true });
    const file = join(project, '.state', 'sams.db'), remote = await vectorHome(file, OTHER), home = await vectorHome(':memory:', UUID);
    const fed = openFederation(root); owned.add(fed);
    registerProject(fed, OTHER, project, 'owlm3x'); remote.close(); owned.delete(remote); Bun.gc(true);
    renameSync(file, `${file}.moved`); renameSync(`${file}.moved`, file);
    const p = fake8b(); p.embedQueryAttributed = async () => ({ vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION });
    tagSpaceProvider(p, Q.spaceId);
    spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
    owlCorpusReset();
    __testOnlyOwlCorpusBudgets(1024, 1 << 30);
    // Phase 2's page-memo lookup comes before its corpus opens; failing it leaves both phase-1 corpora unopened by phase 2.
    let refused = 0;
    spies.push(spyOn(pageMemo, 'pageMemoFor').mockImplementation(() => { refused++; throw new Error('cp120-m3 test: phase 2 refused'); }));
    const s0 = { ...OWL_CORPUS.stats };
    try { await hybridSearch(home, { query: 'quillon gantry', cross_project: true, project_ids: [UUID, OTHER], ...ARCHIVED }, p, HCTX, true, fed); }
    catch { /* how the failed phase 2 surfaces is not this test's subject */ }
    expect(refused).toBeGreaterThan(0);
    expect(OWL_CORPUS.stats.coldCalls - s0.coldCalls).toBe(2); // phase 1 built both corpora
    expect(parts().filter(x => x.pending)).toEqual([]);
    expect(OWL_CORPUS.stats.evictedOverProject - s0.evictedOverProject).toBe(2); // the settle applied the budget
    expect(owlCorpusMemory().projects).toBe(0);
    __testOnlyOwlCorpusBudgets();
  });
});

describe('CP-stm-120 M3: a phase 1 whose phase 2 never ran', () => {
  afterEach(() => { for (const db of owned) db.close(); owned.clear(); accessor.resetStateVectorCache(); resetSpaceHealthForTests(); });
  test('the file stays pending (another call\'s trim skips it) until the call settles; then the budget applies', async () => {
    const home = await vectorHome(':memory:', UUID), other = migratedDb(); owned.add(other);
    const plan: StateSearchPlan = { regime: 'owl', query: { vector: fakeVector('quillon'), space: Q }, owl: { spaceId: Q.spaceId, query: owlUnitQuery(fakeVector('quillon')) } };
    const tuning = { owl: { params: requireOwlParamsForSpace(Q.spaceId), production: plan.owl, meaning: true, retention: 'home' } } as any;
    owlCorpusReset();
    __testOnlyOwlCorpusBudgets(1024, 1 << 30);
    collectOwlPhase1(home, { query: 'quillon gantry', max_results: 10, include_archived: true } as any, tuning, null, undefined);
    expect(parts()).toHaveLength(1);
    expect(parts()[0]!.pending).toBe(true);
    expect(parts()[0]!.current.length).toBeGreaterThan(0);
    expect(parts()[0]!.archived!.length).toBe(3);
    // an unrelated call on another database trims at its end; the pending file is over budget but kept
    await searchStateProject(other, { query: 'quillon', max_results: 5 } as any, null, CTX, true, null, undefined, undefined,
      { family: 'b2c', owl: { params: PARAMS, vectors: vectorsFor(other, 'quillon') as any } } as any);
    expect(parts().some(p => p.pending)).toBe(true);
    owlCorpusSettle();
    expect(owlCorpusMemory().projects).toBe(0);
  });
});
