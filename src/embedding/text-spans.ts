/**
 * CP-stm-101 3.2 - split a state entry's content into spans that each fit one embedding.
 *
 * Spans are UTF-16 offsets (JavaScript string indices) into the ORIGINAL content and tile it exactly:
 * the first starts at 0, each starts where the previous ended, the last ends at `content.length`,
 * every span has 0 < length <= CHUNK_MAX_UNITS, and no span ends between the halves of a surrogate
 * pair. No position is dropped. Content of at most CHUNK_MAX_UNITS has no chunk set (the lead vector
 * already covers it); `splitTextSpans` still returns its single span so the oracle can be applied.
 *
 * Longer content is split recursively at the best boundary that leaves both sides non-empty:
 *   1. before a Markdown heading line or a bold-only line; 2. a blank line; 3. a line break;
 *   4. after . ! ? ; : followed by whitespace; 5. whitespace; 6. a hard cut at the bound, moved back
 *   one unit so no surrogate pair is split.
 * Adjacent pieces are packed greedily up to the bound. A whitespace-only span merges into its
 * predecessor if the result fits, else into its successor if that fits, else stays (and is embedded).
 *
 * Reference and calibration: Artifacts_Agents/evidence/cp101/census/harness/chunker-v2.ts and
 * chunker-v2-oracle.ts; the chunking screen (evidence/cp101/screen/) kept these rules (P0).
 * Pure: no I/O and no state, lifecycle, table or scorer imports; its one import is the span bound below.
 *
 * CP-stm-111 port. Source: sams 0b6eff948bedc9c4814d9c85429dc560a284e8d8, src/embedding/text-spans.ts,
 * blob 5dc71dcbb4518cbf555c44501ce83c4712ffd930. Apart from this "Pure:" line, this note and the import
 * below, the file is that blob verbatim: every function body is byte-identical, except splitBalancedSpans'
 * termination bound (state-model:1781), which leaves every input that terminated before unchanged.
 */

// The span bound IS the embedding input bound: the broker wire limit (protocol.ts MAX_TEXT_CHARS, 2,048
// UTF-16 units, CP-063 4.5). It is imported under the identifier the pinned source uses so that no function
// body changes and no second literal exists; this tree has no CP-101 constants.ts block.
import { MAX_TEXT_CHARS as CHUNK_MAX_UNITS } from './broker/protocol.js';

export interface TextSpan {
  index: number;
  start: number;
  end: number;
}

const SEPARATORS: readonly RegExp[] = [
  /\n(?=#{1,6} |\*\*[^\n]{1,200}\*\*[ \t]*\r?\n)/g,
  /\r?\n[ \t]*\r?\n/g,
  /\r?\n/g,
  /(?<=[.!?;:])[ \t]+/g,
  /[ \t]+/g,
];

interface RawSpan { start: number; end: number }

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

function piecesBy(text: string, start: number, end: number, separator: RegExp): RawSpan[] {
  const out: RawSpan[] = [];
  const re = new RegExp(separator.source, separator.flags);
  const slice = text.slice(start, end);
  let from = start;
  for (let m = re.exec(slice); m; m = re.exec(slice)) {
    const cut = start + m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
    if (cut > from && cut < end && !isHighSurrogate(text.charCodeAt(cut - 1))) {
      out.push({ start: from, end: cut });
      from = cut;
    }
  }
  out.push({ start: from, end });
  return out;
}

function hardCuts(text: string, start: number, end: number, limit: number): RawSpan[] {
  const out: RawSpan[] = [];
  let from = start;
  while (end - from > limit) {
    let cut = from + limit;
    if (isHighSurrogate(text.charCodeAt(cut - 1))) cut--;
    out.push({ start: from, end: cut });
    from = cut;
  }
  out.push({ start: from, end });
  return out;
}

function split(text: string, start: number, end: number, level: number, limit: number): RawSpan[] {
  if (end - start <= limit) return [{ start, end }];
  if (level >= SEPARATORS.length) return hardCuts(text, start, end, limit);
  const pieces = piecesBy(text, start, end, SEPARATORS[level]);
  if (pieces.length === 1) return split(text, start, end, level + 1, limit);
  const out: RawSpan[] = [];
  let current: RawSpan | null = null;
  for (const piece of pieces) {
    if (piece.end - piece.start > limit) {
      if (current) { out.push(current); current = null; }
      out.push(...split(text, piece.start, piece.end, level + 1, limit));
    } else if (current && piece.end - current.start <= limit) {
      current.end = piece.end;
    } else {
      if (current) out.push(current);
      current = { ...piece };
    }
  }
  if (current) out.push(current);
  return out;
}

/** Spans for `content` (3.2). Empty content has none; content within the bound has one. */
export function splitTextSpans(content: string, limit: number = CHUNK_MAX_UNITS): TextSpan[] {
  if (content.length === 0) return [];
  const spans = split(content, 0, content.length, 0, limit);
  const out: RawSpan[] = [];
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    const blank = content.slice(span.start, span.end).trim().length === 0;
    if (blank && out.length > 0 && span.end - out[out.length - 1].start <= limit) {
      out[out.length - 1].end = span.end;
      continue;
    }
    if (blank && i + 1 < spans.length && spans[i + 1].end - span.start <= limit) {
      spans[i + 1] = { start: span.start, end: spans[i + 1].end };
      continue;
    }
    out.push({ ...span });
  }
  return out.map((s, index) => ({ index, start: s.start, end: s.end }));
}

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/**
 * Boundary class of each cut position p (a cut before text[p]), for the balanced chunker (3.2.2):
 * 1-5 as SEPARATORS (the cut falls at the end of the separator match), 6 = any other position,
 * 0 = inadmissible (between the halves of a surrogate pair).
 */
