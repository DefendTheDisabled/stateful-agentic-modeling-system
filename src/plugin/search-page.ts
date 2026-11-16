/**
 * CP-stm-099 Part A: the `sams_search` results page within the output budget (CP §4.1–4.3).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-23T23:32-05:00
 *
 * Every row the search returns appears on the page, in the search's order. An entry of at most
 * `read_full_text_max_bytes` is shown whole (every caller, every surface: one threshold); a longer one as its summary
 * plus passages that show the query's words, with its size and a cue that `sams_get_state` returns it whole. The final
 * page — line 1 and every row, laid out by `formatSearchOutputText` — is measured against `read_output_max_bytes` and
 * the host's 2,000 lines; while over, the lowest-ranked full row that would be smaller as passages is shortened, then
 * the lowest-ranked row not yet a summary becomes one, then the last row moves to the next page. Ranking, admission and
 * `total_matches` are the read layer's and are not changed here. Reference presenter: the CP's
 * `evidence/cp099/v02-replay/harness/replay099d.ts`.
 */
import type { EntryPresentationFacts, OwlLaneParent, OwlLaneParents, OwlSinkOut } from '../read/search.js';
import { OWL_LANE_LABEL } from '../read/search-owl.js';
import type { SearchOutput, SearchResult } from '../types.js';
import {
  PASSAGE_LABEL_BYTES, READ_OUTPUT_MAX_LINES, SEARCH_EXCERPT_BYTES, SEARCH_LANE_EXCERPT_BYTES, SEARCH_PASSAGE_ROW_BYTES, SEARCH_PASSAGE_WINDOW_BYTES,
  SEARCH_PASSAGES_PER_ROW,
} from '../constants.js';
import { selectPassages, type ShownPassage } from './passages.js';
import { composeReadNote, type ReadNoteClauses, utf8Length } from './read-output.js';
import {
  READ_EXTRACT_SUMMARY_SOURCE, READ_NOTE_SEARCH, READ_PAGE_EXACT_ID, READ_PARTIAL_ROW_CUE, searchPageText,
} from './read-output-text.js';
import { formatSearchOutputText } from './search-output.js';
import type { SearchPresentationFacts } from './search-observations.js';

export type SearchRowForm = 'full' | 'passages' | 'summary';

export interface SearchPageOptions {
  query: string;
  /** The route the search took; an entry-ID lookup ignores paging and prefers the whole entry. */
  route: string | null;
  /** The requested list offset (already normalised); the effective offset is 0 on the entry-ID route. */
  offset: number;
  facts: ReadonlyMap<string, EntryPresentationFacts>;
  /** read_output_max_bytes */
  budget: number;
  /** read_full_text_max_bytes */
  fullMax: number;
  /** `<caller-home project UUID>/<observation UUID>`; absent when no observation ID could be drawn. */
  searchRef?: string;
  /**
   * Further clauses of the composed line-1 `note` (CP-100, CP-101), computed from the rows a candidate page delivers.
   * Called once per candidate page with a deep-frozen copy of its rows, so it cannot change a row, the order or the
   * byte facts; the clauses it returns are measured with that page, and the page returned carries exactly the head
   * that was measured (audit confirmation F6). The partial-row clause is the presenter's own and is not taken from here.
   */
  noteClauses?: (deliveredRows: readonly Readonly<Record<string, unknown>>[]) => ReadNoteClauses;
  /**
   * CP-stm-114 OWL delivery: the ranker's window spans and holder-lane rows for this call (`owlRenderingOf`; the native
   * tool and the bridge both supply it). Absent: the page is byte-unchanged.
   */
  owl?: OwlPageRendering;
}

/**
 * CP-stm-114 3.6: a passages-form page row whose winning window is not the head shows that window's span
 * (a preview that cannot carry the whole span says so and keeps the fetch cue); lane rows follow the page, each shown
 * only when its ID, label and whole span fit the budget left after the page (page rows are never shortened for it).
 * The lane label is the ranker's provenance wording, `OWL_LANE_LABEL`.
 */
export interface OwlPageRendering {
  passages?: ReadonlyMap<string, { start: number; end: number }>;
  lane?: readonly { entry_id: string; project_id: string; title: string | null; summary: string | null; start: number; end: number; text: string; parent: OwlLaneParent }[];
  laneLabel: string;
}

