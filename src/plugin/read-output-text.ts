/**
 * CP-stm-099: the single home of every model-visible string the read-tool output changes add (CP Appendix A.5-A.9).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T02:02-05:00
 *
 * Wording changes here are contained: callers import these names and add no agent-facing text of their own. What is
 * NOT here, and where it is:
 * - field names and enumerated values that are part of the result's data contract (`shown`: full | passages |
 *   summary | location; `here`: whole | begins | continues | ends; `output_part`, `continue_with`, `complete`,
 *   `page`, `next_offset`, `search_ref`, `note`, `how`, `other_matches`, `excerpt_section`): search-page.ts,
 *   read-output.ts (`fitToolOutput`, `overlapOf`, `describeItems`), file-search-page.ts, session-search-page.ts;
 * - agent-prompt lines: `src/templates/agent/state-manager.md` (lines 49, 71, 105, 279) and
 *   `src/templates/skills/sams-state-update/SKILL.md` (the search-provenance paragraph under Retrieval Ratings),
 *   mirrored to staging by the three-location rule.
 */

// --- sams_search (Part A) ----------------------------------------------------------------------------------------

/** Line-1 `note` of a `sams_search` page holding at least one passage or summary row. */
export const READ_NOTE_SEARCH =
  "Rows with shown: passages or summary hold only part of the entry: its summary, or its opening as excerpt if it has none; passage rows add passages showing the query's words once each where room allows, else the opening (a passage's section is its heading; \u2026 marks are not stored text), and other_matches, how many of its other sentences hold the query's rarest word in it. sams_get_state returns the whole entry: read it before relying on what the row does not show.";

/** `full_text` cue of every passage or summary row. */
export const READ_PARTIAL_ROW_CUE = 'not shown: sams_get_state returns it whole';

/** `summary_source` of a partial row whose summary is SAMS's extractive placeholder. */
export const READ_EXTRACT_SUMMARY_SOURCE = "extract (cut from the entry's opening, not written by an agent)";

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

/** The `offset` argument of `sams_search` and `session_search` (native and bridge). */
export const READ_OFFSET_ARG_DESCRIPTION = "Where this page starts in the result list (default 0); pass a page's next_offset.";

// --- sams_get_state and session_read parts (Parts B, C) -------------------------------------------------------------

/** Sentence appended to the `sams_get_state` and `session_read` descriptions. */
export const READ_PARTS_DESCRIPTION_SENTENCE =
  " A result too large for one output arrives in parts; each part's first line says what it holds and how to continue.";

/** The `output_offset` / `output_fingerprint` argument descriptions (`sams_get_state`; `session_read`'s fingerprint). */
export const READ_FROM_CONTINUE_WITH = 'From continue_with.';

/** `session_read`'s `output_offset` argument description (it also takes a message `offset`). */
export const READ_SESSION_OUTPUT_OFFSET_ARG = 'From continue_with (a byte position in this result, not the message offset).';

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

/** `note` of a part that restarted because `output_offset` came without its check code. */
export const READ_RESTART_NOTE_UNCHECKED =
  'output_offset came without output_fingerprint, so it could not be checked; this part starts again from the beginning: discard earlier parts';

/** `error` of a refused part (the continuation metadata alone exceeds the budget). */
export const READ_REFUSAL_TEXT =
  "this part's continuation metadata leaves no room for content; request fewer items";

// --- session_search (Part D) ----------------------------------------------------------------------------------------

/** `note` of a non-empty `session_search` result. */
export const READ_NOTE_SESSION_SEARCH =
  "content_excerpt is the passage of the matched chunk that holds the query's words, or the chunk's start when it holds none (\u2026 marks are not message text); excerpt_section is that passage's section label.";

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

/** Hint for `continue_with` passed as a parameter of a tool that takes `output_offset`. */
export const READ_HINT_CONTINUE_WITH = 'pass its contents as the arguments';

/** Hint for `next_offset` passed as a parameter of `sams_search` or `session_search`. */
export const READ_HINT_NEXT_OFFSET = 'offset';
