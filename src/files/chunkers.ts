/**
 * File Chunkers (§3.22; CP-stm-111 §3 exact source spans)
 * Edited by: Assistant-Sonnet 2026-10-28T01:32-05:00 — CP-stm-111 pure source representation: exact intervals of
 * decoded text, a hard 2,048-unit chunk bound, bounded labels with tagged keys, exact line/offset locators.
 *
 * Four parser implementations selected by parser_type:
 * - MarkdownChunker: H1-H4 heading-aware; LF and CRLF; headings inside fenced code are not headings
 * - TypeScriptChunker: Regex-based top-level declaration detection
 * - PythonChunker: Same regex approach — def, class, async def
 * - PlaintextChunker: the whole file is one interval
 *
 * What a section and a chunk are:
 * - parseSections() cuts the DECODED text (see source-text.ts) into ordered, adjacent, half-open intervals
 *   [sourceStartUtf16, sourceEndUtf16) that tile it exactly. An interval starts at its heading or declaration
 *   line and runs to the next one, so every heading, declaration, separator and blank line is in exactly one
 *   section body. Nothing is trimmed, normalised or reconstructed; section.content is text.slice(start, end).
 *   A text before the first boundary is a preamble (a blank one joins the first section); a text with no
 *   boundary is one 'file' section; a blank text has no sections.
 * - chunkSection() splits one section with splitFileSpans(): exact adjacent slices of 1..2,048 UTF-16 units that
 *   tile the section. chunkIndex is section-local; offsets are absolute in the decoded text.
 * - Lines are 1-based and only '\n' ends a line. lineStart is one plus the '\n' before the first unit; lineEnd is
 *   the line holding the LAST unit, so a terminating newline belongs to the line it terminates and CRLF is one
 *   line break. Several chunks of one long line share a line range and differ in offsets.
 * - sectionHeading is a label of at most 512 UTF-16 units that never splits a surrogate pair; the full label
 *   (labelFullLength, labelTruncated) stays in the section body. sectionKey is "kind:SHA-256(full label):n",
 *   n counting same-kind same-label sections in the file, so a megabyte heading costs one short key.
 *
 * ⚠ Code chunkers use regex heuristics, not AST — covers 95%+ of standard code. Declarations are metadata and
 *   never a reason to discard text.
 * ⚠ The chunk bound is the embedding input bound (protocol.ts MAX_TEXT_CHARS, via text-spans.ts); this module
 *   has no second literal for it.
 */

import { createHash } from 'node:crypto';
import type { FileSection, FileChunker, ParserType } from '../types.js';
import { splitBalancedSpans, splitTextSpans, type TextSpan } from '../embedding/text-spans.js';

type ChunkResult = ReturnType<FileChunker['chunkSection']>[number];

// ─── Labels and keys ──────────────────────────────────────────

/** Longest sectionHeading, in UTF-16 units (CP-stm-111 3.1). */
export const SECTION_LABEL_MAX_UNITS = 512;

/** What a section is. Part of its key, so a heading and a declaration of the same text never share one. */
export type SectionKind = 'preamble' | 'heading' | 'declaration' | 'file' | 'text';

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** `label` cut to at most SECTION_LABEL_MAX_UNITS units without splitting a surrogate pair. */
export function boundSectionLabel(label: string): string {
  if (label.length <= SECTION_LABEL_MAX_UNITS) return label;
  let end = SECTION_LABEL_MAX_UNITS;
  if (isHighSurrogate(label.charCodeAt(end - 1))) end--;
  return label.slice(0, end);
}

function sectionKeyTag(kind: SectionKind, fullLabel: string): string {
  return `${kind}:${createHash('sha256').update(fullLabel, 'utf8').digest('hex')}`;
}

/** The tagged section key (kind, SHA-256 of the full label, 1-based occurrence). Not vector identity. */
export function buildSectionKey(kind: SectionKind, fullLabel: string, occurrence: number): string {
  return `${sectionKeyTag(kind, fullLabel)}:${occurrence}`;
}

// ─── Lines ────────────────────────────────────────────────────

/** Positions of every '\n' in `text`, ascending. */
function newlinePositions(text: string): Uint32Array {
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++;
  const positions = new Uint32Array(count);
  let next = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) positions[next++] = at;
  return positions;
}

/** How many newlines lie strictly before `offset`. */
function newlinesBefore(positions: Uint32Array, offset: number): number {
  let low = 0, high = positions.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (positions[middle] < offset) low = middle + 1; else high = middle;
  }
  return low;
}

