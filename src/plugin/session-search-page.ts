/**
 * CP-stm-099 Part D: the `session_search` answer at the tool boundary (CP §7).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:52-05:00
 *
 * The tool always answers with an object: every member the library returned (`index_scope`, `partial_failures`) and
 * the tool's own (`notice`), then `page` and `next_offset`, and on a non-empty page the excerpt `note`, beside
 * `results`. Session search has no total, so `next_offset` is given whenever the computed page was full or a row was
 * deferred. Rows are bounded (the excerpt pair is at most 368 bytes; the unchanged fallback preview about 600), so the
 * only fitting step is deferring the last rows of a page whose final text (`finish`) is over the budget or the line
 * limit. Ranking, rows and their order are the library's.
 */
import { READ_OUTPUT_MAX_LINES } from '../constants.js';
import { READ_NOTE_SESSION_SEARCH, READ_PAGE_SHIFT_CLAUSE, lineCount, utf8Length } from './read-output.js';

export interface SessionSearchPageOptions {
  /** The normalised requested offset (sessionSearchOffset). */
  offset: number;
  /** The page size the search used (`limit`, else the configured default). */
  limit: number;
  /** read_output_max_bytes */
  budget: number;
  /** The final text of a candidate answer (native: semantic and stale annotations, lined layout; bridge: JSON). */
  finish: (value: Record<string, unknown>) => string;
}

export interface SessionSearchPage {
  value: Record<string, unknown>;
  text: string;
  deferred: number;
}

/** The page string (CP §7). */
export function sessionSearchPageLine(offset: number, delivered: number, next: number | null): string {
  if (delivered === 0) return offset > 0 ? `no results at offset ${offset}` : 'no matching results';
  return `results ${offset + 1}-${offset + delivered}, best first; `
    + (next === null ? 'no more results' : `more may exist: next page: offset=${next}`)
    + (offset > 0 ? READ_PAGE_SHIFT_CLAUSE : '');
}

/** Present one session-search page. `raw` is the library's answer (an array, or an object with `results`). */
export function presentSessionSearch(raw: unknown, extra: Record<string, unknown>, options: SessionSearchPageOptions): SessionSearchPage {
  const base: Record<string, unknown> = Array.isArray(raw) ? { results: raw } : { ...(raw as Record<string, unknown>) };
  const rows: unknown[] = Array.isArray(base.results) ? base.results : [];
  const { results: _results, ...head } = base;
  let n = rows.length;
  let deferred = 0;
  const build = (): Record<string, unknown> => {
    const next = n > 0 && (n < rows.length || rows.length >= options.limit) ? options.offset + n : null;
    return {
      ...head,
      ...extra,
      page: sessionSearchPageLine(options.offset, n, next),
      next_offset: next,
      ...(n > 0 ? { note: READ_NOTE_SESSION_SEARCH } : {}),
      results: rows.slice(0, n),
    };
  };
  let value = build();
  let text = options.finish(value);
  while (n > 1 && (utf8Length(text) > options.budget || lineCount(text) > READ_OUTPUT_MAX_LINES)) {
    n--;
    deferred++;
    value = build();
    text = options.finish(value);
  }
  return { value, text, deferred };
}
