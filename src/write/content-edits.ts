/**
 * CP-stm-096 C1 — content edits: the splice.
 *
 * Turns an entry's stored text plus a short list of exact edits into the complete new text, or refuses the
 * whole list with a ContentEditError naming every failing edit. Pure: no I/O. The caller passes the text of
 * the version the author read; the write path that follows treats the result exactly as the same complete
 * text sent whole (P4).
 *
 * - Every quote is matched against the original base, never against another edit's result (P2).
 * - Matching is exact UTF-16 code-unit equality, overlapping occurrences counted, with CRLF read as LF; the
 *   result uses LF throughout (P5). The whitespace-collapsed comparison only finds text to show the author.
 * - Interval rule (P2): replacement spans may not overlap; an insertion point may not lie inside or at either
 *   end of a replacement span; two insertions may not share a point. Adjacent replacements are allowed.
 * - `append` is applied after the other edits; its separator is computed from that intermediate result.
 */

import { ContentEditError } from '../errors.js';
import type { ContentEdit, ContentEditOp, ContentEditReceipt } from '../types.js';

export type { ContentEdit, ContentEditOp, ContentEditReceipt } from '../types.js';

const OPS: readonly ContentEditOp[] = ['replace', 'insert_after', 'insert_before', 'append'];

/** The fields each op takes, in the order they are checked. */
const OP_FIELDS: Record<ContentEditOp, readonly string[]> = {
  replace: ['old_text', 'new_text'],
  insert_after: ['anchor', 'text'],
  insert_before: ['anchor', 'text'],
  append: ['text'],
};
/** Fields that must not be empty (new_text may be: an empty replacement deletes). */
const NON_EMPTY_FIELDS = new Set(['old_text', 'anchor', 'text']);
/** Likely misnamed keys and the field they probably meant (§5.1 step 1). */
const FIELD_HINTS: Record<string, string> = { old_str: 'old_text', find: 'old_text', new_str: 'new_text', content: 'text' };

/** Maximum characters of stored text shown before and after an ambiguous quote's occurrence. */
const OCCURRENCE_CONTEXT = 40;
/** Maximum occurrences shown for an ambiguous quote. */
const OCCURRENCE_LIMIT = 3;
/** Maximum length of a reported near_match span. */
const NEAR_MATCH_LIMIT = 500;

interface CheckedEdit {
  n: number;                                   // 1-based position in the list
  op: ContentEditOp;
  quoteField?: 'old_text' | 'anchor';
  quote?: string;                              // LF-normalized
  insert: string;                              // LF-normalized new_text or text
}

interface LocatedEdit extends CheckedEdit {
  /** Replacement span [s, e); for an insertion s === e is its point. */
  s: number;
  e: number;
  isSpan: boolean;
}

/** The CONTENT_EDIT `invalid` refusal for one item (§5.2). A reason ending in '?' takes no further period. */
function invalidItem(n: number, reason: string): never {
  const ending = reason.endsWith('?') ? '' : '.';
  throw new ContentEditError(`CONTENT_EDIT: edit ${n}: ${reason}${ending}`, { problem: 'invalid', edit: n });
}

function normalizeLineEnds(s: string): string {
  return s.includes('\r\n') ? s.replace(/\r\n/g, '\n') : s;
}

