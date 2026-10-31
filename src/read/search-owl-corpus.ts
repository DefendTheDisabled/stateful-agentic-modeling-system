/**
 * CP-stm-114 R2b (test build only; the compiled search default is unchanged): OWL's in-process corpus cache. A
 * computation-only revision: every page, lane and rendered output equals the uncached path's (mode 'off', the 94b39ce3 code).
 * Author: Partner-Opus (CP-114 build stage, ses_e7a594437ffeiC1kFZoLCdRpBF) 2026-10-29T05:10-05:00
 * Edited by: Partner-Opus 2026-10-29T06:57-05:00 - third audit: reserved helpers guarded (A1); the equivalence contract stated with
 * its three conditions; R3's project-model heuristic withdrawn (A2-A4 are the inherited rename defect, outside the contract)
 *
 * What is cached, per database file (owlDbKey): each row's header text and window model (with the project name it was built
 * under), and the IDF population's document frequency for every term (kept by deltas as rows join, leave or change). A row's
 * model is the window cache's (CP 3.10, keyed by entry_id, version and header fields). Raw content is NOT kept: every consumer
 * that read it at 94b39ce3 (exact-route matching, lane text) reads it fresh in the call's snapshot. Retention is bounded softly:
 * when more than ROW_LIMIT rows are cached, the next call drops the whole cache first (one call may exceed it; a population
 * above it refills every call).
 *
 * Equivalence contract: every call returns exactly what 94b39ce3 returns (page, lane, trace, rendered output) in every history
 * where
 *  (a) an entry's content is fixed by its version (CP 3.10's existing premise, which 94b39ce3's window cache already relies on);
 *  (b) no other code writes or pre-creates the reserved TEMP objects named sams_owl114_* (DML on the counter is refused by guard
 *      triggers; dropping a guard or trigger is TEMP DDL and changes the token; objects found before this module creates them
 *      make the connection tokenless, validated every call);
 *  (c) a database's project identity (project_meta project_id/project_name) does not change while this process has it open.
 *      SAMS sets it once (INSERT OR IGNORE at plugin init) and has no path that changes it. Under (a) and (c) a warm 94b39ce3 and
 *      a cold one agree. Outside (c), 94b39ce3 itself keeps the old name per handle (owlProjectNames) and serves window-cache
 *      models built for it until eviction, so its output depends on handle age and eviction history and no cache revision can be
 *      identical to it there; implementation must key models by project and resolve the name per call on every route.
 *
 * Which calls may use it (search.ts): outside replay, outside a caller's open transaction (state seen inside one could be rolled
 * back after being recorded: audit M1), and when no TEMP table or view shadows state_entries (owlCorpusUsable: audit M2).
 * Cross-project phase 1 does not use it (it builds no models and resolves no project name, as at 94b39ce3: audit M3).
 *
 * Freshness. Each call is either trusted or validated.
 *  - Trusted ('token' mode only): the connection's token is unchanged since the file's current epoch was opened through this
 *    same connection. token = PRAGMA data_version (moves when ANY other connection commits) | a TEMP-trigger counter on
 *    main.state_entries (moves with this connection's own row inserts, updates and deletes, and rolls back with them) |
 *    PRAGMA schema_version (moves on any DDL) | PRAGMA temp.schema_version (moves on any TEMP DDL, so a helper trigger dropped
 *    and recreated between calls cannot reproduce the token: re-audit R2). The counter can only increase (guard triggers refuse
 *    any other insert, update or delete: third audit A1), so an equal token means no own write since. All six TEMP triggers
 *    must be present and created by this module on this connection, or there is no token. Rows and the population stamped with the current epoch are then used without reading them. A TEMP table or
 *    view named state_entries in any letter case disables the cache for the call (re-audit R1).
 *  - Validated (no token, a changed token, or another connection opened a later epoch): a new epoch opens; the rows the call
 *    needs are re-read narrowly (version, title, compact_summary; the population's other rows also entry_id and header
 *    fields) and compared with the cached row; only new or differing rows are read in full and rebuilt.
 * The token is read inside the call's read snapshot after its first table read, so it describes that snapshot. Nothing
 * persistent is created: the TEMP objects live and die with the connection (no migration, no file change).
 */
import type { Database } from 'bun:sqlite';
import type { Idf } from './search-coverage.js';
import { owlOccurrence, type OwlEntryModel, type OwlEntryText, type OwlPresence } from './search-owl.js';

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
  stats: { trusted: 0, validated: 0, headRows: 0, contentRows: 0, dfBuilds: 0, dfDeltas: 0, tokenless: 0, narrowMismatch: 0, presenceRows: 0 },
};
export function owlCorpusReset(): void {
  FILES.clear(); ROWS = 0;
  for (const k of Object.keys(OWL_CORPUS.stats) as (keyof typeof OWL_CORPUS.stats)[]) OWL_CORPUS.stats[k] = 0;
}