export function boundaryClasses(text: string): Uint8Array {
  const length = text.length, classes = new Uint8Array(length + 1).fill(6);
  for (let p = 1; p < length; p++) if (isHighSurrogate(text.charCodeAt(p - 1)) && isLowSurrogate(text.charCodeAt(p))) classes[p] = 0;
  SEPARATORS.forEach((separator, i) => {
    const re = new RegExp(separator.source, separator.flags);
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0].length === 0) re.lastIndex++;
      const cut = m.index + m[0].length;
      if (cut > 0 && cut < length && classes[cut] !== 0 && classes[cut] > i + 1) classes[cut] = i + 1;
    }
  });
  return classes;
}

/**
 * CP-stm-101 3.2.2 - the balanced chunker (CHUNKER_VERSION 2). k starts at ceil(L / limit), a lower
 * bound. Cuts are placed in order: for j = 1..k-1, ideal = prev + (L - prev) / (k - j + 1),
 * delta = floor(0.125 * L / k), and the window is
 * [max(prev + 1, ceil(ideal - delta), L - (k - j) * limit), min(prev + limit, floor(ideal + delta))].
 * The cut is the lowest boundary class in the window, ties nearest the ideal, then the smaller position.
 * If a window holds no admissible position, k grows by one and placement restarts. Whitespace-only
 * pieces are kept. Same tiling contract and oracle as splitTextSpans. Reference:
 * Artifacts_Agents/evidence/cp101/census/harness/chunker-balanced.ts.
 *
 * Termination (state-model:1781): no tiling has more pieces than units, so k stops at L. Every input
 * that terminated before is placed at some k <= L and its spans are unchanged. At tiny bounds a surrogate
 * pair can defeat every window (e.g. 'a' + an emoji at limit 2), and the loop used to grow k forever;
 * such input now takes the greedy hard cuts, which tile within any integer bound of at least 2 units (bounds
 * are integers, as the placement loop above already assumes). Below 2 a surrogate pair fits no piece, so
 * that case is refused rather than looped on.
 */
export function splitBalancedSpans(content: string, limit: number = CHUNK_MAX_UNITS): TextSpan[] {
  const length = content.length;
  if (length === 0) return [];
  if (length <= limit) return [{ index: 0, start: 0, end: length }];
  const classes = boundaryClasses(content);
  for (let k = Math.ceil(length / limit); k <= length; k++) {
    const cuts: number[] = [];
    let prev = 0, placed = true;
    const delta = Math.floor((0.125 * length) / k);
    for (let j = 1; j <= k - 1; j++) {
      const ideal = prev + (length - prev) / (k - j + 1);
      const lo = Math.max(prev + 1, Math.ceil(ideal - delta), length - (k - j) * limit);
      const hi = Math.min(prev + limit, Math.floor(ideal + delta));
      let best = -1, bestClass = 99, bestDistance = Infinity;
      for (let p = lo; p <= hi; p++) {
        const c = classes[p];
        if (c === 0) continue;
        const distance = Math.abs(p - ideal);
        if (c < bestClass || (c === bestClass && (distance < bestDistance || (distance === bestDistance && p < best)))) {
          best = p; bestClass = c; bestDistance = distance;
        }
      }
      if (best < 0) { placed = false; break; }
      cuts.push(best);
      prev = best;
    }
    if (!placed) continue;
    if (length - prev > limit) throw new Error('balanced chunker: last piece exceeds the bound');
    const bounds = [0, ...cuts, length];
    return bounds.slice(1).map((end, index) => ({ index, start: bounds[index], end }));
  }
  if (!(limit >= 2)) throw new RangeError(`balanced chunker: a bound of ${limit} cannot hold a surrogate pair`);
  return hardCuts(content, 0, length, limit).map((span, index) => ({ index, start: span.start, end: span.end }));
}

/**
 * The strict oracle (3.2): exact tiling, bounds, integer endpoints, sequential indices, no surrogate
 * pair split. Returns null when the spans are valid, else a short reason.
 */
export function checkSpans(content: string, spans: readonly TextSpan[], limit: number = CHUNK_MAX_UNITS): string | null {
  if (content.length === 0) return spans.length === 0 ? null : 'empty content must have no spans';
  if (spans.length === 0) return 'no spans';
  let at = 0;
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    if (span.index !== i) return `index ${span.index} at position ${i}`;
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end)) return `non-integer endpoint at ${i}`;
    if (span.start !== at) return `span ${i} starts at ${span.start}, expected ${at}`;
    if (!(span.end > span.start) || span.end - span.start > limit) return `span ${i} length ${span.end - span.start}`;
    if (span.end < content.length && isHighSurrogate(content.charCodeAt(span.end - 1))) return `span ${i} splits a surrogate pair`;
    at = span.end;
  }
  return at === content.length ? null : `tiling ends at ${at}, content length ${content.length}`;
}
