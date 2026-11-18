/**
 * CP-stm-099 Part 0 (§3.2–3.3; gates G0-1, G0-2): the lined formatter and the output fitter.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:17-05:00
 *
 * The fitter returns a lined result unchanged when it fits the budget and the host's 2,000 lines; otherwise one part:
 * a first line naming its bytes, the items it overlaps and the exact next call, then the bytes. Following
 * `continue_with` reproduces the result byte for byte; a prefix check code restarts, visibly, when delivered bytes
 * changed. Every property here is checked against the result itself, not by re-running the fitter.
 * Edited by: Partner-Opus 2026-10-24T02:31-05:00 - prompt-craft A3/A4/A12: one opaque output_cursor; the composed note.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DEFAULTS, resolveConfig, writeEffectiveConfigSnapshot } from '../../src/plugin/config.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';
import { formatLinedArray, formatLinedOutput, formatSearchOutputText } from '../../src/plugin/search-output.js';
import {
  READ_HOW_ENTRIES, READ_NOTE_CLAUSE_ORDER, READ_NOTE_SEARCH, READ_RESTART_NOTE_CHANGED, READ_RESTART_NOTE_CURSOR, composeReadNote, cutPoint,
  describeItems, fitToolOutput, formatOutputCursor, insideJsonEscape, itemRanges, lineCount, outputFingerprint, parseOutputCursor, utf8Length,
} from '../../src/plugin/read-output.js';

const enc = new TextEncoder();
type Head = { bytes: string; complete: boolean; how?: string; continue_with: Record<string, unknown> | null; restarted?: boolean; note?: string;
  error?: string; [key: string]: unknown };
const head = (text: string): Head => JSON.parse(text.slice(0, text.indexOf('\n') < 0 ? undefined : text.indexOf('\n'))).output_part;
const body = (text: string) => text.slice(text.indexOf('\n') + 1);

/** Follow continue_with from offset 0 against a (possibly changing) source; return the parts and the concatenation. */
function follow(source: () => string, budget: number, args: Record<string, unknown> = { entry_ids: ['x'] }, describe?: Parameters<typeof fitToolOutput>[1]['describe']) {
  const parts: string[] = [];
  let call: Record<string, unknown> = { ...args };
  for (let i = 0; i < 10_000; i++) {
    const { output_cursor, ...rest } = call;
    const fit = fitToolOutput(source(), { budget, args: rest, outputCursor: output_cursor, describe, how: READ_HOW_ENTRIES });
    parts.push(fit.text);
    if (fit.part === null || fit.refused) break;
    const h = head(fit.text);
    if (h.continue_with === null) break;
    call = h.continue_with;
  }
  return { parts, joined: parts.length === 1 && !parts[0].startsWith('{"output_part"') ? parts[0] : parts.map(body).join('') };
}