/**
 * Calls visit(start, end) for each line of `text`: start is its first unit, end excludes the '\n' and one CR
 * before it (CRLF). A final line without a newline is visited; the empty remainder after a last '\n' is not.
 */
function forEachLine(text: string, visit: (start: number, end: number) => void): void {
  const length = text.length;
  let start = 0;
  while (start < length) {
    const newline = text.indexOf('\n', start);
    let end = newline === -1 ? length : newline;
    if (end > start && text.charCodeAt(end - 1) === 13) end--;
    visit(start, end);
    if (newline === -1) break;
    start = newline + 1;
  }
}

// ─── Splitting ────────────────────────────────────────────────

/**
 * CP-stm-111 3.2 — the edit-stable file split. Greedy `splitTextSpans`; then, whenever it returns two or more
 * pieces, ONLY the final two are replaced by `splitBalancedSpans` of their exact combined suffix (at most twice
 * the bound), offsets translated back and indices renumbered. This always applies, with no size threshold, and
 * never reaches earlier pieces: an append or an edit near the end leaves every piece before the old final pair
 * where it was, which a whole-interval balanced layout does not. Every span is non-empty, at most the bound
 * (2,048 UTF-16 units), tiles `text` exactly and never ends between the halves of a surrogate pair.
 */
export function splitFileSpans(text: string): TextSpan[] {
  const greedy = splitTextSpans(text);
  if (greedy.length < 2) return greedy;
  const tailStart = greedy[greedy.length - 2].start;
  const spans = greedy.slice(0, -2);
  for (const span of splitBalancedSpans(text.slice(tailStart, greedy[greedy.length - 1].end))) {
    spans.push({ index: spans.length, start: tailStart + span.start, end: tailStart + span.end });
  }
  return spans;
}

// ─── Section assembly ─────────────────────────────────────────

/** A line that starts a section: its first unit, and the full (unbounded) label. */
interface Boundary {
  start: number;
  label: string;
}

interface Interval {
  start: number;
  end: number;
  kind: SectionKind;
  label: string;
}

interface FixedLabels {
  preamble: string;
  file: string;
}

/** Turn intervals into sections: bounded label, tagged key, exact content, exact lines. */
function sectionsFromIntervals(text: string, intervals: readonly Interval[]): FileSection[] {
  const newlines = newlinePositions(text);
  const occurrences = new Map<string, number>();
  return intervals.map((interval) => {
    const tag = sectionKeyTag(interval.kind, interval.label);
    const occurrence = (occurrences.get(tag) ?? 0) + 1;
    occurrences.set(tag, occurrence);
    const sectionHeading = boundSectionLabel(interval.label);
    return {
      sectionKey: `${tag}:${occurrence}`,
      sectionHeading,
      content: text.slice(interval.start, interval.end),
      lineStart: newlinesBefore(newlines, interval.start) + 1,
      lineEnd: newlinesBefore(newlines, interval.end - 1) + 1,
      sourceStartUtf16: interval.start,
      sourceEndUtf16: interval.end,
      labelFullLength: interval.label.length,
      labelTruncated: sectionHeading.length < interval.label.length,
    };
  });
}

/** Sections for a parser whose boundaries are lines (headings or declarations). */
function sectionsFromBoundaries(
  text: string,
  boundaries: readonly Boundary[],
  kind: 'heading' | 'declaration',
  labels: FixedLabels,
): FileSection[] {
  if (!/\S/.test(text)) return [];
  if (boundaries.length === 0) return sectionsFromIntervals(text, [{ start: 0, end: text.length, kind: 'file', label: labels.file }]);

  const intervals: Interval[] = [];
  let firstStart = boundaries[0].start;
  if (firstStart > 0 && /\S/.test(text.slice(0, firstStart))) {
    intervals.push({ start: 0, end: firstStart, kind: 'preamble', label: labels.preamble });
  } else {
    firstStart = 0; // nothing but whitespace precedes the first boundary: it joins that section
  }
  boundaries.forEach((boundary, index) => {
    intervals.push({
      start: index === 0 ? firstStart : boundary.start,
      end: index + 1 < boundaries.length ? boundaries[index + 1].start : text.length,
      kind,
      label: boundary.label,
    });
  });
  return sectionsFromIntervals(text, intervals);
}

