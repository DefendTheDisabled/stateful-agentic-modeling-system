/**
 * CP-stm-099 Part 0: SAMS read tools deliver within the host's output budget (CP §3.1–3.3, §3.8, Appendix A.9).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-23T23:24-05:00
 *
 * OpenCode keeps a tool result's whole lines from the top while they fit 50 KiB and 2,000 lines
 * (packages/opencode/src/tool/truncate.ts); SAMS measures the exact string it returns. `fitToolOutput` returns a
 * lined result unchanged when it fits the one-call budget, and otherwise one part of it: a first line saying which
 * bytes it holds, which items overlap them and the exact arguments of the next call, then the bytes themselves.
 * Concatenating the parts' bodies reproduces the result byte for byte; a prefix check code makes a continuation
 * restart, visibly, when anything already delivered changed. Reference implementation and boundary probes:
 * `Artifacts_Agents/evidence/cp099/v02-replay/harness/fit099.ts`.
 *
 * The model-visible output texts below are the single home of Appendix A.9's strings.
 */
import { createHash } from 'node:crypto';
import { READ_FULL_TEXT_MAX_BYTES_DEFAULT, READ_OUTPUT_MAX_BYTES_DEFAULT, READ_OUTPUT_MAX_LINES } from '../constants.js';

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

// --- Output texts (CP Appendix A.9) --------------------------------------------------------------------------------

/** Line-1 `note` of a `sams_search` page holding at least one passage or summary row. */
export const READ_NOTE_SEARCH =
  "Rows with shown: passages or summary hold only part of the entry: its summary, or its opening as excerpt if it has none; passage rows add passages showing the query's words once each where room allows, else the opening (a passage's section is its heading; \u2026 marks are not stored text), and other_matches, how many of its other sentences hold the query's rarest word in it. sams_get_state returns the whole entry: read it before relying on what the row does not show.";

/** `full_text` cue of every passage or summary row. */
export const READ_PARTIAL_ROW_CUE = 'not shown: sams_get_state returns it whole';

/** `summary_source` of a partial row whose summary is SAMS's extractive placeholder. */
export const READ_EXTRACT_SUMMARY_SOURCE = "extract (cut from the entry's opening, not written by an agent)";

/** Appended to a `page` string at an effective offset above 0 (`sams_search`, `session_search`). */
export const READ_PAGE_SHIFT_CLAUSE = '; each call recomputes, so rows can shift between pages';

/** `how` of every non-final `sams_get_state` part. */
export const READ_HOW_ENTRIES =
  'call again with exactly the arguments in continue_with. An entry marked begins or continues is incomplete here: finish it before relying on it or writing to it, even if its version is shown.';

/** `how` of every non-final `session_read` part. */
export const READ_HOW_MESSAGES =
  'call again with exactly the arguments in continue_with. A message marked begins or continues is incomplete here.';

/** `note` of a non-empty `session_search` result. */
export const READ_NOTE_SESSION_SEARCH =
  "content_excerpt is the passage of the matched chunk that holds the query's words, or the chunk's start when it holds none (\u2026 marks are not message text); excerpt_section is that passage's section label.";

/** `full_text` cue of a `file_search` location row, with the row's own line numbers. */
export function fileLocationCue(lineStart: number | null, lineEnd: number | null): string {
  if (lineStart === null || lineEnd === null) return 'not shown: too long for this page; read the file and search it for your query words';
  return `not shown: too long for this page; read the file near lines ${lineStart}-${lineEnd} (approximate); search that range for your query words`;
}

export const READ_RESTART_NOTE_CHANGED =
  "the result, or this call's other arguments, changed within what was already delivered; this part starts again from the beginning: discard earlier parts";
export const READ_RESTART_NOTE_UNCHECKED =
  'output_offset came without output_fingerprint, so it could not be checked; this part starts again from the beginning: discard earlier parts';
export const READ_REFUSAL_TEXT =
  "this part's continuation metadata leaves no room for content; request fewer items";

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

