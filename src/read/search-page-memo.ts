/**
 * CP-stm-114 I1 (redesign 1, F1; test build only, like the corpus cache whose trust it borrows): a per-connection memo of the
 * state_entries facts the search page phase reads again on every call. A computation-only revision: every page, lane and
 * rendered output equals the unmemoised path's (PAGE_MEMO.mode 'off'). Author: Assistant-Sonnet (ses_e6e2c20c5ffeMeGlRcnYSUXIHM) 2026-10-31T07:24-05:00
 * Edited by: Partner-GPT 2026-11-01T20:11-06:00 - audit F3: describe the shared B2c/OWL memo eligibility (comments only)
 *
 * Why: the page phase of an include_archived OWL call walks the supersession chain of each archived page row (two reads per hop,
 * about 60 hops per row on the Oct-27 state-model copy) and resolves each row's citations (address lookups and replacement
 * walks). The rows it reads do not change between calls.
 *
 * What is memoised, and nothing else: facts derived from state_entries, the one table the R2b token watches.
 *  - the row facts a walk reads (`id, entry_id, type, invalid_at, metadata` by id) and the rows that supersede a row;
 *  - the rows physically present at an entry address (or known absent), for citation resolution;
 *  - an entry's list of cited numbers (the regex scan of its stored content), keyed by entry ID and the project name forms.
 * Everything the token does not watch is read live, exactly as the original code reads it: the project name forms
 * (project_meta; once per view, in the call's snapshot, where the original reads them per row) and the merge step's lineage and
 * audit reads (state_lineage, write_audit_log), which stay inside the original walk code. The walks themselves are not
 * re-implemented: findLatestSearchSuccessor, findReplacements and resolveOwnNumbers take the memo's reads through an optional
 * argument and otherwise run unchanged SQL, so no other caller changes. Misses run the identical statement text.
 *
 * Exactness: a hit returns what the statement returns now, because the connection's token equals the token the fact was read
 * under. The token is the corpus module's (data_version | TEMP write counter | schema_version | temp.schema_version, guard
 * triggers): it moves on any commit by another connection and on any insert, update or delete of main.state_entries by this one,
 * and any DDL, so a memo that outlives a change to state_entries cannot be served. A token change drops the whole memo.
 * Two shared facts rest on one-line arguments: the successor walk's row read selects four columns where the memo holds five (a
 * projection of the same row), and its `DISTINCT id ... WHERE supersedes_id = ?` returns the ids of the same rows the children
 * read returns (id is the primary key, so DISTINCT is the identity; the walk reads only their number and, for one, its value).
 * A failed read throws as before and stores nothing.
 *
 * Contract: R2b's (b) (no other code writes or pre-creates the reserved TEMP objects) is the whole of it for the walks; `numbers`
 * also requires that the content passed for an entry is that entry's stored content in the call's snapshot, which the page
 * path guarantees (the body just hydrated), and a different length is refused as a cheap guard, not a proof. Contract (a)
 * (content fixed by version) is not needed: a content write moves the token whether or not it bumps the version.
 *
 * Which calls get a memo (search.ts): eligible exhaustive page phases, for B2c as well as OWL, with a readable corpus-module
 * token: not replay, not inside a caller's open transaction, and no TEMP shadow of state_entries. No token: no memo, the
 * original code. Under 'stale-control' (NEGATIVE CONTROL ONLY) a connection's memo, once it has state, is trusted
 * whatever the token says; the freshness tests show it gives a different page after each write.
 *
 * Bound (SOFT limits on entry COUNTS, not on bytes, and per connection object, not per database file): entries are counted across
 * the four maps, and an array value (a row's children, an entry's cited numbers) counts as one entry whatever its length; row
 * metadata strings vary in size. A connection object whose memo holds more than limitPerDb (40,000) entries starts again at its next
 * eligible call, and when all connection objects' memos together hold more than limitTotal (80,000) the next eligible call drops
 * every memo. Both are checked at that call (pageMemoFor), never while a call fills the memo, so one call may exceed them.
 * Lifetime: the memo belongs to the Database wrapper object (a WeakMap key), so a reopened handle is a new object and starts empty,
 * and one object's memo is never served to another. There is no close hook: a closed wrapper that is still referenced keeps its
 * entries (they are never served to a reopened handle) until a later eviction clears them or the wrapper and any view of it
 * become unreachable, when the state is eligible for collection.
 */
