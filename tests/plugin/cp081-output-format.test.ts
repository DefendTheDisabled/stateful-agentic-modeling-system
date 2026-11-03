/**
 * CP-stm-081 D — the text a `sams_search` call returns: the counts first, then one result per line.
 *
 * Author: Assistant-Sonnet (ses_ed0ce571effekaCt7I8H6rUfpH) 2026-10-13T04:24-05:00 — coauthored for Partner-GPT
 * (ses_ed1ff25e2ffegFPSB7Vpu38kI3), who directs the implementation for Principal-Opus (ses_ed2300fb8ffemtPE4o05VTgpCs).
 * Independent audit of these tests belongs to Principal.
 * Edited by: Partner-Opus 2026-10-24T00:33-05:00 — CP-stm-099: the native and MCP sams_search answers are the presented page (every row, within the output budget); the layout oracle and parse-equality contract are unchanged; sams_get_state now has the lined layout.
 *
 * What is under test. `formatSearchOutputText` (src/plugin/search-output.ts) renders a search result object as the
 * same JSON that `JSON.stringify` would, laid out so that OpenCode's head truncation keeps what matters: the counts
 * and metadata on the first line, the results array opened on its own line, each result as compact JSON on a line of
 * its own. Three groups below:
 *
 *   1. The formatter alone: the layout (checked by a property oracle that does not re-run the formatter, with
 *      confusable renderings that must each fail the SAME oracle), parse equality with today's `JSON.stringify`,
 *      and the fallback for values that are not search-shaped.
 *   2. OpenCode's head truncation, restated from packages/opencode/src/tool/truncate.ts lines 94-131 (whole lines
 *      from the top, UTF-8 line bytes plus one separator byte after the first line, stop BEFORE the line that
 *      would pass the limit, and at the line limit): a result over the limit keeps the counts and every row that
 *      fits, the full text stays valid JSON, and the old one-line text keeps nothing. The restatement is attested
 *      against the real algorithm by evidence/cp081/phase5/output-format/harness/of-truncate-diff.ts; here it has
 *      its own confusable restatements (character counting, no separator byte) that must disagree.
 *   3. The real surfaces: the native `sams_search.execute` for a local query, a cross-project query, a
 *      metadata-only call, positive ID lookups (an active and an invalidated entry with its C5 fields), an empty
 *      result and a degraded-semantic call, each parsed and deep-equal to what the same search returned as an
 *      object; the error text and unrelated tools unchanged; and the MCP definition scaffold, whose handler
 *      still returns the object (SAMS implements no MCP transport) and whose object the same formatter renders.
 *
 * "Today's output" is the object `hybridSearch` returns for the same call on the same database: the direct call
 * is made first (it reads the database but makes no retrieval-credit writes), then the tool, so both see the same
 * pre-credit database state. Fixtures are produced by the
 * ordinary writers (`writeEntry`, `supersedeEntry`); the one hand-built shape is the synthetic rows of group 2.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/plugin/cp081-output-format.test.ts
 * Raw `bun test` fails closed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { applySchema } from '../../src/core/schema.js';
import { openFederation, registerProject } from '../../src/core/federation.js';
import { hybridSearch, type EntryPresentationFacts, type SearchCallObservation } from '../../src/read/search.js';
import { presentSearchPage } from '../../src/plugin/search-page.js';
import { presentFileSearchPage } from '../../src/plugin/file-search-page.js';
import { executeFileSearchAsync } from '../../src/files/search.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { LocalUnavailableEmbeddingProvider } from '../../src/write/embedding.js';
import { meaningCue } from '../../src/embedding/visibility.js';
import { supersedeEntry, writeEntry } from '../../src/write/tools.js';
import type { EmbeddingProvider, FileSearchParams, SearchInput, SessionContext, SupersedeInput, WriteInput } from '../../src/types.js';
import { createTestDb } from '../fixtures/test-helpers.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

// ─── 1. The layout oracle ────────────────────────────────────

/**
 * The properties of the intended layout, stated as properties (not by running the formatter again):
 * the first line is every top-level member except `results`, complete by itself; the second line opens the
 * array; each row is one complete compact JSON value on its own line, with a comma on every row but the last;
 * `]` and `}` close; and the whole text is valid JSON. An empty array means the text has the layout.
 */
function layoutProblems(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length < 4) return [`${lines.length} line(s): the layout needs the counts line, the array opener and the two closing lines`];
  const problems: string[] = [];
  const [first, second] = lines;
  const rows = lines.slice(2, -2);
  const closing = lines.slice(-2);

  if (!first.startsWith('{')) problems.push('the first line does not open the object');
  try {
    const members: unknown = JSON.parse(first.replace(/,$/, '') + '}');
    if (members === null || typeof members !== 'object' || Array.isArray(members)) problems.push('the first line is not a set of object members');
    else if ('results' in members) problems.push('results is on the first line');
  } catch { problems.push('the first line is not a complete set of object members'); }

  if (second !== '"results": [') problems.push(`the second line is ${JSON.stringify(second)}, not the array opener`);
  if (closing[0] !== ']' || closing[1] !== '}') problems.push(`the last two lines are ${JSON.stringify(closing)}, not ] and }`);

  rows.forEach((line, i) => {
    const last = i === rows.length - 1;
    if (last && line.endsWith(',')) { problems.push('a comma follows the last row'); return; }
    if (!last && !line.endsWith(',')) { problems.push(`row ${i} has no comma`); return; }
    const body = last ? line : line.slice(0, -1);
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { problems.push(`row ${i} is not one complete JSON value on its line`); return; }
    if (JSON.stringify(parsed) !== body) problems.push(`row ${i} is not compact JSON`);
  });

  try { JSON.parse(text); } catch { problems.push('the whole text is not valid JSON'); }
  return problems;
}

