/**
 * CP-stm-099 Part E: one oversized file chunk cannot hide the rest of a `file_search` page (CP §8, D-26).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-23T23:40-05:00
 *
 * A page whose rows all fit the one-call budget and the host's line limit is returned unchanged, byte for byte.
 * Otherwise, in rank order, a chunk is shown whole when the page still fits with every row above it as decided and
 * every row below it in its smaller form (whole or location); else it is shown by location: its path, heading, the
 * chunker's approximate line range, size and a cue to read the file there. Every row stays on the page in rank order;
 * no paging and no new arguments. A page whose smaller-form rows still exceed the budget is returned as is (accepted
 * residual, like Part A's single-row case). Fixture reference: `evidence/cp099/v02-replay/harness/efit099.ts`.
 */
import type { FileSearchResult } from '../types.js';
import { fileLocationCue, fitsReadOutput, utf8Length } from './read-output.js';
import { formatSearchOutputText } from './search-output.js';

const HEADING_LOCATION_BYTES = 200;

/** A string cut to at most `maxBytes` UTF-8 bytes including a trailing ellipsis, at a code-point boundary. */
function clipBytes(value: string, maxBytes: number): string {
  if (utf8Length(value) <= maxBytes) return value;
  let x = value;
  while (x.length && utf8Length(x + '\u2026') > maxBytes) x = x.slice(0, -1);
  if (/[\uD800-\uDBFF]$/.test(x)) x = x.slice(0, -1);
  return x + '\u2026';
}

/** A chunk's location row: exactly these fields, in this order (CP §8). */
export function fileLocationRow(row: FileSearchResult): Record<string, unknown> {
  const heading = typeof row.section_heading === 'string' ? clipBytes(row.section_heading, HEADING_LOCATION_BYTES) : row.section_heading;
  return {
    project_id: row.project_id, file_path: row.file_path, section_heading: heading,
    line_start: row.line_start, line_end: row.line_end, file_category: row.file_category, write_authority: row.write_authority,
    score: row.score, shown: 'location', chunk_bytes: utf8Length(typeof row.chunk_content === 'string' ? row.chunk_content : ''),
    full_text: fileLocationCue(row.line_start, row.line_end),
  };
}

export interface FileSearchPage {
  value: Record<string, unknown>;
  /** Rank positions shown by location (empty when the page was returned unchanged). */
  locations: number[];
  /** True when the smaller-form page still exceeded the budget and was returned as is. */
  residual: boolean;
}

/** Present one `file_search` result within the budget (CP §8 rule M). `raw` is the handler's result object. */
export function presentFileSearchPage(raw: { results: FileSearchResult[] } & Record<string, unknown>, options: { budget: number }): FileSearchPage {
  if (!Array.isArray(raw.results) || fitsReadOutput(formatSearchOutputText(raw), options.budget)) {
    return { value: raw, locations: [], residual: false };
  }
  const rows = raw.results;
  const whole = rows.map((r) => r as unknown as Record<string, unknown>);
  const location = rows.map(fileLocationRow);
  const smallerIsWhole = rows.map((_, i) => utf8Length(JSON.stringify(whole[i])) <= utf8Length(JSON.stringify(location[i])));
  const asWhole: boolean[] = smallerIsWhole.slice();
  const page = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(raw)) out[key] = key === 'results' ? rows.map((_, i) => (asWhole[i] ? whole[i] : location[i])) : raw[key];
    return out;
  };
  for (let i = 0; i < rows.length; i++) {
    // rows above are decided; rows below take their smaller form; try this row whole
    for (let j = i + 1; j < rows.length; j++) asWhole[j] = smallerIsWhole[j];
    asWhole[i] = true;
    // A row whose whole form is its smaller form stays whole (its location form would only be larger).
    if (!fitsReadOutput(formatSearchOutputText(page()), options.budget)) asWhole[i] = smallerIsWhole[i];
  }
  const value = page();
  return {
    value,
    locations: asWhole.flatMap((w, i) => (w ? [] : [i])),
    residual: !fitsReadOutput(formatSearchOutputText(value), options.budget),
  };
}