/** Pieces of one section: exact adjacent slices, absolute offsets when the section carries them. */
function chunkSectionPieces(section: FileSection): ChunkResult[] {
  const spans = splitFileSpans(section.content);
  if (spans.length === 0) return [];
  const newlines = newlinePositions(section.content);
  const base = section.sourceStartUtf16;
  return spans.map((span) => {
    const piece: ChunkResult = {
      chunkContent: section.content.slice(span.start, span.end),
      lineStart: section.lineStart + newlinesBefore(newlines, span.start),
      lineEnd: section.lineStart + newlinesBefore(newlines, span.end - 1),
      chunkIndex: span.index,
    };
    if (base !== undefined) {
      piece.sourceStartUtf16 = base + span.start;
      piece.sourceEndUtf16 = base + span.end;
    }
    return piece;
  });
}

// ─── MarkdownChunker ──────────────────────────────────────────

const WHITESPACE = /\s/;

/**
 * True when `line` (one line without its newline or a CR before it) is an H1-H4 heading: one to four '#' at
 * column 0, whitespace, then at least one unit that is not a line terminator. Exactly the pre-CP-111 test
 * /^(#{1,4})\s+(.+)$/, decided without that pattern's quadratic backtracking on long whitespace runs.
 */
export function isAtxHeadingLine(line: string): boolean {
  let hashes = 0;
  while (hashes < 5 && line.charCodeAt(hashes) === 35) hashes++;
  if (hashes === 0 || hashes > 4 || hashes >= line.length || !WHITESPACE.test(line[hashes])) return false;
  // `.+` cannot hold \n, \r, U+2028 or U+2029: find the last one after the mandatory whitespace unit.
  let last = -1;
  for (let at = line.length - 1; at > hashes; at--) {
    const code = line.charCodeAt(at);
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) { last = at; break; }
  }
  if (last === -1) return line.length > hashes + 1;
  if (last + 1 >= line.length) return false;
  for (let at = hashes; at <= last; at++) if (!WHITESPACE.test(line[at])) return false;
  return true;
}

/** Heading lines outside fenced code (``` or ~~~, up to three spaces of indent, closed by at least as many). */
function markdownBoundaries(text: string): Boundary[] {
  const boundaries: Boundary[] = [];
  let fenceUnit = 0; // 96 (`) or 126 (~) inside a fenced block, else 0
  let fenceLength = 0;
  forEachLine(text, (start, end) => {
    if (start >= end) return;
    let at = start;
    while (at < end && at - start < 4 && text.charCodeAt(at) === 32) at++;
    const unit = at < end ? text.charCodeAt(at) : 0;
    if (at - start <= 3 && (unit === 96 || unit === 126)) {
      let run = at;
      while (run < end && text.charCodeAt(run) === unit) run++;
      const length = run - at;
      if (fenceUnit === 0) {
        // A backtick fence's info string cannot hold a backtick; otherwise the line is inline code.
        if (length >= 3 && !(unit === 96 && text.slice(run, end).includes('`'))) {
          fenceUnit = unit;
          fenceLength = length;
        }
      } else if (unit === fenceUnit && length >= fenceLength && /^[ \t]*$/.test(text.slice(run, end))) {
        fenceUnit = 0;
        fenceLength = 0;
      }
      return;
    }
    if (fenceUnit !== 0 || text.charCodeAt(start) !== 35) return;
    const line = text.slice(start, end);
    if (isAtxHeadingLine(line)) boundaries.push({ start, label: line.trim() });
  });
  return boundaries;
}

/**
 * MarkdownChunker (§3.22): Heading-aware (H1-H4).
 * Section label = the heading line, trimmed (with its # marks); key = tagged hash of that label.
 */
export class MarkdownChunker implements FileChunker {
  readonly parserType: ParserType = 'markdown';

  parseSections(content: string): FileSection[] {
    return sectionsFromBoundaries(content, markdownBoundaries(content), 'heading', {
      preamble: '(preamble)',
      file: '(file)',
    });
  }

  chunkSection(section: FileSection): ChunkResult[] {
    return chunkSectionPieces(section);
  }
}

// ─── TypeScriptChunker ────────────────────────────────────────

/**
 * TypeScriptChunker (§3.22): Regex-based top-level declaration detection.
 * Matches: export function, async function, class, interface, type, enum, const/let/var
 * Section label = declaration name. Pre-declaration code → preamble.
 *
 * ⚠ Regex covers 95%+ of real TypeScript files
 * ⚠ JS/TS/TSX/JSX all use this chunker (§3.22 extension→parser table)
 */
