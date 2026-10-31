/**
 * CP-stm-114 R2b: OWL corpus cache freshness. After every kind of write - create, update (content, title, summary, header
 * fields), supersede, archive, status change, a rolled-back write - by this connection or another, the cached search
 * ('token' and 'validate') returns exactly the page, lane and rendered fields of the uncached path ('off'). The confusable
 * negative: the 'stale-control' mode, which trusts whatever it cached, returns a DIFFERENT page in every scenario where the
 * cache could matter, so the equality checks can see staleness.
 * Author: Partner-Opus (CP-114 build stage, ses_e7a594437ffeiC1kFZoLCdRpBF) 2026-10-29T05:40-05:00
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { collectOwlPhase1, searchStateProject } from '../../src/read/search.js';
import { OWL_CORPUS, owlCorpusReset, owlCorpusMemory, __testOnlyOwlCorpusBudgets, type OwlCorpusMode } from '../../src/read/search-owl-corpus.js';
import { owlEntryModel, OWL_ALL_ON, owlIdf, owlOccurrence, owlQueryTerms, owlScoreCall, validateOwlParams, type OwlPresence } from '../../src/read/search-owl.js';
import { evidenceTie } from '../../src/read/search-experiment.js';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import type { SessionContext, SupersedeInput, UpdateInput, WriteInput } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const CTX = { session_index: 25, current_phase: null, project_id: 'owlc', project_uuid: 'c1140000-0000-4000-8000-0000000000c1' };
const WRITER: SessionContext = {
  session_id: 'ses_cp114_corpus', project_path: 'cp114-corpus', session_index: 7, session_injected: true, agent_name: 'cp114-corpus',
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-29T05:40:00-05:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const PARAMS = validateOwlParams({ lambda: 0.135, c0: 0.15, wP: 1, sigmaFloor: null, t: 0.38, reference: { mu: 0.36, sigma: 0.058 }, switches: { ...OWL_ALL_ON } });

let dir = '', base = '', path = '', nScen = 0;
/** Each scenario works on its own copy of the base corpus (writes never leak between scenarios). */
function fresh(): void { path = join(dir, `s${++nScen}.db`); const b = new Database(base, { readonly: true }); b.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`); b.close(); }
function open(readonly = false): Database {
  const db = new Database(path, readonly ? { readonly: true } : { create: true });
  if (!readonly) { db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA busy_timeout = 5000'); }
  return db;
}
const h = (s: string) => { let x = 2166136261; for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619) >>> 0; return x / 4294967296; };
/** Test vectors that follow the CURRENT row text (as production vectors follow content): lead and one cosine per balanced piece. */
function vectorsFor(db: Database, query: string) {
  const text = (id: number) => db.query<any, [number]>('SELECT entry_id, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries WHERE id = ?').get(id);
  return {
    space: 'test',
    leadCosines(rows: readonly { id: number }[]) { const m = new Map<number, number>(); for (const r of rows) { const t = text(r.id); m.set(r.id, 0.25 + 0.25 * h(`${query}|${t.title}|${t.content.slice(0, 64)}`)); } return m; },
    pieceCosines(rows: readonly { id: number }[]) {
      const m = new Map<number, number[]>();
      for (const r of rows) {
        const t = text(r.id), n = owlEntryModel({ entry_id: t.entry_id, title: t.title, summary: t.compact_summary, subject: t.subject_id, section: t.section, tags: t.tags, triggers: t.triggers, content: t.content }, 'owlc').spans.length;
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
  const res = await searchStateProject(db, { query, max_results: 10, ...extra } as any, null, CTX, true, null, undefined, undefined,
    { family: 'b2c', owl: { params: PARAMS, vectors: vectorsFor(db, query) as any, sink: (s: unknown) => { sink = s; } } } as any);
  OWL_CORPUS.mode = 'token';
  return JSON.stringify({ results: res.results.map((r: any) => ({ ...r, staleness_days: undefined })), total: res.total_matches, sink });
}
const LONG = (topic: string, k: number) => Array.from({ length: 40 }, (_, i) => `Paragraph ${i} on ${topic} ${i % 7 === k ? 'quillon gantry' : 'routine filler text about meetings and schedules'}.`).join('\n\n');
async function create(db: Database, title: string, content: string, extra: Partial<WriteInput> = {}): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title, content, ...extra } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: ${out.action}`);
  return out.entry_id;
}
const versionOf = (db: Database, entryId: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;
async function update(db: Database, entryId: string, over: Partial<UpdateInput>) {
  await updateEntry(db, { entry_id: entryId, version: versionOf(db, entryId), reason: 'cp114 corpus test', ...over } as UpdateInput, null, WRITER);
}
let ids: string[] = [];
/** Four terms no base entry holds together: page rows have partial coverage, so document frequencies show in their scores. */
const Q = 'quillon gantry calibration harbour';

beforeAll(async () => {
  dir = createIsolatedTestDir('cp114-owl-corpus'); mkdirSync(join(dir, '.state'), { recursive: true }); base = join(dir, '.state', 'sams.db'); path = base;
  const db = open(); applySchema(db);
  for (const [k, v] of [['project_id', 'owlc'], ['project_uuid', CTX.project_uuid], ['project_name', 'owlc'], ['entry_sequence', '0'], ['session_counter', '25']]) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k, v);
  for (let i = 0; i < 24; i++) ids.push(await create(db, `Note ${i} ${i % 3 === 0 ? 'gantry' : i % 3 === 1 ? 'harbour' : 'ledger'} log`, i % 4 === 0 ? LONG(`topic ${i}`, i % 7) : `Short note ${i}: ${i % 5 === 0 ? 'calibration of the quillon' : 'unrelated text'}.`,
    { type: i % 6 === 0 ? 'decision' : 'observation' }));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
});
afterAll(() => { owlCorpusReset(); try { rmSync(dir, { recursive: true, force: true }); } catch { /* isolation root cleanup is best effort */ } });

