/**
 * CP-stm-114: in-process OWL corpus, derived from frozen R2b. Scoring is unchanged.
 * Author: Partner-Opus 2026-10-29T05:10-05:00
 * Edited by: Partner-GPT 2026-10-31T14:39-05:00 — compact models, project keys, content-SHA validation and byte-budgeted retention.
 *
 * Each database/project holds header text, integer-backed window models, term presence
 * postings and population document frequencies. No raw body or piece string is retained.
 * Project names are resolved by the caller per call. Revalidation compares actual raw
 * content SHA, version and all header fields; it does not presume version fixes content.
 *
 * The frozen trust token remains data_version | own TEMP-trigger counter | main/TEMP
 * schema versions, with the existing reserved-helper guards. An unowned/missing helper
 * makes the connection tokenless. A new handle or changed token revalidates the rows.
 * Replay, caller transactions and TEMP state_entries shadows bypass retained models.
 * Production phase 1 may prepare models; the legacy adapter phase 1 remains unchanged.
 *
 * finish() applies 96 MiB/project and 256 MiB/aggregate estimated-allocation budgets,
 * evicting least-recently-used projects. In-flight query memory still scales with its
 * population; these are retention budgets, not a measured RSS or transient heap cap.
 * TEMP objects are connection-local; this module creates no persistent table or migration.
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { Idf } from './search-coverage.js';
import { owlOccurrence, type OwlEntryModel, type OwlEntryText, type OwlPresence } from './search-owl.js';
import { compactOwlModel, OwlTermPool } from './search-owl-model.js';
import type { StateVectorRead } from '../embedding/state-vectors.js';

export type OwlCorpusMode = 'token' | 'validate' | 'off' | 'stale-control';
/**
 * Test seam. 'token' (default): trust an unchanged connection token; 'validate': always read and compare; 'off': the uncached 94b39ce3 path;
 * 'stale-control': NEGATIVE CONTROL ONLY - once a file has state, trust every cached row and the cached population whatever changed
 * (the freshness tests show it gives a different page after each write, so their equality checks can see staleness).
 */
export const OWL_CORPUS = {
  mode: 'token' as OwlCorpusMode,
  /** Test seam: presence strategy ('auto' chooses per call; both strategies give identical arrays). */
  presence: 'auto' as 'auto' | 'postings' | 'rows',
  stats: { trusted: 0, validated: 0, headRows: 0, contentRows: 0, dfBuilds: 0, dfDeltas: 0, tokenless: 0, narrowMismatch: 0, presenceRows: 0, bodyHashes: 0, witnessed: 0 },
};
export function owlCorpusReset(): void {
  FILES.clear();
  for (const k of Object.keys(OWL_CORPUS.stats) as (keyof typeof OWL_CORPUS.stats)[]) OWL_CORPUS.stats[k] = 0;
}

/** A cached row as a call sees it (content empty; slot: its place in the file's term index). */
export interface OwlCorpusRow { readonly text: OwlEntryText; readonly model: OwlEntryModel; readonly slot: number; readonly contentSha256: string; readonly version: number }
/** The narrow columns a call already holds for its rows (B2_NARROW_COLUMNS). */
export interface OwlNarrowRow { id: number; entry_id: string; subject_id: string | null; section: string | null; tags: string | null; triggers: string | null }
/** A cached row: its header text (content left empty: every consumer of raw content reads it fresh, as 94b39ce3 did), its window model, the project name the model was built under, and the epoch that last confirmed it. */
interface RowState { readonly id: number; readonly version: number; readonly contentSha256: string; readonly bytes: number; readonly project: string; readonly text: OwlEntryText; readonly model: OwlEntryModel; stamp: number; slot: number }
interface PopState { ids: number[]; states: RowState[]; df: Map<string, number>; stamp: number }
/**
 * Term index over the file's row states (for owlScoreCall's presence): per token, the slots of the row states whose whole holds
 * it, with owlOccurrence's mask. A replaced row state's slot goes dead (never mapped again); dead slots are compacted away.
 */
