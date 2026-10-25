/**
 * CP-stm-099 Part 0: the lexical passage selector for long `sams_search` rows and `session_search` excerpts (CP §3.4).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-23T23:23-05:00
 * Edited by: Partner-Opus 2026-10-24T03:28-05:00 - reference is passages3.ts since the v0.7.1 tie-break (audit confirmation F7)
 *
 * Chooses up to K disjoint passages of at most W bytes that show the query's words, rarer words first, crediting a
 * word only when it is displayed. Specification and replay oracle: the reference selector
 * `Artifacts_Agents/evidence/cp099/implementation/harness/passages3.ts` (quadratic; the v0.7.1 tie-break of CP §3.4 step 7
 * added to `v02-replay/harness/passages2.ts`). This implementation returns the same
 * passages, spans, gains and `other_matches` in time linear in the text for a fixed window: precomputed UTF-8 byte
 * prefixes, sorted token and query-word positions, a sliding sentence window and at most K greedy passes.
 *
 * Tokens are the frozen CP-087 coverage tokens with positions (`read/search-coverage.ts`): the token set of a text
 * equals `textTokens(text)`. Lexical only: passages chosen by meaning would need chunk vectors (CP §17, CP-stm-101).
 */
import { queryTerms, stem } from '../read/search-coverage.js';

export interface PassageOptions {
  /** Most UTF-8 bytes of one passage's span (W). */
  window: number;
  /** Most passages (K). */
  maxPassages: number;
  /** Most UTF-8 bytes of all rendered passages, labels included (P); the first passage is always taken. */
  totalBytes: number;
  /** Most UTF-8 bytes of a section label (H). */
  labelBytes: number;
}

/** A displayed passage: the heading it sits under (absent when none) and its text with elision marks. */
export interface ShownPassage {
  heading?: string;
  text: string;
}

/** A passage's span in string indices of the original text (labels and marks excluded) and its greedy gain. */
export interface PassageSpan {
  start: number;
  end: number;
  gain: number;
}

export interface PassageSelection {
  parts: ShownPassage[];
  spans: PassageSpan[];
  /** `terms`: chosen for the query's words; `opening`: no candidate showed one; `empty`: no text. */
  basis: 'terms' | 'opening' | 'empty';
  /** Prose sentences outside every shown passage that hold an occurrence of the text's rarest present query word. */
  otherMatches: number;
}

export interface TokenSpan {
  tok: string;
  start: number;
  end: number;
}

const TOKEN = /[A-Za-z0-9\u0080-\uffff]+/g;
const HEADING = /^[ \t]*#{1,6}[ \t]+(.*)$/;
const SENTENCE_END = /[.!?;](?=\s)/g;
const ABBREVIATION = /(?:\be\.g|\bi\.e|\bvs|\bcf|\bno)\.$/i;
const WHITESPACE = /\s/;
const ELLIPSIS = '\u2026';
const EPSILON = 1e-12;

