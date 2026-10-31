/** CP-stm-114: compact retained window models. No tokenization or scoring arithmetic changes.
 * Strings are interned once per corpus; sets retain integer IDs, not a hash table per window.
 * Iteration preserves the original Set order (including IDF insertion order). Membership uses
 * a second sorted ID view; query weights are still added in the frozen query-term order.
 * Author: Partner-GPT 2026-10-31T14:39-05:00
 */
import type { OwlEntryModel, OwlTerms } from './search-owl.js';

export class OwlTermPool {
  private readonly ids = new Map<string, number>();
  private readonly terms: string[] = [];
  /** Conservative allocation accounting, not a claim about the engine's exact heap layout. */
  bytes = 0;
  intern(term: string): number {
    const found = this.ids.get(term);
    if (found !== undefined) return found;
    const id = this.terms.length;
    this.terms.push(term); this.ids.set(term, id);
    this.bytes += 128 + 2 * term.length;
    return id;
  }
  id(term: string): number | undefined { return this.ids.get(term); }
  term(id: number): string { return this.terms[id]!; }
}

class CompactTerms implements OwlTerms {
  private readonly ordered: Uint32Array;
  private readonly sorted: Uint32Array;
  readonly bytes: number;
  constructor(terms: OwlTerms, private readonly pool: OwlTermPool) {
    this.ordered = Uint32Array.from(terms, term => pool.intern(term));
    this.sorted = this.ordered.slice().sort();
    this.bytes = 192 + this.ordered.byteLength + this.sorted.byteLength;
  }
  get size(): number { return this.ordered.length; }
  has(term: string): boolean {
    const id = this.pool.id(term);
    if (id === undefined) return false;
    let lo = 0, hi = this.sorted.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (this.sorted[mid]! < id) lo = mid + 1; else hi = mid; }
    return lo < this.sorted.length && this.sorted[lo] === id;
  }
  *[Symbol.iterator](): IterableIterator<string> { for (const id of this.ordered) yield this.pool.term(id); }
}

export function compactOwlModel(model: OwlEntryModel, pool: OwlTermPool): { model: OwlEntryModel; bytes: number } {
  let bytes = 512 + model.spans.length * 64;
  const compact = (terms: OwlTerms): OwlTerms => { const set = new CompactTerms(terms, pool); bytes += set.bytes; return set; };
  return { model: { long: model.long, header: compact(model.header), summarySubject: compact(model.summarySubject),
    head: compact(model.head), pieces: model.pieces.map(compact), spans: model.spans, whole: compact(model.whole) }, bytes };
}
