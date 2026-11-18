/**
 * CP-stm-099 Part 0: SAMS read tools deliver within the host's output budget (CP §3.1–3.3, §3.8, Appendix A.9).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-23T23:24-05:00
 *
 * OpenCode keeps a tool result's whole lines from the top while they fit 50 KiB and 2,000 lines
 * (packages/opencode/src/tool/truncate.ts); SAMS measures the exact string it returns. `fitToolOutput` returns a
 * lined result unchanged when it fits the one-call budget, and otherwise one part of it: a first line saying which
 * bytes it holds, which items overlap them and the exact arguments of the next call, then the bytes themselves.
 * Concatenating the parts' bodies reproduces the result byte for byte; a prefix check code makes a continuation
 * restart, visibly, when anything already delivered changed. Original reference implementation and boundary probes:
 * `Artifacts_Agents/evidence/cp099/v02-replay/harness/fit099.ts`; CP-stm-107 small1 adds the fallback search below.
 *
 * Its model-visible texts live in read-output-text.ts. `composeReadNote` assembles the one line-1 `note` of a read-tool
 * result from those texts, in a fixed clause order shared by CP-099, CP-100 and CP-101 (prompt-craft X3).
 */
import { createHash } from 'node:crypto';
import { READ_FULL_TEXT_MAX_BYTES_DEFAULT, READ_OUTPUT_MAX_BYTES_DEFAULT, READ_OUTPUT_MAX_LINES } from '../constants.js';
import { clipLabel } from './passages.js';

/** The one-call byte budget of the read tools (`read_output_max_bytes`; CP §3.1). */
export function readOutputBudget(config: { read_output_max_bytes?: number } | undefined): number {
  const v = config?.read_output_max_bytes;
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : READ_OUTPUT_MAX_BYTES_DEFAULT;
}

/** The whole-entry threshold of `sams_search` rows (`read_full_text_max_bytes`; one value for every caller, D-2). */
export function readFullTextThreshold(config: { read_full_text_max_bytes?: number } | undefined): number {
  const v = config?.read_full_text_max_bytes;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : READ_FULL_TEXT_MAX_BYTES_DEFAULT;
}

// --- Output texts: defined in read-output-text.ts (the single home of CP-099's model-visible strings) ----------

export {
  READ_EXTRACT_SUMMARY_SOURCE, READ_HOW_ENTRIES, READ_HOW_MESSAGES, READ_NOTE_CITED_CURRENCY, READ_NOTE_SEARCH, READ_NOTE_SESSION_SEARCH,
  READ_NOTE_UNVERIFIED_CURRENCY, READ_PAGE_SHIFT_CLAUSE, READ_PARTIAL_ROW_CUE, READ_REFUSAL_TEXT, READ_RESTART_NOTE_CHANGED,
  READ_RESTART_NOTE_CURSOR, fileLocationCue,
} from './read-output-text.js';
import { READ_REFUSAL_TEXT, READ_RESTART_NOTE_CHANGED, READ_RESTART_NOTE_CURSOR, partBytesText } from './read-output-text.js';

// --- The composed line-1 note (prompt-craft X3) ------------------------------------------------------------------

/**
 * The clauses of a read-tool result's one line-1 `note`, in the order they are joined: CP-099's partial-row clause,
 * CP-100's cited-currency and unverified-currency clauses, CP-128's links clause, CP-101's meaning-cue clause. Each CP
 * adds its clause text to read-output-text.ts and passes it under its key; nothing else writes a `note` member.
 */
export const READ_NOTE_CLAUSE_ORDER = ['partial_rows', 'cited_currency', 'unverified_currency', 'links', 'meaning_cue'] as const;
export type ReadNoteClause = typeof READ_NOTE_CLAUSE_ORDER[number];
export type ReadNoteClauses = Partial<Record<ReadNoteClause, string | undefined>>;

