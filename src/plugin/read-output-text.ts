/**
 * CP-stm-099: the single home of every model-visible string the read-tool output changes add (CP Appendix A.5-A.9).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T02:02-05:00
 * Edited by: Assistant-Sonnet 2026-10-28T03:29-05:00 — CP-stm-111 §8.1: the file_search description and parameter texts, and the exact-offset location cue.
 *
 * Wording changes here are contained: callers import these names and add no agent-facing text of their own. What is
 * NOT here, and where it is:
 * - field names and enumerated values that are part of the result's data contract (`shown`: full | passages |
 *   summary | location; `here`: whole | begins | continues | ends; `output_part`, `continue_with`, `complete`,
 *   `page`, `next_offset`, `search_ref`, `note`, `how`, `other_matches`, `opening`, `passages[].heading`,
 *   `excerpt_heading`, `output_cursor`): search-page.ts, read-output.ts (`fitToolOutput`, `overlapOf`, `describeItems`,
 *   `composeReadNote`), file-search-page.ts, session-search-page.ts;
 * - agent-prompt lines: `src/templates/agent/state-manager.md` (lines 49, 71, 105, 279) and
 *   `src/templates/skills/sams-state-update/SKILL.md` (the search-provenance paragraph under Retrieval Ratings),
 *   mirrored to staging by the three-location rule.
 *
 * Wording revised by the prompt-craft review (relay 2026-10-24T02-06, rows A1-A12, X3; Principal's rulings 2026-10-24T02:20):
 * no parts sentence in the descriptions, one opaque output_cursor, shorter offset and notes, self-defining field names.
 */

// --- sams_search (Part A) ----------------------------------------------------------------------------------------

/**
 * The `partial_rows` clause of the composed line-1 `note` (read-output.ts `composeReadNote`): on a `sams_search` page
 * holding at least one passage or summary row.
 */
export const READ_NOTE_SEARCH =
  "Rows with shown: passages or summary hold only part of the entry. Passages are chosen for the query's words (\u2026 marks a cut); other_matches counts other sentences holding the query's rarest word. Read the entry with sams_get_state before relying on what a row does not show.";

/**
 * CP-stm-100 §3.3 (prompt-craft B6): the `cited_currency` clause of the composed `note`, on a `sams_search` page or a
 * `sams_get_state` result where any delivered row or entry carries a nonempty `cited_not_current`.
 */
export const READ_NOTE_CITED_CURRENCY = "cited_not_current checks only IDs of the entry's own project.";

/** CP-stm-100 §3.3: the `unverified_currency` clause, where any delivered row or entry carries `cited_currency_unverified`. */
export const READ_NOTE_UNVERIFIED_CURRENCY =
  'cited_currency_unverified marks an entry whose cited IDs could not be checked; there, a missing cited_not_current does not mean none.';

/**
 * CP-stm-128 §3.5 item 6: the `links` clause of the composed `note`, once per `sams_get_state` call that returns an
 * entry showing at least one link, carried or not (not for an entry showing only the links-unavailable marker).
 */
export const READ_NOTE_LINKS =
  "Links record what the entry relies on (evidence, a premise, a method, a baseline: whatever would call for another look at the entry if it changed) and what conflicts with or counts against a claim it still makes. A link marked *carried* was not given with the entry's current text: it was kept through a revision, not stated for what the entry now says. An unmarked link was given with this text; that is its writer's statement, not a check by SAMS or by anyone since.";

/** CP-stm-128 §3.5 item 14 (receipt lists): the standing `scope` of a write result's `linked_from`. */
export const LINKED_FROM_SCOPE = 'This project only. `sams_links` with `target` and `cross_project` covers the others.';

/**
 * CP-stm-128 §3.2: said once by every result that reports dates (a write result's `links.dates_note`, `sams_links`'
 * `coverage.dates_note`). The text is §3.6's example.
 */
export const LINK_DATES_NOTE = 'Dates are from recorded change history, which has gaps before CP-091.';

/** `full_text` cue of every passage or summary row. */
export const READ_PARTIAL_ROW_CUE = 'not shown: sams_get_state returns it whole';