/**
 * The core publishes only successful homes' OWL parts. Each selected holder has its full stored
 * parent/facts from that home's read snapshot; the presenter, not the selector, decides delivery.
 */
export function owlRenderingOf(sink: OwlSinkOut | null | undefined, parents: OwlLaneParents | undefined): OwlPageRendering | undefined {
  if (!sink) return undefined;
  return {
    passages: new Map(sink.page_windows.map(w => [w.entry_id, { start: w.start, end: w.end }])),
    lane: sink.lane.map(l => {
      const parent = parents?.get(l.project_id)?.get(l.entry_id);
      if (!parent) throw new Error(`CP114 lane parent missing: ${l.project_id}/${l.entry_id}`);
      return { entry_id: l.entry_id, project_id: l.project_id, title: l.title, summary: l.summary, start: l.start, end: l.end, text: l.text, parent };
    }),
    laneLabel: OWL_LANE_LABEL,
  };
}

export interface SearchPage {
  /** The object returned to the caller (format with formatSearchOutputText for the native tool). */
  value: Record<string, unknown>;
  /** The raw rows whose entries appear on the page, full content, in page order (deferred rows excluded). */
  returnedRows: SearchResult[];
  /** Only holders actually delivered; never included in ranked rows, counts or positions. */
  returnedLaneParents?: readonly OwlLaneParent[];
  /** What the page displayed, for the A2 observation. */
  facts: SearchPresentationFacts;
  effectiveOffset: number;
  /**
   * CP-stm-114 OWL test seam only: lane rows shown after the page and omitted for want of room; CP-stm-120 M1: ranked rows
   * whose form the page stepped down to make room for lane rows.
   */
  owl?: { lane_shown: number; lane_omitted: number; displaced_for_lane: number };
}

const PASSAGE_OPTIONS = {
  window: SEARCH_PASSAGE_WINDOW_BYTES, maxPassages: SEARCH_PASSAGES_PER_ROW, totalBytes: SEARCH_PASSAGE_ROW_BYTES, labelBytes: PASSAGE_LABEL_BYTES,
};

/** The opening of a text, at most `maxBytes` UTF-8 bytes, cut at a code-point boundary. */
export function openingExcerpt(text: string, maxBytes: number): string {
  let end = 0;
  let bytes = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const units = cp > 0xffff ? 2 : 1;
    const cb = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + cb > maxBytes) break;
    bytes += cb;
    end += units;
  }
  return text.slice(0, end);
}

/** A deep-frozen value: the note-clause seam receives rows it cannot change (F6). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
  }
  return value;
}

/** The page string (CP §4.3). */
export const searchPageLine = searchPageText; // wording: read-output-text.ts

/** One row in a given form: the read layer's keys in order without `highlight` or `links`, the body last (D-4, D-28). */
function rowInForm(row: SearchResult, form: SearchRowForm, facts: EntryPresentationFacts | undefined, passages: () => { parts: ShownPassage[]; otherMatches: number },
  owlSpan?: { start: number; end: number }, lane?: { label: string; start: number; end: number; excerpt?: boolean }): Record<string, unknown> {
  // One partial-entry formatter owns lifecycle/advisory/citation facts and fetch cues.
  // The lane keeps its original provenance keys and whole-span body, not a second text copy.
  const out: Record<string, unknown> = lane
    ? { lane: lane.label, entry_id: row.entry_id, project_id: row.project_id, title: row.title } : {};
  const source = row as unknown as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    // CP-stm-128 C8 (session 3, ISC 18323): search does not show an entry's links; `sams_get_state` and `sams_links` do.
    if (key === 'highlight' || key === 'content' || key === 'links') continue;
    if (lane && (key === 'score' || key === 'scoring_breakdown' || key in out)) continue;
    out[key] = source[key];
  }
  // CP-stm-100 C-R2: `cited_not_current` (or `cited_currency_unverified`) immediately before the body block.
  if (facts?.cited) Object.assign(out, facts.cited);
  const content = typeof row.content === 'string' ? row.content : '';
  if (form === 'full') {
    out.content = row.content;
    return out;
  }
  out.shown = form;
  out.content_bytes = utf8Length(content);
  out.full_text = READ_PARTIAL_ROW_CUE;
  const summary = facts?.compact_summary;
  if (lane?.excerpt) {
    // CP-stm-120 M1: a lane row the page makes room for carries its title, span and passage, not the entry's summary.
  } else if (typeof summary === 'string' && summary !== '') {
    out.summary = summary;
    if (facts?.summary_source === 'extractive') out.summary_source = READ_EXTRACT_SUMMARY_SOURCE;
  } else {
    out.opening = openingExcerpt(content, SEARCH_EXCERPT_BYTES);
  }
  if (form === 'passages' && lane) {
    out.span = [lane.start, lane.end];
    const text = content.slice(lane.start, lane.end);
    // CP-stm-120 M1: a lane row the page makes room for shows its span's opening; the span and fetch cue stay whole.
    if (lane.excerpt && utf8Length(text) > SEARCH_LANE_EXCERPT_BYTES) {
      out.passage = `${openingExcerpt(text, SEARCH_LANE_EXCERPT_BYTES - 3)}…`;
      out.passage_partial = true;
    } else out.passage = text;
  } else if (form === 'passages' && owlSpan) {
    // CP-stm-114 3.6: the winning window's span; a preview that cannot carry it whole says so (the fetch cue stays).
    const text = content.slice(owlSpan.start, owlSpan.end), partial = utf8Length(text) > SEARCH_PASSAGE_ROW_BYTES;
    out.passages = [{ text: partial ? `${openingExcerpt(text, SEARCH_PASSAGE_ROW_BYTES - 3)}…` : text }];
    out.passage_span = [owlSpan.start, owlSpan.end];
    if (partial) out.passage_partial = true;
  } else if (form === 'passages') {
    const selected = passages();
    out.passages = selected.parts;
    out.other_matches = selected.otherMatches;
  }
  return out;
}