interface TermIndex { post: Map<string, { s: number[]; o: number[] }>; slots: number; dead: number; map: Int32Array; mark: Int32Array; gen: number; bytes: number }
interface FileState { rows: Map<number, RowState>; pop: PopState | null; epoch: number; idx: TermIndex; pool: OwlTermPool; bytes: number }
const FILES = new Map<string, FileState>();
/** Retained cache budgets; in-flight query working memory is reported separately. */
export const OWL_CORPUS_BYTES_PER_PROJECT = 96 * 1024 * 1024;
export const OWL_CORPUS_BYTES_TOTAL = 256 * 1024 * 1024;
let projectBudget = OWL_CORPUS_BYTES_PER_PROJECT, totalBudget = OWL_CORPUS_BYTES_TOTAL;
/** Private test seam: exercise eviction without allocating hundreds of megabytes. */
export function __testOnlyOwlCorpusBudgets(project = OWL_CORPUS_BYTES_PER_PROJECT, total = OWL_CORPUS_BYTES_TOTAL): void {
  if (!Number.isSafeInteger(project) || project < 1 || !Number.isSafeInteger(total) || total < 1) throw new Error('CP114_INVALID_CACHE_BUDGET');
  projectBudget = project; totalBudget = total;
}
/** Epochs are process-wide and only increase, so no connection's remembered epoch can equal a later file state's by accident (a reset included). */
let EPOCH = 0;
const CONNS = new WeakMap<Database, { token: string; epoch: number; key: string }>();
const ENSURED = new WeakMap<Database, boolean>();

const GEN = 'sams_owl114_gen', TRIGGERS = ['sams_owl114_ins', 'sams_owl114_upd', 'sams_owl114_del'] as const;
const GUARDS = ['sams_owl114_gen_ins', 'sams_owl114_gen_upd', 'sams_owl114_gen_del'] as const;
/**
 * Before the call's read snapshot: create this connection's TEMP counter, its watch triggers and its guards, once (token mode
 * only). Reserved objects already present on a connection this module has not set up were not created by it (contract (b)):
 * that connection is never trusted. A connection whose objects later go missing stays untrusted (validated every call).
 */
export function owlCorpusEnsure(db: Database): void {
  if (OWL_CORPUS.mode !== 'token' || ENSURED.has(db)) return;
  try {
    const found = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE name LIKE 'sams\\_owl114\\_%' ESCAPE '\\'").get()!.n;
    if (found > 0) { ENSURED.set(db, false); return; }
    db.exec(`CREATE TEMP TABLE ${GEN} (g INTEGER NOT NULL);
      INSERT INTO ${GEN} (g) VALUES (0);
      CREATE TEMP TRIGGER ${GUARDS[0]} BEFORE INSERT ON ${GEN} BEGIN SELECT RAISE(ABORT, 'reserved: ${GEN}'); END;
      CREATE TEMP TRIGGER ${GUARDS[1]} BEFORE UPDATE ON ${GEN} WHEN NEW.g IS NOT OLD.g + 1 BEGIN SELECT RAISE(ABORT, 'reserved: ${GEN}'); END;
      CREATE TEMP TRIGGER ${GUARDS[2]} BEFORE DELETE ON ${GEN} BEGIN SELECT RAISE(ABORT, 'reserved: ${GEN}'); END;
      CREATE TEMP TRIGGER ${TRIGGERS[0]} AFTER INSERT ON main.state_entries BEGIN UPDATE ${GEN} SET g = g + 1; END;
      CREATE TEMP TRIGGER ${TRIGGERS[1]} AFTER UPDATE ON main.state_entries BEGIN UPDATE ${GEN} SET g = g + 1; END;
      CREATE TEMP TRIGGER ${TRIGGERS[2]} AFTER DELETE ON main.state_entries BEGIN UPDATE ${GEN} SET g = g + 1; END;`);
    ENSURED.set(db, true);
  } catch { ENSURED.set(db, false); }
}
function readToken(db: Database): string | null {
  if (OWL_CORPUS.mode !== 'token' || ENSURED.get(db) !== true) return null;
  try {
    const present = (db.query<{ n: number }, []>(
      `SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE type = 'trigger' AND ((tbl_name = 'state_entries' AND name IN ('${TRIGGERS.join("', '")}'))
        OR (tbl_name = '${GEN}' AND name IN ('${GUARDS.join("', '")}')))`).get())?.n;
    const gen = db.query<{ g: number }, []>(`SELECT g FROM temp.${GEN}`).get();
    if (present !== TRIGGERS.length + GUARDS.length || !gen) { ENSURED.set(db, false); return null; }
    const dv = db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version;
    const sv = db.query<{ schema_version: number }, []>('PRAGMA schema_version').get()!.schema_version;
    // Re-audit R2: the TEMP schema's own version moves on any TEMP DDL, so a helper trigger dropped and recreated between calls
    // (with writes it never saw in between) cannot reproduce the remembered token; current presence alone does not prove coverage.
    const tv = db.query<{ schema_version: number }, []>('PRAGMA temp.schema_version').get()!.schema_version;
    return `${dv}|${gen.g}|${sv}|${tv}`;
  } catch { ENSURED.set(db, false); return null; }
}

