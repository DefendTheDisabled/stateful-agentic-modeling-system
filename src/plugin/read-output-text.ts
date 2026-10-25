/**
 * CP-stm-099: the single home of every model-visible string the read-tool output changes add (CP Appendix A.5-A.9).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T02:02-05:00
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

// --- file_search (Part E) -------------------------------------------------------------------------------------------

/** `full_text` cue of a `file_search` location row, with the row's own line numbers when it has them. */
export function fileLocationCue(lineStart: number | null, lineEnd: number | null): string {
  if (lineStart === null || lineEnd === null) return 'not shown: too long for this page; read the file and search it for your query words';
  return `not shown: too long for this page; read the file near lines ${lineStart}-${lineEnd} (approximate); search that range for your query words`;
}

// --- Write-tool summary descriptions (A.3) and unknown-parameter hints (C-0.7) ------------------------------------

/** Where a summary is used, inside the `compact_summary` argument descriptions of the write tools. */
export const SUMMARY_USE_SITES = '(session-start index; search results that show part of an entry; always-loaded fallback)';

/** Hint for `continue_with` passed as a parameter of a tool that takes `output_cursor`. */
export const READ_HINT_CONTINUE_WITH = 'pass its contents as the arguments';

/** Hint for `next_offset` passed as a parameter of `sams_search` or `session_search`. */
export const READ_HINT_NEXT_OFFSET = 'offset';
