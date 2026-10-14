/**
 * Model-facing text for `sams_search` and `file_search` results (CP-stm-081 D; CP-stm-083 fix A).
 * Author: Assistant-Sonnet (ses_ed0ce571effekaCt7I8H6rUfpH) 2026-10-13T04:13-05:00
 * Edited by: Partner-GPT 2026-10-14T01:12-05:00 — name both native search tools; the plain-JSON equality contract is unchanged.
 *
 * OpenCode shortens a tool result that exceeds its output limits (2,000 lines or 50 KiB) by keeping WHOLE
 * LINES from the top and discarding the rest (packages/opencode/src/tool/truncate.ts, head direction). A
 * result serialized as one JSON line is therefore all-or-nothing: past the limit the model receives no
 * rows, because even the first line does not fit.
 *
 * This writes the same JSON object with the top-level counts and metadata on the first line, the results
 * array opened on its own line, and each result as compact JSON on a line of its own. A shortened output
 * then still carries the counts and every row that fits, and the full text stays valid JSON.
 *
 * Contract: `JSON.parse(formatSearchOutputText(v))` deep-equals `JSON.parse(JSON.stringify(v))` for every
 * search-output object containing plain JSON data, as the search returns. Only whitespace between
 * tokens and the order of top-level keys differ; no value is rewritten. A value that is not a plain object with
 * an array `results` (an array, a class instance, an object with its own `toJSON`) is returned as
 * `JSON.stringify(v)` unchanged. Members and rows are serialized one at a time, so a `toJSON` that reads its
 * key argument would see a different key than inside one whole call; search results contain none. Such
 * nested custom serialization is outside this formatter's equality contract.
 */

export function formatSearchOutputText(value: object): string {
  const record = value as Record<string, unknown>;
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || typeof record.toJSON === 'function' || !Array.isArray(record.results)) return JSON.stringify(value);

  // Every top-level member except `results`, serialized exactly as JSON.stringify would (members whose
  // value serializes to nothing are omitted, as there).
  const members: string[] = [];
  for (const key of Object.keys(record)) {
    if (key === 'results') continue;
    const serialized = JSON.stringify(record[key]);
    if (serialized !== undefined) members.push(`${JSON.stringify(key)}:${serialized}`);
  }

  const rows = record.results as unknown[];
  const lines: string[] = [`{${members.join(',')}${members.length > 0 ? ',' : ''}`, '"results": ['];
  for (let i = 0; i < rows.length; i++) {
    // An element that serializes to nothing becomes null, as in an array passed to JSON.stringify.
    lines.push(`${JSON.stringify(rows[i]) ?? 'null'}${i < rows.length - 1 ? ',' : ''}`);
  }
  lines.push(']', '}');
  return lines.join('\n');
}