/** The same freshness evidence serves every ranker's page memo, independently of window scoring. */
export function owlPageMemoToken(db: Database): string | null { return owlCorpusUsable(db) ? readToken(db) : null; }

export function owlCorpusMemory(): { projects: number; estimatedBytes: number } {
  let estimatedBytes = 0;
  for (const file of FILES.values()) estimatedBytes += fileBytes(file);
  return { projects: FILES.size, estimatedBytes };
}
function fileBytes(file: FileState): number {
  return file.bytes + file.pool.bytes + file.idx.bytes + file.idx.map.byteLength + file.idx.mark.byteLength
    + (file.pop ? file.pop.ids.length * 32 + file.pop.df.size * 80 : 0);
}
function trimFiles(): void {
  let total = 0;
  for (const [key, file] of FILES) {
    if (fileBytes(file) > projectBudget) FILES.delete(key);
    else total += fileBytes(file);
  }
  for (const [key, file] of FILES) {
    if (total <= totalBudget) break;
    FILES.delete(key); total -= fileBytes(file);
  }
}

/**
 * Whether this call may use the cache at all, read inside its snapshot (audit M2): a TEMP table or view named state_entries would
 * shadow the main table for the call's unqualified reads, while the token watches main.state_entries; such a call takes the
 * uncached path. (Calls inside a caller's open transaction are excluded by the caller before the snapshot: audit M1.)
 */