/** What `JSON.stringify` printed for this value before the change, parsed. */
const today = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** A search-shaped value with rows that exercise escaping: newlines, quotes, Unicode, look-alike lines. */
function sampleValue(rowCount: number, extra: Record<string, unknown> = {}): { total_matches: number; results: Array<Record<string, unknown>> } & Record<string, unknown> {
  const results = Array.from({ length: rowCount }, (_, i) => ({
    entry_id: `sample:${i}`,
    title: i === 0 ? 'Line one\nline two\r\nline three' : `Row ${i} \u6f22\u5b57 \ud83d\ude00`,
    content: i === 1 ? '"results": [\n]\n}' : `tab\there, quote " and backslash \\ in row ${i}, separator \u2028 and \u2029`,
    score: 0.01 + i / 1000,
    nested: { a: [1, 2, { b: null }], c: i % 2 === 0 },
  }));
  return { results, total_matches: rowCount + 5, ...extra };
}

describe('CP081 D — the formatter: counts first, one result per line, the same JSON', () => {
  test('the layout: counts and metadata on the first line, the array opener on its own line, one compact row per line, commas on all but the last', () => {
    const value = sampleValue(3, { semantic_unavailable: { reason: 'broker_unavailable', scope: 'local_project' } });
    const text = formatSearchOutputText(value);
    expect(layoutProblems(text)).toEqual([]);
    const lines = text.split('\n');
    expect(lines).toHaveLength(3 + 4);
    expect(lines[0]).toBe('{"total_matches":8,"semantic_unavailable":{"reason":"broker_unavailable","scope":"local_project"},');
    expect(lines[1]).toBe('"results": [');
    expect(lines[2].endsWith(',')).toBe(true);
    expect(lines[3].endsWith(',')).toBe(true);
    expect(lines[4].endsWith(',')).toBe(false);
    expect(lines.slice(-2)).toEqual([']', '}']);
    // a row is exactly what JSON.stringify prints for it, plus the comma
    expect(lines[2]).toBe(`${JSON.stringify(value.results[0])},`);
    expect(lines[4]).toBe(JSON.stringify(value.results[2]));
  });

  test('the same JSON: JSON.parse(text) deep-equals JSON.parse(JSON.stringify(value)) for 0, 1, 2, 3 and 25 results, with and without other members', () => {
    for (const rowCount of [0, 1, 2, 3, 25]) {
      for (const extra of [{}, { semantic_unavailable: { reason: 'ownership_stall', scope: 'local_project' } }, { note: null, deep: { x: [1, [2, [3]]] } }]) {
        const value = sampleValue(rowCount, extra);
        const text = formatSearchOutputText(value);
        expect({ rowCount, extra: Object.keys(extra), problems: layoutProblems(text) }).toEqual({ rowCount, extra: Object.keys(extra), problems: [] });
        expect(JSON.parse(text)).toEqual(today(value));
      }
    }
  });

  test('empty results: the counts, the opener and the two closing lines, nothing else', () => {
    expect(formatSearchOutputText({ results: [], total_matches: 0 })).toBe('{"total_matches":0,\n"results": [\n]\n}');
    expect(formatSearchOutputText({ results: [] })).toBe('{\n"results": [\n]\n}');
    expect(JSON.parse(formatSearchOutputText({ results: [] }))).toEqual({ results: [] });
  });

  test('escaped newlines, Unicode and look-alike content never add a line: the line count is always rows + 4', () => {
    const value = sampleValue(4);
    const text = formatSearchOutputText(value);
    expect(text.split('\n')).toHaveLength(4 + 4);
    // the data really contains what could split a line, so this is not a vacuous count
    expect(value.results[0].title).toContain('\n');
    expect(value.results[1].content).toContain('"results": [');
    expect(String(value.results[2].content)).toContain('\u2028');
    expect(JSON.stringify(value.results[0])).not.toContain('\n');
  });

  test('confusable renderings fail the same oracle: single line, pretty-printed, trailing comma, counts after the rows, rows on one line, no closing lines', () => {
    const value = sampleValue(3);
    const good = formatSearchOutputText(value);
    expect(layoutProblems(good)).toEqual([]);

    const rows = value.results.map(r => JSON.stringify(r));
    const confusables: Array<[string, string]> = [
      ['one line (today)', JSON.stringify(value)],
      ['pretty-printed', JSON.stringify(value, null, 2)],
      ['trailing comma after the last row', good.replace(/\n\]\n\}$/, ',\n]\n}')],
      ['counts after the rows', `{"results": [\n${rows.join(',\n')}\n],\n"total_matches":${value.total_matches}}`],
      ['rows on one line', `{"total_matches":${value.total_matches},\n"results": [\n${rows.join(',')}\n]\n}`],
      ['array opener glued to the first row', `{"total_matches":${value.total_matches},\n"results": [${rows[0]},\n${rows.slice(1).join(',\n')}\n]\n}`],
      ['a row without its comma', good.replace(`${rows[0]},`, () => rows[0])],
      ['closing lines merged', good.replace(/\n\]\n\}$/, '\n]}')],
    ];
    for (const [label, text] of confusables) {
      expect({ label, failsOracle: layoutProblems(text).length > 0 }).toEqual({ label, failsOracle: true });
    }
    // the first confusable is also valid, equal JSON: validity alone cannot tell the layouts apart
    expect(JSON.parse(confusables[0][1])).toEqual(JSON.parse(good));
    expect(JSON.parse(confusables[1][1])).toEqual(JSON.parse(good));
  });

  test('anything that is not a plain object with an array `results` is returned exactly as JSON.stringify prints it', () => {
    class Boxed { results = [1, 2]; total_matches = 2; }
    const withToJson = { results: [1], total_matches: 1, toJSON: () => ({ replaced: true }) };
    const fallbacks: object[] = [
      [], [{ a: 1 }], { error: 'x' }, { total_matches: 3 }, { results: 'not an array' }, { results: null },
      new Boxed(), withToJson,
    ];
    for (const sample of fallbacks) {
      const text = formatSearchOutputText(sample);
      expect({ sample, text }).toEqual({ sample, text: JSON.stringify(sample) });
      expect(text.includes('\n')).toBe(false);
    }
    expect(formatSearchOutputText(withToJson)).toBe('{"replaced":true}');
    // the same shapes WITH an array `results` and a plain prototype are the ones that get the layout
    expect(formatSearchOutputText({ results: [1, 2], total_matches: 2 })).not.toBe(JSON.stringify({ results: [1, 2], total_matches: 2 }));
    // a null-prototype record with an array `results` is plain and is laid out like any other
    const bare = Object.create(null, { total_matches: { value: 1, enumerable: true }, results: { value: [{ a: 1 }], enumerable: true } }) as object;
    expect(layoutProblems(formatSearchOutputText(bare))).toEqual([]);
    expect(JSON.parse(formatSearchOutputText(bare))).toEqual(today(bare));
  });

  test('members and elements that JSON.stringify drops or rewrites are handled as it does', () => {
    const value = { total_matches: 2, ghost: undefined, fn: () => 1, sym: Symbol('s'), when: new Date(0), nan: Number.NaN, results: [{ a: 1 }, undefined, () => 2, { b: undefined, c: 2 }] };
    const text = formatSearchOutputText(value as unknown as object);
    expect(layoutProblems(text)).toEqual([]);
    expect(JSON.parse(text)).toEqual(today(value));
    expect(text.split('\n')[0]).toBe('{"total_matches":2,"when":"1970-01-01T00:00:00.000Z","nan":null,');
    expect(text.split('\n').slice(2, -2)).toEqual(['{"a":1},', 'null,', 'null,', '{"c":2}']);
  });
});