import type { Database, Statement } from 'bun:sqlite';
import { ADDRESS_PRESENT_SQL, ownProjectForms, type AddressReads, type OwnAddressRow, type OwnProjectForms } from '../core/citations.js';
import { REPLACEMENT_CHILDREN_SQL, REPLACEMENT_LOOKUP_SQL, type ReplacementReads, type ReplacementRow } from '../core/replacement.js';
import type { CitedMemo } from './cited-currency.js';
import type { SuccessorReads } from './search-successor.js';

export type PageMemoMode = 'on' | 'off' | 'stale-control';
export const PAGE_MEMO = {
  /** Test seam. 'on' (default); 'off': no memo, the original code; 'stale-control': NEGATIVE CONTROL ONLY, see the module comment. */
  mode: 'on' as PageMemoMode,
  /**
   * Soft limit in entries (not bytes; an array value is one entry), per connection OBJECT, not per database file (the name says Db;
   * the key is the Database wrapper): over it, that object's memo starts again at its next eligible call, not while a call fills it.
   */
  limitPerDb: 40_000,
  /** Soft limit in entries over all connection objects' memos together: over it, the next eligible call drops every memo. */
  limitTotal: 80_000,
  stats: { views: 0, resets: 0, evictions: 0, hits: 0, misses: 0 },
};

/** The page phase's view of the memo: the reads each original function takes, plus the cited-currency helpers. */
export interface PageMemo extends CitedMemo { readonly successor: SuccessorReads }

interface KidsFact { readonly rows: ReplacementRow[]; readonly ids: readonly number[] }
interface NumbersFact { readonly key: string; readonly length: number; readonly numbers: readonly string[] }

class MemoState {
  token: string;
  size = 0;
  readonly rows = new Map<number, ReplacementRow | null>();
  readonly kids = new Map<number, KidsFact>();
  readonly addr = new Map<string, OwnAddressRow | null>();
  readonly nums = new Map<string, NumbersFact>();
  constructor(token: string) { this.token = token; }
  clear(): void { this.rows.clear(); this.kids.clear(); this.addr.clear(); this.nums.clear(); this.size = 0; }
}

/** One memo state per Database wrapper object, not per file. No close hook: the state is eligible for collection once the wrapper and any view of it are unreachable. */
const STATES = new WeakMap<Database, MemoState>();
/** Weak references to the states, for the aggregate count and the total eviction only; they keep nothing alive and dead ones are dropped at the next scan. */
const LIVE = new Set<WeakRef<MemoState>>();
/** Optional v2 lifetime; aggregate eviction and Cleanup cannot clear a peer activation's memo. */
export type PageMemoCache = Set<WeakRef<MemoState>>;
export const createPageMemoCache = (): PageMemoCache => new Set();
const OWNED_CACHE = new WeakMap<Database, PageMemoCache>();
export function bindPageMemoCache(db: Database, cache: PageMemoCache): void { OWNED_CACHE.set(db, cache); }
export function inheritPageMemoCache(source: Database | undefined | null, target: Database): void {
  const cache = source && OWNED_CACHE.get(source); if (cache) bindPageMemoCache(target, cache);
}
export function releasePageMemoCache(cache: PageMemoCache): void {
  for (const ref of cache) ref.deref()?.clear();
  cache.clear();
}

/** Test seam: drop every memo and zero the counters (the mode and limits are the test's to set and restore). */
export function pageMemoReset(): void {
  for (const ref of LIVE) { const s = ref.deref(); if (s) s.clear(); else LIVE.delete(ref); }
  for (const k of Object.keys(PAGE_MEMO.stats) as (keyof typeof PAGE_MEMO.stats)[]) PAGE_MEMO.stats[k] = 0;
}

/** Test seam: the entries this connection's memo holds now (0 when it has none). */
export function pageMemoSizeOf(db: Database): number { return STATES.get(db)?.size ?? 0; }

/** Test seam: the same, by kind of fact. */
export function pageMemoCountsOf(db: Database): { rows: number; kids: number; addr: number; nums: number } {
  const st = STATES.get(db);
  return { rows: st?.rows.size ?? 0, kids: st?.kids.size ?? 0, addr: st?.addr.size ?? 0, nums: st?.nums.size ?? 0 };
}

/**
 * The memo view for one call, or null when there is none to use. `token` is the connection token the call's corpus call read
 * inside the call's snapshot (OwlCorpusCall.token); the memo is valid for the connection exactly while it equals the token the
 * memo's facts were read under. The soft limits (module comment, Bound) are applied here, at the start of an eligible call.
 */