describe('CP114 production cache identity and retention', () => {
  test('project names are resolved on every call, including a warm handle after rename', async () => {
    // scenario also requires the pre-rename page to differ. The stale-control mode itself
    // cannot keep the old project: the production project key deliberately separates it.
    await scenario(w => { w.query("UPDATE project_meta SET value='renamed' WHERE key='project_id'").run(); }, { query: 'renamed:1', discriminating: false });
  });
  test('logical project identity partitions corpus retention even when its name is unchanged', async () => {
    fresh(); const db = open(); owlCorpusReset();
    try {
      const before = await run(db, 'token', Q);
      expect(owlCorpusMemory().projects).toBe(1);
      db.query("UPDATE project_meta SET value='c1140000-0000-4000-8000-0000000000c2' WHERE key='project_uuid'").run();
      expect(await run(db, 'token', Q)).toBe(before);
      expect(owlCorpusMemory().projects).toBe(2);
      expect(await run(db, 'token', Q)).toBe(await run(db, 'off', Q));
    } finally { db.close(); }
  });
  test('byte-budget eviction releases the retained project, not the in-flight page', async () => {
    fresh(); const db = open(); owlCorpusReset();
    try {
      const expected = await run(db, 'off', Q);
      expect(await run(db, 'token', Q)).toBe(expected);
      expect(owlCorpusMemory().projects).toBe(1);
      expect(owlCorpusMemory().estimatedBytes).toBeGreaterThan(1024);
      __testOnlyOwlCorpusBudgets(1024, 2048);
      expect(await run(db, 'token', Q)).toBe(expected);
      expect(owlCorpusMemory()).toEqual({ projects: 0, estimatedBytes: 0 });
      expect(await run(db, 'token', Q)).toBe(expected);
      expect(owlCorpusMemory().estimatedBytes).toBe(0);
    } finally { __testOnlyOwlCorpusBudgets(); owlCorpusReset(); db.close(); }
  });
});

/**
 * One scenario: warm every mode's view, apply the write (on `writer`), then search on `reader`: token and validate equal off;
 * stale-control differs from off when `discriminating` (the write touches something the cache holds).
 */