/** Step 1: validate the list and each item, in item order; the first invalid item is refused. */
function checkEdits(edits: unknown): CheckedEdit[] {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new ContentEditError('CONTENT_EDIT: content_edits must be a non-empty list of edits.', { problem: 'invalid', edit: null });
  }
  return edits.map((item: unknown, index): CheckedEdit => {
    const n = index + 1;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) invalidItem(n, 'must be an object');
    const record = item as Record<string, unknown>;
    // A key whose value is undefined is not given (the P3 meaning of "given").
    const given = Object.keys(record).filter(key => record[key] !== undefined);
    const rawOp = record.op;
    if (rawOp === undefined) invalidItem(n, 'op is missing');
    if (typeof rawOp !== 'string') invalidItem(n, 'op must be a string');
    if (!(OPS as readonly string[]).includes(rawOp)) invalidItem(n, `unknown op '${rawOp}'`);
    const op = rawOp as ContentEditOp;
    const fields = OP_FIELDS[op];
    for (const key of given) {
      if (key === 'op' || fields.includes(key)) continue;
      const hint = FIELD_HINTS[key];
      invalidItem(n, hint !== undefined && fields.includes(hint)
        ? `${key} is not used by ${op}; did you mean ${hint}?`
        : `${key} is not used by ${op}`);
    }
    for (const field of fields) {
      const value = record[field];
      if (value === undefined) invalidItem(n, `${op} needs ${field}`);
      if (typeof value !== 'string') invalidItem(n, `${field} must be a string`);
      if (NON_EMPTY_FIELDS.has(field) && value.length === 0) invalidItem(n, `${field} must not be empty`);
    }
    // Step 2 for the item: every quote and inserted text reads CRLF as LF.
    switch (op) {
      case 'replace':
        return { n, op, quoteField: 'old_text', quote: normalizeLineEnds(record.old_text as string), insert: normalizeLineEnds(record.new_text as string) };
      case 'insert_after':
      case 'insert_before':
        return { n, op, quoteField: 'anchor', quote: normalizeLineEnds(record.anchor as string), insert: normalizeLineEnds(record.text as string) };
      case 'append':
        return { n, op, insert: normalizeLineEnds(record.text as string) };
    }
  });
}

/** Every start position of `needle` in `haystack`, overlapping occurrences included ("aa" occurs twice in "aaa"). */
function occurrencesOf(haystack: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) found.push(at);
  return found;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Up to OCCURRENCE_CONTEXT units of stored text either side of an occurrence, never splitting a surrogate pair. */
function occurrenceContext(base: string, start: number, end: number): { before: string; after: string } {
  let from = Math.max(0, start - OCCURRENCE_CONTEXT);
  if (from > 0 && isLow(base.charCodeAt(from)) && isHigh(base.charCodeAt(from - 1))) from += 1;
  let to = Math.min(base.length, end + OCCURRENCE_CONTEXT);
  if (to < base.length && isLow(base.charCodeAt(to)) && isHigh(base.charCodeAt(to - 1))) to -= 1;
  return { before: base.slice(from, start), after: base.slice(end, to) };
}

/**
 * Collapse every whitespace run to one space, keeping for each collapsed character the [start, end) boundaries
 * in the uncollapsed text it came from; a collapsed space covers its whole run.
 */
function collapseWhitespace(s: string): { text: string; starts: number[]; ends: number[] } {
  const parts: string[] = []; const starts: number[] = []; const ends: number[] = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i]!)) {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j]!)) j++;
      parts.push(' '); starts.push(i); ends.push(j); i = j;
    } else {
      parts.push(s[i]!); starts.push(i); ends.push(i + 1); i++;
    }
  }
  return { text: parts.join(''), starts, ends };
}

/** The exact stored span that equals `quote` once whitespace runs are collapsed, when exactly one exists (≤ 500 units). */
function nearMatch(base: string, quote: string): string | undefined {
  const collapsedQuote = collapseWhitespace(quote).text;
  const collapsedBase = collapseWhitespace(base);
  const found = occurrencesOf(collapsedBase.text, collapsedQuote);
  if (found.length !== 1) return undefined;
  const first = found[0]!;
  const start = collapsedBase.starts[first]!;
  const end = collapsedBase.ends[first + collapsedQuote.length - 1]!;
  return end - start <= NEAR_MATCH_LIMIT ? base.slice(start, end) : undefined;
}

/** Collisions under the interval rule (P2). */
function collide(a: LocatedEdit, b: LocatedEdit): boolean {
  if (a.isSpan && b.isSpan) return b.s < a.e && a.s < b.e;
  if (a.isSpan) return a.s <= b.s && b.s <= a.e;
  if (b.isSpan) return b.s <= a.s && a.s <= b.e;
  return a.s === b.s;
}

/**
 * Apply `edits` to `base` (the stored text of the version the author read), all or none.
 * Throws ContentEditError (problem invalid, not_found, ambiguous, overlap or empty_result); otherwise returns
 * the complete new text and the receipt.
 */