/** `summary_source` of a partial row whose summary is SAMS's extractive placeholder. */
export const READ_EXTRACT_SUMMARY_SOURCE = 'opening extract, not an agent summary';

/** Appended to a `page` string at an effective offset above 0 (`sams_search`, `session_search`). */
export const READ_PAGE_SHIFT_CLAUSE = '; each call recomputes, so rows can shift between pages';

/** `page` of an entry-ID lookup. */
export const READ_PAGE_EXACT_ID = 'result 1 of 1';

/** `page` of a `sams_search` page (CP 4.3); `order` is "best first" for a query, "newest first" for a filter. */
export function searchPageText(offset: number, delivered: number, total: number, next: number | null, order: 'best first' | 'newest first'): string {
  if (total === 0 && delivered === 0) return 'no matching results';
  if (delivered === 0) return `no results at offset ${offset}; ${total} matching`;
  return `results ${offset + 1}-${offset + delivered} of ${total} matching, ${order}; `
    + (next === null ? 'no more results' : `next page: offset=${next}`)
    + (offset > 0 ? READ_PAGE_SHIFT_CLAUSE : '');
}

// The `offset` argument of `sams_search` and `session_search` has no description: the page line's "next page: offset=N"
// names it at the moment of use (prompt-craft A5, settled by the G-T1 v2 blind arm, 2026-10-24).

// --- sams_get_state and session_read parts (Parts B, C) -------------------------------------------------------------

/** The `output_cursor` argument description (`sams_get_state`, `session_read`). The descriptions add no parts sentence:
 * each part's first line says it when it matters (prompt-craft A1/A2). */
export const READ_FROM_CONTINUE_WITH = 'From continue_with.';

/** `how` of every non-final `sams_get_state` part. */
export const READ_HOW_ENTRIES =
  'call again with exactly the arguments in continue_with. An entry marked begins or continues is incomplete here: finish it before relying on it or writing to it, even if its version is shown.';

/**
 * CP-stm-128: a `sams_links` part names its rows by range, not one by one: its first and last row, then how many rows
 * came before it and how many remain. A listing of thousands of short rows would otherwise repeat every row in the
 * header. `how` is its non-final parts' sentence; the other values are the header's keys. A non-final part of a gaps
 * listing also says how many rows that name a link are still to come, zero included (`linkRowsLater`; ruling of 18:34).
 * Builder's and the Principal's names, for session 5.
 */
export const LINKS_PART_HEADER = {
  how: 'call again with exactly the arguments in continue_with. A row marked begins or continues is incomplete here.',
  rows: 'rows',
  first: 'first',
  last: 'last',
  earlier: 'rows_earlier',
  later: 'rows_later',
  linkRowsLater: 'link_rows_later',
} as const;

/** `how` of every non-final `session_read` part. */
export const READ_HOW_MESSAGES =
  'call again with exactly the arguments in continue_with. A message marked begins or continues is incomplete here.';

/** `bytes` of a part header: the half-open byte range this part holds, of the whole result's total. */
export function partBytesText(start: number, end: number, total: number): string {
  return `${start}-${end} of ${total}`;
}

/** `note` of a part that restarted because delivered bytes, or the call's other arguments, changed. */
export const READ_RESTART_NOTE_CHANGED =
  "the result, or this call's other arguments, changed within what was already delivered; this part starts again from the beginning: discard earlier parts";

/** `note` of a part that restarted because `output_cursor` was not one this tool emits. */
export const READ_RESTART_NOTE_CURSOR =
  'output_cursor was not recognised; this part starts again from the beginning: discard earlier parts';

/** `error` of a refused part (the continuation metadata alone exceeds the budget). */
export const READ_REFUSAL_TEXT =
  "this part's continuation metadata leaves no room for content; request fewer items";

// --- session_search (Part D) ----------------------------------------------------------------------------------------

/** `note` of a non-empty `session_search` result. */
export const READ_NOTE_SESSION_SEARCH =
  "content_excerpt is the part of the matched chunk holding the query's words, or the chunk's start if none (\u2026 marks a cut, not message text).";