/** The `note` text: the present, non-empty clauses in READ_NOTE_CLAUSE_ORDER, joined by one space; undefined when none. */
export function composeReadNote(clauses: ReadNoteClauses): string | undefined {
  const parts: string[] = [];
  for (const key of READ_NOTE_CLAUSE_ORDER) {
    const text = clauses[key];
    if (typeof text === 'string' && text !== '') parts.push(text);
  }
  return parts.length ? parts.join(' ') : undefined;
}

// --- Measurement ----------------------------------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** UTF-8 bytes of a string as returned to the host. */
export const utf8Length = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Line count of a text (newlines + 1). */
export function lineCount(s: string): number {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

/** Whether a returned text is within the byte budget and the host's line limit. */
export function fitsReadOutput(s: string, budget: number): boolean {
  return utf8Length(s) <= budget && lineCount(s) <= READ_OUTPUT_MAX_LINES;
}

/** The prefix check code: the first 16 hexadecimal digits of SHA-256 of the delivered bytes. */
export function outputFingerprint(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

/** The opaque `output_cursor` a part emits in `continue_with`: `<byte offset>:<check code of the bytes before it>`. */
export function formatOutputCursor(offset: number, fingerprint: string): string {
  return `${offset}:${fingerprint}`;
}

/**
 * Decode an `output_cursor`: null when absent (start at the beginning), 'unrecognised' when it is not one this format
 * emits (the part restarts, visibly), else its offset and check code.
 */
export function parseOutputCursor(cursor: unknown): { offset: number; fingerprint: string } | null | 'unrecognised' {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'string') return 'unrecognised';
  const m = /^(\d{1,15}):([0-9a-f]{16})$/.exec(cursor);
  return m ? { offset: Number(m[1]), fingerprint: m[2] } : 'unrecognised';
}

// --- Item ranges and descriptors ----------------------------------------------------------------------------------

export interface ItemRange {
  start: number;
  end: number;
}

export type PartDescribe = (start: number, end: number) => Record<string, unknown>;

/**
 * Byte ranges of the item lines of a lined text: every line after the list-opening line `listOpenLine` (0-based)
 * up to the closing `]` line. Each range excludes the line's newline and includes its trailing comma.
 */
export function itemRanges(text: string, listOpenLine: number): ItemRange[] {
  const out: ItemRange[] = [];
  let pos = 0;
  let line = 0;
  let from = 0;
  while (from <= text.length) {
    const nl = text.indexOf('\n', from);
    const lineEnd = nl < 0 ? text.length : nl;
    const content = text.slice(from, lineEnd);
    const len = utf8Length(content);
    if (line > listOpenLine) {
      if (content === ']') break;
      out.push({ start: pos, end: pos + len });
    }
    pos += len + 1;
    line++;
    if (nl < 0) break;
    from = nl + 1;
  }
  return out;
}

/** A describe callback for itemised results: the items overlapping the part, then counts before and after it. */
export function describeItems(ranges: ItemRange[], label: (i: number) => Record<string, unknown>, key: string): PartDescribe {
  return (o, e) => {
    let earlier = 0;
    let later = 0;
    const here: Record<string, unknown>[] = [];
    ranges.forEach((r, i) => {
      if (r.end <= o) earlier++;
      else if (r.start >= e) later++;
      else here.push({ ...label(i), here: r.start >= o && r.end <= e ? 'whole' : r.start >= o ? 'begins' : r.end <= e ? 'ends' : 'continues' });
    });
    return { [key]: here, ...(earlier ? { [`${key}_earlier`]: earlier } : {}), ...(later ? { [`${key}_later`]: later } : {}) };
  };
}

/**
 * A describe callback that names a part's items by range (CP-stm-128, `sams_links`): the first and the last item the
 * part holds, each with its `here`, then how many items came before and how many remain, as `describeItems` counts
 * them. Its size does not grow with the number of items in the part. `ranges` are in order and do not overlap.
 */
export function describeItemRange(
  ranges: ItemRange[], label: (i: number) => Record<string, unknown>,
  keys: { items: string; first: string; last: string; earlier: string; later: string },
): PartDescribe {
  /** The index of the first range for which `test` holds (ranges are ordered); ranges.length when none. */
  const firstWhere = (test: (r: ItemRange) => boolean): number => {
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (test(ranges[mid])) hi = mid; else lo = mid + 1;
    }
    return lo;
  };
  return (o, e) => {
    const first = firstWhere(r => r.end > o);
    const after = firstWhere(r => r.start >= e);
    const earlier = first;
    const later = ranges.length - after;
    const item = (i: number) => ({ ...label(i), here: overlapOf(ranges[i], o, e)! });
    return {
      ...(after > first ? { [keys.items]: { [keys.first]: item(first), [keys.last]: item(after - 1) } } : {}),
      ...(earlier ? { [keys.earlier]: earlier } : {}),
      ...(later ? { [keys.later]: later } : {}),
    };
  };
}

