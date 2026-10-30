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

/** A plain object whose members `formatLinedOutput` may lay out (the adapter's own test, applied to any value). */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && typeof (v as Record<string, unknown>).toJSON !== 'function';
}

/** Every member except `skip`, serialized exactly as JSON.stringify would (members serializing to nothing omitted). */
function memberTexts(record: Record<string, unknown>, skip: string): string[] {
  const members: string[] = [];
  for (const key of Object.keys(record)) {
    if (key === skip) continue;
    const serialized = JSON.stringify(record[key]);
    if (serialized !== undefined) members.push(`${JSON.stringify(key)}:${serialized}`);
  }
  return members;
}

function rowLines(rows: unknown[]): string[] {
  const lines: string[] = [];
  for (let i = 0; i < rows.length; i++) lines.push(`${JSON.stringify(rows[i]) ?? 'null'}${i < rows.length - 1 ? ',' : ''}`);
  return lines;
}

/**
 * CP-stm-099 Part 0 (CP §3.2; Partner-Opus 2026-10-23): `formatSearchOutputText`'s layout for any read-tool result,
 * with the list member named by `path` — one key, or two keys for a list inside one nested plain object (for
 * example `['data', 'results']`, a stale-pipeline envelope around an object result). The adapter's rules are kept:
 * a value that is not a plain object, or whose list member is not an array, is returned as `JSON.stringify(value)`;
 * members serializing to nothing are omitted; the list opens on its own line and is closed by `]` and `}` lines even
 * when empty; an element serializing to nothing becomes `null`. With `path = ['results']` the output is byte-identical
 * to `formatSearchOutputText`. Contract: `JSON.parse(text)` deep-equals `JSON.parse(JSON.stringify(value))`.
 */
export function formatLinedOutput(value: unknown, path: readonly [string] | readonly [string, string]): string {
  if (!isPlainRecord(value)) return JSON.stringify(value);
  if (path.length === 1) {
    const rows = value[path[0]];
    if (!Array.isArray(rows)) return JSON.stringify(value);
    const members = memberTexts(value, path[0]);
    return [`{${members.join(',')}${members.length > 0 ? ',' : ''}`, `${JSON.stringify(path[0])}: [`, ...rowLines(rows), ']', '}'].join('\n');
  }
  const inner = value[path[0]];
  if (!isPlainRecord(inner) || !Array.isArray(inner[path[1]])) return JSON.stringify(value);
  const outer = memberTexts(value, path[0]);
  const innerMembers = memberTexts(inner, path[1]);
  const rows = inner[path[1]] as unknown[];
  return [
    `{${outer.join(',')}${outer.length > 0 ? ',' : ''}${JSON.stringify(path[0])}:{${innerMembers.join(',')}${innerMembers.length > 0 ? ',' : ''}`,
    `${JSON.stringify(path[1])}: [`,
    ...rowLines(rows),
    ']',
    '}',
    '}',
  ].join('\n');
}

/** CP-stm-099 Part 0: a top-level array, one element per line (`session_read`'s result); same element rule. */
export function formatLinedArray(rows: readonly unknown[]): string {
  return ['[', ...rowLines(rows as unknown[]), ']'].join('\n');
}
