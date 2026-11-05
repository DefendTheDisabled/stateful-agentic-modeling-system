/**
 * CP-stm-114 memory fixes (structure only): set iteration order is irrelevant to every consumer (F2a, with an order-sensitive
 * positive control); the folded postings, rows built after a fold, dead slots and the defensive stale-row path all give the
 * uncached page and the probing presence (F1); remote-only corpora are released after the idle interval and home corpora are
 * not (F5), through the real federated dispatcher.
 * Author: Partner-Opus ses_e663650d7ffeOLxj2Zu1NSW3yz 2026-11-01T21:05-06:00
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { openFederation, registerProject } from '../../src/core/federation.js';
import * as accessor from '../../src/embedding/state-vectors.js';
import * as querySpace from '../../src/embedding/space-query.js';
import { resetSpaceHealthForTests, tagSpaceProvider } from '../../src/embedding/space-health.js';
import { QWEN3_8B_ATTRIBUTION } from '../../src/embedding/vector-space.js';
import { drainSpaceFamilies } from '../../src/lifecycle/space-migration.js';
import { hybridSearch, searchStateProject } from '../../src/read/search.js';
import { evidenceTie, withSearchReadSnapshot } from '../../src/read/search-experiment.js';
import { OWL_CORPUS, OWL_CORPUS_REMOTE_IDLE_MS, OwlCorpusCall, owlCorpusEnsure, owlCorpusMemory, owlCorpusReset, owlCorpusSweep,
  __testOnlyOwlCorpusRemoteIdle, type OwlCorpusMode, type OwlNarrowRow } from '../../src/read/search-owl-corpus.js';
import { compactOwlModel, OwlTermPool } from '../../src/read/search-owl-model.js';
import { OWL_ALL_ON, owlEntryModel, owlIdf, owlOccurrence, owlQueryTerms, owlScoreCall, validateOwlParams,
  type OwlEntryModel, type OwlEntryText, type OwlPresence, type OwlTerms } from '../../src/read/search-owl.js';
import { owlUnitQuery, type StateSearchPlan } from '../../src/read/search-owl-production.js';
import { addEntry, arrange, fake8b, fakeVector, longText, migratedDb, Q, resolverFor } from '../fixtures/cp108-families.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const PARAMS = validateOwlParams({ lambda: 0.135, c0: 0.15, wP: 1, sigmaFloor: null, t: 0.38, reference: { mu: 0.36, sigma: 0.058 }, switches: { ...OWL_ALL_ON } });
const opened = new Set<Database>(), spies: { mockRestore(): void }[] = [];
const own = <T extends Database>(db: T): T => { opened.add(db); return db; };
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const db of opened) db.close(); opened.clear();
  accessor.resetStateVectorCache(); owlCorpusReset(); resetSpaceHealthForTests(); OWL_CORPUS.mode = 'token'; OWL_CORPUS.presence = 'auto';
  __testOnlyOwlCorpusRemoteIdle();
});
let s = 1140401;
const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
const vocab = Array.from({ length: 90 }, (_, i) => `w${i}`), pick = () => vocab[Math.floor(rnd() * vocab.length)]!;
const para = (n: number) => Array.from({ length: n }, () => Array.from({ length: 12 }, pick).join(' ')).join('. ');

// ---------- F2a ----------
/** Same members as `set`, iterated in the given order. */
class Permuted implements OwlTerms {
  constructor(private readonly set: OwlTerms, private readonly order: string[]) {}
  get size(): number { return this.set.size; }
  has(t: string): boolean { return this.set.has(t); }
  [Symbol.iterator](): IterableIterator<string> { return this.order[Symbol.iterator](); }
}
function permute(m: OwlEntryModel, how: 'reverse' | 'shuffle'): OwlEntryModel {
  const p = (set: OwlTerms) => { const o = [...set]; if (how === 'reverse') o.reverse(); else for (let i = o.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [o[i], o[j]] = [o[j]!, o[i]!]; } return new Permuted(set, o); };
  return { long: m.long, header: p(m.header), summarySubject: p(m.summarySubject), head: p(m.head), pieces: m.pieces.map(p), spans: m.spans, whole: p(m.whole) };
}