// ─── 2. OpenCode's head truncation ───────────────────────────

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024; // 51200

interface Preview { truncated: boolean; text: string; keptLines: number; hitBytes: boolean }

/**
 * packages/opencode/src/tool/truncate.ts lines 94-131 (direction "head"), restated over a string. The caller of the
 * real algorithm shows the model `preview + hint` when `truncated`, else the whole text.
 */
function headPreview(text: string, maxLines = MAX_LINES, maxBytes = MAX_BYTES): Preview {
  const lines = text.split('\n');
  const totalBytes = Buffer.byteLength(text, 'utf-8');
  if (lines.length <= maxLines && totalBytes <= maxBytes) return { truncated: false, text, keptLines: lines.length, hitBytes: false };
  const out: string[] = [];
  let bytes = 0;
  let hitBytes = false;
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const size = Buffer.byteLength(lines[i], 'utf-8') + (i > 0 ? 1 : 0);
    if (bytes + size > maxBytes) { hitBytes = true; break; }
    out.push(lines[i]);
    bytes += size;
  }
  return { truncated: true, text: out.join('\n'), keptLines: out.length, hitBytes };
}

/** Confusable restatement 1: measures characters, not UTF-8 bytes. */
function headPreviewByCharacters(text: string): Preview {
  const lines = text.split('\n');
  if (lines.length <= MAX_LINES && text.length <= MAX_BYTES) return { truncated: false, text, keptLines: lines.length, hitBytes: false };
  const out: string[] = [];
  let used = 0;
  let hitBytes = false;
  for (let i = 0; i < lines.length && i < MAX_LINES; i++) {
    const size = lines[i].length + (i > 0 ? 1 : 0);
    if (used + size > MAX_BYTES) { hitBytes = true; break; }
    out.push(lines[i]);
    used += size;
  }
  return { truncated: true, text: out.join('\n'), keptLines: out.length, hitBytes };
}

/** Confusable restatement 2: forgets the separator byte between lines. */
function headPreviewWithoutSeparators(text: string): Preview {
  const lines = text.split('\n');
  if (lines.length <= MAX_LINES && Buffer.byteLength(text, 'utf-8') <= MAX_BYTES) return { truncated: false, text, keptLines: lines.length, hitBytes: false };
  const out: string[] = [];
  let used = 0;
  let hitBytes = false;
  for (let i = 0; i < lines.length && i < MAX_LINES; i++) {
    const size = Buffer.byteLength(lines[i], 'utf-8');
    if (used + size > MAX_BYTES) { hitBytes = true; break; }
    out.push(lines[i]);
    used += size;
  }
  return { truncated: true, text: out.join('\n'), keptLines: out.length, hitBytes };
}

/** An independent statement of the same limit: the largest prefix of lines whose joined text fits. */
function fittingPrefixLines(text: string, maxLines = MAX_LINES, maxBytes = MAX_BYTES): number {
  const lines = text.split('\n');
  let best = 0;
  for (let n = 1; n <= Math.min(lines.length, maxLines); n++) {
    if (Buffer.byteLength(lines.slice(0, n).join('\n'), 'utf-8') <= maxBytes) best = n; else break;
  }
  return best;
}

function bigValue(rowCount: number, padLength: number, pad = 'x'): { total_matches: number; results: Array<{ entry_id: string; content: string; n: number }> } {
  return { total_matches: rowCount, results: Array.from({ length: rowCount }, (_, i) => ({ entry_id: `big:${i}`, content: pad.repeat(padLength), n: i })) };
}

/** The rows of a preview, parsed: every line after the two header lines, trailing comma removed. */
function previewRows(preview: Preview): unknown[] {
  return preview.text.split('\n').slice(2).map(line => JSON.parse(line.replace(/,$/, '')));
}