/** A cached row as a call sees it (content empty; slot: its place in the file's term index). */
export interface OwlCorpusRow { readonly text: OwlEntryText; readonly model: OwlEntryModel; readonly slot: number }
/** The narrow columns a call already holds for its rows (B2_NARROW_COLUMNS). */
export interface OwlNarrowRow { id: number; entry_id: string; subject_id: string | null; section: string | null; tags: string | null; triggers: string | null }
/** A cached row: its header text (content left empty: every consumer of raw content reads it fresh, as 94b39ce3 did), its window model, the project name the model was built under, and the epoch that last confirmed it. */
interface RowState { readonly id: number; readonly version: number; readonly project: string; readonly text: OwlEntryText; readonly model: OwlEntryModel; stamp: number; slot: number }
interface PopState { ids: number[]; states: RowState[]; df: Map<string, number>; stamp: number }
/**
 * Term index over the file's row states (for owlScoreCall's presence): per token, the slots of the row states whose whole holds
 * it, with owlOccurrence's mask. A replaced row state's slot goes dead (never mapped again); dead slots are compacted away.
 */
interface TermIndex { post: Map<string, { s: number[]; o: number[] }>; slots: number; dead: number; map: Int32Array; mark: Int32Array; gen: number }
interface FileState { rows: Map<number, RowState>; pop: PopState | null; epoch: number; idx: TermIndex }
const FILES = new Map<string, FileState>();
/** Retention bound (audit S1): at this many cached rows across all files the whole cache is dropped (as OWL_CACHE clears at its limit). */
const ROW_LIMIT = 40000;
let ROWS = 0;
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
type Head = { id: number; version: number; title: string | null; compact_summary: string | null };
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
  constructor(private readonly db: Database, key: string, private readonly project: string, private readonly modelOf: (text: OwlEntryText, version: number) => OwlEntryModel) {
    if (ROWS > ROW_LIMIT) { FILES.clear(); ROWS = 0; }
    let file = FILES.get(key);
    if (!file) { file = { rows: new Map(), pop: null, epoch: 0, idx: newIndex() }; FILES.set(key, file); }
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
  rows(rows: readonly OwlNarrowRow[]): OwlCorpusRow[] {
    const out = new Array<RowState>(rows.length), need: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!, st = this.file.rows.get(r.id);
      if (st && (this.stale || st.stamp === this.epoch)) { if (this.stale || (sameNarrow(st, r) && st.project === this.project)) { out[i] = st; continue; } OWL_CORPUS.stats.narrowMismatch++; }
      need.push(i);
    }
    if (need.length) {
      const heads = new Map<number, Head>();
      for (const h of this.db.query<Head, [string]>('SELECT id, version, title, compact_summary FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
        .all(JSON.stringify(need.map(i => rows[i]!.id)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const rebuild: { i: number; h: FullHead }[] = [];
      for (const i of need) {
        const r = rows[i]!, h = heads.get(r.id);
        if (!h) throw new Error(`CP114 OWL: row ${r.id} unreadable`);
        const st = this.file.rows.get(r.id);
        if (st && st.version === h.version && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, r) && st.project === this.project) { st.stamp = this.epoch; out[i] = st; }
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
      for (const h of this.db.query<FullHead, [string]>(`SELECT id, entry_id, version, title, compact_summary, subject_id, section, tags, triggers FROM state_entries
          WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`).all(JSON.stringify(need.map(k => popIds[k]!)))) heads.set(h.id, h);
      OWL_CORPUS.stats.headRows += need.length;
      const rebuild: { k: number; h: FullHead }[] = [];
      for (const k of need) {
        const id = popIds[k]!, h = heads.get(id);
        if (!h) throw new Error(`CP114 OWL: population row ${id} unreadable`);
        const st = this.file.rows.get(id);
        if (st && st.version === h.version && st.text.title === h.title && st.text.summary === h.compact_summary && sameNarrow(st, h) && st.project === this.project) { st.stamp = this.epoch; states[k] = st; }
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
    const content = new Map<number, string>();
    for (const r of this.db.query<{ id: number; content: string }, [string]>('SELECT id, content FROM state_entries WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))')
      .all(JSON.stringify(heads.map(h => h.id)))) content.set(r.id, r.content);
    OWL_CORPUS.stats.contentRows += heads.length;
    return heads.map(h => {
      if (!content.has(h.id)) throw new Error(`CP114 OWL: row ${h.id} unreadable`);
      const text: OwlEntryText = { entry_id: h.entry_id, title: h.title, summary: h.compact_summary, subject: h.subject_id, section: h.section, tags: h.tags,
        triggers: h.triggers, content: content.get(h.id) ?? '' };
      const model = this.modelOf(text, h.version);
      const st: RowState = { id: h.id, version: h.version, project: this.project, text: { ...text, content: '' }, model, stamp: this.epoch, slot: -1 };
      if (!this.file.rows.has(h.id)) ROWS++; else this.file.idx.dead++;
      indexRow(this.file.idx, st);
      this.file.rows.set(h.id, st);
      return st;
    });
  }
}

function newIndex(): TermIndex { return { post: new Map(), slots: 0, dead: 0, map: new Int32Array(0), mark: new Int32Array(0), gen: 0 }; }
function indexRow(idx: TermIndex, st: RowState): void {
  st.slot = idx.slots++;
  for (const t of st.model.whole) {
    let p = idx.post.get(t);
    if (!p) { p = { s: [], o: [] }; idx.post.set(t, p); }
    p.s.push(st.slot); p.o.push(owlOccurrence(st.model, t));
  }
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