/** The `here` value of an item range in a delivered window. */
export function overlapOf(r: ItemRange, o: number, e: number): 'whole' | 'begins' | 'continues' | 'ends' | null {
  if (r.end <= o || r.start >= e) return null;
  return r.start >= o && r.end <= e ? 'whole' : r.start >= o ? 'begins' : r.end <= e ? 'ends' : 'continues';
}

/** A title cut to 80 UTF-8 bytes with an ellipsis (part-header descriptors). */
export function clipTitle(value: unknown): string {
  let x = String(value ?? '');
  if (utf8Length(x) <= 80) return x;
  while (x.length && utf8Length(x + '\u2026') > 80) x = x.slice(0, -1);
  if (/[\uD800-\uDBFF]$/.test(x)) x = x.slice(0, -1);
  return x + '\u2026';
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
  outputOffset?: unknown;
  outputFingerprint?: unknown;
  describe?: PartDescribe;
  /** The tool's continuation instruction, on every part that is not the last (§3.8). */
  how?: string;
}

export interface FitPart {
  start: number;
  end: number;
  total: number;
  restarted: boolean;
  /** The check code this part emitted in continue_with; null on the last part. */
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
  const requested = typeof options.outputOffset === 'number' && Number.isFinite(options.outputOffset) ? Math.floor(options.outputOffset) : 0;
  let o = Math.min(Math.max(0, requested), T);
  while (o < T && isContinuation(buf[o])) o++;
  let note: string | undefined;
  if (o > 0) {
    if (typeof options.outputFingerprint !== 'string') {
      note = READ_RESTART_NOTE_UNCHECKED;
      o = 0;
    } else if (options.outputFingerprint !== outputFingerprint(buf.subarray(0, o))) {
      note = READ_RESTART_NOTE_CHANGED;
      o = 0;
    }
  }
  const restarted = note !== undefined;
  if (o === 0 && !restarted && T <= budget && lineCount(text) <= READ_OUTPUT_MAX_LINES) return { text, part: null };

  const header = (e: number): string =>
    JSON.stringify({
      output_part: {
        bytes: `${o}-${e} of ${T}`,
        complete: e >= T,
        ...(e < T && how ? { how } : {}),
        ...(describe ? describe(o, e) : {}),
        ...(note ? { restarted: true, note } : {}),
        continue_with: e < T ? { ...args, output_offset: e, output_fingerprint: outputFingerprint(buf.subarray(0, e)) } : null,
      },
    });
  const maxBodyNewlines = READ_OUTPUT_MAX_LINES - 2; // the header line and its newline count toward the host's limit
  const minBody = Math.min(T - o, MIN_PART_BODY_BYTES);
  const deliver = (e: number, h: string): FitResult => ({
    text: `${h}\n${decoder.decode(buf.subarray(o, e))}`,
    part: { start: o, end: e, total: T, restarted, nextFingerprint: e < T ? outputFingerprint(buf.subarray(0, e)) : null },
  });
  const minimal = (): FitResult => {
    const e = cutPoint(buf, o, minBody, maxBodyNewlines);
    const h = header(e);
    if (utf8Length(h) + 1 + (e - o) <= budget) return deliver(e, h);
    return { refused: true, part: null, text: JSON.stringify({ output_part: { error: READ_REFUSAL_TEXT, bytes: `${o}-${o} of ${T}` } }) };
  };
  let bodyBudget = budget - (utf8Length(header(Math.min(T, o + budget))) + 1);
  for (let retry = 0; retry < MAX_FIT_RETRIES; retry++) {
    if (bodyBudget < minBody) return minimal();
    const e = cutPoint(buf, o, bodyBudget, maxBodyNewlines);
    const h = header(e);
    const total = utf8Length(h) + 1 + (e - o);
    if (total <= budget) return deliver(e, h);
    bodyBudget -= Math.max(1, total - budget);
  }
  return minimal();
}