/** The `here` value of an item range in a delivered window. */
export function overlapOf(r: ItemRange, o: number, e: number): 'whole' | 'begins' | 'continues' | 'ends' | null {
  if (r.end <= o || r.start >= e) return null;
  return r.start >= o && r.end <= e ? 'whole' : r.start >= o ? 'begins' : r.end <= e ? 'ends' : 'continues';
}

/** A title cut to 80 UTF-8 bytes with an ellipsis (part-header descriptors); one bounded prefix walk. */
export function clipTitle(value: unknown): string {
  return clipLabel(String(value ?? ''), 80);
}

// --- The fitter -----------------------------------------------------------------------------------------------------

/** Smallest body worth a part (CP §3.3 step 6); the remainder when smaller. */
export const MIN_PART_BODY_BYTES = 1024;
const MAX_FIT_RETRIES = 64;

export interface FitOptions {
  /** Most UTF-8 bytes of the returned text, header line included. */
  budget: number;
  /** The call's own arguments, echoed in `continue_with`. */
  args: Record<string, unknown>;
  /** The call's `output_cursor` argument, as given. */
  outputCursor?: unknown;
  describe?: PartDescribe;
  /** The tool's continuation instruction, on every part that is not the last (§3.8). */
  how?: string;
}

export interface FitPart {
  start: number;
  end: number;
  total: number;
  restarted: boolean;
  /** The decoded `output_cursor` this call came with (null when absent or not recognised). */
  cursorOffset: number | null;
  cursorFingerprint: string | null;
  /** The check code this part emitted in continue_with's cursor; null on the last part. */
  nextFingerprint: string | null;
}

export interface FitResult {
  text: string;
  /** null when the whole result was returned unchanged. */
  part: FitPart | null;
  refused?: true;
}

const isContinuation = (b: number): boolean => (b & 0xc0) === 0x80;

/** True when a cut at e (exclusive) falls strictly inside a JSON escape (CP §3.3 step 5c). */
export function insideJsonEscape(buf: Uint8Array, o: number, e: number): boolean {
  let backslashes = 0;
  for (let i = e - 1; i >= o && buf[i] === 92; i--) backslashes++;
  if (backslashes % 2 === 1) return true;
  for (let k = 1; k <= 4; k++) {
    const u = e - k;
    if (u - 1 < o) break;
    if (buf[u] === 117 && buf[u - 1] === 92) {
      let before = 0;
      for (let i = u - 2; i >= o && buf[i] === 92; i--) before++;
      if (before % 2 === 0) return true;
    }
  }
  return false;
}

/** The end of a part's body (CP §3.3 step 5). */
export function cutPoint(buf: Uint8Array, o: number, bodyBudget: number, maxBodyNewlines: number): number {
  const T = buf.length;
  let limit = Math.min(T, o + bodyBudget);
  let newlines = 0;
  for (let i = o; i < limit; i++) {
    if (buf[i] === 10 && ++newlines > maxBodyNewlines) {
      limit = i;
      break;
    }
  }
  if (limit === T) return T;
  for (let i = limit - 1; i >= o + Math.floor(bodyBudget / 2) && i >= o; i--) if (buf[i] === 10) return i + 1;
  let e = limit;
  while (e > o + 1 && (isContinuation(buf[e]) || insideJsonEscape(buf, o, e))) e--;
  return e;
}