describe('CP081 D — under OpenCode head truncation the new text keeps the counts and every row that fits; the old text keeps nothing', () => {
  test('a result over the limit: the preview is the counts line, the opener and the first rows that fit; the full text is still valid JSON; the one-line form previews as empty', () => {
    const value = bigValue(40, 2000); // about 82 KB
    const text = formatSearchOutputText(value);
    expect(Buffer.byteLength(text, 'utf-8')).toBeGreaterThan(MAX_BYTES);
    expect(layoutProblems(text)).toEqual([]);

    const preview = headPreview(text);
    expect(preview.truncated).toBe(true);
    expect(preview.hitBytes).toBe(true);
    // the independent statement of the limit gives the same line count
    expect(preview.keptLines).toBe(fittingPrefixLines(text));
    const kept = preview.keptLines - 2;
    expect(kept).toBeGreaterThan(10);
    expect(kept).toBeLessThan(40);
    expect(preview.text.split('\n')[0]).toBe('{"total_matches":40,');
    expect(preview.text.split('\n')[1]).toBe('"results": [');
    expect(previewRows(preview)).toEqual(value.results.slice(0, kept));
    // the model-visible preview is itself not a complete document, which is expected; the stored full text is
    expect(JSON.parse(text)).toEqual(today(value));

    // today's one-line form: one line over the byte limit, so not a single row is kept, nor the counts
    const oldText = JSON.stringify(value);
    expect(oldText.includes('\n')).toBe(false);
    const oldPreview = headPreview(oldText);
    expect(oldPreview.truncated).toBe(true);
    expect(oldPreview.keptLines).toBe(0);
    expect(oldPreview.text).toBe('');
  });

  test('a row that exactly fills the limit is kept, and one more byte drops it', () => {
    const fitRows = 20;
    const build = (extraByte: 0 | 1): string => {
      const make = (padLast: number): string => formatSearchOutputText({
        total_matches: fitRows + 4,
        results: Array.from({ length: fitRows + 4 }, (_, i) => ({ i, p: 'y'.repeat(i === fitRows - 1 ? padLast : 400) })),
      });
      // the first fitRows + 2 lines are exactly MAX_BYTES (+ extraByte) once the last of them is padded to land there
      const base = make(0).split('\n').slice(0, fitRows + 2).join('\n');
      return make(MAX_BYTES + extraByte - Buffer.byteLength(base, 'utf-8'));
    };
    const exact = build(0);
    const over = build(1);
    const prefixBytes = (text: string): number => Buffer.byteLength(text.split('\n').slice(0, fitRows + 2).join('\n'), 'utf-8');
    expect(prefixBytes(exact)).toBe(MAX_BYTES);
    expect(prefixBytes(over)).toBe(MAX_BYTES + 1);

    const keptExact = headPreview(exact);
    const keptOver = headPreview(over);
    expect(keptExact.keptLines).toBe(fitRows + 2);
    expect(keptOver.keptLines).toBe(fitRows + 1);
    expect(keptExact.keptLines).toBe(fittingPrefixLines(exact));
    expect(keptOver.keptLines).toBe(fittingPrefixLines(over));
    // the separator byte matters at the boundary: a restatement that forgets it keeps the row that does not fit
    expect(headPreviewWithoutSeparators(over).keptLines).toBeGreaterThan(keptOver.keptLines);
    expect(layoutProblems(exact)).toEqual([]);
    expect(layoutProblems(over)).toEqual([]);
  });

  test('UTF-8 bytes, not characters, decide what fits', () => {
    // 30 rows of 1,000 three-byte characters: about 31,000 characters but about 91,000 bytes
    const value = bigValue(30, 1000, '\u6f22');
    value.results[3].content = '\ud83d\ude00'.repeat(500) + '\u6f22'.repeat(500); // four-byte characters too
    const text = formatSearchOutputText(value);
    expect(text.length).toBeLessThan(MAX_BYTES);
    expect(Buffer.byteLength(text, 'utf-8')).toBeGreaterThan(MAX_BYTES * 1.5);

    const preview = headPreview(text);
    expect(preview.truncated).toBe(true);
    expect(preview.keptLines).toBe(fittingPrefixLines(text));
    const kept = preview.keptLines - 2;
    expect(kept).toBeGreaterThan(5);
    expect(kept).toBeLessThan(30);
    expect(previewRows(preview)).toEqual(value.results.slice(0, kept));
    // a restatement that counts characters would not truncate this text at all
    expect(headPreviewByCharacters(text).truncated).toBe(false);
    expect(JSON.parse(text)).toEqual(today(value));
  });

  test('the 2000-line limit keeps exactly the first 2000 lines of a result that is small in bytes', () => {
    const value = { total_matches: 2100, results: Array.from({ length: 2100 }, (_, i) => ({ i })) };
    const text = formatSearchOutputText(value);
    expect(Buffer.byteLength(text, 'utf-8')).toBeLessThan(MAX_BYTES);
    expect(text.split('\n')).toHaveLength(2100 + 4);
    expect(layoutProblems(text)).toEqual([]);

    const preview = headPreview(text);
    expect(preview.truncated).toBe(true);
    expect(preview.hitBytes).toBe(false);
    expect(preview.keptLines).toBe(MAX_LINES);
    expect(previewRows(preview)).toEqual(value.results.slice(0, MAX_LINES - 2));
    expect(JSON.parse(text)).toEqual(today(value));

    // exactly at the line limit nothing is cut
    const atLimit = formatSearchOutputText({ total_matches: 1996, results: Array.from({ length: 1996 }, (_, i) => ({ i })) });
    expect(atLimit.split('\n')).toHaveLength(MAX_LINES);
    expect(headPreview(atLimit).truncated).toBe(false);
  });

  test('a result within both limits is shown whole, in either form', () => {
    const value = sampleValue(5);
    const text = formatSearchOutputText(value);
    expect(headPreview(text)).toEqual({ truncated: false, text, keptLines: text.split('\n').length, hitBytes: false });
    expect(headPreview(JSON.stringify(value)).truncated).toBe(false);
  });
});

// ─── 3. The real surfaces ────────────────────────────────────

const LOCAL_UUID = 'c0810000-0000-4000-8000-00000000d301';
const LOCAL_ID = 'cp081-of-local';
const LOCAL_NAME = 'cp081-of-local-name';
const REMOTE_UUID = 'c0810000-0000-4000-8000-00000000d302';
const REMOTE_NAME = 'cp081-of-remote';
const TERM = 'vermilion';