async function scenario(write: (w: Database) => Promise<void> | void, o: { query?: string; extra?: Record<string, unknown>; other?: boolean; discriminating?: boolean } = {}) {
  fresh();
  const query = o.query ?? Q, reader = open(), writer = o.other ? open() : reader;
  owlCorpusReset();
  const before = await run(reader, 'off', query, o.extra);
  for (const m of ['token', 'stale-control'] as const) expect(await run(reader, m, query, o.extra)).toBe(before); // warm caches; equal before the write
  await write(writer);
  const off = await run(reader, 'off', query, o.extra);
  expect(off).not.toBe(before); // the write changes the uncached page (a real positive)
  const stale = await run(reader, 'stale-control', query, o.extra);
  OWL_CORPUS.stats.trusted = 0;
  const tok = await run(reader, 'token', query, o.extra);
  const val = await run(reader, 'validate', query, o.extra);
  expect(tok).toBe(off);
  expect(val).toBe(off);
  if (o.discriminating !== false) expect(stale).not.toBe(off);
  if (writer !== reader) writer.close();
  reader.close();
  return { stale, off };
}

describe('CP114 R2b corpus cache: steady state', () => {
  test('repeated calls on one connection are trusted (no reads) and equal the uncached path; filters and include_archived too', async () => {
    fresh(); const db = open(); owlCorpusReset();
    for (const extra of [{}, { type: 'decision' }, { include_archived: true }, {}]) {
      const off = await run(db, 'off', Q, extra);
      expect(await run(db, 'token', Q, extra)).toBe(off);
      const s0 = { ...OWL_CORPUS.stats };
      expect(await run(db, 'token', Q, extra)).toBe(off);
      expect(OWL_CORPUS.stats.trusted).toBe(s0.trusted + 1);
      expect(OWL_CORPUS.stats.contentRows).toBe(s0.contentRows);
      expect(OWL_CORPUS.stats.headRows).toBe(s0.headRows);
    }
    db.close();
  });
  test('a read-only connection has no own writes and still equals the uncached path (validated each call or trusted by token)', async () => {
    fresh(); const db = open(true); owlCorpusReset();
    const off = await run(db, 'off', Q);
    expect(await run(db, 'token', Q)).toBe(off);
    expect(await run(db, 'token', Q)).toBe(off);
    db.close();
  });
});

