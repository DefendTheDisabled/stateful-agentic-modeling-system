/**
 * Frozen CP-stm-114 OWL comparator: CP-101's balanced chunker (CHUNKER_VERSION 2), copied verbatim from
 * agent/cp-stm-101 commit 0b6eff9 `src/embedding/text-spans.ts` (`boundaryClasses`, `splitBalancedSpans` and the
 * separator table they use). This branch does not carry CP-101's module; CP-108's JC-2 delivery used the same function
 * (devvec_units.ts: text-spans.ts blob 1b71c370 = splitBalancedSpans unchanged since 0b6eff9). Only the bound's
 * constant is local (0b6eff9 imports CHUNK_MAX_UNITS = 2048 from constants.ts, absent here). Pure.
 * Author: Associate-Opus (CP-114 build stream A, ses_e7a4f5caeffenVWT5xlssrDCTD) 2026-10-28
 */

/** CP-101 3.2: one embedding's bound, in UTF-16 units. */
export const OWL_CHUNK_MAX_UNITS = 2048;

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

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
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
 * pieces are kept.
 */
export function splitBalancedSpans(content: string, limit: number = OWL_CHUNK_MAX_UNITS): TextSpan[] {
  const length = content.length;
  if (length === 0) return [];
  if (length <= limit) return [{ index: 0, start: 0, end: length }];
  const classes = boundaryClasses(content);
  for (let k = Math.ceil(length / limit); ; k++) {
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
}