const WRITER: SessionContext = {
  session_id: 'ses_cp081_of_fixture', project_path: 'cp081-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp081-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-13T04:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};

const seqOf = (entryId: string): string => entryId.slice(entryId.lastIndexOf(':') + 1);

function seedMeta(db: Database, uuid: string, id: string, name: string, seqBase: number): void {
  const rows: Array<[string, string]> = [
    ['project_id', id], ['project_uuid', uuid], ['project_name', name], ['schema_version', '1'],
    ['embedding_model', 'nomic-embed-text-v1.5'], ['embedding_dimensions', '768'],
    ['entry_sequence', String(seqBase)], ['session_counter', '25'], ['primary_session_counter', '0'],
    ['migration_status', 'adopted'], ['hook_enabled', 'true'], ['backup_change_counter', '0'], ['backup_count', '0'],
  ];
  const stmt = db.prepare('INSERT OR REPLACE INTO project_meta (key, value) VALUES (?, ?)');
  for (const [key, value] of rows) stmt.run(key, value);
}

function openProjectDb(dir: string): Database {
  mkdirSync(join(dir, '.state'), { recursive: true });
  const db = new Database(join(dir, '.state', 'sams.db'), { create: true });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  applySchema(db);
  return db;
}

async function create(db: Database, input: Partial<WriteInput> & { content: string }): Promise<string> {
  const out = await writeEntry(db, {
    type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', ...input,
  } as WriteInput, null, WRITER);
  if (out.action !== 'CREATE') throw new Error(`fixture: expected CREATE, got ${out.action}`);
  return out.entry_id;
}

async function supersede(db: Database, entryId: string, newContent: string, title: string): Promise<string> {
  const out = await supersedeEntry(
    db, { entry_id: entryId, new_content: newContent, title, reason: 'cp081 fixture supersession' } as SupersedeInput, null, WRITER,
  );
  return out.new_entry_id;
}

interface World {
  dirs: string[];
  dbs: Database[];
  localDir: string;
  localDb: Database;
  remoteDb: Database;
  fedDb: Database;
  activeId: string;
  oldId: string;
  tipId: string;
  sessions: SessionManager;
}

const SESSION = 'ses_cp081_of_tool';

async function buildWorld(): Promise<World> {
  const dirs: string[] = [];
  const dbs: Database[] = [];
  const dir = (prefix: string): string => { const d = createIsolatedTestDir(prefix); dirs.push(d); return d; };
  const localDir = dir('cp081-of-local-');
  const localDb = createTestDb().db;
  dbs.push(localDb);
  seedMeta(localDb, LOCAL_UUID, LOCAL_ID, LOCAL_NAME, 100);

  await create(localDb, { title: 'Vermilion pigment notes', section: 'dye', tags: ['dye'], confidence: 0.9, content: `${TERM} pigment from cinnabar ground fine\nsecond line with unicode \u6f22\u5b57 and emoji \ud83d\ude00 and a "quoted" word` });
  await create(localDb, { title: 'Vermilion trade', section: 'dye', tags: ['dye', 'trade'], confidence: 0.8, content: `${TERM} trade routes along the silk road` });
  await create(localDb, { title: 'Indigo', section: 'dye', tags: ['dye'], content: 'indigo comes from a different plant' });
  const activeId = await create(localDb, { title: 'Addressed active', section: 'ledger', tags: ['ledger'], content: 'ledger entry reached by its address' });
  const oldId = await create(localDb, { title: 'Addressed old', section: 'ledger', tags: ['ledger'], content: 'ledger entry before its replacement' });
  const tipId = await supersede(localDb, oldId, 'ledger entry after its replacement', 'Addressed tip');

  const remoteDir = dir('cp081-of-remote-');
  const remoteDb = openProjectDb(remoteDir);
  dbs.push(remoteDb);
  seedMeta(remoteDb, REMOTE_UUID, REMOTE_NAME, REMOTE_NAME, 0);
  await create(remoteDb, { title: 'Vermilion remote note', section: 'dye', tags: ['dye'], confidence: 0.9, content: `${TERM} remote note about lacquer` });
  await create(remoteDb, { title: 'Vermilion remote archive', section: 'dye', tags: ['dye'], confidence: 0.9, content: `${TERM} remote archive of shipments` });

  const fedDb = openFederation(dir('cp081-of-fed-'));
  dbs.push(fedDb);
  registerProject(fedDb, LOCAL_UUID, localDir, LOCAL_NAME);
  registerProject(fedDb, REMOTE_UUID, remoteDir, REMOTE_NAME);

  const sessions = new SessionManager();
  sessions.getOrCreateSession(localDb, SESSION, localDir, 'build');
  return { dirs, dbs, localDir, localDb, remoteDb, fedDb, activeId, oldId, tipId, sessions };
}

function disposeWorld(w: World): void {
  for (const db of w.dbs) {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* in-memory or already closed */ }
    try { db.close(); } catch { /* ignore */ }
  }
  Bun.gc(true);
  Bun.sleepSync(50);
  for (const d of w.dirs) {
    try { if (existsSync(d)) rmSync(d, { recursive: true, force: true }); } catch { /* supervised bounded-root cleanup */ }
  }
}

function toolsFor(w: World, provider: EmbeddingProvider | null = null): ReturnType<typeof createOpenCodeTools> {
  return createOpenCodeTools({
    db: w.localDb, readDb: w.localDb, embeddingProvider: provider, sessionManager: w.sessions,
    federationDb: w.fedDb, projectPath: w.localDir, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
  });
}

function toolCtx(w: World, messageID: string) {
  return {
    sessionID: SESSION, messageID, agent: 'build', directory: w.localDir, worktree: w.localDir,
    abort: new AbortController().signal, metadata: () => {}, ask: async () => {},
  };
}

/** What the search returns as an object, before the tool performs retrieval-credit writes. */
async function objectFor(w: World, args: Record<string, unknown>, provider: EmbeddingProvider | null = null): Promise<object> {
  const sessionIndex = w.sessions.getOrCreateSession(w.localDb, SESSION, w.localDir, 'build').context.session_index;
  return hybridSearch(
    w.localDb, args as unknown as SearchInput, provider,
    { session_index: sessionIndex, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID },
    undefined, w.fedDb, CONFIG_DEFAULTS, new Map(),
  );
}

/**
 * CP-stm-099: the page the tool presents for the same call — the same raw search, presented with the default
 * budget and threshold and the tool's own `search_ref` (a fresh UUID per call, so it is taken from the tool's text).
 */