export class TypeScriptChunker implements FileChunker {
  readonly parserType: ParserType = 'typescript';

  private static readonly DECLARATION_RE =
    /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|class\s+(\w+)|interface\s+(\w+)|type\s+(\w+)\s*[=<]|enum\s+(\w+)|(?:const|let|var)\s+(\w+))/;

  parseSections(content: string): FileSection[] {
    const boundaries: Boundary[] = [];
    forEachLine(content, (start, end) => {
      const code = start < end ? content.charCodeAt(start) : 0;
      if (code < 97 || code > 122) return; // every alternative of DECLARATION_RE starts with a lowercase letter
      const match = TypeScriptChunker.DECLARATION_RE.exec(content.slice(start, end));
      if (match) boundaries.push({ start, label: (match[1] || match[2] || match[3] || match[4] || match[5] || match[6]) as string });
    });
    return sectionsFromBoundaries(content, boundaries, 'declaration', {
      preamble: '(imports & module-level)',
      file: '(file)',
    });
  }

  chunkSection(section: FileSection): ChunkResult[] {
    return chunkSectionPieces(section);
  }
}

// ─── PythonChunker ────────────────────────────────────────────

/**
 * PythonChunker (§3.22): Same regex approach as TypeScript.
 * Top-level def, class, async def at zero indentation.
 * Section label = declaration name. Pre-declaration code → preamble.
 */
export class PythonChunker implements FileChunker {
  readonly parserType: ParserType = 'python';

  private static readonly DECLARATION_RE =
    /^(?:async\s+)?(?:def\s+(\w+)|class\s+(\w+))/;

  parseSections(content: string): FileSection[] {
    const boundaries: Boundary[] = [];
    forEachLine(content, (start, end) => {
      // Only match at zero indentation (top-level)
      if (start >= end || content.charCodeAt(start) === 32 || content.charCodeAt(start) === 9) return;
      const match = PythonChunker.DECLARATION_RE.exec(content.slice(start, end));
      if (match) boundaries.push({ start, label: (match[1] || match[2]) as string });
    });
    return sectionsFromBoundaries(content, boundaries, 'declaration', {
      preamble: '(module-level)',
      file: '(file)',
    });
  }

  chunkSection(section: FileSection): ChunkResult[] {
    return chunkSectionPieces(section);
  }
}

// ─── PlaintextChunker ─────────────────────────────────────────

/**
 * The label of a plain-text file: its first non-blank line, trimmed; failing that the basename of `filename`;
 * failing that '(file)'. A blank file has no section, so the fallbacks serve a caller that asks for a label
 * regardless; for non-blank text the first line always exists.
 */
export function plaintextSectionLabel(content: string, filename?: string): string {
  const first = /\S/.exec(content);
  if (first) {
    const lineStart = content.lastIndexOf('\n', first.index) + 1;
    const newline = content.indexOf('\n', first.index);
    const line = content.slice(lineStart, newline === -1 ? content.length : newline).trim();
    if (line.length > 0) return line;
  }
  const basename = filename ? (filename.split(/[\\/]/).pop() ?? '') : '';
  return basename.length > 0 ? basename : '(file)';
}

/**
 * PlaintextChunker (§3.22): the whole file is ONE interval, labelled by its first non-blank line (basename
 * fallback). Paragraph and line boundaries are still the preferred cuts when chunkSection() splits it, but a
 * positional paragraph number is no longer an identity.
 */
export class PlaintextChunker implements FileChunker {
  readonly parserType: ParserType = 'plaintext';

  parseSections(content: string, filename?: string): FileSection[] {
    if (!/\S/.test(content)) return [];
    return sectionsFromIntervals(content, [
      { start: 0, end: content.length, kind: 'text', label: plaintextSectionLabel(content, filename) },
    ]);
  }

  chunkSection(section: FileSection): ChunkResult[] {
    return chunkSectionPieces(section);
  }
}

// ─── Chunker Factory ──────────────────────────────────────────

const CHUNKER_MAP: Record<ParserType, FileChunker> = {
  markdown: new MarkdownChunker(),
  typescript: new TypeScriptChunker(),
  python: new PythonChunker(),
  plaintext: new PlaintextChunker(),
};

export function getChunker(parserType: ParserType): FileChunker {
  return CHUNKER_MAP[parserType] ?? CHUNKER_MAP.plaintext;
}