/**
 * Present one search page (CP §4.1–4.3). `raw` is the read layer's output (with `semantic_unavailable` when added);
 * its rows are already the requested page. Never reorders, adds or removes a matching row except by deferring the
 * last rows of an over-budget page to the next one.
 */
export function presentSearchPage(raw: SearchOutput & Record<string, unknown>, options: SearchPageOptions): SearchPage {
  const exact = options.route === 'exact_id';
  const effectiveOffset = exact ? 0 : options.offset;
  const rows = raw.results;
  const total = typeof raw.total_matches === 'number' ? raw.total_matches : rows.length;
  const order: 'best first' | 'newest first' = options.query.trim() ? 'best first' : 'newest first';
  let n = rows.length;
  const forms: SearchRowForm[] = rows.map((row) => {
    if (exact) return 'full';
    return utf8Length(typeof row.content === 'string' ? row.content : '') <= options.fullMax ? 'full' : 'passages';
  });

  const passageCache = new Map<number, { parts: ShownPassage[]; otherMatches: number }>();
  const passagesOf = (i: number) => {
    let hit = passageCache.get(i);
    if (!hit) {
      const sel = selectPassages(typeof rows[i].content === 'string' ? rows[i].content : '', options.query, PASSAGE_OPTIONS);
      hit = { parts: sel.parts, otherMatches: sel.otherMatches };
      passageCache.set(i, hit);
    }
    return hit;
  };
  const rowCache = new Map<string, Record<string, unknown>>();
  const rowAt = (i: number, form: SearchRowForm = forms[i]) => {
    const key = `${i}:${form}`;
    let hit = rowCache.get(key);
    if (!hit) {
      hit = rowInForm(rows[i], form, options.facts.get(rows[i].entry_id), () => passagesOf(i), options.owl?.passages?.get(rows[i].entry_id));
      rowCache.set(key, hit);
    }
    return hit;
  };
  const byteCache = new Map<string, number>();
  const rowBytes = (i: number, form: SearchRowForm = forms[i]): number => {
    const key = `${i}:${form}`;
    let hit = byteCache.get(key);
    if (hit === undefined) { hit = utf8Length(JSON.stringify(rowAt(i, form))); byteCache.set(key, hit); }
    return hit;
  };

  // One head per candidate page (its row count and forms): measured by fits(), returned by build() unchanged, and the
  // note-clause seam called once for it (F6).
  const headCache = new Map<string, Record<string, unknown>>();
  // CP-stm-120 M1: `of` is the candidate page's forms (the ranked fit's own by default; lane funding tries others).
  const headOf = (of: readonly SearchRowForm[] = forms): Record<string, unknown> => {
    const pageKey = `${n}|${of.slice(0, n).join(',')}`;
    const cached = headCache.get(pageKey);
    if (cached) return cached;
    const next = !exact && (effectiveOffset + n < total || n < rows.length) ? effectiveOffset + n : null;
    const head: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) if (key !== 'results') head[key] = raw[key];
    const partial = of.slice(0, n).some((f) => f !== 'full');
    const extra = options.noteClauses
      ? options.noteClauses(deepFreeze(of.slice(0, n).map((form, i) => structuredClone(rowAt(i, form)))))
      : {};
    const note = composeReadNote({ ...extra, partial_rows: partial ? READ_NOTE_SEARCH : undefined });
    const built: Record<string, unknown> = {
      ...head,
      page: exact ? READ_PAGE_EXACT_ID : searchPageLine(effectiveOffset, n, total, next, order),
      next_offset: next,
      ...(options.searchRef ? { search_ref: options.searchRef } : {}),
      ...(note !== undefined ? { note } : {}),
    };
    headCache.set(pageKey, built);
    return built;
  };
  const build = (): Record<string, unknown> => ({ ...headOf(), results: forms.slice(0, n).map((_, i) => rowAt(i)) });
  /**
   * Whether formatSearchOutputText(build()) fits, computed exactly without formatting the rows again: line 1, the array
   * opener, one row per line with a comma on all but the last, and the two closing lines, joined by newlines (G-A5).
   */
  const fits = (): boolean => {
    let bytes = utf8Length(formatSearchOutputText({ ...headOf(), results: [] }));
    for (let i = 0; i < n; i++) bytes += rowBytes(i) + 2;
    if (n > 0) bytes -= 1;
    return bytes <= options.budget && n + 4 <= READ_OUTPUT_MAX_LINES;
  };

  let shortened = 0;
  let reduced = 0;
  let deferred = 0;
  while (!fits()) {
    // 1. the lowest-ranked full row whose passage form is strictly smaller
    let k = -1;
    for (let i = n - 1; i >= 0; i--) {
      if (forms[i] === 'full' && typeof rows[i].content === 'string' && rows[i].content !== '' && rowBytes(i, 'passages') < rowBytes(i, 'full')) { k = i; break; }
    }
    if (k >= 0) { forms[k] = 'passages'; shortened++; continue; }
    // 2. the lowest-ranked row not yet a summary
    let j = -1;
    for (let i = n - 1; i >= 0; i--) if (forms[i] !== 'summary') { j = i; break; }
    if (j >= 0) { forms[j] = 'summary'; reduced++; continue; }
    // 3. the last row moves to the next page, while more than one remains
    if (n > 1) { n--; deferred++; continue; }
    break; // accepted residual: one summary row still over the budget (D-14)
  }
  let value = build();

  let delivered = (value.results as Record<string, unknown>[]);
  // CP-stm-114 3.6: lane rows after the page, each only when its ID, label and whole span fit the remaining budget.
  let owlFacts: SearchPage['owl'];
  let returnedLaneParents: OwlLaneParent[] = [];
  let displaced = 0;
  const displacedRows = new Set<number>();
  if (options.owl) {
    const owl = options.owl, lanes = owl.lane ?? [];
    let shownLane: Record<string, unknown>[] = [];
    let omitted = 0;
    const fitted = new Set<OwlLane>();
    for (const l of lanes) {
      const row = rowInForm(l.parent.row, 'passages', l.parent.facts, noPassages, undefined, { label: owl.laneLabel, start: l.start, end: l.end });
      const trial = { ...value, results: [...delivered, ...shownLane, row] };
      if (utf8Length(formatSearchOutputText(trial)) <= options.budget && n + shownLane.length + 1 + 4 <= READ_OUTPUT_MAX_LINES) {
        shownLane.push(row); returnedLaneParents.push(l.parent); fitted.add(l);
      }
      else omitted++;
    }
    // CP-stm-120 M1: when the ranked-first fit leaves lane rows out, try to deliver more of them, as many as possible:
    // every lane row that fit plus the highest-ranked others, in lane order. Those rows show their span's opening (and no
    // entry summary), and
    // only the k lowest ranked rows (k = lane rows tried) step down, as the ranked fitter steps: every full-to-passages
    // step among them (lowest first) before any step to summary (lowest first), each only when it makes the row smaller. No ranked row is deferred, reordered or removed, no other ranked row changes, and the page keeps
    // the ranked-first fit's output unless this delivers more lane rows; no lane row that fit is ever dropped.
    for (let k = lanes.length; k > shownLane.length; k--) {
      let extra = k - shownLane.length;
      const chosen = lanes.filter(l => fitted.has(l) || (extra > 0 && extra-- > 0));
      const funded = fundLanes(chosen, { owl, forms, n, rows, budget: options.budget, rowBytes, headOf });
      if (!funded) continue;
      for (let i = 0; i < n; i++) if (funded.forms[i] !== forms[i]) { forms[i] = funded.forms[i]; displaced++; displacedRows.add(i); }
      value = build();
      delivered = value.results as Record<string, unknown>[];
      shownLane = funded.laneRows;
      returnedLaneParents = chosen.map(l => l.parent);
      omitted = lanes.length - k;
      break;
    }
    if (shownLane.length) value = { ...value, results: [...delivered, ...shownLane] };
    owlFacts = { lane_shown: shownLane.length, lane_omitted: omitted, displaced_for_lane: displaced };
  }
  return {
    value,
    ...(owlFacts ? { owl: owlFacts } : {}),
    ...(returnedLaneParents.length ? { returnedLaneParents } : {}),
    returnedRows: rows.slice(0, n),
    effectiveOffset,
    facts: {
      rows: delivered.map((_row, i) => ({
        shown: forms[i],
        content_bytes: utf8Length(typeof rows[i].content === 'string' ? rows[i].content : ''),
        displayed_bytes: rowBytes(i),
        ...(displacedRows.has(i) ? { displaced_for_lane: true as const } : {}),
      })),
      next_offset: value.next_offset as number | null,
      read_output_max_bytes: options.budget,
      read_full_text_max_bytes: options.fullMax,
      shortened_to_passages: shortened,
      reduced_to_summary: reduced,
      deferred_to_next_page: deferred,
      ...(options.owl ? { displaced_for_lane: displaced } : {}),
    },
  };
}