async function presentedFor(w: World, args: Record<string, unknown>, searchRef: unknown, extra: Record<string, unknown> = {}, provider: EmbeddingProvider | null = null, meaningCueClause?: string): Promise<object> {
  const sessionIndex = w.sessions.getOrCreateSession(w.localDb, SESSION, w.localDir, 'build').context.session_index;
  const observation: SearchCallObservation = { family: 'b2c', route: null, targets: [] };
  const facts = new Map<string, EntryPresentationFacts>();
  const raw = await hybridSearch(
    w.localDb, args as unknown as SearchInput, provider,
    { session_index: sessionIndex, current_phase: null, project_id: LOCAL_ID, project_uuid: LOCAL_UUID },
    undefined, w.fedDb, CONFIG_DEFAULTS, new Map(), undefined, observation, facts,
  );
  return presentSearchPage({ ...raw, ...extra } as never, {
    query: typeof args.query === 'string' ? args.query : '', route: observation.route, offset: 0, facts,
    budget: CONFIG_DEFAULTS.read_output_max_bytes, fullMax: CONFIG_DEFAULTS.read_full_text_max_bytes,
    searchRef: typeof searchRef === 'string' ? searchRef : undefined,
    // CP-stm-106 G1 (§2.3.3): the tool composes a words-only page's meaning cue through this seam.
    ...(meaningCueClause ? { noteClauses: () => ({ meaning_cue: meaningCueClause }) } : {}),
  }).value;
}

describe('CP081 D — the native sams_search tool returns the new text for every route; everything else is unchanged', () => {
  let w: World;
  // The embedding-health realm state is process-global; start every test from a healthy realm.
  beforeEach(async () => { resetEmbeddingHealthForTests(); w = await buildWorld(); });
  afterEach(() => { disposeWorld(w); resetEmbeddingHealthForTests(); });

  type Parsed = { results: Array<Record<string, unknown>>; total_matches: number } & Record<string, unknown>;

  /**
   * Runs the search as an object (read-only), then the tool, and checks the tool's text: the layout, and that it
   * parses to exactly what `JSON.stringify` of the presented page (CP-stm-099) would have printed — the same rows,
   * order and counts as the direct object, every row shown. Returns the text and its parse.
   */
  async function expectNewText(args: Record<string, unknown>, label: string): Promise<{ text: string; parsed: Parsed }> {
    const direct = await objectFor(w, args) as Parsed;
    const text = await toolsFor(w).sams_search.execute(args as never, toolCtx(w, `msg_${label}`) as never);
    expect({ label, problems: layoutProblems(text) }).toEqual({ label, problems: [] });
    const parsed = JSON.parse(text) as Parsed;
    expect(parsed.search_ref).toMatch(new RegExp(`^${LOCAL_UUID}/[0-9a-f-]{36}$`));
    expect({ label, parsed }).toEqual({ label, parsed: today(await presentedFor(w, args, parsed.search_ref)) as Parsed });
    // The presentation changes no row's identity, order or count.
    expect(parsed.results.map(r => r.entry_id)).toEqual(direct.results.map(r => r.entry_id));
    expect(parsed.total_matches).toBe(direct.total_matches);
    return { text, parsed };
  }

  test('a local query', async () => {
    const { text, parsed } = await expectNewText({ query: TERM }, 'local');
    expect(parsed.results.length).toBeGreaterThanOrEqual(2); // non-vacuity: the search answered
    expect(new Set(parsed.results.map(r => r.project_id))).toEqual(new Set([LOCAL_ID]));
    expect(text.split('\n')[0].startsWith(`{"total_matches":${parsed.total_matches},"page":`)).toBe(true);
    expect(text.split('\n')).toHaveLength(parsed.results.length + 4);
  });

  test('a cross-project query: rows of both projects, merged', async () => {
    const { parsed } = await expectNewText({ query: TERM, cross_project: true }, 'cross');
    expect(new Set(parsed.results.map(r => r.project_id))).toEqual(new Set([LOCAL_ID, REMOTE_UUID]));
  });

  test('a metadata-only call: no query, no scores', async () => {
    const { parsed } = await expectNewText({ section: 'dye' }, 'metadata');
    expect(parsed.results.length).toBe(3);
    expect(parsed.results.every(r => !('score' in r))).toBe(true);
  });

  test('a positive ID lookup: the active entry alone, and the invalidated entry with its C5 fields', async () => {
    const active = await expectNewText({ query: `${LOCAL_NAME}:${seqOf(w.activeId)}` }, 'id-active');
    expect(active.parsed.results.map(r => r.entry_id)).toEqual([w.activeId]);
    expect(active.parsed.total_matches).toBe(1);
    expect(active.parsed.results[0].epistemic_status).toBeDefined();
    expect('invalid_at' in active.parsed.results[0]).toBe(false);

    const old = await expectNewText({ query: `${LOCAL_NAME}:${seqOf(w.oldId)}` }, 'id-old');
    expect(old.parsed.results.map(r => r.entry_id)).toEqual([w.oldId]);
    expect(old.parsed.results[0].invalid_at).toEqual(expect.any(String));
    expect(old.parsed.results[0].superseded_by).toBe(w.tipId);
    expect(old.parsed.results[0].epistemic_status).toBe('superseded');
  });

  test('an empty result is the counts line, the opener and the two closing lines', async () => {
    const { text, parsed } = await expectNewText({ query: 'qzxwvu' }, 'empty');
    expect(parsed.results).toEqual([]);
    expect(text).toBe(`{"total_matches":0,"page":"no matching results","next_offset":null,"search_ref":${JSON.stringify(parsed.search_ref)},\n"results": [\n]\n}`);
  });

  test('a degraded semantic search carries its annotation on the first line', async () => {
    const provider = new LocalUnavailableEmbeddingProvider();
    const text = await toolsFor(w, provider).sams_search.execute({ query: TERM } as never, toolCtx(w, 'msg_degraded') as never);
    expect(layoutProblems(text)).toEqual([]);
    const annotation = { reason: 'broker_composition_refused', scope: 'local_project' };
    expect(text.split('\n')[0]).toContain(`"semantic_unavailable":${JSON.stringify(annotation)}`);
    const ref = (JSON.parse(text) as { search_ref: string }).search_ref;
    // CP-stm-106 G1 (§2.3.3): the degraded page also carries the composed words-only meaning cue as its note.
    expect(JSON.parse(text)).toEqual(today(await presentedFor(w, { query: TERM }, ref, { semantic_unavailable: annotation }, provider,
      meaningCue({ semantic_unavailable: annotation }))));
    expect((JSON.parse(text) as { results: unknown[] }).results.length).toBeGreaterThan(0);
  });

  test('errors and unrelated tools keep single-line JSON; file_search now has the shared layout', async () => {
    const tools = toolsFor(w);
    const ctx = toolCtx(w, 'msg_other');
    const error = await tools.sams_search.execute({ since: 'last week' } as never, ctx as never);
    expect(error.includes('\n')).toBe(false);
    expect(JSON.parse(error).error).toContain('since');
    expect(error).toBe(JSON.stringify(JSON.parse(error)));

    // CP-stm-099 Part B: sams_get_state has the lined layout (one entry per line); the parsed result is unchanged.
    const got = await tools.sams_get_state.execute({ entry_ids: [w.activeId] } as never, ctx as never);
    expect(got.split('\n')).toEqual(['{', '"entries": [', JSON.stringify(JSON.parse(got).entries[0]), ']', '}']);
    expect(JSON.parse(got).entries[0].entry_id).toBe(w.activeId);

    const files = await tools.file_search.execute({ query: 'anything' } as never, ctx as never);
    expect(layoutProblems(files)).toEqual([]); // CP-stm-083 fix A explicitly adopts the shared layout.
    // CP-stm-111: this world's file source was never published ready (legacy rows), so the page discloses it.
    expect(JSON.parse(files)).toEqual({ results: [], total_matches: 0, truncated: false,
      file_index: expect.objectContaining({ phase: 'pending', legacy_layout: true }) });
  });
});