/**
 * Return `text` unchanged when it fits, else the part of it that starts at the requested offset (CP §3.3).
 * Always terminates; every delivered part advances; a refusal only when a minimal part's actual header cannot fit.
 */
export function fitToolOutput(text: string, options: FitOptions): FitResult {
  const { budget, args, describe, how } = options;
  const buf = encoder.encode(text);
  const T = buf.length;
  const cursor = parseOutputCursor(options.outputCursor);
  let note: string | undefined;
  let o = 0;
  if (cursor === 'unrecognised') {
    note = READ_RESTART_NOTE_CURSOR;
  } else if (cursor !== null) {
    o = Math.min(cursor.offset, T);
    while (o < T && isContinuation(buf[o])) o++;
    if (o > 0 && cursor.fingerprint !== outputFingerprint(buf.subarray(0, o))) {
      note = READ_RESTART_NOTE_CHANGED;
      o = 0;
    }
  }
  const cursorOffset = cursor !== null && cursor !== 'unrecognised' ? cursor.offset : null;
  const cursorFingerprint = cursor !== null && cursor !== 'unrecognised' ? cursor.fingerprint : null;
  const restarted = note !== undefined;
  if (o === 0 && !restarted && T <= budget && lineCount(text) <= READ_OUTPUT_MAX_LINES) return { text, part: null };

  const header = (e: number): string =>
    JSON.stringify({
      output_part: {
        bytes: partBytesText(o, e, T),
        complete: e >= T,
        ...(e < T && how ? { how } : {}),
        ...(describe ? describe(o, e) : {}),
        ...(note ? { restarted: true, note } : {}),
        continue_with: e < T ? { ...args, output_cursor: formatOutputCursor(e, outputFingerprint(buf.subarray(0, e))) } : null,
      },
    });
  const maxBodyNewlines = READ_OUTPUT_MAX_LINES - 2; // the header line and its newline count toward the host's limit
  const minBody = Math.min(T - o, MIN_PART_BODY_BYTES);
  const deliver = (e: number, h: string): FitResult => ({
    text: `${h}\n${decoder.decode(buf.subarray(o, e))}`,
    part: { start: o, end: e, total: T, restarted, cursorOffset, cursorFingerprint, nextFingerprint: e < T ? outputFingerprint(buf.subarray(0, e)) : null },
  });
  const minimal = (): FitResult => {
    const e = cutPoint(buf, o, minBody, maxBodyNewlines);
    const h = header(e);
    if (utf8Length(h) + 1 + (e - o) <= budget) return deliver(e, h);
    return { refused: true, part: null, text: JSON.stringify({ output_part: { error: READ_REFUSAL_TEXT, bytes: partBytesText(o, o, T) } }) };
  };
  // A whole-budget span can name so many small rows that its header alone exhausts the budget. Only on the old
  // minimum-part fallback, search intermediate body sizes using their actual headers; keep ordinary part bytes exact.
  // This finds the largest cut when total size grows with the cut (describeItems); other callbacks can be nonmonotone.
  const fitFallbackPart = (): FitResult => {
    let lo = minBody;
    let hi = Math.min(T - o, budget);
    let bestEnd = -1;
    let bestHeader = '';
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const e = cutPoint(buf, o, mid, maxBodyNewlines);
      const h = header(e);
      if (utf8Length(h) + 1 + (e - o) <= budget) {
        bestEnd = e; bestHeader = h; lo = mid + 1;
      } else hi = mid - 1;
    }
    return bestEnd >= 0 ? deliver(bestEnd, bestHeader) : minimal();
  };
  let bodyBudget = budget - (utf8Length(header(Math.min(T, o + budget))) + 1);
  for (let retry = 0; retry < MAX_FIT_RETRIES; retry++) {
    if (bodyBudget < minBody) return fitFallbackPart();
    const e = cutPoint(buf, o, bodyBudget, maxBodyNewlines);
    const h = header(e);
    const total = utf8Length(h) + 1 + (e - o);
    if (total <= budget) return deliver(e, h);
    bodyBudget -= Math.max(1, total - budget);
  }
  return fitFallbackPart();
}
