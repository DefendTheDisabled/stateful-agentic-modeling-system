/**
 * CP-stm-104 §3.4: evidence keys of the repair queue — the sentence rule, digests, the ownership cue and the key forms.
 *
 * Keys are project-local: records live in the project's own database and name its own entries, so entries appear in a
 * key by number (`1358`), which is stable and short enough for an agent to copy back from the notice.
 *
 *   L1 report       cp104:l1:<kind>:<target number>:<line digest>
 *   stale pointer   cp104:stale:<cited number>:<state class>:<sentence digest>
 *   unit record     <stale key>@<unit number>
 */
import { createHash } from 'node:crypto';
import { ownCitationPattern } from '../core/citations.js';

export const FINDING_PREFIX = 'cp104:';
export type StateClass = 'superseded' | 'merged' | 'replaced' | 'retired';
export type L1Kind = 'stale' | 'unfindable';

/**
 * The ownership cue (§3.4): words that make a citation name an owner or governing source, and a cited ID followed by
 * the verb "own" ("opencode-pr:1849 and opencode-pr:1854 own …"; G-ORACLE). Admits and orders; never closes.
 *
 * `remain`/`remains` (CP-104 day-14 §6, line-359 admission decision): the day-14 recall miss "… action grants remain
 * (opencode-pr:2109, …)" is a current-authority pointer with no other cue. Of 95 window redirect sentences the word
 * newly admits, 12–14 are history ("remains dated evidence in …"); those are closed by diagnosis, as the cue never closes.
 */
export const OWNERSHIP_CUE = /\b(?:owns|owned|owner|belongs? to|see|per|governs?|remains?)\b|\d\s+own\b/i;

export const normalizeWhitespace = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** First eight hex characters of SHA-256 over the whitespace-normalized text. */
export function digest8(text: string): string {
  return createHash('sha256').update(normalizeWhitespace(text), 'utf8').digest('hex').slice(0, 8);
}

/**
 * The sentence around [start, end) of `text`: bounded by the field's start or end, a newline, or one of `.`, `;`, `!`,
 * `?` followed by whitespace. The citation itself never ends a sentence (its digits are not a boundary).
 */
export function sentenceAround(text: string, start: number, end: number): string {
  let from = start;
  while (from > 0) {
    const ch = text[from - 1];
    if (ch === '\n' || ch === '\r') break;
    if (/\s/.test(ch) && from >= 2 && /[.;!?]/.test(text[from - 2])) break;
    from--;
  }
  let to = end;
  while (to < text.length) {
    const ch = text[to];
    if (ch === '\n' || ch === '\r') break;
    if (/[.;!?]/.test(ch) && (to + 1 >= text.length || /\s/.test(text[to + 1]))) { to++; break; }
    to++;
  }
  return text.slice(from, to);
}

/** Each distinct sentence of `text` that cites own entry `number`, in first-occurrence order. */
export function citingSentences(text: string, number: string, projectName: string, uuid: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(ownCitationPattern(projectName, uuid))) {
    if (match[1] !== number) continue;
    const sentence = sentenceAround(text, match.index!, match.index! + match[0].length);
    const key = normalizeWhitespace(sentence);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sentence);
  }
  return out;
}

/** The sentences of a field, by §3.4's rule, whitespace-normalized; empty sentences dropped. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const boundary = ch === '\n' || ch === '\r' || (/[.;!?]/.test(ch) && (i + 1 >= text.length || /\s/.test(text[i + 1])));
    if (!boundary) continue;
    const end = ch === '\n' || ch === '\r' ? i : i + 1;
    const sentence = normalizeWhitespace(text.slice(start, end));
    if (sentence) out.push(sentence);
    start = i + 1;
  }
  const tail = normalizeWhitespace(text.slice(start));
  if (tail) out.push(tail);
  return out;
}

export const entryNumber = (entryId: string): string => entryId.slice(entryId.lastIndexOf(':') + 1);

export const staleKey = (cited: string, stateClass: StateClass, sentence: string): string =>
  `${FINDING_PREFIX}stale:${cited}:${stateClass}:${digest8(sentence)}`;

export const unitRecordId = (key: string, unit: string): string => `${key}@${unit}`;

/** The line from its kind to its end, without a list dash or a from-tag (§9.2). */
export function normalizeLine(line: string): string {
  let text = line.trim().replace(/^[-*]\s*/, '');
  text = text.replace(/\s*\(from [^()]*\)\s*$/i, '');
  return normalizeWhitespace(text);
}

export const l1Key = (kind: L1Kind, target: string, line: string): string =>
  `${FINDING_PREFIX}l1:${kind}:${target}:${digest8(normalizeLine(line))}`;

export interface ParsedItem {
  kind: 'l1' | 'stale';
  /** The logical key (without `@unit`). */
  key: string;
  unit: string | null;
  l1Kind?: L1Kind;
  target?: string;
  cited?: string;
  stateClass?: StateClass;
  digest: string;
}

/** Parse an item as the offer or console names it, or null when it is not one of this CP's forms. */
export function parseItem(item: string): ParsedItem | null {
  const trimmed = item.trim();
  const [key, unit, extra] = trimmed.split('@');
  if (extra !== undefined) return null;
  const l1 = /^cp104:l1:(stale|unfindable):([1-9][0-9]*):([0-9a-f]{8})$/.exec(key);
  if (l1) return unit === undefined ? { kind: 'l1', key, unit: null, l1Kind: l1[1] as L1Kind, target: l1[2], digest: l1[3] } : null;
  const stale = /^cp104:stale:([1-9][0-9]*):(superseded|merged|replaced|retired):([0-9a-f]{8})$/.exec(key);
  if (stale && unit !== undefined && /^[1-9][0-9]*$/.test(unit)) {
    return { kind: 'stale', key, unit, cited: stale[1], stateClass: stale[2] as StateClass, digest: stale[3] };
  }
  return null;
}