describe('CP081 D — the MCP definition scaffold: the handler still returns the result object, and the shared formatter renders it', () => {
  let w: World;
  beforeEach(async () => { resetEmbeddingHealthForTests(); w = await buildWorld(); });
  afterEach(() => { disposeWorld(w); resetEmbeddingHealthForTests(); });

  test('sams_search.handler returns an object (SAMS implements no MCP transport); the formatter renders it with the same layout and the same JSON', async () => {
    const context = w.sessions.getOrCreateSession(w.localDb, SESSION, w.localDir, 'build').context;
    const tool = createMCPTools({
      db: w.localDb, readDb: w.localDb, embeddingProvider: null, sessionContext: context,
      federationDb: w.fedDb, projectId: LOCAL_ID, resolvedConfig: CONFIG_DEFAULTS,
    }).find(t => t.name === 'sams_search')!;
    const result = await tool.handler({ query: TERM, cross_project: true });
    expect(typeof result).toBe('object');
    expect((result as { search_ref?: string }).search_ref).toMatch(/\/[0-9a-f-]{36}$/); // CP-stm-099: the presented page
    const rows = (result as { results: Array<{ project_id: string }> }).results;
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(new Set(rows.map(r => r.project_id))).toEqual(new Set([LOCAL_ID, REMOTE_UUID]));

    const text = formatSearchOutputText(result as object);
    expect(layoutProblems(text)).toEqual([]);
    expect(JSON.parse(text)).toEqual(today(result));
  });
});

// CP-stm-083 fix A changes whitespace/layout only, on the native file-search boundary.
function seedFile(db: Database, path: string, content: string): void {
  const manifest = db.query<{ id: number }, [string]>(`INSERT INTO project_file_manifest
    (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
    VALUES (?,'fixture',0,0,'markdown','project_file','project','indexed') RETURNING id`).get(path)!;
  db.query(`INSERT INTO project_files
    (file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end,embedding_status)
    VALUES (?,?,'fixture',0,?,'File heading',1,2,'complete')`).run(manifest.id, path, content);
}

async function fileObjectFor(w: World, args: FileSearchParams, provider: EmbeddingProvider | null = null) {
  return executeFileSearchAsync(w.localDb, args, provider,
    { project_id: LOCAL_ID, project_uuid: LOCAL_UUID, root: w.localDir }, w.fedDb, CONFIG_DEFAULTS);
}

