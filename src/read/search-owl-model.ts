/** CP-stm-114: compact retained window models. No tokenization or scoring arithmetic changes.
 * Author: Partner-GPT 2026-10-31T14:39-05:00
 * Edited by: Partner-Opus 2026-11-02T01:28-06:00 — one typed array per row; occurrence-mask views; flat interned terms (memory F1/F2a/F2c); comment fixes after the memory-delta audit (test pointer, scratch accounting).
 *
 * Terms are interned once per corpus into typed arrays (OwlTermPool), not retained as strings: a token split out of an
 * entry's lower-cased content could otherwise share, and so keep alive, that whole content string, and tens of thousands of
 * small retained strings scattered among a build's garbage keep pages resident. A row model keeps ONE Uint32Array: its whole set's term IDs in
 * ascending order, then each term's owlOccurrence mask (computed from the uncompacted model, so the scorer's presence reads
 * the same bits), then explicit sorted ID ranges for any set the masks cannot represent: the pieces of a model with more than
 * OWL_OCC_MAX_PIECES pieces, or a set that is not a subset of whole (never, by owlEntryModel's construction).
 * Membership and size equal the uncompacted Sets'. Iteration yields ascending term-ID order, not insertion order: no
 * consumer depends on set iteration order (tests/read/cp114-owl-memory.test.ts, 'memory F2a', shows it with order-sensitive sums).
 */
import { owlOccurrence, OWL_OCC_MAX_PIECES, OWL_OCC_PIECE, type OwlEntryModel, type OwlTerms } from './search-owl.js';

/**
 * Interned terms in typed arrays: every term's UTF-16 units in one buffer, an open-addressing table of IDs, and each ID's
 * hash. No per-term string or map entry is retained, so a corpus build leaves no small objects scattered among its garbage
 * (and no token can pin its parent content string). Equality is exact UTF-16 code-unit equality, as Map keys had.
 */
