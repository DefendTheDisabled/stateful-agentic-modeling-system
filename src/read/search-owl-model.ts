/** CP-stm-114: compact retained window models. No tokenization or scoring arithmetic changes.
 * Author: Partner-GPT 2026-10-31T14:39-05:00
 * Edited by: Partner-Opus 2026-11-01T20:45-06:00 — one typed array per row; occurrence-mask views; flat interned terms (memory F1/F2a/F2c).
 *
 * Strings are interned once per corpus, as flat copies: a token split out of an entry's lower-cased content can otherwise
 * share, and so keep alive, that whole content string. A row model keeps ONE Uint32Array: its whole set's term IDs in
 * ascending order, then each term's owlOccurrence mask (computed from the uncompacted model, so the scorer's presence reads
 * the same bits), then explicit sorted ID ranges for any set the masks cannot represent: the pieces of a model with more than
 * OWL_OCC_MAX_PIECES pieces, or a set that is not a subset of whole (never, by owlEntryModel's construction).
 * Membership and size equal the uncompacted Sets'. Iteration yields ascending term-ID order, not insertion order: no
 * consumer depends on set iteration order (tests/read/cp114-owl-term-order.test.ts shows it with order-sensitive sums).
 */
import { owlOccurrence, OWL_OCC_MAX_PIECES, OWL_OCC_PIECE, type OwlEntryModel, type OwlTerms } from './search-owl.js';

/** A flat copy (no substring sharing with a parent string); exact for every UTF-16 sequence, lone surrogates included. */
const flatCopy = (s: string): string => JSON.parse(JSON.stringify(s)) as string;

export class OwlTermPool {
  private readonly ids = new Map<string, number>();
  private readonly terms: string[] = [];
  /** UTF-16 units of the interned terms (an input to the corpus's resident-memory estimate). */
  chars = 0;
  intern(term: string): number {
    const found = this.ids.get(term);
    if (found !== undefined) return found;
    const id = this.terms.length, flat = flatCopy(term);
    this.terms.push(flat); this.ids.set(flat, id);
    this.chars += flat.length;
    return id;
  }
  get size(): number { return this.terms.length; }
  id(term: string): number | undefined { return this.ids.get(term); }
  term(id: number): string { return this.terms[id]!; }
}

/** A view of one set inside a row's array: a mask over the whole range (mask != 0) or an explicit sorted range (mask 0). */
class OwlRowTerms implements OwlTerms {
  constructor(private readonly data: Uint32Array, private readonly pool: OwlTermPool, private readonly start: number, private readonly end: number,
    private readonly occ: number, private readonly mask: number, readonly size: number) {}
  has(term: string): boolean {
    const id = this.pool.id(term);
    if (id === undefined) return false;
    const d = this.data, end = this.end;
    let lo = this.start, hi = end;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (d[mid]! < id) lo = mid + 1; else hi = mid; }
    if (lo >= end || d[lo] !== id) return false;
    return this.mask === 0 || (d[this.occ + lo]! & this.mask) !== 0;
  }
  *[Symbol.iterator](): IterableIterator<string> {
    const d = this.data;
    for (let i = this.start; i < this.end; i++) if (this.mask === 0 || (d[this.occ + i]! & this.mask) !== 0) yield this.pool.term(d[i]!);
  }
}

/** A retained row model: the OwlEntryModel the scorer reads, plus the row array the corpus indexes (data[0, width): sorted
 * whole IDs; data[width, 2 * width): their owlOccurrence masks). */
export class OwlCompactModel implements OwlEntryModel {
  readonly header: OwlTerms; readonly summarySubject: OwlTerms; readonly head: OwlTerms; readonly pieces: OwlTerms[]; readonly whole: OwlTerms;
  constructor(readonly long: boolean, readonly spans: { start: number; end: number }[], readonly data: Uint32Array, readonly width: number,
    views: OwlTerms[]) {
    this.header = views[0]!; this.summarySubject = views[1]!; this.head = views[2]!; this.whole = views[3]!; this.pieces = views.slice(4);
  }
  /** Position of term ID `id` in the sorted whole range, or -1. */
  find(id: number): number {
    const d = this.data, w = this.width;
    let lo = 0, hi = w;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (d[mid]! < id) lo = mid + 1; else hi = mid; }
    return lo < w && d[lo] === id ? lo : -1;
  }
}

const OCC_SPAN = 2 ** 31; // occurrence masks are < 2^31 (highest bit OWL_OCC_PIECE + OWL_OCC_MAX_PIECES - 1 = 30)
const PACK_IDS = 2 ** 22; // id * 2^31 + occ stays an exact double below 2^53

export function compactOwlModel(model: OwlEntryModel, pool: OwlTermPool): OwlCompactModel {
  const w = model.whole.size, ids = new Uint32Array(w), occs = new Uint32Array(w);
  let n = 0;
  for (const t of model.whole) { ids[n] = pool.intern(t); occs[n] = owlOccurrence(model, t); n++; }
  if (n !== w) throw new Error('CP114 OWL: whole size mismatch');
  // Sort (id, occ) pairs by id (ids are distinct): packed into exact doubles, or through an index order for huge pools.
  if (pool.size <= PACK_IDS) {
    const keys = new Float64Array(w);
    for (let i = 0; i < w; i++) keys[i] = ids[i]! * OCC_SPAN + occs[i]!;
    keys.sort();
    for (let i = 0; i < w; i++) { const id = Math.floor(keys[i]! / OCC_SPAN); ids[i] = id; occs[i] = keys[i]! - id * OCC_SPAN; }
  } else {
    const order = Array.from({ length: w }, (_, i) => i).sort((a, b) => ids[a]! - ids[b]!);
    const i2 = Uint32Array.from(order, i => ids[i]!), o2 = Uint32Array.from(order, i => occs[i]!);
    ids.set(i2); occs.set(o2);
  }
  // A set is represented by its bit iff it is a subset of whole: |{t in whole : bit set}| === its size.
  const nPieces = model.pieces.length, bitPieces = nPieces <= OWL_OCC_MAX_PIECES;
  const count = new Int32Array(32);
  for (let i = 0; i < w; i++) { let o = occs[i]!; while (o) { const low = o & -o; count[31 - Math.clz32(low)]!++; o ^= low; } }
  const sets: { set: OwlTerms; bit: number }[] = [
    { set: model.header, bit: 0 }, { set: model.summarySubject, bit: 2 }, { set: model.head, bit: 1 }, { set: model.whole, bit: -2 },
    ...model.pieces.map((set, k) => ({ set, bit: bitPieces ? OWL_OCC_PIECE + k : -1 })),
  ];
  let extra = 0;
  const explicit = sets.map(s => s.bit === -2 ? false : s.bit < 0 || count[s.bit] !== s.set.size);
  sets.forEach((s, k) => { if (explicit[k]) extra += s.set.size; });
  const data = new Uint32Array(2 * w + extra);
  data.set(ids, 0); data.set(occs, w);
  let at = 2 * w;
  const views = sets.map((s, k): OwlTerms => {
    if (s.bit === -2) return new OwlRowTerms(data, pool, 0, w, 0, 0, w);
    if (!explicit[k]) return new OwlRowTerms(data, pool, 0, w, w, 1 << s.bit, s.set.size);
    const own = Uint32Array.from(s.set, t => pool.intern(t)).sort();
    data.set(own, at);
    const view = new OwlRowTerms(data, pool, at, at + own.length, 0, 0, own.length);
    at += own.length;
    return view;
  });
  return new OwlCompactModel(model.long, model.spans, data, w, views);
}