const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** The coverage tokens of `s` in order, with [start, end) string indices; as a set equal to `textTokens(s)`. */
export function tokenSpans(s: string): TokenSpan[] {
  const out: TokenSpan[] = [];
  TOKEN.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = TOKEN.exec(s)); ) {
    const low = m[0].toLowerCase();
    if (low.length >= 2) out.push({ tok: stem(low), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** A label cut to `max` UTF-8 bytes with an ellipsis, at a code-point boundary. */
export function clipLabel(text: string, max: number): string {
  if (utf8Bytes(text) <= max) return text;
  const room = max - 3; // the ellipsis is three bytes
  let end = 0;
  let bytes = 0;
  while (end < text.length) {
    const c = text.charCodeAt(end);
    const pair = isHigh(c) && end + 1 < text.length && isLow(text.charCodeAt(end + 1));
    const cb = pair ? 4 : c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    if (bytes + cb > room) break;
    bytes += cb;
    end += pair ? 2 : 1;
  }
  let cut = text.slice(0, end);
  if (cut.length > 0 && isHigh(cut.charCodeAt(cut.length - 1))) cut = cut.slice(0, -1);
  return cut + ELLIPSIS;
}

interface Section {
  label: string | null;
  labelTerms: string[]; // the label's tokens, in order, deduplicated (all tokens; weighting filters later)
  heading?: { start: number; end: number };
  asSentence?: boolean;
}

interface Sentence {
  start: number;
  end: number;
  section: number;
  heading: boolean;
}

interface Candidate {
  start: number;
  end: number;
  section: number;
  /** Weighted query words this candidate displays, in the reference's token-set order (span tokens, then label). */
  terms: string[];
  /** How many of `terms` come from the span itself (the first ones); the rest come only from the section label. */
  textTermCount: number;
}

/** Sections and sentences of a text (CP §3.4 steps 2–3). Sentences are sorted by start and disjoint. */
function segment(content: string, labelBytes: number): { sections: Section[]; sentences: Sentence[] } {
  const sections: Section[] = [{ label: null, labelTerms: [] }];
  const sentences: Sentence[] = [];
  const push = (a: number, b: number, heading: boolean) => {
    while (a < b && WHITESPACE.test(content[a])) a++;
    while (b > a && WHITESPACE.test(content[b - 1])) b--;
    if (b > a) sentences.push({ start: a, end: b, section: sections.length - 1, heading });
  };
  let pos = 0;
  while (pos <= content.length) {
    const nl = content.indexOf('\n', pos);
    const lineEnd = nl < 0 ? content.length : nl;
    const line = content.slice(pos, lineEnd);
    const lineStart = pos;
    pos = lineEnd + 1;
    const h = line.match(HEADING);
    if (h) {
      const headingText = h[1].trim();
      const label = clipLabel(headingText, labelBytes);
      const heading = { start: lineStart + line.length - h[1].length, end: lineStart + line.length };
      const labelTerms: string[] = [];
      const seen = new Set<string>();
      for (const t of tokenSpans(label)) if (!seen.has(t.tok)) { seen.add(t.tok); labelTerms.push(t.tok); }
      sections.push({ label, labelTerms, heading });
      if (utf8Bytes(headingText) > labelBytes) {
        push(heading.start, heading.end, true);
        sections[sections.length - 1].asSentence = true;
      }
      continue;
    }
    let a = 0;
    SENTENCE_END.lastIndex = 0;
    for (let m: RegExpExecArray | null; (m = SENTENCE_END.exec(line)); ) {
      if (m[0] === '.' && ABBREVIATION.test(line.slice(Math.max(0, m.index - 4), m.index + 1))) continue;
      push(lineStart + a, lineStart + m.index + 1, false);
      a = m.index + 1;
    }
    push(lineStart + a, lineStart + line.length, false);
  }
  // A labelled section without any sentence offers its heading as one, so a heading-only word stays showable.
  const perSection = new Array<number>(sections.length).fill(0);
  for (const s of sentences) perSection[s.section]++;
  sections.forEach((s, i) => {
    if (!s.heading || s.asSentence || perSection[i] > 0) return;
    let a = s.heading.start;
    let b = s.heading.end;
    while (a < b && WHITESPACE.test(content[a])) a++;
    while (b > a && WHITESPACE.test(content[b - 1])) b--;
    if (b > a) sentences.push({ start: a, end: b, section: i, heading: true });
  });
  sentences.sort((x, y) => x.start - y.start);
  return { sections, sentences };
}

/** Per-text indexes that keep every step linear. */
class TextIndex {
  readonly prefix: Float64Array; // UTF-8 bytes of content.slice(0, i)
  readonly lastWs: Int32Array; // largest k <= i with whitespace at k, else -1
  constructor(readonly content: string) {
    const n = content.length;
    this.prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const c = content.charCodeAt(i);
      let b: number;
      if (c < 0x80) b = 1;
      else if (c < 0x800) b = 2;
      else if (isHigh(c) && i + 1 < n && isLow(content.charCodeAt(i + 1))) b = 2; // the pair's four bytes, two per half
      else if (isLow(c) && i > 0 && isHigh(content.charCodeAt(i - 1))) b = 2;
      else b = 3;
      this.prefix[i + 1] = this.prefix[i] + b;
    }
    this.lastWs = new Int32Array(n);
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (WHITESPACE.test(content[i])) last = i;
      this.lastWs[i] = last;
    }
  }
  bytes(a: number, b: number): number {
    return this.prefix[b] - this.prefix[a];
  }
  private splitsPair(i: number): boolean {
    return i > 0 && i < this.content.length && isHigh(this.content.charCodeAt(i - 1)) && isLow(this.content.charCodeAt(i));
  }
  /** Largest code-point boundary e in [from, limit] with bytes(from, e) <= maxBytes. */
  advance(from: number, limit: number, maxBytes: number): number {
    let lo = from;
    let hi = limit;
    const base = this.prefix[from];
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.prefix[mid] - base <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    if (lo > from && this.splitsPair(lo)) lo--;
    return lo;
  }
  /** Smallest code-point boundary a in [floor, from] with bytes(a, from) <= nBytes. */
  back(from: number, floor: number, nBytes: number): number {
    let lo = floor;
    let hi = from;
    const top = this.prefix[from];
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (top - this.prefix[mid] <= nBytes) hi = mid;
      else lo = mid + 1;
    }
    if (lo < from && this.splitsPair(lo)) lo++;
    return lo;
  }
  /** The start j <= a reached by walking back from a while the previous character is not whitespace, not below floor. */
  wordStart(a: number, floor: number): number {
    if (a <= floor) return a;
    return Math.max(floor, this.lastWs[a - 1] + 1);
  }
}