export class OwlTermPool {
  private units = new Uint16Array(1 << 14);
  private offs = new Int32Array(1 << 10);
  private hashes = new Int32Array(1 << 10);
  private table = new Int32Array(1 << 11).fill(-1);
  private n = 0;
  get size(): number { return this.n; }
  /** UTF-16 units of the interned terms. */
  get chars(): number { return this.offs[this.n]!; }
  /** Bytes held (all typed arrays, capacity included). */
  get bytes(): number { return this.units.byteLength + this.offs.byteLength + this.hashes.byteLength + this.table.byteLength; }
  private static hash(s: string): number { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return h | 0; }
  /** The table slot holding `term`, or the empty slot where it would go. */
  private slot(term: string, h: number): number {
    const t = this.table, mask = t.length - 1, u = this.units, o = this.offs, len = term.length;
    for (let b = h & mask; ; b = (b + 1) & mask) {
      const id = t[b]!;
      if (id < 0) return b;
      if (this.hashes[id] !== h || o[id + 1]! - o[id]! !== len) continue;
      let i = 0; const at = o[id]!;
      while (i < len && u[at + i] === term.charCodeAt(i)) i++;
      if (i === len) return b;
    }
  }
  intern(term: string): number {
    const h = OwlTermPool.hash(term), b = this.slot(term, h), found = this.table[b]!;
    if (found >= 0) return found;
    const id = this.n, at = this.offs[id]!, end = at + term.length;
    if (end > this.units.length) { const g = new Uint16Array(Math.max(end, 2 * this.units.length)); g.set(this.units.subarray(0, at)); this.units = g; }
    if (id + 2 > this.offs.length) {
      const o = new Int32Array(2 * this.offs.length); o.set(this.offs); this.offs = o;
      const hs = new Int32Array(2 * this.hashes.length); hs.set(this.hashes); this.hashes = hs;
    }
    for (let i = 0; i < term.length; i++) this.units[at + i] = term.charCodeAt(i);
    this.offs[id + 1] = end; this.hashes[id] = h; this.table[b] = id; this.n = id + 1;
    if (2 * this.n > this.table.length) this.grow();
    return id;
  }
  private grow(): void {
    const t = new Int32Array(2 * this.table.length).fill(-1), mask = t.length - 1;
    for (let id = 0; id < this.n; id++) { let b = this.hashes[id]! & mask; while (t[b]! >= 0) b = (b + 1) & mask; t[b] = id; }
    this.table = t;
  }
  id(term: string): number | undefined { const id = this.table[this.slot(term, OwlTermPool.hash(term))]!; return id >= 0 ? id : undefined; }
  term(id: number): string {
    const a = this.offs[id]!, b = this.offs[id + 1]!;
    let s = '';
    for (let i = a; i < b; i += 8192) s += String.fromCharCode.apply(null, this.units.subarray(i, Math.min(b, i + 8192)) as unknown as number[]);
    return s;
  }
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

/** Build scratch, reused across rows: a corpus build allocates only each row's retained array, not per-row temporaries
 * interleaved with it (which fragment the allocator and keep pages resident). Process-wide and outside the corpus estimate
 * and budgets: 16 bytes per slot, 64 KiB at the initial 4,096 slots, growing only for a row whose whole vocabulary exceeds
 * the current size (largest measured on the three largest homes, archived rows included: 2,852 terms). */
let IDS = new Uint32Array(4096), OCCS = new Uint32Array(4096), KEYS = new Float64Array(4096);
const COUNT = new Int32Array(32);

export function compactOwlModel(model: OwlEntryModel, pool: OwlTermPool): OwlCompactModel {
  const w = model.whole.size;
  if (IDS.length < w) { const cap = Math.max(w, 2 * IDS.length); IDS = new Uint32Array(cap); OCCS = new Uint32Array(cap); KEYS = new Float64Array(cap); }
  const ids = IDS, occs = OCCS;
  let n = 0;
  for (const t of model.whole) { ids[n] = pool.intern(t); occs[n] = owlOccurrence(model, t); n++; }
  if (n !== w) throw new Error('CP114 OWL: whole size mismatch');
  // Sort (id, occ) pairs by id (ids are distinct): packed into exact doubles, or through an index order for huge pools.
  if (pool.size <= PACK_IDS) {
    const keys = KEYS;
    for (let i = 0; i < w; i++) keys[i] = ids[i]! * OCC_SPAN + occs[i]!;
    keys.subarray(0, w).sort();
    for (let i = 0; i < w; i++) { const id = Math.floor(keys[i]! / OCC_SPAN); ids[i] = id; occs[i] = keys[i]! - id * OCC_SPAN; }
  } else {
    const order = Array.from({ length: w }, (_, i) => i).sort((a, b) => ids[a]! - ids[b]!);
    const i2 = Uint32Array.from(order, i => ids[i]!), o2 = Uint32Array.from(order, i => occs[i]!);
    ids.set(i2); occs.set(o2);
  }
  // A set is represented by its bit iff it is a subset of whole: |{t in whole : bit set}| === its size.
  const nPieces = model.pieces.length, bitPieces = nPieces <= OWL_OCC_MAX_PIECES;
  const count = COUNT; count.fill(0);
  for (let i = 0; i < w; i++) { let o = occs[i]!; while (o) { const low = o & -o; count[31 - Math.clz32(low)]!++; o ^= low; } }
  const sets: { set: OwlTerms; bit: number }[] = [
    { set: model.header, bit: 0 }, { set: model.summarySubject, bit: 2 }, { set: model.head, bit: 1 }, { set: model.whole, bit: -2 },
    ...model.pieces.map((set, k) => ({ set, bit: bitPieces ? OWL_OCC_PIECE + k : -1 })),
  ];
  let extra = 0;
  const explicit = sets.map(s => s.bit === -2 ? false : s.bit < 0 || count[s.bit] !== s.set.size);
  sets.forEach((s, k) => { if (explicit[k]) extra += s.set.size; });
  const data = new Uint32Array(2 * w + extra);
  data.set(ids.subarray(0, w), 0); data.set(occs.subarray(0, w), w);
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