export function owlCorpusUsable(db: Database): boolean {
  if (OWL_CORPUS.mode === 'off') return false;
  // Re-audit R1: SQLite resolves identifiers case-insensitively, so STATE_ENTRIES or State_Entries shadows as well
  try { return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE name = 'state_entries' COLLATE NOCASE AND type IN ('table', 'view')").get()!.n === 0; }
  catch { return false; }
}

const sameNarrow = (st: RowState, r: OwlNarrowRow) => st.text.entry_id === r.entry_id && st.text.subject === r.subject_id
  && st.text.section === r.section && st.text.tags === r.tags && st.text.triggers === r.triggers;
type Header = { id: number; version: number; title: string | null; compact_summary: string | null };
type Head = Header & { content: string };
type FullHead = Head & OwlNarrowRow;

/** One OWL call's view of the cache, opened inside its read snapshot after the first table read. */
export class OwlCorpusCall {
  private readonly file: FileState;
  private readonly epoch: number;
  readonly trusted: boolean;
  /**
   * CP-stm-114 I1: this connection's token as read inside the call's snapshot (null: none). The search page phase's memo
   * (search-page-memo.ts) borrows it as its only freshness evidence; no token, no memo.
   */
  readonly token: string | null;
  private readonly stale = OWL_CORPUS.mode === 'stale-control';
  constructor(private readonly db: Database, key: string, private readonly project: string, private readonly modelOf: (text: OwlEntryText, version: number) => OwlEntryModel,
    projectIdentity = project) {
    key = JSON.stringify([key, projectIdentity, project]);
    trimFiles();
    let file = FILES.get(key);
    if (!file) file = { rows: new Map(), pop: null, epoch: 0, idx: newIndex(), pool: new OwlTermPool(), bytes: 0 };
    FILES.delete(key); FILES.set(key, file); // least-recently-used projects leave first
    this.file = file;
    const token = readToken(db), conn = CONNS.get(db);
    this.token = token;
    this.trusted = this.stale ? file.epoch > 0 : token !== null && !!conn && conn.key === key && conn.token === token && conn.epoch === file.epoch;
    if (!this.trusted) {
      file.epoch = ++EPOCH;
      if (token !== null) CONNS.set(db, { token, epoch: file.epoch, key }); else { CONNS.delete(db); OWL_CORPUS.stats.tokenless++; }
      OWL_CORPUS.stats.validated++;
    } else OWL_CORPUS.stats.trusted++;
    this.epoch = file.epoch;
  }

  /** Texts (content empty) and models for the call's rows (aligned with `rows`); header fields are the rows' own (non-replay: applied = stored). */
  rows(rows: readonly OwlNarrowRow[], witnesses?: StateVectorRead): OwlCorpusRow[] {
    const out = new Array<RowState>(rows.length);
    let need: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!, st = this.file.rows.get(r.id);
      if (st && (this.stale || st.stamp === this.epoch)) { if (this.stale || (sameNarrow(st, r) && st.project === this.project)) { out[i] = st; continue; } OWL_CORPUS.stats.narrowMismatch++; }
      need.push(i);
    }
    // A reopened connection cannot borrow another handle's token. Its snapshot-validated per-row accessor
    // SHA can, however, certify unchanged content while these headers are still read live. Tokenless/helper-
    // excluded calls keep the original raw path; a refusal is not a witness or a page-memo token.
    if (need.length && this.token !== null && witnesses?.ok) {
      const heads = new Map<number, Header>();
      for (const h of this.db.query<Header, [string]>('SELECT id, version, title, compact_summary FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
        .all(JSON.stringify(need.map(i => rows[i]!.id)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const raw: number[] = [];
      for (const i of need) {
        const r = rows[i]!, h = heads.get(r.id), st = this.file.rows.get(r.id);
        if (!h) throw new Error(`CP114 OWL: row ${r.id} unreadable`);
        const witness = witnesses.get(r.id)?.contentSha256;
        if (st && witness && /^[a-f0-9]{64}$/.test(witness) && st.contentSha256 === witness && st.version === h.version
          && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, r) && st.project === this.project) {
          st.stamp = this.epoch; out[i] = st; OWL_CORPUS.stats.witnessed++;
        } else raw.push(i);
      }
      need = raw;
    }
    if (need.length) {
      const heads = new Map<number, Head>();
      for (const h of this.db.query<Head, [string]>('SELECT id, version, title, compact_summary, content FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
        .all(JSON.stringify(need.map(i => rows[i]!.id)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const rebuild: { i: number; h: FullHead }[] = [];
      for (const i of need) {
        const r = rows[i]!, h = heads.get(r.id);
        if (!h) throw new Error(`CP114 OWL: row ${r.id} unreadable`);
        const st = this.file.rows.get(r.id);
        if (st && st.version === h.version && st.contentSha256 === sha(h.content) && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, r) && st.project === this.project) { st.stamp = this.epoch; out[i] = st; }
        else rebuild.push({ i, h: { ...h, entry_id: r.entry_id, subject_id: r.subject_id, section: r.section, tags: r.tags, triggers: r.triggers } });
      }
      const built = this.build(rebuild.map(x => x.h));
      rebuild.forEach((x, k) => { out[x.i] = built[k]!; });
    }
    return out;
  }

  /**
   * owlScoreCall's presence for rows returned by rows() in this call: each row's present query terms (ascending term index) with
   * owlOccurrence masks. Two strategies give the same arrays (the index stores owlOccurrence for every token of a row's whole):
   * walking the query terms' postings, or probing each row's whole for each term. 'auto' takes the rows strategy when its probes
   * (weighted 8x a posting step) are fewer than the postings, so the work is bounded by the call's rows, not the cached population
   * (re-audit S2). Marking the rows is per row (a call stamp), not a sweep of every slot. `strategy` is a test seam.
   */
  presence(rows: readonly OwlCorpusRow[], terms: readonly string[], strategy: 'auto' | 'postings' | 'rows' = OWL_CORPUS.presence): OwlPresence {
    let ix = this.file.idx;
    if (ix.dead > Math.max(2000, ix.slots - ix.dead)) { ix = newIndex(); for (const st of this.file.rows.values()) indexRow(ix, st); this.file.idx = ix; }
    const n = rows.length, start = new Int32Array(n + 1), posts = terms.map(t => ix.post.get(t));
    let total = 0; for (const p of posts) if (p) total += p.s.length;
    if (strategy === 'rows' || (strategy === 'auto' && 8 * n * terms.length < total)) {
      OWL_CORPUS.stats.presenceRows++;
      const tj: number[] = [], oc: number[] = [];
      for (let i = 0; i < n; i++) {
        const m = rows[i]!.model;
        for (let j = 0; j < terms.length; j++) { const t = terms[j]!; if (m.whole.has(t)) { tj.push(j); oc.push(owlOccurrence(m, t)); } }
        start[i + 1] = tj.length;
      }
      return { start, term: Int32Array.from(tj), occ: Int32Array.from(oc) };
    }
    if (ix.map.length < ix.slots) { const cap = Math.max(ix.slots, 2 * ix.map.length, 1024); ix.map = new Int32Array(cap); ix.mark = new Int32Array(cap); ix.gen = 0; }
    if (++ix.gen > 0x3fffffff) { ix.mark.fill(0); ix.gen = 1; }
    const g = ix.gen, map = ix.map, mark = ix.mark;
    for (let i = 0; i < n; i++) { const s = rows[i]!.slot; mark[s] = g; map[s] = i; }
    for (const p of posts) if (p) for (const s of p.s) if (mark[s] === g) start[map[s]! + 1]!++;
    for (let i = 0; i < n; i++) start[i + 1]! += start[i]!;
    const term = new Int32Array(start[n]!), occ = new Int32Array(start[n]!), pos = start.slice(0, n);
    for (let j = 0; j < posts.length; j++) {
      const p = posts[j]; if (!p) continue;
      for (let e = 0; e < p.s.length; e++) { const s = p.s[e]!; if (mark[s] === g) { const q = pos[map[s]!]!++; term[q] = j; occ[q] = p.o[e]!; } }
    }
    return { start, term, occ };
  }

  /** IDF over the population P (its ids from the call's population query), as owlIdf over P's models, from the cached frequencies. */
  idf(terms: readonly string[], popIds: readonly number[]): Idf {
    let pop = this.file.pop;
    if (!(pop && (this.stale || (pop.stamp === this.epoch && sameIds(pop.ids, popIds))))) pop = this.refreshPop(popIds);
    const df = new Map<string, number>();
    for (const t of terms) { const n = pop.df.get(t); if (n !== undefined && n > 0 && !df.has(t)) df.set(t, n); }
    return { n: popIds.length, df };
  }

  private refreshPop(popIds: readonly number[]): PopState {
    const states = new Array<RowState>(popIds.length), need: number[] = [];
    for (let k = 0; k < popIds.length; k++) {
      const st = this.file.rows.get(popIds[k]!);
      if (st && st.stamp === this.epoch && st.project === this.project) states[k] = st; else need.push(k);
    }
    if (need.length) {
      const heads = new Map<number, FullHead>();
      for (const h of this.db.query<FullHead, [string]>(`SELECT id, entry_id, version, title, compact_summary, subject_id, section, tags, triggers, content FROM state_entries
          WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`).all(JSON.stringify(need.map(k => popIds[k]!)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const rebuild: { k: number; h: FullHead }[] = [];
      for (const k of need) {
        const id = popIds[k]!, h = heads.get(id);
        if (!h) throw new Error(`CP114 OWL: population row ${id} unreadable`);
        const st = this.file.rows.get(id);
        if (st && st.version === h.version && st.contentSha256 === sha(h.content) && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, h) && st.project === this.project) { st.stamp = this.epoch; states[k] = st; }
        else rebuild.push({ k, h });
      }
      const built = this.build(rebuild.map(x => x.h));
      rebuild.forEach((x, j) => { states[x.k] = built[j]!; });
    }
    const old = this.file.pop;
    let df: Map<string, number>;
    if (!old) {
      df = new Map();
      for (const st of states) for (const t of st.model.whole) df.set(t, (df.get(t) ?? 0) + 1);
      OWL_CORPUS.stats.dfBuilds++;
    } else {
      df = old.df; // updated in place: the old state is replaced below
      const was = new Map<number, RowState>(), now = new Map<number, RowState>();
      old.ids.forEach((id, k) => was.set(id, old.states[k]!));
      popIds.forEach((id, k) => now.set(id, states[k]!));
      for (const [id, st] of was) { const n = now.get(id); if (n !== st) for (const t of st.model.whole) { const c = df.get(t)! - 1; if (c > 0) df.set(t, c); else df.delete(t); } }
      for (const [id, st] of now) { const w = was.get(id); if (w !== st) for (const t of st.model.whole) df.set(t, (df.get(t) ?? 0) + 1); }
      OWL_CORPUS.stats.dfDeltas++;
    }
    const pop: PopState = { ids: [...popIds], states, df, stamp: this.epoch };
    this.file.pop = pop;
    return pop;
  }

  private build(heads: readonly FullHead[]): RowState[] {
    if (!heads.length) return [];
    OWL_CORPUS.stats.contentRows += heads.length;
    return heads.map(h => {
      const text: OwlEntryText = { entry_id: h.entry_id, title: h.title, summary: h.compact_summary, subject: h.subject_id, section: h.section, tags: h.tags,
        triggers: h.triggers, content: h.content ?? '' };
      const compact = compactOwlModel(this.modelOf(text, h.version), this.file.pool);
      const bytes = compact.bytes + 320 + 2 * [text.entry_id, text.title, text.summary, text.subject, text.section, text.tags, text.triggers].reduce((n, s) => n + (s?.length ?? 0), 0);
      const st: RowState = { id: h.id, version: h.version, contentSha256: sha(text.content), bytes, project: this.project, text: { ...text, content: '' }, model: compact.model, stamp: this.epoch, slot: -1 };
      const old = this.file.rows.get(h.id);
      if (old) { this.file.idx.dead++; this.file.bytes -= old.bytes; }
      this.file.bytes += bytes;
      indexRow(this.file.idx, st);
      this.file.rows.set(h.id, st);
      return st;
    });
  }
  /** Call after scoring. Eviction never invalidates objects held by this synchronous call. */
  finish(): void { trimFiles(); }
}

const sha = (content: string): string => { OWL_CORPUS.stats.bodyHashes++; return createHash('sha256').update(content, 'utf8').digest('hex'); };
function newIndex(): TermIndex { return { post: new Map(), slots: 0, dead: 0, map: new Int32Array(0), mark: new Int32Array(0), gen: 0, bytes: 0 }; }
function indexRow(idx: TermIndex, st: RowState): void {
  st.slot = idx.slots++;
  for (const t of st.model.whole) {
    let p = idx.post.get(t);
    if (!p) { p = { s: [], o: [] }; idx.post.set(t, p); idx.bytes += 192; }
    p.s.push(st.slot); p.o.push(owlOccurrence(st.model, t));
    idx.bytes += 32;
  }
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
