/**
 * CP-stm-087: B2c word coverage for one request, computed either from the same-database posting store
 * (indexed hybrid) or by exact tokenization (uncached). Both produce the frozen e1060cb values.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T17:15-05:00
 *
 * Frozen definition (e1060cb search.ts experimentalSearch + search-experiment.ts): for query terms
 * T = queryTerms(query) in order, DF population P = current active-type rows (invalid_at IS NULL) before
 * request filters, IDF = { n: |P|, df(t) = |{p ∈ P : t ∈ tok(p)}| }, and coverage(r) = coverage(T, tok(r), IDF)
 * for every request-eligible row r. coverage() only asks tok(r).has(t) for t ∈ T, so a Set holding exactly the
 * query terms r contains is indistinguishable from tok(r).
 *
 * Indexed hybrid: with D = dirty (pending) row ids in the same snapshot, a non-dirty row's postings equal
 * tok(row) (schema invariant, search-coverage-schema.ts). For every t: df(t) = |post(t) ∩ (P ∖ D)| +
 * |{d ∈ D ∩ P : t ∈ tok(d)}| — the same integer. Rows in D ∩ (P ∪ R) are tokenized fresh with the frozen
 * expression; no other row is tokenized. Floating accumulation is coverage() itself, in frozen term order.
 * Nothing here writes, caches across requests, or repairs.
 */
import type { Database } from 'bun:sqlite';
import { coverage, queryTerms, type Idf } from './search-coverage.js';
import { documentTokens } from './search-experiment.js';
import { coverageTermKey } from '../core/search-coverage-schema.js';

export interface CoverageResult {
  coverage: Map<number, number>;
  idfPopulation: number;
  path: 'indexed' | 'uncached';
  /** Rows tokenized for this request (all relevant rows when uncached; relevant dirty rows when indexed). */
  tokenizedRows: number;
  /** Pending rows in the snapshot (indexed only; null when uncached). */
  pendingRows: number | null;
  /** Wall time spent tokenizing (ms), for the private observation. */
  tokenizeMs: number;
}

type TextRow = { id: number; title: string | null; content: string; section: string | null; tags: string | null; triggers: string | null };

/** Five-field text for the given ids (one statement; ids bound as one JSON array). */
function readText(db: Database, ids: readonly number[]): TextRow[] {
  if (ids.length === 0) return [];
  return db.query<TextRow, [string]>(
    `SELECT id, title, content, section, tags, triggers FROM state_entries
     WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
  ).all(JSON.stringify(ids));
}

/** Exact uncached coverage: tokenizes every row of P ∪ R once (request-local reuse only). */
export function uncachedCoverage(db: Database, query: string, population: readonly number[], rows: readonly number[]): CoverageResult {
  const terms = queryTerms(query);
  const wanted = [...new Set([...population, ...rows])];
  const t0 = performance.now();
  const tokens = new Map<number, Set<string>>();
  for (const row of readText(db, wanted)) tokens.set(row.id, documentTokens(row));
  const idf: Idf = { n: population.length, df: new Map() };
  for (const id of population) {
    const document = tokens.get(id);
    if (!document) throw new Error(`CP087 coverage: population row ${id} unreadable`);
    for (const term of terms) if (document.has(term)) idf.df.set(term, (idf.df.get(term) ?? 0) + 1);
  }
  const covered = new Map<number, number>();
  for (const id of rows) {
    const document = tokens.get(id);
    if (!document) throw new Error(`CP087 coverage: eligible row ${id} unreadable`);
    covered.set(id, coverage(terms, document, idf));
  }
  return { coverage: covered, idfPopulation: idf.n, path: 'uncached', tokenizedRows: wanted.length, pendingRows: null, tokenizeMs: performance.now() - t0 };
}

const EMPTY: ReadonlySet<string> = new Set<string>();

/** Indexed hybrid coverage. Caller has established the store as usable in the SAME snapshot. */
export function indexedCoverage(db: Database, query: string, population: readonly number[], rows: readonly number[]): CoverageResult {
  const terms = queryTerms(query);
  const inP = new Set(population), inR = new Set(rows);
  const dirty = new Set(db.query<{ entry_rowid: number }, []>('SELECT entry_rowid FROM search_cov_dirty').all().map(r => r.entry_rowid));
  const relevantDirty: number[] = [];
  for (const id of dirty) if (inP.has(id) || inR.has(id)) relevantDirty.push(id);
  const t0 = performance.now();
  const dirtyTokens = new Map<number, Set<string>>();
  for (const row of readText(db, relevantDirty)) dirtyTokens.set(row.id, documentTokens(row));
  for (const id of relevantDirty) if (!dirtyTokens.has(id)) throw new Error(`CP087 coverage: pending row ${id} unreadable`);
  const tokenizeMs = performance.now() - t0;

  const idf: Idf = { n: population.length, df: new Map() };
  const matched = new Map<number, Set<string>>();
  const match = (id: number, term: string) => { let s = matched.get(id); if (!s) { s = new Set(); matched.set(id, s); } s.add(term); };
  if (terms.length) {
    const termIds = new Map<string, number>();
    const lookup = db.query<{ term_id: number }, [Uint8Array]>('SELECT term_id FROM search_cov_term WHERE term_key = ?');
    for (const term of terms) { const row = lookup.get(coverageTermKey(term)); if (row) termIds.set(term, row.term_id); }
    const postings = db.query<[number], [number]>('SELECT entry_rowid FROM search_cov_posting WHERE term_id = ?');
    for (const term of terms) {
      let df = 0;
      const id = termIds.get(term);
      if (id !== undefined) {
        for (const [rowid] of postings.values(id) as unknown as [number][]) {
          if (dirty.has(rowid)) continue;
          if (inP.has(rowid)) df++;
          if (inR.has(rowid)) match(rowid, term);
        }
      }
      for (const rowid of relevantDirty) {
        if (!dirtyTokens.get(rowid)!.has(term)) continue;
        if (inP.has(rowid)) df++;
        if (inR.has(rowid)) match(rowid, term);
      }
      if (df > 0) idf.df.set(term, df);
    }
  }
  const covered = new Map<number, number>();
  for (const id of rows) covered.set(id, coverage(terms, matched.get(id) ?? EMPTY as Set<string>, idf));
  return { coverage: covered, idfPopulation: idf.n, path: 'indexed', tokenizedRows: relevantDirty.length, pendingRows: dirty.size, tokenizeMs };
}