/** `page` of a `session_search` page (CP 7): session search has no total. */
export function sessionSearchPageText(offset: number, delivered: number, next: number | null): string {
  if (delivered === 0) return offset > 0 ? `no results at offset ${offset}` : 'no matching results';
  return `results ${offset + 1}-${offset + delivered}, best first; `
    + (next === null ? 'no more results' : `more may exist: next page: offset=${next}`)
    + (offset > 0 ? READ_PAGE_SHIFT_CLAUSE : '');
}

// --- file_search (Part E; CP-stm-111 §8.1) --------------------------------------------------------------------------

/** The cross-project paragraph of the `file_search` description: CP-stm-083's text, unchanged by CP-stm-111. */
const FILE_SEARCH_CROSS_PROJECT_TEXT =
  'project_ids (or project_group when project_ids is not given) searches exactly those projects, this project only if named; cross_project alone searches every active project, this one included; cross_project: false keeps the search in this project. Every project is searched the same way and results are merged by score. Searches that ask for other projects return sources: each project searched, how, and its root directory when known (file paths are relative to it), and any that could not be searched or were searched only in part. sources records what was searched, not what exists: a searched project with no rows on the page may still hold relevant files beyond the top results.';

/** The `file_search` description, defined once for the native tool and the MCP bridge; SPEC §5.9 quotes the same value. */
export const FILE_SEARCH_DESCRIPTION =
  "Search indexed project-file contents within each project's configured scope (FTS5 keyword + optional vec0 semantic). "
  + 'Returns matching file chunks with file path, section heading, line range, write authority, and UTF-16 source offsets for rebuilt indexes. '
  + 'Legacy indexes and source changes are qualified in the result. '
  + FILE_SEARCH_CROSS_PROJECT_TEXT;

/** `file_path_pattern` description of the native tool and the MCP bridge: the filter is applied as SQLite GLOB (files/search.ts), not as the Bun.Glob grammar of the index settings. */
export const FILE_SEARCH_PATH_PATTERN_DESCRIPTION = 'SQLite GLOB path filter (case-sensitive; * crosses /; *.md matches root and nested files).';

/** `section_heading` description of the native tool and the MCP bridge. */
export const FILE_SEARCH_SECTION_HEADING_DESCRIPTION = 'Substring of the indexed heading label (rebuilt indexes: at most 512 UTF-16 units).';

/**
 * Whether a row's source offsets can be cited as an exact span: two safe integers with 0 <= start < end. Anything else
 * (null on a legacy row, a missing member, a malformed value) counts as no offsets.
 */
export function validSourceOffsets(start: unknown, end: unknown): boolean {
  return typeof start === 'number' && typeof end === 'number'
    && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
}

/**
 * `full_text` cue of a `file_search` location row. With valid source offsets it names the lines and the offsets that
 * locate the span; otherwise it keeps the legacy cue: the row's own line numbers marked approximate, or none.
 */
export function fileLocationCue(
  lineStart: number | null, lineEnd: number | null, sourceStart?: number | null, sourceEnd?: number | null,
): string {
  if (lineStart === null || lineEnd === null) return 'not shown: too long for this page; read the file and search it for your query words';
  if (validSourceOffsets(sourceStart, sourceEnd)) {
    return `not shown: too long for this page; read the file at lines ${lineStart}-${lineEnd}; source_start_utf16/source_end_utf16 locate the indexed span (end exclusive) when one line holds several chunks`;
  }
  return `not shown: too long for this page; read the file near lines ${lineStart}-${lineEnd} (approximate); search that range for your query words`;
}

// --- Write-tool summary descriptions (A.3) and unknown-parameter hints (C-0.7) ------------------------------------

/** Where a summary is used, inside the `compact_summary` argument descriptions of the write tools. */
export const SUMMARY_USE_SITES = '(session-start index; search results that show part of an entry; always-loaded fallback)';

/** Hint for `continue_with` passed as a parameter of a tool that takes `output_cursor`. */
export const READ_HINT_CONTINUE_WITH = 'pass its contents as the arguments';

/** Hint for `next_offset` passed as a parameter of `sams_search` or `session_search`. */
export const READ_HINT_NEXT_OFFSET = 'offset';