describe('CP083 fix A — native file_search: counts/sources first, one row per line, unchanged parsed JSON', () => {
  let w: World;
  beforeEach(async () => {
    resetEmbeddingHealthForTests(); w = await buildWorld();
    seedFile(w.localDb, 'docs/local-1.md', `${TERM} first local file\nquoted "text" and unicode 漢字`);
    seedFile(w.localDb, 'docs/local-2.md', `${TERM} second local file`);
    seedFile(w.remoteDb, 'docs/remote-1.md', `${TERM} first remote file`);
    seedFile(w.remoteDb, 'docs/remote-2.md', `${TERM} second remote file`);
  });
  afterEach(() => { disposeWorld(w); resetEmbeddingHealthForTests(); });

  async function expectFileText(args: FileSearchParams, provider: EmbeddingProvider | null = null) {
    const value = await fileObjectFor(w, args, provider);
    const text = await toolsFor(w, provider).file_search.execute(args as never, toolCtx(w, 'file-layout') as never);
    const parsed = JSON.parse(text);
    expect(layoutProblems(text)).toEqual([]);
    const lines = text.split('\n');
    expect(lines).toHaveLength(parsed.results.length + 4);
    expect(JSON.parse(lines[0].replace(/,$/, '') + '}')).toEqual(
      Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== 'results')));
    expect(lines.slice(2, -2)).toEqual(parsed.results.map((row: unknown, i: number) =>
      JSON.stringify(row) + (i < parsed.results.length - 1 ? ',' : '')));
    // The former one-line serialization is valid/equal JSON but fails this same layout oracle.
    expect(layoutProblems(JSON.stringify(parsed)).length).toBeGreaterThan(0);
    return { value, text, parsed };
  }

  test('local file rows parse exactly like the former JSON.stringify; counts/truncated are on the first line', async () => {
    const { value, text, parsed } = await expectFileText({ query: TERM, max_results: 1 });
    expect(parsed).toEqual(today(value));
    expect(parsed.results).toHaveLength(1);
    expect(parsed.total_matches).toBe(2); expect(parsed.truncated).toBe(true);
    // CP-stm-111: the file-source disclosure joins the header (this world's legacy rows were never published ready).
    expect(text.split('\n')[0]).toStartWith('{"total_matches":2,"truncated":true,"file_index":{"phase":"pending","legacy_layout":true,');
    expect(parsed).not.toHaveProperty('sources');
  });

  test('cross-project file JSON content is unchanged and the first line carries counts/truncated/sources', async () => {
    const { value, text, parsed } = await expectFileText({ query: TERM, cross_project: true, max_results: 3 });
    expect(parsed).toEqual(today(value)); expect(parsed.results).toHaveLength(3);
    expect(parsed.total_matches).toBe(4); expect(parsed.truncated).toBe(true);
    expect(new Set(parsed.results.map((row: { project_id: string }) => row.project_id))).toEqual(new Set([LOCAL_ID, REMOTE_UUID]));
    const head = JSON.parse(text.split('\n')[0].replace(/,$/, '') + '}');
    expect(head).toEqual({ total_matches: 4, truncated: true, sources: value.sources });
  });

  test('semantic_unavailable joins sources/counts in the header without rewriting any file row', async () => {
    const provider = new LocalUnavailableEmbeddingProvider();
    const { value, text, parsed } = await expectFileText({ query: TERM, cross_project: true }, provider);
    const annotation = { reason: 'broker_composition_refused', scope: 'local_project' };
    // CP-stm-106 G1 (§2.3.3): the words-only file page carries the composed meaning cue as its note.
    expect(parsed).toEqual(today({ ...value, semantic_unavailable: annotation, note: meaningCue({ semantic_unavailable: annotation }) }));
    expect(text.split('\n')[0]).toContain(`"semantic_unavailable":${JSON.stringify(annotation)}`);
    expect(text.split('\n')[0]).toContain('"sources"');
  });

  test('native file error JSON remains the exact one-line error object', async () => {
    const provider: EmbeddingProvider = { dimensions: 768, modelId: 'file-format-fault',
      embedQuery: async () => { throw new Error('file-format-query-inference-fault'); },
      // CP-stm-106 G1: queries are embedded only through embedQueryAttributed, so the inference fault is thrown there.
      embedQueryAttributed: async () => { throw new Error('file-format-query-inference-fault'); },
      embedDocument: async () => null };
    await expect(fileObjectFor(w, { query: TERM }, provider)).rejects.toThrow('file-format-query-inference-fault');
    const text = await toolsFor(w, provider).file_search.execute({ query: TERM } as never, toolCtx(w, 'file-error') as never);
    expect(text).toBe(JSON.stringify({ error: 'file-format-query-inference-fault' }));
    expect(text.split('\n')).toHaveLength(1);
  });

  test('the MCP file scaffold still returns the identical object, not formatted native text', async () => {
    const args = { query: TERM, cross_project: true, max_results: 3 };
    const expected = await fileObjectFor(w, args);
    const bridge = createMCPTools({ db: w.localDb, readDb: w.localDb, embeddingProvider: null,
      federationDb: w.fedDb, projectId: LOCAL_ID, projectPath: w.localDir, resolvedConfig: CONFIG_DEFAULTS })
      .find(tool => tool.name === 'file_search')!;
    const got = await bridge.handler(args);
    expect(typeof got).toBe('object'); expect(got).toEqual(expected);
    const text = await toolsFor(w).file_search.execute(args as never, toolCtx(w, 'file-object') as never);
    expect(JSON.parse(text)).toEqual(today(got));
  });

  test('an actual over-limit native file page keeps its sources/counts and fitting rows under the existing head oracle', async () => {
    w.localDb.exec('DELETE FROM project_files'); w.remoteDb.exec('DELETE FROM project_files');
    for (const [db, label] of [[w.localDb, 'local'], [w.remoteDb, 'remote']] as const)
      for (let i = 0; i < 2; i++) seedFile(db, `big/${label}-${i}.md`, `${TERM} ${'x'.repeat(20000)}`);
    const { value, text, parsed } = await expectFileText({ query: TERM, cross_project: true, max_results: 4 });
    // CP-stm-099 Part E: the over-limit page is now presented within the budget — every row, in rank order, the
    // higher-ranked chunks whole and the rest by location — instead of being cut by the host after the rows that fit.
    expect(Buffer.byteLength(formatSearchOutputText(value as object), 'utf-8')).toBeGreaterThan(MAX_BYTES);
    expect(parsed).toEqual(today(presentFileSearchPage(value as never, { budget: CONFIG_DEFAULTS.read_output_max_bytes }).value));
    expect(parsed.results).toHaveLength(4);
    expect(parsed.results.map((r: { file_path: string }) => r.file_path)).toEqual((value as { results: Array<{ file_path: string }> }).results.map(r => r.file_path));
    expect(parsed.results.map((r: { shown?: string }) => r.shown ?? 'whole')).toEqual(['whole', 'whole', 'location', 'location']);
    expect(Buffer.byteLength(text, 'utf-8')).toBeLessThanOrEqual(CONFIG_DEFAULTS.read_output_max_bytes);
    const preview = headPreview(text);
    expect(preview.truncated).toBe(false);
    // Control: the unpresented page under the same host rule keeps only the rows that fit.
    const unpresented = headPreview(formatSearchOutputText(value as object));
    expect(unpresented.truncated).toBe(true); expect(unpresented.keptLines - 2).toBeLessThan(4);
    expect(headPreview(JSON.stringify(parsed)).keptLines).toBe(1); // one line, within the limit: nothing is lost either way now
  });
});