describe('CP-099 Part 0 — formatLinedOutput / formatLinedArray (§3.2)', () => {
  const fixtures: object[] = [
    { results: [], total_matches: 0 }, { results: [] }, { total_matches: 2, results: [{ a: 1 }, { b: 'x\ny' }] },
    { results: [undefined, { c: '漢字😀' }, null], sources: { mode: 'all' } }, { when: new Date(0), nan: NaN, results: [() => 1, { d: 2 }] },
  ];
  test("with ['results'] it is byte-identical to the unchanged adapter on the adapter's fixtures and fallbacks", () => {
    for (const value of fixtures) expect(formatLinedOutput(value, ['results'])).toBe(formatSearchOutputText(value));
    class K { results = [1]; }
    for (const odd of [[1, 2], new K(), { results: 'no' }, { toJSON: () => ({ results: [] }), results: [] }])
      expect(formatLinedOutput(odd, ['results'])).toBe(formatSearchOutputText(odd as object));
  });
  test('a get_state result: line 1 the other members, one entry per line; JSON-equal; an empty list still opens and closes', () => {
    const value = { legacy_counters: 'note', entries: [{ entry_id: 'p:1', content: 'a\nb "q" 漢字' }, { entry_id: 'p:2', error: 'Entry not found' }] };
    const text = formatLinedOutput(value, ['entries']);
    expect(text.split('\n')).toEqual(['{"legacy_counters":"note",', '"entries": [', JSON.stringify(value.entries[0]) + ',', JSON.stringify(value.entries[1]), ']', '}']);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(value)));
    expect(formatLinedOutput({ entries: [] }, ['entries'])).toBe('{\n"entries": [\n]\n}');
  });
  test("two-key path: a stale envelope around an object result; array data and non-plain data fall back", () => {
    const value = { warning: 'w', stale_session_pipeline: true, data: { index_scope: 'x', results: [{ s: 1 }, { s: 2 }] } };
    const text = formatLinedOutput(value, ['data', 'results']);
    expect(text.split('\n')).toEqual(['{"warning":"w","stale_session_pipeline":true,"data":{"index_scope":"x",', '"results": [', '{"s":1},', '{"s":2}', ']', '}', '}']);
    expect(JSON.parse(text)).toEqual(value);
    expect(formatLinedOutput({ data: [1] }, ['data', 'results'])).toBe(JSON.stringify({ data: [1] }));
    expect(formatLinedOutput({ data: [{ m: 1 }, { m: 2 }], warning: 'w' }, ['data'])).toBe('{"warning":"w",\n"data": [\n{"m":1},\n{"m":2}\n]\n}');
  });
  test('formatLinedArray: [, one element per line, ]; undefined elements become null; JSON-equal', () => {
    const rows = [{ m: 1 }, undefined, { m: '😀' }];
    expect(formatLinedArray(rows)).toBe('[\n{"m":1},\nnull,\n{"m":"😀"}\n]');
    expect(JSON.parse(formatLinedArray(rows))).toEqual(JSON.parse(JSON.stringify(rows)));
    expect(formatLinedArray([])).toBe('[\n]');
  });
});