describe('memory F2a: no consumer depends on set iteration order', () => {
  test('confusable: an order-sensitive sum over the sets differs under permutation; scores, IDF, occurrence and presence do not', () => {
    const texts: OwlEntryText[] = Array.from({ length: 60 }, (_, i) => ({ entry_id: `p:${i + 1}`, title: `t ${pick()} ${pick()}`, summary: rnd() < 0.5 ? `s ${pick()} ${pick()}` : null,
      subject: rnd() < 0.3 ? pick() : null, section: 'sec', tags: rnd() < 0.2 ? `["${pick()}"]` : null, triggers: null,
      content: i % 10 === 0 ? para(2400) : i % 3 === 0 ? para(60) : para(4) }));
    const plain = texts.map(t => owlEntryModel(t, 'p')), pool = new OwlTermPool(), compact = plain.map(m => compactOwlModel(m, pool));
    const variants: Record<string, OwlEntryModel[]> = { plain, compact, reverse: plain.map(m => permute(m, 'reverse')), shuffle: plain.map(m => permute(m, 'shuffle')) };
    expect(plain.some(m => m.pieces.length > 28)).toBe(true);
    // Positive control: doubles of mixed magnitude summed in iteration order. If any consumer summed over set order, this is
    // the kind of difference it would show; the permutations really change it.
    const weight = (t: string) => { let x = 0; for (let i = 0; i < t.length; i++) x = (x * 31 + t.charCodeAt(i)) >>> 0; return x % 3 === 0 ? 1e16 : x % 3 === 1 ? -1e16 : 1 + (x % 997) / 7; };
    const orderSum = (set: OwlTerms) => { let sum = 0; for (const t of set) sum += weight(t); return sum; };
    for (const v of ['compact', 'reverse', 'shuffle']) expect(variants[v]!.some((m, i) => orderSum(m.whole) !== orderSum(plain[i]!.whole))).toBe(true);
    const switchSets = [OWL_ALL_ON, { ...OWL_ALL_ON, pairWindows: false }, { ...OWL_ALL_ON, windows: false }, { ...OWL_ALL_ON, headerAdmission: false }];
    for (let q = 0; q < 30; q++) {
      const query = Array.from({ length: 1 + Math.floor(rnd() * (q % 7 === 0 ? 34 : 8)) }, pick).join(' ') + (q % 5 === 0 ? ' p:7' : '');
      for (const sw of switchSets) {
        const params = { ...PARAMS, switches: sw }, terms = owlQueryTerms(query, sw.idTokens);
        const outs = Object.entries(variants).map(([name, models]) => {
          const idf = owlIdf(terms, models);
          const start = new Int32Array(models.length + 1), tj: number[] = [], to: number[] = [];
          models.forEach((m, i) => { terms.forEach((t, j) => { if (m.whole.has(t)) { tj.push(j); to.push(owlOccurrence(m, t)); } }); start[i + 1] = tj.length; });
          const presence: OwlPresence = { start, term: Int32Array.from(tj), occ: Int32Array.from(to) };
          const rows = models.map((model, i) => ({ text: texts[i]!, model, modifiedAt: '2026-10-01 00:00:00', lead: 0.25 + ((i * 37) % 30) / 100,
            pieces: model.long ? Float64Array.from(model.spans, (_, k) => 0.25 + ((i + k * 7) % 30) / 100) : null, product: 0.5 + (i % 9) / 10, keyword: i % 4 === 0, trigger: false }));
          const base = { params, query, rows, idf, meaning: true, pageEnd: 10, laneSize: 2, tie: evidenceTie as never };
          return { name, out: JSON.stringify({ idf: [...idf.df], pres: [...presence.start, -1, ...presence.term, -1, ...presence.occ],
            a: owlScoreCall({ ...base, presence }), b: owlScoreCall(base) }) };
        });
        for (const o of outs) expect(o.out).toBe(outs[0]!.out);
      }
    }
  });
});