export function pageMemoFor(db: Database, token: string | null): PageMemo | null {
  if (PAGE_MEMO.mode === 'off' || token === null) return null;
  const live = OWNED_CACHE.get(db) ?? LIVE;
  let st = STATES.get(db);
  if (!st) { st = new MemoState(token); STATES.set(db, st); live.add(new WeakRef(st)); }
  else if (PAGE_MEMO.mode !== 'stale-control' && st.token !== token) { st.clear(); st.token = token; PAGE_MEMO.stats.resets++; }
  if (st.size > PAGE_MEMO.limitPerDb) { st.clear(); PAGE_MEMO.stats.evictions++; }
  let total = 0;
  for (const ref of live) { const s = ref.deref(); if (s) total += s.size; else live.delete(ref); }
  if (total > PAGE_MEMO.limitTotal) { for (const ref of live) ref.deref()?.clear(); PAGE_MEMO.stats.evictions++; }
  PAGE_MEMO.stats.views++;
  return new View(db, st);
}

class View implements PageMemo {
  private formsRead: OwnProjectForms | null = null;
  private lookupQ: Statement<ReplacementRow, [number]> | null = null;
  private kidsQ: Statement<ReplacementRow, [number]> | null = null;
  private addrQ: Statement<OwnAddressRow, [string]> | null = null;
  constructor(private readonly db: Database, private readonly st: MemoState) {}

  readonly successor: SuccessorReads = { row: id => this.lookup(id), forward: id => this.kidsOf(id).ids };
  readonly replacement: ReplacementReads = { lookup: id => this.lookup(id), children: id => this.kidsOf(id).rows };
  readonly addresses: AddressReads = { present: addresses => this.present(addresses) };

  /** Live, once per view: a throw leaves it unread, so the next row's call reads (and throws) again, as the original does per row. */
  forms(): OwnProjectForms { return this.formsRead ??= ownProjectForms(this.db); }

  numbers(entryId: string, forms: OwnProjectForms, content: string, scan: () => string[]): readonly string[] {
    const key = `${forms.name}\u0000${forms.uuid ?? ''}`;
    const hit = this.st.nums.get(entryId);
    if (hit && hit.key === key && hit.length === content.length) { PAGE_MEMO.stats.hits++; return hit.numbers; }
    PAGE_MEMO.stats.misses++;
    const numbers = Object.freeze(scan());
    if (!hit) this.st.size++;
    this.st.nums.set(entryId, { key, length: content.length, numbers });
    return numbers;
  }

  private lookup(id: number): ReplacementRow | null {
    const hit = this.st.rows.get(id);
    if (hit !== undefined) { PAGE_MEMO.stats.hits++; return hit; }
    PAGE_MEMO.stats.misses++;
    const row = (this.lookupQ ??= this.db.query<ReplacementRow, [number]>(REPLACEMENT_LOOKUP_SQL)).get(id) ?? null;
    this.st.rows.set(id, row);
    this.st.size++;
    return row;
  }

  private kidsOf(id: number): KidsFact {
    const hit = this.st.kids.get(id);
    if (hit) { PAGE_MEMO.stats.hits++; return hit; }
    PAGE_MEMO.stats.misses++;
    const rows = (this.kidsQ ??= this.db.query<ReplacementRow, [number]>(REPLACEMENT_CHILDREN_SQL)).all(id);
    const fact: KidsFact = { rows, ids: rows.map(row => row.id) };
    this.st.kids.set(id, fact);
    this.st.size++;
    return fact;
  }

  private present(addresses: readonly string[]): Map<string, OwnAddressRow> {
    const out = new Map<string, OwnAddressRow>();
    const missing: string[] = [];
    for (const address of addresses) {
      const hit = this.st.addr.get(address);
      if (hit === undefined) missing.push(address);
      else { PAGE_MEMO.stats.hits++; if (hit !== null) out.set(address, hit); }
    }
    if (missing.length) {
      PAGE_MEMO.stats.misses += missing.length;
      const found = new Map((this.addrQ ??= this.db.query<OwnAddressRow, [string]>(ADDRESS_PRESENT_SQL)).all(JSON.stringify(missing)).map(row => [row.entry_id, row] as const));
      for (const address of missing) {
        const row = found.get(address) ?? null;
        this.st.addr.set(address, row);
        this.st.size++;
        if (row) out.set(address, row);
      }
    }
    return out;
  }
}