describe('CP-099 Part 0 — fitToolOutput (§3.3; G0-1, G0-2)', () => {
  const big = (n: number, size: number) => formatLinedOutput({ entries: Array.from({ length: n }, (_, i) => ({ entry_id: `p:${i}`, content: `${i} ` + 'é漢x'.repeat(size) })) }, ['entries']);
  test('fits: returned unchanged, no part line', () => {
    const text = big(3, 10);
    expect(fitToolOutput(text, { budget: 49_152, args: {} })).toEqual({ text, part: null });
  });
  test('every part is within the budget and 2,000 lines; concatenation reproduces the text byte for byte; complete is second', () => {
    for (const [n, size, budget] of [[5, 6000, 49_152], [40, 900, 8_192], [1, 40_000, 8_192], [3, 30_000, 49_152]] as const) {
      const text = big(n, size);
      const { parts, joined } = follow(() => text, budget);
      expect(parts.length).toBeGreaterThan(1);
      expect(joined).toBe(text);
      for (const [i, p] of parts.entries()) {
        expect(utf8Length(p)).toBeLessThanOrEqual(budget);
        expect(lineCount(p)).toBeLessThanOrEqual(2000);
        expect(Object.keys(head(p)).slice(0, 2)).toEqual(['bytes', 'complete']);
        expect(head(p).complete).toBe(i === parts.length - 1);
        expect('how' in head(p)).toBe(i < parts.length - 1);
      }
      expect(JSON.parse(joined)).toEqual(JSON.parse(text));
    }
  });
  test('a value small in bytes but over 2,000 lines is paged; each part, header included, has at most 2,000 lines', () => {
    const text = formatLinedArray(Array.from({ length: 2104 }, (_, i) => i));
    expect(utf8Length(text)).toBeLessThan(49_152);
    const { parts, joined } = follow(() => text, 49_152);
    expect(parts.length).toBe(2);
    for (const p of parts) expect(lineCount(p)).toBeLessThanOrEqual(2000);
    expect(joined).toBe(text);
  });
  test('prefix check: an after-prefix change continues; an in-prefix change restarts with the note; an unrecognised cursor restarts', () => {
    const v1 = big(4, 6000);
    const first = fitToolOutput(v1, { budget: 49_152, args: { entry_ids: ['a'] } });
    const cw = head(first.text).continue_with!;
    const delivered = first.part!.end;
    const after = v1.slice(0, v1.length - 20) + 'Z'.repeat(20);
    expect(utf8Length(after.slice(0, 0))).toBe(0);
    expect(Object.keys(cw)).toEqual(['entry_ids', 'output_cursor']);
    expect(cw.output_cursor).toBe(formatOutputCursor(delivered, outputFingerprint(enc.encode(v1).subarray(0, delivered))));
    const cont = fitToolOutput(after, { budget: 49_152, args: { entry_ids: ['a'] }, outputCursor: cw.output_cursor });
    expect(cont.part!.start).toBe(delivered); expect(cont.part!.restarted).toBe(false);
    const before = 'Q' + v1.slice(1);
    const restart = fitToolOutput(before, { budget: 49_152, args: { entry_ids: ['a'] }, outputCursor: cw.output_cursor });
    expect(restart.part!.start).toBe(0); expect(head(restart.text)).toMatchObject({ restarted: true, note: READ_RESTART_NOTE_CHANGED });
    const unchecked = fitToolOutput(v1, { budget: 49_152, args: {}, outputCursor: String(delivered) });
    expect(head(unchecked.text)).toMatchObject({ restarted: true, note: READ_RESTART_NOTE_CURSOR });
    expect(unchecked.part).toMatchObject({ start: 0, restarted: true, cursorOffset: null, cursorFingerprint: null });
    expect(cont.part).toMatchObject({ cursorOffset: delivered, cursorFingerprint: (cw.output_cursor as string).split(':')[1] });
    // A restart into a result that now fits still shows the note (and is the whole result).
    const small = big(1, 5);
    const r2 = fitToolOutput(small, { budget: 49_152, args: {}, outputCursor: '9999:deadbeefdeadbeef' });
    expect(head(r2.text)).toMatchObject({ restarted: true, complete: true, continue_with: null });
    expect(body(r2.text)).toBe(small);
  });
  test('cursor: absent starts at 0; anything this format does not emit restarts visibly; past the end is clamped; mid-character moves forward', () => {
    const text = big(4, 6000);
    for (const absent of [undefined, null]) expect(fitToolOutput(text, { budget: 49_152, args: {}, outputCursor: absent }).part).toMatchObject({ start: 0, restarted: false });
    for (const bad of [NaN, 12, '12', '-5:0123456789abcdef', '1.5:0123456789abcdef', '12:0123456789ABCDEF', '12:0123', ':0123456789abcdef', '1234567890123456:0123456789abcdef', { o: 1 }]) {
      expect(parseOutputCursor(bad)).toBe('unrecognised');
      const r = fitToolOutput(text, { budget: 49_152, args: {}, outputCursor: bad });
      expect(r.part).toMatchObject({ start: 0, restarted: true }); expect(head(r.text).note).toBe(READ_RESTART_NOTE_CURSOR);
    }
    expect(parseOutputCursor('48576:ae068f06d1d65c47')).toEqual({ offset: 48_576, fingerprint: 'ae068f06d1d65c47' });
    const buf = enc.encode(text);
    let mid = 30_000; while ((buf[mid] & 0xc0) !== 0x80) mid++;
    const fp = (o: number) => outputFingerprint(buf.subarray(0, o));
    let next = mid; while ((buf[next] & 0xc0) === 0x80) next++;
    const r = fitToolOutput(text, { budget: 49_152, args: {}, outputCursor: formatOutputCursor(mid, fp(next)) });
    expect(r.part!.start).toBe(next); expect(r.part!.restarted).toBe(false);
    const end = fitToolOutput(text, { budget: 49_152, args: {}, outputCursor: formatOutputCursor(buf.length + 100, fp(buf.length)) });
    expect(end.part).toMatchObject({ start: buf.length, end: buf.length }); expect(head(end.text).complete).toBe(true);
  });
  test('JSON escapes: a cut right after a complete \\u escape is legal; strictly inside one is not', () => {
    const buf = enc.encode('"ab\\u00e9cd\\\\\\"x"');
    expect(insideJsonEscape(buf, 0, 4)).toBe(true);   // after the backslash
    expect(insideJsonEscape(buf, 0, 6)).toBe(true);   // inside \u00
    expect(insideJsonEscape(buf, 0, 9)).toBe(false);  // right after \u00e9
    expect(insideJsonEscape(buf, 0, 12)).toBe(true);  // after the first backslash of the run (odd)
    expect(insideJsonEscape(buf, 0, 13)).toBe(false); // after an even run
    expect(insideJsonEscape(buf, 0, 14)).toBe(true);  // after an odd run of three
    const s = enc.encode('x'.repeat(100) + '\\u00e9' + 'y'.repeat(100));
    for (let b = 96; b <= 108; b++) { const e = cutPoint(s, 0, b, 10); expect(insideJsonEscape(s, 0, e)).toBe(false); }
  });
  test('header refusal only when a minimal part cannot fit: 400 echoed IDs at 8,192 refuse; 30 at 8,192 and 200 at 49,152 deliver', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `ce0182a2-5f0f-46a0-b1e6-f595542ca501:${1000 + i}`);
    const value = (n: number) => formatLinedOutput({ entries: ids(n).map(id => ({ entry_id: id, content: 'z'.repeat(400) })) }, ['entries']);
    const ranges = (t: string) => itemRanges(t, 1);
    const refuse = value(400);
    const r = fitToolOutput(refuse, { budget: 8_192, args: { entry_ids: ids(400) }, describe: describeItems(ranges(refuse), i => ({ entry_id: ids(400)[i] }), 'entries') });
    expect(r.refused).toBe(true); expect(head(r.text).error).toContain('request fewer items');
    for (const [n, budget] of [[30, 8_192], [200, 49_152]] as const) {
      const t = value(n);
      const { parts, joined } = follow(() => t, budget, { entry_ids: ids(n) }, describeItems(ranges(t), i => ({ entry_id: ids(n)[i] }), 'entries'));
      expect(joined).toBe(t);
      for (const p of parts) expect(utf8Length(p)).toBeLessThanOrEqual(budget);
    }
  });
  test('describe lists only the overlapping items with here, plus earlier/later counts', () => {
    const text = big(6, 6000);
    const r = itemRanges(text, 1);
    const { parts } = follow(() => text, 20_000, {}, describeItems(r, i => ({ i }), 'entries'));
    const heads = parts.map(head);
    const firstListed = heads[0].entries as Array<{ i: number; here: string }>;
    expect(firstListed[0].i).toBe(0); expect('entries_earlier' in heads[0]).toBe(false);
    expect(heads[0].entries_later).toBe(6 - firstListed.length);
    expect(heads[1].entries_earlier ?? 0).toBe(firstListed.filter(x => x.here === 'whole').length);
    const all = heads.flatMap(h => (h.entries as Array<{ i: number; here: string }>));
    for (let i = 0; i < 6; i++) {
      const seen = all.filter(x => x.i === i).map(x => x.here);
      expect(seen[0] === 'whole' || seen[0] === 'begins').toBe(true);
      expect(seen.at(-1) === 'whole' || seen.at(-1) === 'ends').toBe(true);
    }
  });
});