// ---------- F1: folded postings, rows built after a fold, dead slots, stale rows ----------
const CTX = { session_index: 25, current_phase: null, project_id: 'owlm', project_uuid: 'c1140000-0000-4000-8000-0000000000f1' };
const h = (x: string) => { let v = 2166136261; for (let i = 0; i < x.length; i++) v = Math.imul(v ^ x.charCodeAt(i), 16777619) >>> 0; return v / 4294967296; };
function vectorsFor(db: Database, query: string) {
  const text = (id: number) => db.query<any, [number]>('SELECT entry_id, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries WHERE id = ?').get(id);
  return { space: 'test',
    leadCosines(rows: readonly { id: number }[]) { const m = new Map<number, number>(); for (const r of rows) { const t = text(r.id); m.set(r.id, 0.25 + 0.25 * h(`${query}|${t.title}|${t.content.slice(0, 64)}`)); } return m; },
    pieceCosines(rows: readonly { id: number }[]) {
      const m = new Map<number, number[]>();
      for (const r of rows) {
        const t = text(r.id), n = owlEntryModel({ entry_id: t.entry_id, title: t.title, summary: t.compact_summary, subject: t.subject_id, section: t.section, tags: t.tags, triggers: t.triggers, content: t.content }, 'owlm').spans.length;
        if (n >= 2) m.set(r.id, Array.from({ length: n }, (_, k) => 0.25 + 0.3 * h(`${query}|${r.id}|${k}|${t.content.length}`)));
      }
      return m;
    } };
}
async function run(db: Database, mode: OwlCorpusMode, query: string, extra: Record<string, unknown> = {}): Promise<string> {
  OWL_CORPUS.mode = mode;
  let sink: unknown = null;
  try {
    const res = await searchStateProject(db, { query, max_results: 10, ...extra } as never, null, CTX, true, null, undefined, undefined,
      { family: 'b2c', owl: { params: PARAMS, vectors: vectorsFor(db, query) as never, sink: (x: unknown) => { sink = x; } } } as never);
    return JSON.stringify({ results: res.results.map((r: any) => ({ ...r, staleness_days: undefined })), total: res.total_matches, sink });
  } finally { OWL_CORPUS.mode = 'token'; }
}
function bigHome(n = 330): { db: Database; ids: number[] } {
  const db = own(migratedDb());
  for (const [k, v] of [['project_id', 'owlm'], ['project_uuid', CTX.project_uuid], ['project_name', 'owlm']]) db.query('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)').run(k!, v!);
  const ids = Array.from({ length: n }, (_, i) => {
    const id = addEntry(db, i % 9 === 0 ? para(220) : i % 4 === 0 ? para(30) : para(3), i % 7 === 0 ? 'decision' : 'observation');
    db.query('UPDATE state_entries SET title = ?, compact_summary = ? WHERE id = ?').run(`note ${pick()} ${pick()}`, rnd() < 0.4 ? `sum ${pick()}` : null, id);
    return id;
  });
  return { db, ids };
}
const QS = ['w3 w17 w44', 'w8 w9', 'w61 w2 w33 w70 w5', 'w12'];