export function applyContentEdits(
  base: string, edits: unknown, at: { entryId: string; version: number },
): { text: string; receipt: ContentEditReceipt } {
  // Step 1: validation (items' quotes and texts are normalized as they are checked).
  const checked = checkEdits(edits);

  // Step 2: line ends. The receipt flag discloses that an edited CRLF entry is saved with LF throughout.
  const normalizedBase = normalizeLineEnds(base);
  const lineEndingsNormalized = normalizedBase !== base;

  // Step 3: locate every quote before refusing, so one refusal names every edit that failed to locate.
  type Failure = { edit: CheckedEdit; matches: number[] };
  const failures: Failure[] = [];
  const located: LocatedEdit[] = [];
  for (const edit of checked) {
    if (edit.op === 'append') {
      located.push({ ...edit, s: normalizedBase.length, e: normalizedBase.length, isSpan: false });
      continue;
    }
    const quote = edit.quote!;
    const matches = occurrencesOf(normalizedBase, quote);
    if (matches.length !== 1) { failures.push({ edit, matches }); continue; }
    const p = matches[0]!;
    if (edit.op === 'replace') located.push({ ...edit, s: p, e: p + quote.length, isSpan: true });
    else {
      const point = edit.op === 'insert_after' ? p + quote.length : p;
      located.push({ ...edit, s: point, e: point, isSpan: false });
    }
  }
  if (failures.length > 0) {
    const { edit, matches } = failures[0]!;
    const failedEdits = failures.map(f => f.edit.n);
    const others = failedEdits.slice(1);
    const alsoFailed = others.length > 0 ? ` Edits ${others.join(', ')} also failed to locate.` : '';
    const lead = `CONTENT_EDIT: edit ${edit.n} (${edit.op}): its ${edit.quoteField}`;
    const where = `${at.entryId} version ${at.version}`;
    if (matches.length === 0) {
      const near = nearMatch(normalizedBase, edit.quote!);
      const nearNote = near !== undefined ? ' The entry has text that differs from it only in whitespace; near_match gives it exactly.' : '';
      throw new ContentEditError(
        `${lead} was not found in ${where}. Quote the entry's text exactly, including whitespace and punctuation.${nearNote}${alsoFailed}`,
        { problem: 'not_found', edit: edit.n, ...(near !== undefined ? { near_match: near } : {}), failed_edits: failedEdits },
      );
    }
    const shown = matches.slice(0, OCCURRENCE_LIMIT);
    throw new ContentEditError(
      `${lead} occurs ${matches.length} times in ${where}. Add neighbouring text until it occurs once; occurrences shows the text around the first ${shown.length}.${alsoFailed}`,
      {
        problem: 'ambiguous', edit: edit.n, matches: matches.length,
        occurrences: shown.map(p => occurrenceContext(normalizedBase, p, p + edit.quote!.length)),
        failed_edits: failedEdits,
      },
    );
  }

  // Step 4: the interval rule over all pairs; the lowest-numbered colliding pair is reported.
  for (let i = 0; i < located.length; i++) {
    for (let j = i + 1; j < located.length; j++) {
      if (collide(located[i]!, located[j]!)) {
        const a = located[i]!.n; const b = located[j]!.n;
        throw new ContentEditError(
          `CONTENT_EDIT: edits ${a} and ${b} overlap or meet at the same point. Combine them into one edit.`,
          { problem: 'overlap', edit: a, other_edit: b },
        );
      }
    }
  }

  // Step 5: apply every edit except append from the last position to the first (positions are distinct:
  // spans do not overlap and no point touches a span or another point), then the append.
  let text = normalizedBase;
  for (const edit of located.filter(e => e.op !== 'append').sort((x, y) => y.s - x.s)) {
    text = text.slice(0, edit.s) + edit.insert + text.slice(edit.e);
  }
  const append = located.find(e => e.op === 'append');
  if (append) {
    if (text.length === 0) text = append.insert;
    else {
      const trailing = text.length - text.replace(/\n+$/, '').length;
      const leading = append.insert.length - append.insert.replace(/^\n+/, '').length;
      text = text + '\n'.repeat(Math.max(0, 2 - trailing - leading)) + append.insert;
    }
  }

  // Step 6: an empty or whitespace-only result is refused, as supersede refuses empty new_content.
  if (text.trim().length === 0) {
    throw new ContentEditError(`CONTENT_EDIT: the edits would leave ${at.entryId} with no content.`, { problem: 'empty_result', edit: null });
  }

  // Step 7: the receipt. chars_before is the stored text's length before line-end normalization.
  return {
    text,
    receipt: {
      applied: checked.length,
      chars_before: base.length,
      chars_after: text.length,
      ...(lineEndingsNormalized ? { line_endings_normalized: true as const } : {}),
    },
  };
}