describe('CP-099 Part 0 — the two settings (§3.6)', () => {
  test('defaults; bounds clamp; the effective-config snapshot includes them; DEFAULT_SAMS_JSON and the frozen legacy keys do not', () => {
    expect(CONFIG_DEFAULTS.read_output_max_bytes).toBe(49_152);
    expect(CONFIG_DEFAULTS.read_full_text_max_bytes).toBe(16_384);
    const dir = createIsolatedTestDir('cp099-config-');
    try {
      mkdirSync(join(dir, 'opencode'), { recursive: true });
      mkdirSync(join(dir, 'project'), { recursive: true });
      const env = { XDG_CONFIG_HOME: dir, OPENCODE_CONFIG_DIR: join(dir, 'opencode'), HOME: dir, APPDATA: dir } as NodeJS.ProcessEnv;
      for (const [given, out, fullGiven, fullOut] of [[100, 8_192, -5, 0], [2_000_000, 1_048_576, 2_000_000, 1_048_576], [30_000.7, 30_000, 4_096.9, 4_096], ['x', 49_152, null, 16_384]] as const) {
        writeFileSync(join(dir, 'opencode', 'sams.json'), JSON.stringify({ read_output_max_bytes: given, read_full_text_max_bytes: fullGiven }));
        const config = resolveConfig(join(dir, 'project'), env);
        expect([config.read_output_max_bytes, config.read_full_text_max_bytes]).toEqual([out, fullOut]);
      }
      const db = new Database(':memory:');
      writeEffectiveConfigSnapshot(db, CONFIG_DEFAULTS);
      const keys = db.query<{ key: string; value: string }, []>("SELECT key, value FROM effective_config_snapshot WHERE key LIKE 'read_%' ORDER BY key").all();
      expect(keys).toEqual([{ key: 'read_full_text_max_bytes', value: '16384' }, { key: 'read_output_max_bytes', value: '49152' }]);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
describe('CP-099 audit finding 4: titles and headings are clipped by one bounded prefix walk', () => {
  const exact = (s: string) => enc.encode(s).length;
  test('ASCII, CJK and astral text at the 80- and 200-byte limits keep whole code points and end with the ellipsis', async () => {
    const { clipTitle } = await import('../../src/plugin/read-output.js');
    const { fileLocationRow } = await import('../../src/plugin/file-search-page.js');
    const heading = (s: string) => fileLocationRow({ project_id: 'p', file_path: 'f.md', section_heading: s, line_start: 1, line_end: 2 } as never).section_heading as string;
    expect(clipTitle('x'.repeat(80))).toBe('x'.repeat(80));
    expect(clipTitle('x'.repeat(81))).toBe('x'.repeat(77) + '\u2026');
    expect(clipTitle('\u6f22'.repeat(27))).toBe('\u6f22'.repeat(25) + '\u2026'); // 81 bytes -> 75 + 3
    expect(clipTitle('a' + '\u{1F600}'.repeat(20))).toBe('a' + '\u{1F600}'.repeat(19) + '\u2026'); // never half a pair
    expect(heading('y'.repeat(200))).toBe('y'.repeat(200));
    expect(heading('y'.repeat(201))).toBe('y'.repeat(197) + '\u2026');
    expect(heading('\u6f22'.repeat(67))).toBe('\u6f22'.repeat(65) + '\u2026');
    for (const s of [clipTitle('\u{1F600}'.repeat(30)), heading('\u{1F600}'.repeat(60))]) {
      expect(s.endsWith('\u2026')).toBe(true);
      expect(/[\uD800-\uDBFF]\u2026$/.test(s)).toBe(false);
    }
    expect(exact(clipTitle('\u6f22'.repeat(1000)))).toBeLessThanOrEqual(80);
    expect(exact(heading('\u6f22'.repeat(1000)))).toBeLessThanOrEqual(200);
  });

  test('a 300 KB multibyte heading clips in a bounded walk (the tail-trimming clippers took about 0.6 s)', async () => {
    const { clipTitle } = await import('../../src/plugin/read-output.js');
    const { fileLocationRow } = await import('../../src/plugin/file-search-page.js');
    const big = '\u6f22'.repeat(100_000);
    const t0 = performance.now();
    const title = clipTitle(big);
    const head2 = fileLocationRow({ project_id: 'p', file_path: 'f.md', section_heading: big, line_start: 1, line_end: 2 } as never).section_heading as string;
    const ms = performance.now() - t0;
    expect(exact(title)).toBe(78);
    expect(exact(head2)).toBe(198);
    expect(ms).toBeLessThan(50);
  });
});

describe('CP-099 X3 - composeReadNote: one line-1 note from clauses in a fixed order', () => {
  test('present clauses join in READ_NOTE_CLAUSE_ORDER with one space; empty or absent clauses are skipped; none gives undefined', () => {
    // CP-stm-128 §3.5 item 6: the `links` clause follows CP-100's clauses (their text and order unchanged).
    expect(READ_NOTE_CLAUSE_ORDER).toEqual(['partial_rows', 'cited_currency', 'unverified_currency', 'links', 'meaning_cue']);
    expect(composeReadNote({})).toBeUndefined();
    expect(composeReadNote({ partial_rows: undefined, cited_currency: '' })).toBeUndefined();
    expect(composeReadNote({ partial_rows: READ_NOTE_SEARCH })).toBe(READ_NOTE_SEARCH);
    expect(composeReadNote({ meaning_cue: 'M.', cited_currency: 'C.', partial_rows: 'P.', unverified_currency: 'U.' })).toBe('P. C. U. M.');
    expect(composeReadNote({ meaning_cue: 'M.', cited_currency: 'C.' })).toBe('C. M.');
    expect(composeReadNote({ meaning_cue: 'M.', links: 'L.', unverified_currency: 'U.' })).toBe('U. L. M.');
  });
});