describe('memory F1: the folded index and its exceptions give the uncached page', () => {
  test('first call folds; later edits are probed until the next fold; every strategy equals the uncached path', async () => {
    const { db, ids } = bigHome();
    const s0 = { ...OWL_CORPUS.stats };
    for (const q of QS) expect(await run(db, 'token', q)).toBe(await run(db, 'off', q));
    expect(OWL_CORPUS.stats.folds - s0.folds).toBe(1);
    // a few edits (content without a version bump, and with one): rebuilt rows wait outside the postings and are probed
    db.query('UPDATE state_entries SET content = ? WHERE id = ?').run(`${para(5)} w3 w17 w44 w8`, ids[5]!);
    db.query('UPDATE state_entries SET content = ?, version = version + 1 WHERE id = ?').run(para(250), ids[18]!);
    db.query("UPDATE state_entries SET title = 'w9 w12 retitled' WHERE id = ?").run(ids[40]!);
    const s1 = { ...OWL_CORPUS.stats };
    for (const q of QS) for (const strategy of ['postings', 'rows', 'auto'] as const) {
      const off = await run(db, 'off', q);
      OWL_CORPUS.presence = strategy;
      try { expect(await run(db, 'token', q)).toBe(off); } finally { OWL_CORPUS.presence = 'auto'; }
    }
    expect(OWL_CORPUS.stats.folds).toBe(s1.folds);
    expect(OWL_CORPUS.stats.probedRows - s1.probedRows).toBeGreaterThan(0);
    // many edits: the next call folds again (dropping the dead slots) and still equals the uncached path
    for (const id of ids.slice(60, 340)) db.query('UPDATE state_entries SET content = content || ? WHERE id = ?').run(` ${pick()} w44`, id);
    for (const q of QS) expect(await run(db, 'token', q)).toBe(await run(db, 'off', q));
    expect(OWL_CORPUS.stats.folds - s1.folds).toBe(1);
    for (const extra of [{ type: 'decision' }, { include_archived: true }]) for (const q of QS) expect(await run(db, 'token', q, extra)).toBe(await run(db, 'off', q, extra));
  });
  test('presence for a stale row state (replaced since its call read it) is its own probing presence, never another row\'s postings', () => {
    const { db, ids } = bigHome();
    owlCorpusEnsure(db);
    const read = (): { call: OwlCorpusCall; rows: ReturnType<OwlCorpusCall['rows']> } => withSearchReadSnapshot(db, () => {
      const narrow = db.query<OwlNarrowRow, []>('SELECT id, entry_id, subject_id, section, tags, triggers FROM state_entries ORDER BY id').all();
      const call = new OwlCorpusCall(db, 'unit', 'owlm', text => owlEntryModel(text, 'owlm'), CTX.project_uuid);
      return { call, rows: call.rows(narrow) };
    });
    const terms = owlQueryTerms('w3 w17 w44 w8 w61', true);
    const first = read();
    first.call.presence(first.rows, terms); // folds
    // Replace most row states, so the next fold reassigns every slot: a stale state's old slot then holds ANOTHER state's postings.
    for (const id of ids.slice(0, 300)) db.query('UPDATE state_entries SET content = ? WHERE id = ?').run(`changed ${id} ${para(3)}`, id);
    const second = read(), folds = OWL_CORPUS.stats.folds;
    expect(second.rows[3]!.model).not.toBe(first.rows[3]!.model);
    second.call.presence(second.rows, terms);
    expect(OWL_CORPUS.stats.folds).toBe(folds + 1);
    for (const strategy of ['postings', 'rows'] as const) {
      const got = first.call.presence(first.rows, terms, strategy); // first.rows[3] is now stale
      first.rows.forEach((r, i) => {
        const want: number[][] = [];
        terms.forEach((t, j) => { if (r.model.whole.has(t)) want.push([j, owlOccurrence(r.model, t)]); });
        const have: number[][] = [];
        for (let e = got.start[i]!; e < got.start[i + 1]!; e++) have.push([got.term[e]!, got.occ[e]!]);
        expect(have).toEqual(want);
      });
    }
  });
});

// ---------- F5: remote idle release ----------
const UUID = 'c1140000-0000-4000-8000-0000000000f2', OTHER = 'c1140000-0000-4000-8000-0000000000f3';
const HCTX = { project_id: 'owlmem', project_uuid: UUID, session_index: 25, current_phase: null };
async function vectorHome(path: string, uuid: string) {
  const db = own(migratedDb(path));
  for (const [key, value] of [['project_id', 'owlmem'], ['project_name', 'owlmem'], ['project_uuid', uuid]]) db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key!, value!);
  for (let i = 0; i < 12; i++) {
    const id = addEntry(db, i === 0 ? longText('quillon gantry') : `quillon ordinary fixture ${i}`);
    db.query('UPDATE state_entries SET entry_id=?, title=? WHERE id=?').run(`${uuid}:${i + 1}`, `note ${i}`, id);
  }
  arrange(db, 'state', 'active'); const provider = fake8b();
  await drainSpaceFamilies(db, provider, { owner: 'cp114-memory-test', resolver: resolverFor(provider) });
  const plan: StateSearchPlan = { regime: 'owl', query: { vector: fakeVector('quillon'), space: Q }, owl: { spaceId: Q.spaceId, query: owlUnitQuery(fakeVector('quillon')) } };
  return { db, plan };
}