type OwlLane = NonNullable<OwlPageRendering['lane']>[number];

/**
 * CP-stm-120 M1: the forms and lane rows of a page that delivers the `chosen` lane rows (k of them), or null when stepping
 * down the k lowest ranked rows cannot make room. Measured as `fits()` measures (G-A5), the lane rows counted as further rows.
 */
function fundLanes(chosen: readonly OwlLane[], page: {
  owl: OwlPageRendering; forms: readonly SearchRowForm[]; n: number; rows: readonly SearchResult[]; budget: number;
  rowBytes: (i: number, form: SearchRowForm) => number; headOf: (of: readonly SearchRowForm[]) => Record<string, unknown>;
}): { forms: SearchRowForm[]; laneRows: Record<string, unknown>[] } | null {
  const { owl, n, rows, rowBytes, headOf } = page, k = chosen.length;
  const f = page.forms.slice();
  const laneRows = chosen.map(l => rowInForm(l.parent.row, 'passages', l.parent.facts, noPassages, undefined,
    { label: owl.laneLabel, start: l.start, end: l.end, excerpt: true }));
  const laneBytes = laneRows.reduce((sum, row) => sum + utf8Length(JSON.stringify(row)) + 2, 0);
  if (n + k + 4 > READ_OUTPUT_MAX_LINES) return null;
  const fitsWithLanes = (): boolean => {
    let bytes = utf8Length(formatSearchOutputText({ ...headOf(f), results: [] })) + laneBytes - 1;
    for (let i = 0; i < n; i++) bytes += rowBytes(i, f[i]) + 2;
    return bytes <= page.budget;
  };
  const low = Math.max(0, n - k);
  while (!fitsWithLanes()) {
    let step = -1;
    for (let i = n - 1; i >= low; i--) {
      if (f[i] === 'full' && typeof rows[i].content === 'string' && rows[i].content !== '' && rowBytes(i, 'passages') < rowBytes(i, 'full')) { step = i; break; }
    }
    if (step >= 0) { f[step] = 'passages'; continue; }
    for (let i = n - 1; i >= low; i--) if (f[i] !== 'summary' && rowBytes(i, 'summary') < rowBytes(i, f[i])) { step = i; break; }
    if (step >= 0) { f[step] = 'summary'; continue; }
    return null;
  }
  return { forms: f, laneRows };
}

const noPassages = () => ({ parts: [] as ShownPassage[], otherMatches: 0 });