/** Whether `start` is at a line start, allowing leading blanks and a heading's `#` markers (CP §3.4 step 9). */
function atLineStart(content: string, start: number): boolean {
  const ls = content.lastIndexOf('\n', start - 1) + 1;
  let i = ls;
  while (i < start && (content[i] === ' ' || content[i] === '\t')) i++;
  if (i === start) return true;
  let hashes = 0;
  while (i < start && content[i] === '#') { i++; hashes++; }
  if (hashes < 1 || hashes > 6) return false;
  const blanksFrom = i;
  while (i < start && (content[i] === ' ' || content[i] === '\t')) i++;
  return i === start && i > blanksFrom;
}

/** Whether `end` is at a line end, allowing trailing blanks. */
function atLineEnd(content: string, end: number): boolean {
  let i = end;
  while (i < content.length && (content[i] === ' ' || content[i] === '\t')) i++;
  return i === content.length || content[i] === '\n';
}

/** First index in a start-sorted array whose start >= value. */
function firstAtOrAfter(items: { start: number }[], value: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid].start < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Select passages of `content` for `query` (CP §3.4). Deterministic; never throws on any string input.
 */
export function selectPassages(content: string, query: string, options: PassageOptions): PassageSelection {
  if (!content) return { parts: [], spans: [], basis: 'empty', otherMatches: 0 };
  const W = options.window;
  const terms = queryTerms(query);
  const termSet = new Set(terms);
  const { sections, sentences } = segment(content, options.labelBytes);
  const index = new TextIndex(content);
  const tokens = tokenSpans(content);

  // Query-word occurrences, in order (CP §3.4 step 1).
  const occurrences = tokens.filter((t) => termSet.has(t.tok));

  // Weights over units: every sentence (heading sentences included) and every truthy section label (step 6).
  const sentenceOf = new Int32Array(occurrences.length).fill(-1);
  {
    let sp = 0;
    for (let k = 0; k < occurrences.length; k++) {
      const x = occurrences[k];
      while (sp < sentences.length && sentences[sp].end <= x.start) sp++;
      if (sp < sentences.length && sentences[sp].start <= x.start && x.end <= sentences[sp].end) sentenceOf[k] = sp;
    }
  }
  const unitCount = new Map<string, number>();
  {
    const lastSentence = new Map<string, number>();
    for (let k = 0; k < occurrences.length; k++) {
      const s = sentenceOf[k];
      if (s < 0) continue;
      const t = occurrences[k].tok;
      if (lastSentence.get(t) === s) continue;
      lastSentence.set(t, s);
      unitCount.set(t, (unitCount.get(t) ?? 0) + 1);
    }
  }
  let labelUnits = 0;
  for (const s of sections) {
    if (!s.label) continue;
    labelUnits++;
    for (const t of s.labelTerms) if (termSet.has(t)) unitCount.set(t, (unitCount.get(t) ?? 0) + 1);
  }
  const N = sentences.length + labelUnits;
  const weight = new Map<string, number>();
  for (const t of terms) {
    const n = unitCount.get(t) ?? 0;
    if (n > 0) weight.set(t, Math.log(1 + (N - n + 0.5) / (n + 0.5)) + 0.05);
  }
  const weighted = occurrences.filter((x) => weight.has(x.tok));

  // Candidates (step 4), in the reference's order, deduplicated by span.
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (start: number, end: number, section: number) => {
    while (start < end && WHITESPACE.test(content[start])) start++;
    while (end > start && WHITESPACE.test(content[end - 1])) end--;
    if (end <= start) return;
    const key = `${start}:${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    const shown: string[] = [];
    const inSet = new Set<string>();
    for (let k = firstAtOrAfter(weighted, start); k < weighted.length && weighted[k].start < end; k++) {
      const x = weighted[k];
      if (x.end <= end && !inSet.has(x.tok)) { inSet.add(x.tok); shown.push(x.tok); }
    }
    const textTermCount = shown.length;
    for (const t of sections[section].labelTerms) if (weight.has(t) && !inSet.has(t)) { inSet.add(t); shown.push(t); }
    candidates.push({ start, end, section, terms: shown, textTermCount });
  };
  let runEnd = 0;
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    if (index.bytes(s.start, s.end) > W) {
      const clipFrom = (a: number, must?: TokenSpan) => {
        let e = index.advance(a, s.end, W);
        if (e < s.end) {
          const j = index.wordStart(e, a);
          if (j > a && (!must || j >= must.end)) e = j;
        }
        add(a, e, s.section);
      };
      clipFrom(s.start);
      for (let k = firstAtOrAfter(weighted, s.start); k < weighted.length && weighted[k].start < s.end; k++) {
        const x = weighted[k];
        if (x.end > s.end) continue;
        const tokBytes = index.bytes(x.start, x.end);
        let a = index.back(x.start, s.start, Math.max(0, Math.min(Math.floor(W / 4), W - tokBytes)));
        const j = index.wordStart(a, s.start);
        if (index.bytes(j, x.end) <= W) a = j;
        clipFrom(a, x);
      }
      continue;
    }
    if (runEnd < i) runEnd = i;
    while (
      runEnd + 1 < sentences.length &&
      sentences[runEnd + 1].section === s.section &&
      index.bytes(s.start, sentences[runEnd + 1].end) <= W
    ) runEnd++;
    add(s.start, sentences[runEnd].end, s.section);
  }

  const render = (c: { start: number; end: number; section: number }): ShownPassage => {
    const label = sections[c.section].label;
    const text = (atLineStart(content, c.start) ? '' : `${ELLIPSIS} `) + content.slice(c.start, c.end) + (atLineEnd(content, c.end) ? '' : ` ${ELLIPSIS}`);
    return label ? { heading: label, text } : { text };
  };
  const renderedBytes = (p: ShownPassage) => utf8Bytes(p.heading ?? '') + utf8Bytes(p.text);

  if (candidates.length === 0) {
    const e = index.advance(0, content.length, W);
    return { parts: [{ text: content.slice(0, e) }], spans: [{ start: 0, end: e, gain: 0 }], basis: 'opening', otherMatches: 0 };
  }

  // Greedy choice (step 7; ties: more gain from the passage text itself, then earlier start, then longer span).
  const chosen: { c: Candidate; gain: number }[] = [];
  const covered = new Set<string>();
  let total = 0;
  for (let k = 0; k < options.maxPassages; k++) {
    let best: Candidate | null = null;
    let bestGain = 0;
    let bestText = 0;
    for (const c of candidates) {
      if (chosen.some((x) => c.start < x.c.end && x.c.start < c.end)) continue;
      let g = 0;
      let tg = 0; // the part of the gain the passage text itself shows (CP v0.7.1, code-audit finding 3)
      for (let i = 0; i < c.terms.length; i++) {
        const t = c.terms[i];
        if (covered.has(t)) continue;
        const wt = weight.get(t)!;
        g += wt;
        if (i < c.textTermCount) tg += wt;
      }
      if (
        g > bestGain + EPSILON ||
        (best && g > 0 && Math.abs(g - bestGain) <= EPSILON &&
          (tg > bestText + EPSILON || (Math.abs(tg - bestText) <= EPSILON && (c.start < best.start || (c.start === best.start && c.end > best.end)))))
      ) {
        best = c;
        bestGain = g;
        bestText = tg;
      }
    }
    if (!best || bestGain <= 0) break;
    const bytes = renderedBytes(render(best));
    if (chosen.length > 0 && total + bytes > options.totalBytes) break;
    chosen.push({ c: best, gain: bestGain });
    total += bytes;
    for (const t of best.terms) covered.add(t);
  }
  let basis: 'terms' | 'opening' = 'terms';
  if (chosen.length === 0) {
    basis = 'opening';
    const first = candidates.reduce((m, c) => (c.start < m.start || (c.start === m.start && c.end > m.end) ? c : m));
    chosen.push({ c: first, gain: 0 });
  }
  chosen.sort((a, b) => a.c.start - b.c.start);
  const parts = chosen.map((x) => render(x.c));
  const spans = chosen.map((x) => ({ start: x.c.start, end: x.c.end, gain: x.gain }));

  // Other places (step 10): prose sentences outside every shown span holding the rarest present query word.
  let otherMatches = 0;
  if (weight.size > 0) {
    let maxWeight = 0;
    for (const w of weight.values()) if (w > maxWeight) maxWeight = w;
    const rarest = new Set<string>();
    for (const [t, w] of weight) if (w >= maxWeight - EPSILON) rarest.add(t);
    const counted = new Set<number>();
    for (let k = 0; k < occurrences.length; k++) {
      const s = sentenceOf[k];
      if (s < 0 || counted.has(s) || !rarest.has(occurrences[k].tok)) continue;
      const sentence = sentences[s];
      if (sentence.heading) continue;
      if (spans.some((c) => sentence.start < c.end && c.start < sentence.end)) continue;
      counted.add(s);
    }
    otherMatches = counted.size;
  }
  return { parts, spans, basis, otherMatches };
}