describe('memory F5: remote-only corpora are released after the idle interval; home corpora are not', () => {
  test('retention classes, stickiness and the sweep', () => {
    const { db } = bigHome(20);
    owlCorpusEnsure(db);
    const touch = (key: string, retention: 'home' | 'remote') => withSearchReadSnapshot(db, () => {
      const narrow = db.query<OwlNarrowRow, []>('SELECT id, entry_id, subject_id, section, tags, triggers FROM state_entries ORDER BY id').all();
      const call = new OwlCorpusCall(db, key, 'owlm', text => owlEntryModel(text, 'owlm'), CTX.project_uuid, retention);
      call.rows(narrow); call.finish();
    });
    touch('remote-only', 'remote'); touch('home-only', 'home'); touch('both', 'remote'); touch('both', 'home');
    expect(owlCorpusMemory().projects).toBe(3);
    expect(owlCorpusSweep(Date.now())).toBe(0);
    expect(owlCorpusSweep(Date.now() + OWL_CORPUS_REMOTE_IDLE_MS)).toBe(1); // only 'remote-only'; 'both' became home
    expect(owlCorpusMemory().projects).toBe(2);
  });
  test('the timer releases an idle remote corpus without any further search', async () => {
    const { db } = bigHome(20);
    owlCorpusEnsure(db);
    __testOnlyOwlCorpusRemoteIdle(40);
    withSearchReadSnapshot(db, () => {
      const narrow = db.query<OwlNarrowRow, []>('SELECT id, entry_id, subject_id, section, tags, triggers FROM state_entries ORDER BY id').all();
      const call = new OwlCorpusCall(db, 'remote', 'owlm', text => owlEntryModel(text, 'owlm'), CTX.project_uuid, 'remote');
      call.rows(narrow); call.finish();
    });
    const before = OWL_CORPUS.stats.remoteReleased;
    expect(owlCorpusMemory().projects).toBe(1);
    await Bun.sleep(300);
    expect(owlCorpusMemory().projects).toBe(0);
    expect(OWL_CORPUS.stats.remoteReleased - before).toBe(1);
  });
  test('real federated dispatch: the lease-reached project is remote, the home project is home', async () => {
    const root = createIsolatedTestDir('cp114-memory-remote-'), project = join(root, 'remote'); mkdirSync(join(project, '.state'), { recursive: true });
    const path = join(project, '.state', 'sams.db'), remote = await vectorHome(path, OTHER), homeDb = await vectorHome(':memory:', UUID);
    const fed = own(openFederation(root));
    registerProject(fed, OTHER, project, 'owlmem'); remote.db.close(); opened.delete(remote.db); Bun.gc(true);
    renameSync(path, `${path}.moved`); renameSync(`${path}.moved`, path); // fixture handle released before the dispatcher opens its lease
    const p = fake8b(); p.embedQueryAttributed = async () => ({ vector: fakeVector('quillon'), binding: QWEN3_8B_ATTRIBUTION.binding, attribution: QWEN3_8B_ATTRIBUTION });
    tagSpaceProvider(p, Q.spaceId);
    spies.push(spyOn(querySpace, 'providerForSpace').mockReturnValue({ provider: p }));
    const out = await hybridSearch(homeDb.db, { query: 'quillon gantry', cross_project: true, project_ids: [OTHER] }, p, HCTX, true, fed);
    expect(out.results.length).toBeGreaterThan(0); expect(out.sources!.not_searched).toBeUndefined();
    expect(owlCorpusMemory().projects).toBe(1);
    await searchStateProject(homeDb.db, { query: 'quillon gantry', max_results: 10 }, null, HCTX, true, null, undefined, undefined, { family: 'b2c' }, { plan: homeDb.plan });
    expect(owlCorpusMemory().projects).toBe(2);
    expect(owlCorpusSweep(Date.now() + OWL_CORPUS_REMOTE_IDLE_MS)).toBe(1);
    expect(owlCorpusMemory().projects).toBe(1);
    expect(await hybridSearch(homeDb.db, { query: 'quillon gantry', cross_project: true, project_ids: [OTHER] }, p, HCTX, true, fed)).toEqual(out);
  });
});