for (const other of [false, true]) describe(`CP114 R2b corpus cache: writes by ${other ? 'another connection' : 'the same connection'}`, () => {
  test('create: new entries join the page and the population frequencies', async () => {
    await scenario(async w => { for (let k = 0; k < 6; k++) await create(w, `Quillon gantry calibration memo ${k}`, `The quillon gantry calibration, part ${k}.`); }, { other });
  });
  test('update content (version bump): an entry gains the query terms', async () => {
    await scenario(w => update(w, ids[7]!, { content: 'Quillon gantry calibration: the full procedure for the quillon gantry.' }), { other });
  });
  test('production: raw content WITHOUT a version bump invalidates windows and population IDF', async () => {
    await scenario(w => { w.query("UPDATE state_entries SET content = 'Quillon gantry calibration: the full procedure for the quillon gantry.' WHERE entry_id = ?").run(ids[7]!); }, { other });
  });
  test('update title only', async () => {
    await scenario(w => update(w, ids[11]!, { title: 'Quillon gantry calibration (renamed)' }), { other });
  });
  test('summary change WITHOUT a version bump (raw write): header tokens and header admission follow it', async () => {
    await scenario(w => { w.query("UPDATE state_entries SET compact_summary = 'quillon gantry calibration summary' WHERE entry_id = ?").run(ids[13]!); }, { other });
  });
  test('tags/triggers/section/subject change WITHOUT a version bump (raw write)', async () => {
    await scenario(w => { w.query("UPDATE state_entries SET tags = '[\"quillon\",\"gantry\"]', triggers = '[\"harbour\"]', section = 'calibration', subject_id = 'quillon-gantry' WHERE entry_id = ?").run(ids[17]!); }, { other });
  });
  test('supersede: the old entry leaves the default population, its successor arrives', async () => {
    await scenario(async w => { await supersedeEntry(w, { entry_id: ids[5]!, new_content: 'Quillon gantry calibration superseding text.', reason: 'cp114 test' } as SupersedeInput, null, WRITER); }, { other });
  });
  test('archive (invalidation without replacement): the entry leaves the population; include_archived still sees it', async () => {
    await scenario(w => { w.query("UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(ids[0]!); }, { other });
    await scenario(w => { w.query("UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded', injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(ids[10]!); }, { other, extra: { include_archived: true } });
  });
  test('status change: the page follows (status is read per call, never cached: the negative cannot discriminate and is not required to)', async () => {
    // the page's top row changes status (wP = 1 here, so its prior moves its score)
    await scenario(async w => { const top = JSON.parse(await run(w, 'off', Q)).results[0].entry_id; await update(w, top, { epistemic_status: 'disputed' }); }, { other, discriminating: false });
  });
  test('a filtered call: a NON-candidate population row changes the frequencies only (IDF), and the page follows', async () => {
    // version-bumping updates (content is fixed by version, as CP 3.10's window cache already takes it; see the report)
    await scenario(async w => { for (const k of [1, 2, 4, 7, 8, 9, 13, 14]) await update(w, ids[k]!, { content: `Observation ${k}: quillon quillon notes.` }); }, { other, extra: { type: 'decision' } });
  });
  test('exact route: a CP identifier written into an entry is found by the exact route', async () => {
    await scenario(w => update(w, ids[19]!, { content: 'This entry records CP-owl-777 and its outcome.' }), { other, query: 'CP-owl-777' });
  });
});

describe('CP114 R2b presence: the scorer from precomputed presence equals the probing scorer', () => {
  test('random rows (short, long, and more than 28 pieces) and random queries, every switch set: identical results', () => {
    let s = 1142401; const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    const vocab = Array.from({ length: 60 }, (_, i) => `w${i}`), pick = () => vocab[Math.floor(rnd() * vocab.length)]!;
    const para = (n: number) => Array.from({ length: n }, () => Array.from({ length: 12 }, pick).join(' ')).join('. ');
    const texts = Array.from({ length: 80 }, (_, i) => ({ entry_id: `p:${i + 1}`, title: `t ${pick()} ${pick()}`, summary: rnd() < 0.5 ? `s ${pick()}` : null,
      subject: rnd() < 0.3 ? pick() : null, section: 'sec', tags: null, triggers: null,
      content: i % 10 === 0 ? para(2400) : i % 3 === 0 ? para(60) : para(4) }));
    const models = texts.map(t => owlEntryModel(t, 'p'));
    expect(models.some(m => m.pieces.length > 28)).toBe(true);
    const rows = texts.map((t, i) => ({ text: t, model: models[i]!, modifiedAt: '2026-10-01 00:00:00', lead: 0.25 + 0.3 * rnd(),
      pieces: models[i]!.long ? Array.from({ length: models[i]!.spans.length }, () => 0.25 + 0.3 * rnd()) : null, product: 0.5 + rnd(), keyword: rnd() < 0.3, trigger: false }));
    const switchSets = [OWL_ALL_ON, { ...OWL_ALL_ON, pairWindows: false }, { ...OWL_ALL_ON, windows: false }, { ...OWL_ALL_ON, headerAdmission: false }, { ...OWL_ALL_ON, idTokens: false }];
    for (let q = 0; q < 40; q++) {
      const query = Array.from({ length: 1 + Math.floor(rnd() * (q % 8 === 0 ? 34 : 9)) }, pick).join(' ') + (q % 5 === 0 ? ' p:7' : '');
      for (const sw of switchSets) {
        const params = { ...PARAMS, switches: sw }, terms = owlQueryTerms(query, sw.idTokens), idf = owlIdf(terms, models);
        const start = new Int32Array(rows.length + 1), tj: number[] = [], to: number[] = [];
        rows.forEach((r, i) => { terms.forEach((t, j) => { if (r.model.whole.has(t)) { tj.push(j); to.push(owlOccurrence(r.model, t)); } }); start[i + 1] = tj.length; });
        const presence: OwlPresence = { start, term: Int32Array.from(tj), occ: Int32Array.from(to) };
        const base = { params, query, rows, idf, meaning: true, pageEnd: 10, laneSize: 2, tie: evidenceTie as any };
        expect(JSON.stringify(owlScoreCall({ ...base, presence }))).toBe(JSON.stringify(owlScoreCall(base)));
      }
    }
  });
});

describe('CP114 R2b corpus cache: audit regressions (M1-M3, content without a version bump)', () => {
  test('M1: a search inside a caller transaction, then ROLLBACK, then an equal-count own write: the page still equals the uncached path', async () => {
    fresh(); const db = open(); owlCorpusReset();
    await run(db, 'token', 'CP-stm-777');
    db.exec('BEGIN'); db.query("UPDATE state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(await run(db, 'off', 'CP-stm-777'));
    db.exec('ROLLBACK');
    db.query("UPDATE state_entries SET title = 'changed second' WHERE entry_id = ?").run(ids[2]!);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(await run(db, 'off', 'CP-stm-777'));
    expect(await run(db, 'token', Q)).toBe(await run(db, 'off', Q));
    db.close();
  });
  test('M1: the same with SAVEPOINT / ROLLBACK TO inside an outer transaction', async () => {
    fresh(); const db = open(); owlCorpusReset();
    await run(db, 'token', 'CP-stm-777');
    db.exec('BEGIN'); db.exec('SAVEPOINT s'); db.query("UPDATE state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(await run(db, 'off', 'CP-stm-777'));
    db.exec('ROLLBACK TO s'); db.exec('RELEASE s');
    db.query("UPDATE state_entries SET title = 'changed second' WHERE entry_id = ?").run(ids[2]!);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(await run(db, 'off', 'CP-stm-777'));
    db.exec('COMMIT');
    expect(await run(db, 'token', 'CP-stm-777')).toBe(await run(db, 'off', 'CP-stm-777'));
    db.close();
  });
  test('M2: a TEMP table shadowing state_entries, then updated: the page equals the uncached path', async () => {
    fresh(); const db = open(); owlCorpusReset();
    await run(db, 'token', 'CP-stm-777');
    db.exec('CREATE TEMP TABLE state_entries AS SELECT * FROM main.state_entries');
    db.query("UPDATE temp.state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    const off = await run(db, 'off', 'CP-stm-777');
    expect(await run(db, 'token', 'CP-stm-777')).toBe(off);
    expect(await run(db, 'validate', 'CP-stm-777')).toBe(off);
    db.close();
  });
  test('M3: cross-project phase 1 resolves no project name; an identity change between the phases gives the uncached result', async () => {
    // The audit's scenario: a long entry whose own qualified ID appears only at its end; under the renamed project the head's header
    // supplies the qualified ID token, under a name memoised before the rename only the last window does.
    const seq = async (mode: OwlCorpusMode) => {
      fresh(); const db = open(); owlCorpusReset();
      const id = await create(db, 'memo', 'placeholder'), n = id.slice(id.lastIndexOf(':') + 1);
      db.query('UPDATE state_entries SET content = ?, version = version + 1 WHERE entry_id = ?').run(`owlb gamma opening ${n}. ` + 'routine filler '.repeat(500) + `\n\nowlb:${n} gamma`, id);
      const q = `"owlb:${n} gamma"`;
      OWL_CORPUS.mode = mode;
      collectOwlPhase1(db, { query: q, max_results: 10 } as any, { family: 'b2c', owl: { params: PARAMS } } as any, null, undefined);
      db.query("UPDATE project_meta SET value = 'owlb' WHERE key = 'project_id'").run();
      const out = await run(db, mode, q); db.close(); return out;
    };
    expect(await seq('token')).toBe(await seq('off'));
  });
  test('NOTE: raw content written WITHOUT a version bump: exact-route matching and lane text read content fresh, as 94b39ce3 did', async () => {
    for (const other of [false, true]) {
      fresh(); const r = open(), w = other ? open() : r; owlCorpusReset();
      for (const q of ['CP-stm-777', Q]) await run(r, 'token', q);
      w.query("UPDATE state_entries SET content = content || ' CP-stm-777' WHERE entry_id = ?").run(ids[4]!);
      for (const q of ['CP-stm-777', Q]) { const off = await run(r, 'off', q); expect(await run(r, 'token', q)).toBe(off); expect(await run(r, 'validate', q)).toBe(off); }
      if (w !== r) w.close(); r.close();
    }
  });
});

describe('CP114 R2b corpus cache: re-audit and third-audit regressions (R1, R2, A1)', () => {
  test('R1: a TEMP table or view named STATE_ENTRIES or State_Entries shadows state_entries: the page equals the uncached path', async () => {
    for (const spelling of ['STATE_ENTRIES', 'State_Entries']) for (const kind of ['table', 'view'] as const) {
      fresh(); const db = open(); owlCorpusReset();
      const before = await run(db, 'off', 'CP-stm-777'); await run(db, 'token', 'CP-stm-777');
      if (kind === 'table') { db.exec(`CREATE TEMP TABLE ${spelling} AS SELECT * FROM main.state_entries`); db.query(`UPDATE temp.${spelling} SET title = 'CP-stm-777' WHERE entry_id = ?`).run(ids[1]!); }
      else { db.exec('CREATE TEMP TABLE shadow_rows AS SELECT * FROM main.state_entries'); db.exec(`CREATE TEMP VIEW ${spelling} AS SELECT * FROM temp.shadow_rows`); db.query("UPDATE temp.shadow_rows SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!); }
      const off = await run(db, 'off', 'CP-stm-777');
      expect(off).not.toBe(before); // the shadow really changes what the search reads
      expect(await run(db, 'token', 'CP-stm-777')).toBe(off);
      expect(await run(db, 'validate', 'CP-stm-777')).toBe(off);
      db.close();
    }
  });
  test('R2: a helper trigger dropped, a write it never saw, the trigger recreated identically, all between calls: the page equals the uncached path', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const before = await run(db, 'off', 'CP-stm-777'); await run(db, 'token', 'CP-stm-777');
    db.exec('DROP TRIGGER temp.sams_owl114_upd');
    db.query("UPDATE main.state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    db.exec('CREATE TEMP TRIGGER sams_owl114_upd AFTER UPDATE ON main.state_entries BEGIN UPDATE sams_owl114_gen SET g = g + 1; END;');
    const off = await run(db, 'off', 'CP-stm-777');
    expect(off).not.toBe(before);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(off);
    db.close();
  });
  test('A1: the counter only increases: a reset after an own write is refused (as are insert and delete), and the page follows the write', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const before = await run(db, 'off', 'CP-stm-777'); await run(db, 'token', 'CP-stm-777');
    const g0 = db.query<{ g: number }, []>('SELECT g FROM temp.sams_owl114_gen').get()!.g;
    db.query("UPDATE main.state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    expect(() => db.exec(`UPDATE temp.sams_owl114_gen SET g = ${g0}`)).toThrow();
    expect(() => db.exec('DELETE FROM temp.sams_owl114_gen')).toThrow();
    expect(() => db.exec('INSERT INTO temp.sams_owl114_gen (g) VALUES (0)')).toThrow();
    expect(db.query<{ g: number }, []>('SELECT g FROM temp.sams_owl114_gen').get()!.g).toBeGreaterThan(g0);
    const off = await run(db, 'off', 'CP-stm-777');
    expect(off).not.toBe(before);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(off);
    db.close();
  });
  test('A1: a guard dropped, the write, the counter reset, the guard recreated, all between calls: the token changes and the page follows', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const before = await run(db, 'off', 'CP-stm-777'); await run(db, 'token', 'CP-stm-777');
    const g0 = db.query<{ g: number }, []>('SELECT g FROM temp.sams_owl114_gen').get()!.g;
    db.exec('DROP TRIGGER temp.sams_owl114_gen_upd');
    db.query("UPDATE main.state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    db.exec(`UPDATE temp.sams_owl114_gen SET g = ${g0}`);
    db.exec("CREATE TEMP TRIGGER sams_owl114_gen_upd BEFORE UPDATE ON sams_owl114_gen WHEN NEW.g IS NOT OLD.g + 1 BEGIN SELECT RAISE(ABORT, 'reserved: sams_owl114_gen'); END;");
    const off = await run(db, 'off', 'CP-stm-777');
    expect(off).not.toBe(before);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(off);
    db.close();
  });
  test('A1: reserved objects created by other code before this module: the connection is never trusted, and the page follows a write', async () => {
    fresh(); const db = open(); owlCorpusReset();
    db.exec('CREATE TEMP TABLE sams_owl114_gen (g INTEGER NOT NULL); INSERT INTO sams_owl114_gen (g) VALUES (0);');
    const before = await run(db, 'off', 'CP-stm-777');
    expect(await run(db, 'token', 'CP-stm-777')).toBe(before);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(before);
    db.query("UPDATE main.state_entries SET title = 'CP-stm-777' WHERE entry_id = ?").run(ids[1]!);
    const off = await run(db, 'off', 'CP-stm-777');
    expect(off).not.toBe(before);
    expect(await run(db, 'token', 'CP-stm-777')).toBe(off);
    expect(OWL_CORPUS.stats.trusted).toBe(0);
    expect(OWL_CORPUS.stats.tokenless).toBeGreaterThan(0);
    db.close();
  });
});

describe('CP114 R2b corpus cache: transactions and connections', () => {
  test('a rolled-back own write leaves the cache valid and the page unchanged', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const off = await run(db, 'off', Q); await run(db, 'token', Q);
    db.exec('BEGIN'); db.query("UPDATE state_entries SET content = 'quillon gantry calibration' WHERE entry_id = ?").run(ids[21]!); db.exec('ROLLBACK');
    expect(await run(db, 'token', Q)).toBe(off);
    db.close();
  });
  test('two connections searching the same file alternately, writes on one: both follow every write', async () => {
    fresh(); const a = open(), b = open(); owlCorpusReset();
    for (let k = 0; k < 4; k++) {
      (k % 2 ? a : b).query('UPDATE state_entries SET content = ? WHERE entry_id = ?').run(`quillon gantry calibration round ${k} ${'x'.repeat(k * 900)}`, ids[22 - k]!);
      for (const db of [a, b, a]) expect(await run(db, 'token', Q)).toBe(await run(db, 'off', Q));
    }
    a.close(); b.close();
  });
  test('presence strategies (postings, rows, auto) give the uncached page for filtered, archived and exact calls', async () => {
    fresh(); const db = open(); owlCorpusReset();
    const calls: [string, Record<string, unknown>][] = [[Q, {}], [Q, { type: 'decision' }], [Q, { include_archived: true }], ['routine filler gantry', { type: 'decision' }], ['CP-stm-777 quillon', {}]];
    db.query("UPDATE state_entries SET content = content || ' CP-stm-777' WHERE entry_id = ?").run(ids[5]!);
    for (const [q, extra] of calls) {
      const off = await run(db, 'off', q, extra);
      for (const s of ['postings', 'rows', 'auto'] as const) { OWL_CORPUS.presence = s; try { expect(await run(db, 'token', q, extra)).toBe(off); } finally { OWL_CORPUS.presence = 'auto'; } }
    }
    expect(OWL_CORPUS.stats.presenceRows).toBeGreaterThan(0);
    db.close();
  });
  test('the TEMP counter is per connection and nothing persistent is created', () => {
    const db = open();
    const main = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE name LIKE 'sams_owl114%'").get()!.n;
    expect(main).toBe(0);
    db.close();
  });
});
