/**
 * CP-stm-128 stage 5, A10 and A12: `sams_links` through its tool handler (and `followLinks` where a limit is injected).
 * Planted corpora on the migrated writer fixture (project cp106, numbers from 101) and, for other projects, the cp084
 * federation fixture. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import * as crypto from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createOpenCodeTools, LINKS_ARGS, LINKS_DESCRIPTION, SEARCH_LINKS_CLAUSE } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { applyEntryLinksSchema } from '../../src/core/entry-links-schema.js';
import { registerProject } from '../../src/core/federation.js';
import { nodeLocatorFs, type LocatorFs } from '../../src/files/locator-check.js';
import { followLinks, isProblem, LINKS_COVERAGE_INCONCLUSIVE, LINKS_LIMITS, LINKS_TOOL_MESSAGES, setLinksDefaultsForTests } from '../../src/read/navigation.js';
import { lookupRegistry } from '../../src/core/entry-links.js';
import { findReplacements } from '../../src/core/replacement.js';
import { fetchedLinksPart } from '../../src/read/links-display.js';
import { observeWriteLinks } from '../../src/write/link-observations.js';
import { writeEntry } from '../../src/write/tools.js';
import { LINK_DATES_NOTE, LINKS_PART_HEADER } from '../../src/plugin/read-output-text.js';
import { federationFixture, seed } from '../fixtures/cp084.js';
import { create, update, supersede, merge, writerDb, steppingClock, resetClock, provider, OTHER } from '../write/cp128-fixture.js';

let db: Database;
let root: string;
beforeEach(() => {
  db = writerDb(); steppingClock();
  root = mkdtempSync(join(tmpdir(), 'cp128-links-'));
  mkdirSync(join(root, 'records'), { recursive: true });
  writeFileSync(join(root, 'records', 'letter.md'), 'We received your request on March 3. We received it.');
});
afterEach(() => { setLinksDefaultsForTests(); resetClock(); db.close(); });

const ctx = { sessionID: 'ses_cp128_links', agent: 'associate-gpt', messageID: 'msg', abort: new AbortController().signal } as never;
const tools = (fed: Database | null = null, budget?: number) => createOpenCodeTools({ db, readDb: db, embeddingProvider: null,
  sessionManager: new SessionManager(), federationDb: fed, projectPath: root, sessionDb: null,
  resolvedConfig: budget ? { ...CONFIG_DEFAULTS, read_output_max_bytes: budget } : CONFIG_DEFAULTS,
  sessionOperations: pendingSessionOperations, observationHost: pendingObservationHost } as never);
const raw = async (args: Record<string, unknown>, fed: Database | null = null, budget?: number): Promise<string> =>
  (tools(fed, budget) as any).sams_links.execute(args, ctx);
const links = async (args: Record<string, unknown>, fed: Database | null = null) => JSON.parse(await raw(args, fed));
const n = (entryId: string) => Number(entryId.split(':').at(-1));
const a = (entryId: string) => `cp106:${n(entryId)}`;
const to = (entryId: string, extra: Record<string, unknown> = {}) => ({ rel: 'relies_on' as const, entry: a(entryId), ...extra });
const against = (entryId: string, extra: Record<string, unknown> = {}) => ({ rel: 'conflicts_with' as const, entry: a(entryId), ...extra });
const C1 = { rel: 'relies_on' as const, citation: 'Poe R. A null result. 2022.' };
const pick = (rows: any[], keys: string[]) => rows.map(row => Object.fromEntries(keys.filter(key => key in row).map(key => [key, row[key]])));

/** Every part of a paged call, following continue_with; each part re-run with its own cursor must give the same bytes. */
async function allParts(args: Record<string, unknown>, budget: number, fed: Database | null = null): Promise<{ parts: string[]; whole: string }> {
  const parts: string[] = [];
  let next: Record<string, unknown> | null = args;
  let body = '';
  while (next) {
    const text = await raw(next, fed, budget);
    expect(await raw(next, fed, budget)).toBe(text); // A10: each page, re-run on unchanged state, is byte-identical
    parts.push(text);
    const newline = text.indexOf('\n');
    const header = JSON.parse(text.slice(0, newline)).output_part;
    body += text.slice(newline + 1);
    next = header.continue_with;
  }
  return { parts, whole: body };
}

describe('A10: forward', () => {
  test('rows in stored order with carried and observations: entries always, files only with check_files, citations never', async () => {
    const target = (await create(db, 'A relied-on entry.')).entry_id;
    const other = (await create(db, 'A conflicting entry.')).entry_id;
    const e = (await create(db, 'Relies on several things.', [
      to(target, { checked: '2026-01-01T00:00:00Z', note: 'why' }),
      { rel: 'relies_on', file: 'records/letter.md', quote: 'March 3', at: 'line 1' }, C1, against(other)])).entry_id;
    await update(db, e, { content: 'Relies on several things, revised.' });
    const out = await links({ entry_id: a(e) });
    expect(out.operation).toBe('forward');
    expect(out.entry).toEqual({ entry_id: a(e), status: 'current' });
    expect(out.coverage).toEqual({ projects_searched: ['cp106'], unreachable: [], links_unavailable: [], not_checked: { not_requested: 1 },
      history_cut_short: 0, dates_note: LINK_DATES_NOTE });
    expect(out.levels).toEqual([{ level: 1, entries: 1, links: 4 }]);
    expect(out.first_page_only).toBe(true);
    expect(pick(out.rows, ['level', 'from', 'rel', 'kind', 'target', 'at', 'quote', 'checked', 'note', 'carried'])).toEqual([
      { level: 1, from: a(e), rel: 'relies_on', kind: 'entry', target: a(target), checked: '2026-01-01T00:00:00Z', note: 'why', carried: true },
      { level: 1, from: a(e), rel: 'relies_on', kind: 'file', target: 'records/letter.md', at: 'line 1', quote: 'March 3', carried: true },
      { level: 1, from: a(e), rel: 'relies_on', kind: 'citation', target: C1.citation, carried: true },
      { level: 1, from: a(e), rel: 'conflicts_with', kind: 'entry', target: a(other), carried: true }]);
    expect(out.rows.map((row: any) => row.observed)).toEqual([
      { entry: 'current', last_changed: expect.any(String) }, { not_checked: 'not_requested' }, { citation: 'not_checkable' },
      { entry: 'current', last_changed: expect.any(String) }]);
    expect(out.rows.every((row: any) => typeof row.recorded === 'string')).toBe(true);
    // With check_files, the file link is read in this project's folder.
    const checked = await links({ entry_id: a(e), check_files: true });
    expect(checked.rows[1].observed).toEqual({ file: 'present_once' });
    expect(checked.coverage.not_checked).toEqual({});
  });

  test('a replaced entry_id is accepted: its own links listed, its status and successors in the header', async () => {
    const e = (await create(db, 'The first version.', [C1])).entry_id;
    const middle = (await supersede(db, e, { new_content: 'The middle version.', links: [] })).new_entry_id;
    const last = (await supersede(db, middle, { new_content: 'The last version.' })).new_entry_id;
    const out = await links({ entry_id: a(e) });
    expect(out.entry).toEqual({ entry_id: a(e), status: 'replaced', via: 'supersede', successor: a(middle), current_successor: a(last) });
    expect(pick(out.rows, ['from', 'kind', 'target'])).toEqual([{ from: a(e), kind: 'citation', target: C1.citation }]);
  });

  test('chains: relies_on followed, conflicts_with listed and not followed, first-seen, cycles end; a replaced entry met on the chain', async () => {
    const leaf = (await create(db, 'A leaf.')).entry_id;
    const c = (await create(db, 'C, conflicted with.', [to(leaf)])).entry_id;
    const old = (await create(db, 'B, the cited version.', [to(leaf)])).entry_id;
    const b2 = (await supersede(db, old, { new_content: 'B, its successor.', links: [] })).new_entry_id;
    const e = (await create(db, 'E relies on B and on leaf, conflicts with C.', [to(old), against(c), to(leaf)])).entry_id;
    await update(db, leaf, { content: 'A leaf that relies back on E.', links: [to(e)] });
    const out = await links({ entry_id: a(e), depth: 4 });
    expect(pick(out.rows, ['level', 'from', 'rel', 'target'])).toEqual([
      { level: 1, from: a(e), rel: 'relies_on', target: a(old) },
      { level: 1, from: a(e), rel: 'conflicts_with', target: a(c) },
      { level: 1, from: a(e), rel: 'relies_on', target: a(leaf) },
      // Level 2: the cited version of B (its links, not its successor's) and the leaf, in project-then-number order.
      { level: 2, from: a(leaf), rel: 'relies_on', target: a(e) },
      { level: 2, from: a(old), rel: 'relies_on', target: a(leaf) },
    ]);
    expect(out.rows[0].observed).toMatchObject({ entry: 'replaced', successor: a(b2), current_successor: a(b2) });
    // E is seen first at level 1 and the leaf at level 2: the cycle ends; C is never followed.
    expect(out.levels).toEqual([{ level: 1, entries: 1, links: 3 }, { level: 2, entries: 2, links: 2 }]);
    expect(out.truncated).toBeUndefined();
  });

  test('a level-2 fan-out of 62 keeps 50, by entry number, and names the level-1 entry they came from', async () => {
    const targets: string[] = [];
    for (let i = 0; i < 62; i++) targets.push((await create(db, `Fan-out target ${i}.`, [C1])).entry_id);
    const e = (await create(db, 'Relies on 62 entries.', [...targets].reverse().map(t => to(t)))).entry_id;
    const out = await links({ entry_id: a(e), depth: 2 });
    expect(out.truncated).toEqual([{ level: 2, left_out: 12, from: [a(e)] }]);
    expect(out.rows.filter((row: any) => row.level === 2).map((row: any) => row.from)).toEqual(targets.slice(0, 50).map(a));
    expect(out.levels).toEqual([{ level: 1, entries: 1, links: 62 }, { level: 2, entries: 50, links: 50 }]);
  });

  test('project selection given with entry_id is ignored and echoed', async () => {
    const e = (await create(db, 'An entry.', [C1])).entry_id;
    const out = await links({ entry_id: a(e), project_ids: ['elsewhere'], cross_project: true });
    expect(out.ignored).toEqual({ project_ids: ['elsewhere'], cross_project: true });
    expect(out.coverage.projects_searched).toEqual(['cp106']);
  });
});

describe('A10: reverse', () => {
  test('two spellings and a rename are one target; earlier versions marked; quote narrows level 1 only', async () => {
    const first = (await create(db, 'The target, first version.')).entry_id;
    const target = (await supersede(db, first, { new_content: 'The target, current version.' })).new_entry_id;
    const byName = (await create(db, 'Names it by name.', [to(target, { quote: 'current version' })])).entry_id;
    const byCase = (await create(db, 'Names it in capitals.', [{ rel: 'conflicts_with', entry: `CP106:${n(target)}`, quote: 'unrelated words' }])).entry_id;
    const byUuid = (await create(db, 'Names it by its ID.', [{ rel: 'relies_on', entry: `c1060000-0000-4000-8000-000000000001:${n(target)}` }])).entry_id;
    const byOld = (await create(db, 'Names the earlier version.', [to(first)])).entry_id;
    const deeper = (await create(db, 'Relies on the entry that names it by name.', [to(byName, { quote: 'unrelated words' })])).entry_id;
    // The project is renamed: the stored links still name the same project.
    db.run("UPDATE project_meta SET value = 'renamed' WHERE key IN ('project_name', 'project_id')");
    const out = await links({ target: `renamed:${n(target)}`, depth: 2 });
    expect(out.target).toEqual({ entry_id: `renamed:${n(target)}`, status: 'current' });
    expect(pick(out.rows, ['level', 'from', 'rel', 'earlier_version_of'])).toEqual([
      { level: 1, from: `renamed:${n(byName)}`, rel: 'relies_on' },
      { level: 1, from: `renamed:${n(byCase)}`, rel: 'conflicts_with' },
      { level: 1, from: `renamed:${n(byUuid)}`, rel: 'relies_on' },
      { level: 1, from: `renamed:${n(byOld)}`, rel: 'relies_on', earlier_version_of: `renamed:${n(target)}` },
      { level: 2, from: `renamed:${n(deeper)}`, rel: 'relies_on' },
    ]);
    // `quote` narrows level 1 only: the conflicting link's quote neither contains nor lies within the words; links that
    // quote nothing stay; level 2's link quotes the same unrelated words and stays.
    const narrowed = await links({ target: `renamed:${n(target)}`, depth: 2, quote: 'CURRENT' });
    expect(pick(narrowed.rows, ['level', 'from'])).toEqual([
      { level: 1, from: `renamed:${n(byName)}` }, { level: 1, from: `renamed:${n(byUuid)}` }, { level: 1, from: `renamed:${n(byOld)}` },
      { level: 2, from: `renamed:${n(deeper)}` }]);
    expect(narrowed.coverage.left_out_by_quote).toBe(1);
    // A quote that lies within the words also matches.
    expect((await links({ target: `renamed:${n(target)}`, quote: 'the current version, here' })).rows.map((row: any) => row.from))
      .toContain(`renamed:${n(byName)}`);
  });

  test('a file target: rows without check_files are not checked; with it, each row\'s quote against that file', async () => {
    const x = (await create(db, 'Quotes the letter.', [{ rel: 'relies_on', file: 'records/letter.md', quote: 'March 3' }])).entry_id;
    const y = (await create(db, 'Misquotes the letter.', [{ rel: 'conflicts_with', file: 'records/letter.md', quote: 'April 4' }])).entry_id;
    const z = (await create(db, 'Names the letter.', [{ rel: 'relies_on', file: 'records\\letter.md' }])).entry_id;
    await create(db, 'Names another file.', [{ rel: 'relies_on', file: 'records/other.md' }]);
    const plain = await links({ target: './records/letter.md' });
    expect(plain.target).toEqual({ file: 'records/letter.md', project: 'cp106' });
    expect(plain.rows.map((row: any) => [row.from, row.observed])).toEqual([
      [a(x), { not_checked: 'not_requested' }], [a(y), { not_checked: 'not_requested' }], [a(z), { not_checked: 'not_requested' }]]);
    const checked = await links({ target: 'records/letter.md', check_files: true });
    expect(checked.rows.map((row: any) => row.observed)).toEqual([{ file: 'present_once' }, { file: 'not_present' }, { file: 'found' }]);
  });

  test('120 dependents page through all 120 rows at depth 1, with no truncated; the header on the first part only', async () => {
    const target = (await create(db, 'Relied on by many.')).entry_id;
    for (let i = 0; i < 120; i++) await create(db, `Dependent ${i}.`, [to(target, { note: `dependent ${i}` })]);
    const { parts, whole } = await allParts({ target: a(target) }, 6_000);
    expect(parts.length).toBeGreaterThan(2);
    const result = JSON.parse(whole);
    expect(result.rows).toHaveLength(120);
    expect(result.truncated).toBeUndefined();
    expect(result.levels).toEqual([{ level: 1, entries: 120, links: 120 }]);
    expect(parts.filter(part => part.includes('"operation"'))).toHaveLength(1);
    expect(parts[0]).toContain('"operation"');
    const second = JSON.parse(parts[1].slice(0, parts[1].indexOf('\n'))).output_part;
    expect(second.rows.first).toMatchObject({ level: 1, target: a(target) });
    // A reverse listing's parts carry no link-row count: that count belongs to gaps listings.
    for (const part of parts) expect(JSON.parse(part.slice(0, part.indexOf('\n'))).output_part).not.toHaveProperty(LINKS_PART_HEADER.linkRowsLater);
  });

  test('gaps (ruling of 18:34): rows naming a link come first; each non-final part counts the link rows still to come, zero included', async () => {
    const plain = (await create(db, 'A target.')).entry_id;
    for (let i = 0; i < 60; i++) await create(db, `Census entry ${i}, linking nothing.`);
    for (let i = 0; i < 60; i++) await create(db, `Conflict holder ${i}.`, [against(plain, { note: `a conflict of some length, number ${i}` })]);
    const budget = 3_000;
    const { parts, whole } = await allParts({ gaps: {} }, budget);
    const rows = JSON.parse(whole).rows;
    const linkRows = rows.filter((row: any) => row.gap !== 'no relies_on').length;
    expect(linkRows).toBe(60);
    // Order: every link row before every census row; each run by entry number.
    expect(rows.slice(0, linkRows).every((row: any) => row.gap === 'conflicts_with')).toBe(true);
    expect(rows.slice(linkRows).every((row: any) => row.gap === 'no relies_on')).toBe(true);
    const numbers = (list: any[]) => list.map(row => n(row.from));
    expect(numbers(rows.slice(0, linkRows))).toEqual([...numbers(rows.slice(0, linkRows))].sort((x, y) => x - y));
    expect(numbers(rows.slice(linkRows))).toEqual([...numbers(rows.slice(linkRows))].sort((x, y) => x - y));
    expect(n(rows[0].from)).toBeGreaterThan(n(rows[linkRows].from)); // the link rows' entries were written last
    // The count, against the rows' byte ranges found here.
    const starts: number[] = [];
    let at = 0;
    for (const line of whole.split('\n')) {
      if (line.startsWith('{"from":')) starts.push(at);
      at += Buffer.byteLength(line) + 1;
    }
    const counts = parts.slice(0, -1).map(part => {
      const header = JSON.parse(part.slice(0, part.indexOf('\n'))).output_part;
      const e = Number((header.bytes as string).split(' of ')[0].split('-')[1]);
      expect(header[LINKS_PART_HEADER.linkRowsLater]).toBe(starts.slice(0, linkRows).filter(start => start >= e).length);
      return header[LINKS_PART_HEADER.linkRowsLater];
    });
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts.at(-1)).toBe(0);
    expect(JSON.parse(parts.at(-1)!.slice(0, parts.at(-1)!.indexOf('\n'))).output_part).not.toHaveProperty(LINKS_PART_HEADER.linkRowsLater);
  });

  test('b2: a part names its rows by range (first and last, how many before, how many remain), so a part of many short rows is full', async () => {
    for (let i = 0; i < 400; i++) await create(db, `Plain ${i}.`);
    const budget = 4_000;
    const { parts, whole } = await allParts({ gaps: {} }, budget);
    const rows = JSON.parse(whole).rows;
    expect(rows).toHaveLength(400);
    // The rows' byte ranges in the whole text, found here independently of the handler: one line per row.
    const ranges: Array<{ start: number; end: number }> = [];
    let at = 0;
    for (const line of whole.split('\n')) {
      const length = Buffer.byteLength(line);
      if (line.startsWith('{"from":')) ranges.push({ start: at, end: at + length });
      at += length + 1;
    }
    expect(ranges).toHaveLength(400);
    const total = Buffer.byteLength(whole);
    // A full part's body is the budget less a header of fixed size; naming every row would leave about a kilobyte.
    expect(parts.length).toBeLessThanOrEqual(Math.ceil(total / (budget - 1_000)) + 1);
    for (const [k, part] of parts.entries()) {
      const head = part.slice(0, part.indexOf('\n'));
      const header = JSON.parse(head).output_part;
      expect(Buffer.byteLength(head)).toBeLessThan(1_000);
      const [o, e] = (header.bytes as string).split(' of ')[0].split('-').map(Number);
      expect(header.bytes).toBe(`${o}-${e} of ${total}`);
      if (k < parts.length - 1) {
        expect(header.how).toBe(LINKS_PART_HEADER.how);
        expect(Buffer.byteLength(part)).toBeGreaterThan(budget * 0.75);
        expect(header[LINKS_PART_HEADER.linkRowsLater]).toBe(0); // printed at zero, on gaps parts only
      } else {
        expect(header).not.toHaveProperty(LINKS_PART_HEADER.linkRowsLater);
      }
      const here = (r: { start: number; end: number }) =>
        r.start >= o && r.end <= e ? 'whole' : r.start >= o ? 'begins' : r.end <= e ? 'ends' : 'continues';
      const overlapping = ranges.map((r, i) => [r, i] as const).filter(([r]) => r.end > o && r.start < e);
      const earlier = ranges.filter(r => r.end <= o).length;
      const later = ranges.filter(r => r.start >= e).length;
      expect(header.rows_earlier).toBe(earlier || undefined);
      expect(header.rows_later).toBe(later || undefined);
      if (!overlapping.length) { expect(header.rows).toBeUndefined(); continue; }
      const [firstRange, first] = overlapping[0];
      const [lastRange, last] = overlapping.at(-1)!;
      expect(header.rows).toEqual({
        first: { from: rows[first].from, gap: rows[first].gap, here: here(firstRange) },
        last: { from: rows[last].from, gap: rows[last].gap, here: here(lastRange) },
      });
    }
    expect(JSON.parse(parts[1].slice(0, parts[1].indexOf('\n'))).output_part.rows_earlier).toBeGreaterThan(0);
  });
});

describe('A10: gaps', () => {
  test('every link-less entry as no relies_on; conflicts_with; carried; left-out counts by reason; files read only with problems', async () => {
    const plain = (await create(db, 'Holds no links.')).entry_id;
    const cites = (await create(db, 'Cites a source only.', [C1])).entry_id;
    const conflicts = (await create(db, 'Records a conflict.', [against(plain)])).entry_id;
    const carriedOne = (await create(db, 'Will hold a carried link.', [{ rel: 'conflicts_with', file: 'records/letter.md', quote: 'March 3' }])).entry_id;
    await update(db, carriedOne, { content: 'Holds a carried link.' });
    const archived = (await create(db, 'Archived.')).entry_id;
    db.run("UPDATE state_entries SET injection_priority = 'ARCHIVE' WHERE entry_id = ?", [archived]);
    const ruledOut = (await create(db, 'Eliminated.')).entry_id;
    db.run("UPDATE state_entries SET epistemic_status = 'eliminated' WHERE entry_id = ?", [ruledOut]);
    const statusSuperseded = (await create(db, 'Superseded by status only.')).entry_id;
    db.run("UPDATE state_entries SET epistemic_status = 'superseded' WHERE entry_id = ?", [statusSuperseded]);
    const replaced = (await create(db, 'Replaced: not in scope at all.')).entry_id;
    await supersede(db, replaced, { new_content: 'Its successor, holding no links.' });
    const calls: string[] = [];
    const real = await nodeLocatorFs();
    setLinksDefaultsForTests({ fs: { lstat: p => { calls.push(p); return real.lstat(p); }, realpath: p => { calls.push(p); return real.realpath(p); },
      read: (p, m) => { calls.push(p); return real.read(p, m); } } });
    const out = await links({ gaps: {}, check_files: true });
    expect(out.ignored).toEqual({ check_files: true });
    expect(calls).toEqual([]);
    // Ruling of 18:34: the rows naming a link first, for the whole call; the census of entries with no relies_on after.
    expect(pick(out.rows, ['from', 'gap', 'rel', 'target', 'carried'])).toEqual([
      { from: a(conflicts), gap: 'conflicts_with', rel: 'conflicts_with', target: a(plain) },
      { from: a(carriedOne), gap: 'conflicts_with', rel: 'conflicts_with', target: 'records/letter.md', carried: true },
      { from: a(carriedOne), gap: 'carried', rel: 'conflicts_with', target: 'records/letter.md', carried: true },
      { from: a(plain), gap: 'no relies_on' },
      { from: a(conflicts), gap: 'no relies_on' },
      { from: a(carriedOne), gap: 'no relies_on' },
      { from: 'cp106:109', gap: 'no relies_on' },
    ]);
    expect(out.rows.some((row: any) => row.from === a(cites))).toBe(false);
    expect(out.coverage).toMatchObject({ entries_in_scope: 5, by_type: { observation: 5 }, left_out: { record: 1, ruled_out: 1, status_superseded: 1 } });
    expect(out.scope).toEqual({ problems: false });
    // A scope: by type.
    expect((await links({ gaps: { type: 'decision' } })).coverage.entries_in_scope).toBe(0);
  });

  test('problems: each of the list of 3.4, and none of what it excludes', async () => {
    writeFileSync(join(root, 'records', 'big.md'), 'x'.repeat(64));
    writeFileSync(join(root, 'records', 'binary.md'), 'a\u0000b');
    writeFileSync(join(root, '.env'), 'SECRET=1');
    const current = (await create(db, 'A current target.')).entry_id;
    const old = (await create(db, 'A target replaced after the check.')).entry_id;
    const disputed = (await create(db, 'A target disputed after the check.')).entry_id;
    const verified = (await create(db, 'A target verified after the check.')).entry_id;
    const early = '2026-01-01T00:00:00Z';
    const late = '2099-01-01T00:00:00Z';
    const fx = federationFixture();
    registerProject(fx.fed, 'dddddddd-0000-4000-8000-0000000000dd', join(root, 'gone'), 'gone-project');
    const e = (await create(db, 'Holds every kind of link.', [
      { rel: 'relies_on', file: 'records/letter.md', quote: 'never written' },          // problem: quote not_present
      { rel: 'relies_on', file: 'records/none.md' },                                      // problem: file_not_found
      { rel: 'relies_on', entry: 'cp106:999' },                                           // problem: entry not_found
      to(old, { at: 'unchecked' }),                                                       // problem: replaced, no checked
      to(old, { at: 'checked early', checked: early }),                                   // problem: replaced after checked
      to(old, { at: 'checked late', checked: late }),                                     // not: checked after the replacement
      to(disputed, { checked: early }),                                                   // problem: status changed to disputed after checked
      to(verified, { checked: early }),                                                   // not: verified is not a flagged status
      { rel: 'relies_on', file: '.env' },                                                 // problem: refused
      { rel: 'relies_on', file: 'records/binary.md', quote: 'a' },                        // problem: not_text
      { rel: 'relies_on', file: 'records/letter.md', quote: 'We received' },              // not: present_more_than_once
      { rel: 'relies_on', file: 'records/big.md', quote: 'x' },                           // not: too_large (limit lowered below)
      to(current, { quote: 'A current target' }),                                         // not: current, quote present
      { rel: 'relies_on', entry: 'gone-project:4' },                                      // not: project_unreachable
      C1,                                                                                 // not: a citation
    ], fx.fed)).entry_id;
    fx.close();
    await supersede(db, old, { new_content: 'Its successor.' });
    await update(db, disputed, { epistemic_status: 'disputed' });
    await update(db, verified, { epistemic_status: 'verified' });
    const out = await followLinks({ db, projectPath: root, federationDb: null,
      limits: { ...LINKS_LIMITS, files: { ...LINKS_LIMITS.files, maxFileBytes: 60 } } }, { gaps: { problems: true } });
    const problems = out.result.rows.filter(row => row.gap === 'problem' && row.from === a(e));
    expect(problems.map(row => [row.target, row.at ?? null, row.observed])).toEqual([
      ['records/letter.md', null, { file: 'not_present' }],
      ['records/none.md', null, { file: 'file_not_found' }],
      ['cp106:999', null, { entry: 'not_found' }],
      [a(old), 'unchecked', expect.objectContaining({ entry: 'replaced' })],
      [a(old), 'checked early', expect.objectContaining({ entry: 'replaced', after_check: expect.arrayContaining(['replaced']) })],
      [a(disputed), null, expect.objectContaining({ entry: 'current', status: 'disputed', after_check: ['status_changed'] })],
      ['.env', null, { file: 'refused', why: 'secret_style_name' }],
      ['records/binary.md', null, { file: 'not_text' }],
    ]);
    expect(out.cutByTime).toBe(false);
  });

  test('problems past the file cap are counted, and the listing stays complete', async () => {
    writeFileSync(join(root, 'records', 'b.md'), 'beta');
    const e = (await create(db, 'Quotes two files.', [
      { rel: 'relies_on', file: 'records/letter.md', quote: 'never written' },
      { rel: 'relies_on', file: 'records/b.md', quote: 'not here either' }])).entry_id;
    const plain = (await create(db, 'Holds nothing.')).entry_id;
    const out = await followLinks({ db, projectPath: root, federationDb: null,
      limits: { ...LINKS_LIMITS, files: { ...LINKS_LIMITS.files, maxFilesRead: 1 } } }, { gaps: { problems: true } });
    expect(out.result.rows.map(row => [row.from, row.gap])).toEqual([[a(e), 'problem'], [a(plain), 'no relies_on']]);
    expect(out.result.coverage.not_checked).toEqual({ file_cap: 1 });
  });
});

describe('A10: time, paging, other projects, refusals', () => {
  test('with a slow clock: a call that fits one part is truncated by time; a call that would page is the time error, with no part', async () => {
    const leaf = (await create(db, 'A leaf.')).entry_id;
    const mid = (await create(db, 'A middle entry.', [to(leaf)])).entry_id;
    const e = (await create(db, 'The start.', [to(mid)])).entry_id;
    // The call's clock starts at 0; every later reading is past the 3 s budget.
    let t = 0;
    setLinksDefaultsForTests({ now: () => (t++ === 0 ? 0 : 10_000) });
    const fits = await links({ entry_id: a(e), depth: 3 });
    expect(fits.truncated).toEqual([{ level: 2, by: 'time' }]);
    expect(fits.rows).toHaveLength(1);
    expect(fits.coverage.not_checked).toEqual({ time: 1 });
    t = 0;
    const paged = JSON.parse(await raw({ entry_id: a(e), depth: 3 }, null, 300));
    expect(paged).toEqual({ error: LINKS_TOOL_MESSAGES.timeLimit, code: 'LINKS_TIME_LIMIT' });
    // A continuation is a call that pages: the same error, whatever its cursor.
    t = 0;
    expect(JSON.parse(await raw({ entry_id: a(e), depth: 3, output_cursor: 'nonsense' }))).toEqual({ error: LINKS_TOOL_MESSAGES.timeLimit, code: 'LINKS_TIME_LIMIT' });
    // Without a time cut, the same small budget pages.
    setLinksDefaultsForTests();
    expect((await raw({ entry_id: a(e), depth: 3 }, null, 300)).startsWith('{"output_part"')).toBe(true);
  });

  test('another project: read through a lease, released after the call; an unmigrated project in links_unavailable; an unreachable one named', async () => {
    const fx = federationFixture();
    const other = fx.project('other', OTHER);
    const older = fx.project('older', 'd0000000-0000-4000-8000-0000000000dd');
    registerProject(fx.fed, 'eeeeeeee-0000-4000-8000-0000000000ee', join(root, 'missing'), 'missing');
    try {
      applyEntryLinksSchema(other.db);
      const target = (await create(db, 'Relied on from another project.')).entry_id;
      seed(other.db, 7, { entry_id: `${OTHER}:7`, content: 'Other project entry.', links: JSON.stringify([
        { rel: 'relies_on', kind: 'entry', project: 'c1060000-0000-4000-8000-000000000001', n: n(target), written: a(target), recorded: '2026-11-16T12:00:00Z' }]) });
      seed(older.db, 1, { entry_id: 'd0000000-0000-4000-8000-0000000000dd:1' });
      other.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      other.db.close(); older.db.close();
      // The fixture's own handle can keep its file open on Windows after close() (cp084's note), so the project is read
      // from a copy that only the call opens: then a file that cannot be moved after the call means a lease left open.
      const copy = join(fx.root, 'other-copy');
      mkdirSync(join(copy, '.state'), { recursive: true });
      copyFileSync(other.dbPath, join(copy, '.state', 'sams.db'));
      fx.fed.run('UPDATE projects SET path = ? WHERE id = ?', [copy, OTHER]);
      other.dbPath = join(copy, '.state', 'sams.db');
      const out = await links({ target: a(target), cross_project: true }, fx.fed);
      expect(pick(out.rows, ['from', 'rel', 'target'])).toEqual([{ from: 'other:7', rel: 'relies_on', target: a(target) }]);
      expect(out.coverage.links_unavailable).toEqual(['older']);
      expect(out.coverage.unreachable).toEqual(['missing']);
      expect(out.coverage.projects_searched).toEqual(expect.arrayContaining(['cp106', 'other', 'older']));
      // Forward into the other project; then the lease is released: its database file can be moved away.
      const forward = await links({ entry_id: 'other:7' }, fx.fed);
      expect(forward.rows[0].observed).toMatchObject({ entry: 'current' });
      const moved = join(fx.root, 'other-copy', '.state', 'moved.db');
      renameSync(other.dbPath, moved);
      renameSync(moved, other.dbPath);
    } finally { fx.close(); }
  });

  test('one file cap and one clock for the whole call, across project folders; files resolved in their own project\'s folder', async () => {
    const fx = federationFixture();
    const other = fx.project('other', OTHER);
    try {
      applyEntryLinksSchema(other.db);
      mkdirSync(join(other.path, 'notes'), { recursive: true });
      writeFileSync(join(other.path, 'notes', 'there.md'), 'Words in the other project.');
      seed(other.db, 7, { entry_id: `${OTHER}:7`, content: 'Other project entry.', links: JSON.stringify([
        { rel: 'relies_on', kind: 'file', path: 'notes/there.md', quote: 'other project', recorded: '2026-11-16T12:00:00Z' }]) });
      const e = (await create(db, 'Quotes a file here and relies on an entry there.', [
        { rel: 'relies_on', file: 'records/letter.md', quote: 'March 3' }, { rel: 'relies_on', entry: 'other:7' }], fx.fed)).entry_id;
      const call = (maxFilesRead: number) => followLinks({ db, projectPath: root, federationDb: fx.fed,
        limits: { ...LINKS_LIMITS, files: { ...LINKS_LIMITS.files, maxFilesRead } } }, { entry_id: a(e), depth: 2, check_files: true });
      const two = (await call(2)).result.rows.map(row => row.observed);
      expect(two[0]).toEqual({ file: 'present_once' });
      expect(two[2]).toEqual({ file: 'present_once' }); // read in the other project's folder
      const one = await call(1);
      expect(one.result.rows.map(row => row.observed)[2]).toEqual({ not_checked: 'file_cap' });
      expect(one.result.coverage.not_checked).toEqual({ file_cap: 1 });
    } finally { other.db.close(); fx.close(); }
  });

  test('every refusal of 3.6, in its 3.5 item 14 text, naming its field', async () => {
    const e = (await create(db, 'An entry.', [C1])).entry_id;
    const refused = async (args: Record<string, unknown>, error: string, field: string, fed: Database | null = null) =>
      expect(await links(args, fed)).toEqual({ error: `Validation error on field '${field}': ${error}`, code: 'VALIDATION', field });
    await refused({}, LINKS_TOOL_MESSAGES.oneQuestion, 'entry_id');
    await refused({ entry_id: a(e), gaps: {} }, LINKS_TOOL_MESSAGES.oneQuestion, 'entry_id');
    await refused({ entry_id: a(e), depth: 9 }, LINKS_TOOL_MESSAGES.depthRange, 'depth');
    await refused({ entry_id: a(e), depth: 0 }, LINKS_TOOL_MESSAGES.depthRange, 'depth');
    await refused({ gaps: {}, depth: 2 }, LINKS_TOOL_MESSAGES.depthWithGaps, 'depth');
    await refused({ entry_id: a(e), quote: 'x' }, LINKS_TOOL_MESSAGES.quoteWithoutTarget, 'quote');
    await refused({ target: '../outside.md' }, LINKS_TOOL_MESSAGES.notATarget, 'target');
    await refused({ target: 'C:/elsewhere/notes.md' }, LINKS_TOOL_MESSAGES.notATarget, 'target');
    await refused({ entry_id: 'cp106:9999' }, LINKS_TOOL_MESSAGES.noEntry('cp106:9999'), 'entry_id');
    await refused({ target: 'cp106:9999' }, LINKS_TOOL_MESSAGES.noEntry('cp106:9999'), 'target');
    await refused({ entry_id: 'not an address' }, LINKS_TOOL_MESSAGES.noEntry('not an address'), 'entry_id');
    await refused({ entry_id: 'opencode-pr:1714' }, LINKS_TOOL_MESSAGES.unreachable('opencode-pr:1714'), 'entry_id');
    const fx = federationFixture();
    try {
      fx.project('second', OTHER).db.close();
      await refused({ entry_id: 'nowhere:1' }, LINKS_TOOL_MESSAGES.noEntry('nowhere:1'), 'entry_id', fx.fed);
      await refused({ target: 'records/letter.md', cross_project: true }, LINKS_TOOL_MESSAGES.pathAcrossProjects, 'target', fx.fed);
    } finally { fx.close(); }
  });

  test('the texts of 3.5 item 14, verbatim', () => {
    expect(LINKS_TOOL_MESSAGES.oneQuestion).toBe('Give exactly one of `entry_id`, `target` or `gaps`.');
    expect(LINKS_TOOL_MESSAGES.depthRange).toBe('`depth` is 1 to 8.');
    expect(LINKS_TOOL_MESSAGES.depthWithGaps).toBe('`depth` follows links from `entry_id` or `target`; `gaps` lists entries and follows nothing.');
    expect(LINKS_TOOL_MESSAGES.quoteWithoutTarget).toBe('`quote` narrows a `target` lookup; give `target` with it.');
    expect(LINKS_TOOL_MESSAGES.pathAcrossProjects).toBe('A path belongs to one project. Name the project with `project_ids`, or leave project selection out for this project.');
    expect(LINKS_TOOL_MESSAGES.notATarget).toBe("`target` takes an entry ('<project>:<n>') or a path in the project. An outside source is cited in more than one form, so it cannot be looked up here; `sams_search` finds entries whose text names it.");
    expect(LINKS_TOOL_MESSAGES.noEntry('state-model:9999')).toBe("No entry 'state-model:9999'.");
    expect(LINKS_TOOL_MESSAGES.unreachable('opencode-pr:1714')).toBe("'opencode-pr:1714' is in a project that cannot be read now.");
    expect(LINKS_TOOL_MESSAGES.timeLimit).toBe('This lookup did not finish within its time limit, and a result in several parts cannot be cut part-way. Narrow it: a smaller scope, fewer projects or a lower depth.');
  });

  test('isProblem selects exactly the problem list', () => {
    const link = { rel: 'relies_on', kind: 'entry', recorded: 'x' } as never;
    const checkedLink = { rel: 'relies_on', kind: 'entry', recorded: 'x', checked: '2026-01-01T00:00:00Z' } as never;
    for (const file of ['not_present', 'file_not_found', 'outside_project', 'not_text']) expect(isProblem(link, { file } as never)).toBe(true);
    expect(isProblem(link, { file: 'refused', why: 'link' })).toBe(true);
    for (const file of ['present_once', 'present_more_than_once', 'found', 'too_large']) expect(isProblem(link, { file } as never)).toBe(false);
    expect(isProblem(link, { file: 'present_once', lossy_decode: true })).toBe(false);
    expect(isProblem(link, { entry: 'project_unreachable' })).toBe(false);
    expect(isProblem(link, { citation: 'not_checkable' })).toBe(false);
    for (const reason of ['carried', 'not_requested', 'time', 'file_cap', 'read_error', 'changed_again', 'fault']) {
      expect(isProblem(link, { not_checked: reason } as never)).toBe(false);
    }
    expect(isProblem(checkedLink, { entry: 'current', status: 'eliminated', last_changed: 'd', after_check: ['status_changed'] })).toBe(true);
    expect(isProblem(checkedLink, { entry: 'current', status: 'disputed', last_changed: 'd' })).toBe(false);
    expect(isProblem(checkedLink, { entry: 'current', last_changed: 'd', after_check: ['status_changed', 'revised'] })).toBe(false);
  });
});

describe('A12: the tool surface', () => {
  test('registered for every agent, not a write tool, beside sams_search; the clause on sams_search exactly when it is', () => {
    const all = tools() as Record<string, any>;
    expect(Object.keys(all)).toContain('sams_links');
    expect(Object.keys(all)).toContain('sams_search');
    expect((SAMS_WRITE_TOOLS as readonly string[]).includes('sams_links')).toBe(false);
    const description: string = all.sams_search.description;
    const anchor = 'A successful ID lookup returns no entries that cite the ID; to search for them, query the ID with subject or claim terms from the named entry, but those ranked results may be incomplete.';
    expect(description).toContain(`${anchor} ${SEARCH_LINKS_CLAUSE} project_ids (or project_group`);
    expect(description.split(SEARCH_LINKS_CLAUSE)).toHaveLength(2);
    expect(SEARCH_LINKS_CLAUSE).toBe('Search does not read the links agents record on entries; `sams_links` lists them.');
    // links and links_change are on the write tools only.
    for (const [name, definition] of Object.entries(all)) {
      const hasLinks = 'links' in definition.args || 'links_change' in definition.args;
      expect(hasLinks).toBe(['sams_write', 'sams_update', 'sams_supersede', 'sams_merge'].includes(name));
    }
  });

  test('the description and argument texts are at most 1,600 characters as the schema renders them', () => {
    const definition = (tools() as any).sams_links;
    const rendered = z.toJSONSchema(z.object(definition.args)) as { properties: Record<string, { description?: string }> };
    const argTexts = Object.values(rendered.properties).map(property => property.description ?? '');
    const total = definition.description.length + argTexts.reduce((sum, text) => sum + text.length, 0);
    expect(definition.description).toBe(LINKS_DESCRIPTION);
    expect(argTexts.sort()).toEqual(Object.values(LINKS_ARGS).sort());
    expect(total).toBe(1347);
    expect(total).toBeLessThanOrEqual(1600);
  });

  test('the v2 final-schema check passes the nested gaps, integer depth and the write tools\' nested links_change', () => {
    const all = tools() as Record<string, any>;
    const finalSchema = (name: string) => z.object(all[name].args).passthrough();
    expect(finalSchema('sams_links').safeParse({ gaps: { type: 'decision', section: 'a/b', tags: ['t'], problems: true } }).success).toBe(true);
    expect(finalSchema('sams_links').safeParse({ entry_id: 'cp106:1', depth: 8, check_files: true, project_ids: ['x'], output_cursor: 'c' }).success).toBe(true);
    const fractional = finalSchema('sams_links').safeParse({ entry_id: 'cp106:1', depth: 2.5 });
    expect(fractional.success).toBe(false);
    expect(fractional.error!.issues[0].message).toBe(LINKS_TOOL_MESSAGES.depthRange);
    expect(finalSchema('sams_links').safeParse({ entry_id: 'cp106:1', depth: 9 }).error!.issues[0].message).toBe(LINKS_TOOL_MESSAGES.depthRange);
    const change = { add: [{ rel: 'relies_on', citation: 'S.' }], remove: [{ file: 'a.md', quote: 'q' }] };
    for (const name of ['sams_update', 'sams_supersede', 'sams_merge']) {
      expect(finalSchema(name).safeParse({ entry_id: 'cp106:1', version: 1, reason: 'r', content: 'c', source_entry_ids: ['a', 'b'], links_change: change }).success).toBe(true);
    }
    expect(finalSchema('sams_write').safeParse({ type: 'observation', content: 'c', links: [{ rel: 'conflicts_with', file: 'a.md' }] }).success).toBe(true);
  });

  test('a key gaps does not declare is refused on v2, through the native handler and by the core for a caller that bypasses the schema', async () => {
    const all = tools() as Record<string, any>;
    const finalSchema = z.object(all.sams_links.args).passthrough();
    const misspelt = { gaps: { typ: 'decision', problems: true } };
    // v2: Core validates with the schema's own check; the issue sits on `gaps` and carries the sentence.
    const refused = finalSchema.safeParse(misspelt);
    expect(refused.success).toBe(false);
    expect(refused.error!.issues.map(issue => [issue.path.join('.'), issue.message]))
      .toEqual([['gaps', LINKS_TOOL_MESSAGES.gapsUnknownField('typ')]]);
    expect(LINKS_TOOL_MESSAGES.gapsUnknownField('typ')).toBe('`gaps`: unknown field `typ`. It has `type`, `section`, `tags` and `problems`.');
    // The schema the host sends leaves gaps open, so v2's input repair (which deletes an undeclared key only where
    // additionalProperties is false) passes the key on to that check instead of dropping it.
    const sent = (finalSchema as any)['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
    expect(sent.properties.gaps.type).toBe('object');
    expect(sent.properties.gaps.additionalProperties).not.toBe(false);
    expect(sent.properties.gaps.patternProperties).toBeUndefined();
    // Declared keys still validate, alone and together.
    expect(finalSchema.safeParse({ gaps: {} }).success).toBe(true);
    expect(finalSchema.safeParse({ gaps: { type: 'decision', section: 'a', tags: ['t'], problems: false } }).success).toBe(true);
    // The native handler, given the arguments unvalidated, answers with the same sentence and the field.
    const answer = JSON.parse(await all.sams_links.execute(misspelt, { sessionID: 's', messageID: 'm', agent: 'a', abort: new AbortController().signal }));
    expect(answer).toEqual({ error: `Validation error on field 'gaps': ${LINKS_TOOL_MESSAGES.gapsUnknownField('typ')}`, code: 'VALIDATION', field: 'gaps' });
    // The core itself, as the scaffold calls it.
    await expect((async () => followLinks({ db, projectPath: root, federationDb: null }, misspelt as never))())
      .rejects.toThrow(LINKS_TOOL_MESSAGES.gapsUnknownField('typ'));
  });
});

describe('Audit of 4db8dc80 (F1 to F5) and the rulings of 18:34', () => {
  const idOf = (entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;

  test('F1: an earlier version is one the target replaced (a supersede, or a merge its witness names); a split source is not', async () => {
    const source = (await create(db, 'A source that stays current.')).entry_id;
    const split = (await writeEntry(db, { type: 'observation', content: 'A focused atom split from the source.', skip_audn: true,
      source_entry_id: source } as never, provider(), undefined, null)).entry_id;
    await create(db, 'Relies on the source.', [to(source)]);
    // The split's provenance edge exists and the source stays current: the case the walk must not read as a replacement.
    expect(db.query('SELECT count(*) AS c FROM state_lineage WHERE synthesized_state_entry_id = ? AND source_state_entry_id = ?')
      .get(idOf(split), idOf(source))).toEqual({ c: 1 });
    expect(db.query('SELECT invalid_at FROM state_entries WHERE entry_id = ?').get(source)).toEqual({ invalid_at: null });
    expect((await links({ target: a(split) })).rows).toEqual([]);
    // Beside it, the two replacements: a supersede and a merge.
    const old = (await create(db, 'An old version.')).entry_id;
    const onOld = (await create(db, 'Relies on the old version.', [to(old)])).entry_id;
    const next = (await supersede(db, old, { new_content: 'The new version.' })).new_entry_id;
    expect(pick((await links({ target: a(next) })).rows, ['from', 'earlier_version_of'])).toEqual([{ from: a(onOld), earlier_version_of: a(next) }]);
    const first = (await create(db, 'The first merge source.')).entry_id;
    const second = (await create(db, 'The second merge source.')).entry_id;
    const onSecond = (await create(db, 'Relies on the second merge source.', [to(second)])).entry_id;
    const merged = (await merge(db, [first, second])).new_entry_id;
    expect(pick((await links({ target: a(merged) })).rows, ['from', 'earlier_version_of'])).toEqual([{ from: a(onSecond), earlier_version_of: a(merged) }]);
  });

  test('F5: the 200-version bound holds inside one merge of 201 sources; the cut is reported', async () => {
    const sources: string[] = [];
    for (let i = 0; i < 201; i++) sources.push((await create(db, `Merge source ${i}.`)).entry_id);
    const target = (await create(db, 'A target merged from 201 sources.')).entry_id;
    // Lineage rows and the system-owned witness, as a merge writes them (no mechanism makes one of this size).
    db.run('UPDATE state_entries SET metadata = ? WHERE entry_id = ?', [JSON.stringify({ merge_sources: sources }), target]);
    for (const source of sources) db.run('INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id) VALUES (?, ?)', [idOf(target), idOf(source)]);
    const onFirst = (await create(db, 'Relies on the first source.', [to(sources[0])])).entry_id;
    const onLast = (await create(db, 'Relies on the 201st source.', [to(sources[200])])).entry_id;
    const out = await links({ target: a(target) });
    expect(out.rows.map((row: any) => row.from)).toEqual([a(onFirst)]);
    expect(out.rows.some((row: any) => row.from === a(onLast))).toBe(false);
    expect(out.coverage.history_cut_short).toBe(1);
  });

  test('F2: gaps with problems counts what it does not list as a problem, by outcome; unreachable projects are named, at depth 1 too', async () => {
    writeFileSync(join(root, 'records', 'big.md'), 'x'.repeat(64));
    writeFileSync(join(root, 'records', 'lossy.md'), new Uint8Array([0x6f, 0x6e, 0x6c, 0x79, 0xff, 0x20, 0x6f, 0x6e, 0x63, 0x65]));
    const fx = federationFixture();
    registerProject(fx.fed, 'dddddddd-0000-4000-8000-0000000000dd', join(root, 'gone'), 'gone-project');
    try {
      const target = (await create(db, 'A target with the same words twice: same words.')).entry_id;
      // Each holder is otherwise gap-free: a relies_on link, no conflict, nothing carried.
      const holders = [
        await create(db, 'Relies on a project that cannot be read.', [{ rel: 'relies_on', entry: 'gone-project:4' }], fx.fed),
        await create(db, 'Quotes a file too large to read.', [{ rel: 'relies_on', file: 'records/big.md', quote: 'x' }]),
        await create(db, 'Quotes words a file holds twice.', [{ rel: 'relies_on', file: 'records/letter.md', quote: 'We received' }]),
        await create(db, 'Quotes words an entry holds twice.', [to(target, { quote: 'same words' })]),
        await create(db, 'Quotes a file read with a lossy decode.', [{ rel: 'relies_on', file: 'records/lossy.md', quote: 'only' }]),
        await create(db, 'Cites an outside source.', [{ rel: 'relies_on', citation: 'Poe R. A null result. 2022.' }]),
        await create(db, 'Relies on a current entry, cleanly.', [to(target)]),
      ].map(written => a(written.entry_id));
      const out = await followLinks({ db, projectPath: root, federationDb: fx.fed,
        limits: { ...LINKS_LIMITS, files: { ...LINKS_LIMITS.files, maxFileBytes: 60 } } }, { gaps: { problems: true } });
      expect(out.result.rows.filter(row => holders.includes(row.from))).toEqual([]);
      expect(out.result.coverage[LINKS_COVERAGE_INCONCLUSIVE]).toEqual({ lossy_decode: 1, not_checkable: 1, present_more_than_once: 2, too_large: 1 });
      expect(out.result.coverage.unreachable).toEqual(['gone-project']);
      expect(out.result.coverage.not_checked).toEqual({});
      // Without problems nothing is observed, so nothing is counted and the key is absent.
      expect((await links({ gaps: {} }, fx.fed)).coverage).not.toHaveProperty(LINKS_COVERAGE_INCONCLUSIVE);
      // A forward call at depth 1 names the project it could not read.
      expect((await links({ entry_id: holders[0] }, fx.fed)).coverage.unreachable).toEqual(['gone-project']);
    } finally { fx.close(); }
  });

  test('F3: a file looked up in one selected project is headed with that project, even when it cannot be read or does not resolve', async () => {
    const fx = federationFixture();
    registerProject(fx.fed, 'eeeeeeee-0000-4000-8000-0000000000ee', join(root, 'missing'), 'other');
    try {
      const known = await links({ target: 'records/letter.md', project_ids: ['other'] }, fx.fed);
      expect(known.target).toEqual({ file: 'records/letter.md', project: 'other' });
      expect(known.rows).toEqual([]);
      expect(known.coverage.unreachable).toEqual(['other']);
      const unresolved = await links({ target: 'records/letter.md', project_ids: ['nope'] }, fx.fed);
      expect(unresolved.target).toEqual({ file: 'records/letter.md', project: 'nope' });
      expect(unresolved.coverage.unreachable).toEqual(['nope']);
    } finally { fx.close(); }
  });

  test('F4: same-name projects are told apart by the registry; an address printed for one reaches it; the one-project count is by ID', async () => {
    const fx = federationFixture();
    const T1 = 'f1000000-0000-4000-8000-0000000000f1';
    const T2 = 'f2000000-0000-4000-8000-0000000000f2';
    // The fixture names a project's folder after it, so the two are made apart and then given one name.
    const one = fx.project('twin-a', T1);
    const two = fx.project('twin-b', T2);
    fx.fed.run("UPDATE projects SET name = 'twin' WHERE id IN (?, ?)", [T1, T2]);
    for (const project of [one, two]) project.db.run("UPDATE project_meta SET value = 'twin' WHERE key IN ('project_name', 'project_id')");
    try {
      const target = (await create(db, 'Relied on from two projects of one name.')).entry_id;
      for (const [project, uuid] of [[one, T1], [two, T2]] as const) {
        applyEntryLinksSchema(project.db);
        seed(project.db, 7, { entry_id: `${uuid}:7`, content: `Entry 7 of ${uuid}.`, links: JSON.stringify([
          { rel: 'relies_on', kind: 'entry', project: 'c1060000-0000-4000-8000-000000000001', n: n(target), written: a(target), recorded: '2026-11-16T12:00:00Z' }]) });
      }
      const out = await links({ target: a(target), cross_project: true }, fx.fed);
      expect(out.rows.map((row: any) => row.from).sort()).toEqual([`${T1}:7`, `${T2}:7`]);
      expect(out.coverage.projects_searched).toEqual(expect.arrayContaining([`twin (${T1})`, `twin (${T2})`]));
      // Each printed address, given back, reaches its own entry.
      for (const row of out.rows) {
        const back = await links({ entry_id: row.from }, fx.fed);
        expect(back.entry.entry_id).toBe(row.from);
        expect(back.rows.map((link: any) => link.target)).toEqual([a(target)]);
      }
      // A link written with the shared name prints with its stored project's ID.
      const holder = (await create(db, 'Relies on the first twin.', [{ rel: 'relies_on', entry: `${T1}:7` }], fx.fed)).entry_id;
      db.run('UPDATE state_entries SET links = json_replace(links, \'$[0].written\', \'twin:7\') WHERE entry_id = ?', [holder]);
      expect((await links({ entry_id: a(holder) }, fx.fed)).rows[0].target).toBe(`${T1}:7`);
      // The shared name given as input is refused, naming both IDs (session 5's text).
      const refused = JSON.parse(await raw({ entry_id: 'twin:7' }, fx.fed));
      expect(refused).toMatchObject({ code: 'VALIDATION', field: 'entry_id' });
      expect(refused.error).toContain(LINKS_TOOL_MESSAGES.ambiguousName('twin:7', 'twin', [T1, T2], '7'));
      expect(LINKS_TOOL_MESSAGES.ambiguousName('twin:7', 'twin', [T1, T2], '7')).toBe(
        `'twin:7': more than one registered project is named 'twin'. Name the one you mean by its project ID: '${T1}:7' or '${T2}:7'.`);
      // A file target in a selection naming two projects of one name is refused, though neither can be read.
      one.db.close(); two.db.close();
      for (const uuid of [T1, T2]) fx.fed.run('UPDATE projects SET path = ? WHERE id = ?', [join(root, `nowhere-${uuid}`), uuid]);
      expect(JSON.parse(await raw({ target: 'records/letter.md', project_ids: ['twin'] }, fx.fed)))
        .toMatchObject({ field: 'target', error: expect.stringContaining(LINKS_TOOL_MESSAGES.pathAcrossProjects) });
    } finally { fx.close(); }
  });

  test('the resolver adds the matching IDs to its ambiguous answer and changes nothing else', () => {
    const fx = federationFixture();
    try {
      registerProject(fx.fed, 'b2000000-0000-4000-8000-0000000000b2', join(root, 'b'), 'pair');
      registerProject(fx.fed, 'b1000000-0000-4000-8000-0000000000b1', join(root, 'a'), 'pair');
      registerProject(fx.fed, 'c1000000-0000-4000-8000-0000000000c1', join(root, 'c'), 'single');
      expect(lookupRegistry(fx.fed, 'PAIR')).toEqual({ status: 'ambiguous', ids: ['b1000000-0000-4000-8000-0000000000b1', 'b2000000-0000-4000-8000-0000000000b2'] });
      expect(lookupRegistry(fx.fed, 'single')).toEqual({ status: 'resolved', id: 'c1000000-0000-4000-8000-0000000000c1' });
      expect(lookupRegistry(fx.fed, 'none')).toEqual({ status: 'unresolved' });
      expect(lookupRegistry(null, 'pair')).toEqual({ status: 'unreadable' });
    } finally { fx.close(); }
  });

  test('F7: one content hash per displayed entry, however many of its links a call shows', async () => {
    const target = (await create(db, 'A target.')).entry_id;
    const holder = (await create(db, 'Holds four links, one a conflict.', [to(target, { at: 'p1' }), to(target, { at: 'p2' }),
      against(target, { at: 'p3' }), { rel: 'relies_on', file: 'records/letter.md', quote: 'March 3' }])).entry_id;
    await update(db, holder, { content: 'Holds four links, now carried.' });
    await create(db, 'Holds one link.', [to(target)]);
    const hashes = async (args: Record<string, unknown>) => {
      const spy = spyOn(crypto, 'createHash');
      try {
        await followLinks({ db, projectPath: root, federationDb: null }, args as never);
        return spy.mock.calls.filter(call => call[0] === 'sha256').length;
      } finally { spy.mockRestore(); }
    };
    expect(await hashes({ entry_id: a(holder) })).toBe(1);
    expect(await hashes({ target: a(target) })).toBe(2); // two linking entries, five links between them
    expect(await hashes({ gaps: { problems: true } })).toBe(2); // two linked entries; the others hold no links
  });

  test('gaps scope: section and tags change the listing', async () => {
    const inSection = (await create(db, 'In the chosen section.')).entry_id;
    const tagged = (await create(db, 'Tagged.')).entry_id;
    await create(db, 'Elsewhere.');
    db.run("UPDATE state_entries SET section = 'Chosen' WHERE entry_id = ?", [inSection]);
    db.run("UPDATE state_entries SET tags = '[\"marked\"]' WHERE entry_id = ?", [tagged]);
    expect((await links({ gaps: { section: 'Chosen' } })).rows.map((row: any) => row.from)).toEqual([a(inSection)]);
    expect((await links({ gaps: { tags: ['marked'] } })).rows.map((row: any) => row.from)).toEqual([a(tagged)]);
    expect((await links({ gaps: {} })).rows).toHaveLength(3);
  });
});

describe('Re-read 2 (R1 to R3, rulings of 20:21): every entry address from the stored identity', () => {
  const HOME = 'c1060000-0000-4000-8000-000000000001';
  const UA = 'a1000000-0000-4000-8000-0000000000a1';
  const UB = 'b1000000-0000-4000-8000-0000000000b1';
  const UC = 'c2000000-0000-4000-8000-0000000000c2';
  const idOf = (entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
  /** A registered project whose entry `n` holds one citation link, `marker`, so that following an address shows which project it reached. */
  function marked(fx: ReturnType<typeof federationFixture>, folder: string, uuid: string, n: number, marker: string) {
    const project = fx.project(folder, uuid);
    applyEntryLinksSchema(project.db);
    seed(project.db, n, { entry_id: `${uuid}:${n}`, content: `Entry ${n} of ${folder}.`,
      links: JSON.stringify([{ rel: 'relies_on', kind: 'citation', text: marker, recorded: '2026-11-16T12:00:00Z' }]) });
    return project;
  }
  /** Gives a registered project a new name, in the registry and in its own database, as a rename does. */
  function rename(fx: ReturnType<typeof federationFixture>, project: { db: Database }, uuid: string, name: string) {
    fx.fed.run('UPDATE projects SET name = ? WHERE id = ?', [name, uuid]);
    project.db.run("UPDATE project_meta SET value = ? WHERE key IN ('project_name', 'project_id')", [name]);
  }
  const storedLinks = (entryId: string) => db.query<{ links: string }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(entryId)!.links;
  /** Follow the holder; then follow the target address it printed; return what was printed and the marker reached. */
  async function followPrinted(holder: string, fed: Database) {
    const row = (await links({ entry_id: a(holder) }, fed)).rows[0];
    const reached = JSON.parse(await raw({ entry_id: row.target }, fed));
    return { printed: row.target, observed: row.observed, reached: reached.error ?? reached.rows.map((link: any) => link.target) };
  }

  test('R1: a target renamed after its link was written, and its old name then given to another project, prints an address that reaches it', async () => {
    const fx = federationFixture();
    try {
      const A = marked(fx, 'alpha', UA, 7, 'Marker A');
      const holder = (await create(db, 'Relies on alpha 7.', [{ rel: 'relies_on', entry: 'alpha:7' }], fx.fed)).entry_id;
      const before = storedLinks(holder);
      expect(JSON.parse(before)[0]).toMatchObject({ project: UA, n: 7, written: 'alpha:7' });
      rename(fx, A, UA, 'beta');
      const B = marked(fx, 'alpha-later', UB, 7, 'Marker B');
      rename(fx, B, UB, 'alpha');
      const out = await followPrinted(holder, fx.fed);
      expect(out.printed).toBe('beta:7');
      expect(out.observed).toMatchObject({ entry: 'current' });
      expect(out.reached).toEqual(['Marker A']);
      // The old spelling, given back, now names the other project: the reason it is never printed.
      expect((await links({ entry_id: 'alpha:7' }, fx.fed)).rows.map((link: any) => link.target)).toEqual(['Marker B']);
      // Reverse from A's printed address finds the holder; nothing stored changed.
      expect((await links({ target: 'beta:7' }, fx.fed)).rows.map((row: any) => row.from)).toEqual([a(holder)]);
      expect(storedLinks(holder)).toBe(before);
    } finally { fx.close(); }
  });

  test('R1 controls: a rename with the old name left unused; a rename into a name two projects share', async () => {
    const fx = federationFixture();
    try {
      const A = marked(fx, 'alpha', UA, 7, 'Marker A');
      const C = marked(fx, 'gamma', UC, 7, 'Marker C');
      const onA = (await create(db, 'Relies on alpha 7.', [{ rel: 'relies_on', entry: 'alpha:7' }], fx.fed)).entry_id;
      const onC = (await create(db, 'Relies on gamma 7.', [{ rel: 'relies_on', entry: 'gamma:7' }], fx.fed)).entry_id;
      const stored = [storedLinks(onA), storedLinks(onC)];
      // A renamed; its old name stays unused.
      rename(fx, A, UA, 'beta');
      expect(await followPrinted(onA, fx.fed)).toMatchObject({ printed: 'beta:7', reached: ['Marker A'] });
      // C renamed into a name A now holds: both are printed by ID, and each ID reaches its own project.
      rename(fx, C, UC, 'beta');
      expect(await followPrinted(onA, fx.fed)).toMatchObject({ printed: `${UA}:7`, reached: ['Marker A'] });
      expect(await followPrinted(onC, fx.fed)).toMatchObject({ printed: `${UC}:7`, reached: ['Marker C'] });
      expect((await links({ entry_id: a(onA) }, fx.fed)).coverage.projects_searched).toEqual(['cp106']);
      expect([storedLinks(onA), storedLinks(onC)]).toEqual(stored);
    } finally { fx.close(); }
  });

  test('R2: the caller\'s own name reaches its own project although another registered project shares it; the other one prints by ID', async () => {
    const fx = federationFixture();
    try {
      // The home is registered under its own name, and so is a second project.
      registerProject(fx.fed, HOME, root, 'cp106');
      const own = (await create(db, 'The home entry.')).entry_id;
      const number = n(own);
      const twin = marked(fx, 'cp106-twin', UB, number, 'Marker twin');
      rename(fx, twin, UB, 'cp106');
      expect(lookupRegistry(fx.fed, 'cp106')).toMatchObject({ status: 'ambiguous' });
      await update(db, own, { links_change: { add: [{ rel: 'relies_on', citation: 'Marker home' }] } }, fx.fed);
      // The twin's entry relies on the home entry, by the home's ID.
      twin.db.run('UPDATE state_entries SET links = ? WHERE entry_id = ?', [JSON.stringify([
        { rel: 'relies_on', kind: 'entry', project: HOME, n: number, written: `${HOME}:${number}`, recorded: '2026-11-16T12:00:00Z' }]), `${UB}:${number}`]);
      // Forward and reverse by the shared name select the home.
      expect((await links({ entry_id: `cp106:${number}` }, fx.fed)).rows.map((link: any) => link.target)).toEqual(['Marker home']);
      const reverse = await links({ target: `cp106:${number}`, cross_project: true }, fx.fed);
      expect(reverse.target.entry_id).toBe(`cp106:${number}`);
      // The twin's row is printed by its ID, and its label carries the ID; the home keeps its name.
      expect(reverse.rows.map((row: any) => row.from)).toEqual([`${UB}:${number}`]);
      expect(reverse.coverage.projects_searched).toEqual(expect.arrayContaining(['cp106', `cp106 (${UB})`]));
      // Both IDs select their own entries.
      expect((await links({ entry_id: `${HOME}:${number}` }, fx.fed)).rows.map((link: any) => link.target)).toEqual(['Marker home']);
      expect((await links({ entry_id: `${UB}:${number}` }, fx.fed)).rows.map((link: any) => link.target)).toEqual([`cp106:${number}`]);
      // A home link to the twin prints the twin's ID, which reaches it.
      const holder = (await create(db, 'Relies on the twin.', [{ rel: 'relies_on', entry: `${UB}:${number}` }], fx.fed)).entry_id;
      expect(await followPrinted(holder, fx.fed)).toMatchObject({ printed: `${UB}:${number}`, reached: [`cp106:${number}`] });
      // With the home not registered, the registry gives the name to the twin alone; it still prints by ID, because the
      // caller's own name, given back, reaches the caller's own project first.
      fx.fed.run('UPDATE projects SET active = 0 WHERE id = ?', [HOME]);
      expect(lookupRegistry(fx.fed, 'cp106')).toMatchObject({ status: 'resolved', id: UB });
      expect(await followPrinted(holder, fx.fed)).toMatchObject({ printed: `${UB}:${number}`, reached: [`cp106:${number}`] });
    } finally { fx.close(); }
  });

  test('R3: an inactive version replaced by a current entry is not an earlier version of it, by supersede or by witnessed merge', async () => {
    const origin = (await create(db, 'A retained row of an inactive type.')).entry_id;
    const onOrigin = (await create(db, 'Relies on the retained row.', [to(origin)])).entry_id;
    const successor = (await create(db, 'A current entry that replaced it.')).entry_id;
    const mergedFrom = (await create(db, 'Another retained row of an inactive type.')).entry_id;
    const onMergedFrom = (await create(db, 'Relies on the other retained row.', [to(mergedFrom)])).entry_id;
    const merged = (await create(db, 'A current entry merged from it.')).entry_id;
    db.run("UPDATE state_entries SET type = 'context_consolidated', invalid_at = datetime('now') WHERE entry_id IN (?, ?)", [origin, mergedFrom]);
    db.run('UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?', [idOf(origin), successor]);
    db.run('UPDATE state_entries SET metadata = ? WHERE entry_id = ?', [JSON.stringify({ merge_sources: [mergedFrom] }), merged]);
    db.run('INSERT INTO state_lineage (synthesized_state_entry_id, source_state_entry_id) VALUES (?, ?)', [idOf(merged), idOf(mergedFrom)]);
    // Core replacement gives neither inactive origin a successor.
    const replacements = findReplacements(db, [idOf(origin), idOf(mergedFrom)]);
    expect([...replacements.values()]).toEqual([{ immediate: null, current: null }, { immediate: null, current: null }]);
    expect((await links({ target: a(successor) })).rows).toEqual([]);
    expect((await links({ target: a(merged) })).rows).toEqual([]);
    // Control: with the origins active, both are earlier versions.
    db.run("UPDATE state_entries SET type = 'observation' WHERE entry_id IN (?, ?)", [origin, mergedFrom]);
    expect(pick((await links({ target: a(successor) })).rows, ['from', 'earlier_version_of'])).toEqual([{ from: a(onOrigin), earlier_version_of: a(successor) }]);
    expect(pick((await links({ target: a(merged) })).rows, ['from', 'earlier_version_of'])).toEqual([{ from: a(onMergedFrom), earlier_version_of: a(merged) }]);
  });
});

describe('Final read (H1, H2; dispositions of 21:36): an address the tool prints reaches the stored project and number', () => {
  const HOME = 'c1060000-0000-4000-8000-000000000001';
  const REC = '2026-11-16T12:00:00Z';
  const homeName = (name: string) => db.run("UPDATE project_meta SET value = ? WHERE key = 'project_name'", [name]);
  const storedLinks = (target: Database, entryId: string) =>
    target.query<{ links: string | null }, [string]>('SELECT links FROM state_entries WHERE entry_id = ?').get(entryId)!.links;
  const setLinks = (target: Database, entryId: string, list: object[]) =>
    target.run('UPDATE state_entries SET links = ? WHERE entry_id = ?', [JSON.stringify(list), entryId]);
  const marker = (pid: string, num: number, rel = 'relies_on') => ({ rel, kind: 'citation', text: `M:${pid}:${num}`, note: `M:${pid}:${num}`, recorded: REC });
  /** A stored entry link from `holder` to `<pid>:<num>`; its note names both ends, so a row shows what it must reach. */
  const entryLink = (holder: string, pid: string, num: number, rel = 'relies_on', extra: Record<string, unknown> = {}, notePid = pid) =>
    ({ rel, kind: 'entry', project: pid, n: num, written: `${pid}:${num}`, note: `L:${holder}>${notePid}:${num}:${rel}`, recorded: REC, ...extra });
  /** A registered project `id` named `name` (registry and its own database); entries `numbers`, each holding its marker. */
  function project(fx: ReturnType<typeof federationFixture>, folder: string, id: string, name: string, numbers: number[]) {
    const p = fx.project(folder, id);
    applyEntryLinksSchema(p.db);
    fx.fed.run('UPDATE projects SET name = ? WHERE id = ?', [name, id]);
    p.db.run("UPDATE project_meta SET value = ? WHERE key = 'project_name'", [name]);
    for (const num of numbers) seed(p.db, num, { entry_id: `${id}:${num}`, content: `Entry ${num} of ${name}.`, links: JSON.stringify([marker(id, num)]) });
    return p;
  }
  /** The citations an address reaches when given back as `entry_id` (its marker), or the refusal. */
  async function reach(address: string, fed: Database, caller: Database = db): Promise<string> {
    try {
      const { result } = await followLinks({ db: caller, projectPath: root, federationDb: fed }, { entry_id: address });
      return result.rows.filter(row => row.kind === 'citation').map(row => row.target).join('|');
    } catch (error) { return `error: ${(error as Error).message}`; }
  }
  const printedTarget = async (holder: string, fed: Database) => (await links({ entry_id: a(holder) }, fed)).rows[0].target;

  test('H1: a name the address pattern does not admit prints by ID, which reaches the project; an admitted name prints as before', async () => {
    const fx = federationFixture();
    try {
      const target = (await create(db, 'The home target.', [{ rel: 'relies_on', citation: 'Marker home' }])).entry_id;
      const holder = (await create(db, 'Relies on the home target by UUID.', [{ rel: 'relies_on', entry: `${HOME}:${n(target)}` }])).entry_id;
      project(fx, 'p-other', 'a1000000-0000-4000-8000-0000000000a1', 'Other Notes', [7]);
      project(fx, 'p-scratch', 'b1000000-0000-4000-8000-0000000000b1', '_scratch', [7]);
      project(fx, 'p-plain', 'c2000000-0000-4000-8000-0000000000c2', 'plain-notes', [7]);
      const onOther = (await create(db, 'Relies on Other Notes 7.', [{ rel: 'relies_on', entry: 'a1000000-0000-4000-8000-0000000000a1:7' }], fx.fed)).entry_id;
      const onScratch = (await create(db, 'Relies on _scratch 7.', [{ rel: 'relies_on', entry: 'b1000000-0000-4000-8000-0000000000b1:7' }], fx.fed)).entry_id;
      const onPlain = (await create(db, 'Relies on plain-notes 7.', [{ rel: 'relies_on', entry: 'plain-notes:7' }], fx.fed)).entry_id;
      const holders = [holder, onOther, onScratch, onPlain];
      const stored = holders.map(entry => storedLinks(db, entry));
      // The caller's own project, under a name with a space, one with a leading underscore, and the admitted control.
      for (const [name, prefix, label] of [['Case Notes', HOME, `Case Notes (${HOME})`], ['_home', HOME, `_home (${HOME})`], ['Case-Notes', 'Case-Notes', 'Case-Notes']]) {
        homeName(name);
        const printed = await printedTarget(holder, fx.fed);
        expect(printed).toBe(`${prefix}:${n(target)}`);
        expect(await reach(printed, fx.fed)).toBe('Marker home');
        const subject = await links({ entry_id: printed }, fx.fed);
        expect(subject.entry.entry_id).toBe(printed);
        expect(subject.coverage.projects_searched).toEqual([label]);
      }
      // Other projects: a name with a space and one with a leading underscore print by ID; the ordinary name prints as it is.
      homeName('cp106');
      const expected: Array<[string, string]> = [[onOther, 'a1000000-0000-4000-8000-0000000000a1:7'], [onScratch, 'b1000000-0000-4000-8000-0000000000b1:7'], [onPlain, 'plain-notes:7']];
      for (const [entry, address] of expected) {
        expect(await printedTarget(entry, fx.fed)).toBe(address);
        expect(await reach(address, fx.fed)).toBe(`M:${address.startsWith('plain') ? 'c2000000-0000-4000-8000-0000000000c2:7' : address}`);
      }
      const reverse = await links({ target: 'a1000000-0000-4000-8000-0000000000a1:7', cross_project: true }, fx.fed);
      expect(reverse.coverage.projects_searched).toEqual(expect.arrayContaining(
        ['cp106', 'Other Notes (a1000000-0000-4000-8000-0000000000a1)', '_scratch (b1000000-0000-4000-8000-0000000000b1)', 'plain-notes']));
      expect(holders.map(entry => storedLinks(db, entry))).toEqual(stored);
    } finally { fx.close(); }
  });

  test('H2: with the caller named after another project\'s ID, that project is still reached by its name and through the links that name it', async () => {
    const fx = federationFixture();
    const R = 'a1000000-0000-4000-8000-0000000000a1';
    try {
      const own = (await create(db, 'The home entry.', [{ rel: 'relies_on', citation: 'Marker home' }])).entry_id;
      const number = n(own);
      const remote = project(fx, 'p-beta', R, 'beta', [number]);
      const remoteMarker = `M:${R}:${number}`;
      const check = async (callerNamedR: boolean) => {
        expect(await reach(`beta:${number}`, fx.fed)).toBe(remoteMarker);
        const holder = (await create(db, 'Relies on beta.', [{ rel: 'relies_on', entry: `beta:${number}` }], fx.fed)).entry_id;
        expect(JSON.parse(storedLinks(db, holder)!)[0]).toMatchObject({ project: R, n: number, written: `beta:${number}` });
        const printed = await printedTarget(holder, fx.fed);
        expect(printed).toBe(`beta:${number}`);
        expect(await reach(printed, fx.fed)).toBe(remoteMarker);
        // Raw `R:n` keeps the own-form precedence: the caller's own project when it is named R.
        expect(await reach(`${R}:${number}`, fx.fed)).toBe(callerNamedR ? 'Marker home' : remoteMarker);
        return holder;
      };
      const before = await check(false); // the control: a conventional caller name
      homeName(R);
      const holder = await check(true);
      // Typed by the caller named R, `R:n` is its own entry: stored under its own ID.
      const ownHolder = (await create(db, 'Relies on R n, the home entry.', [{ rel: 'relies_on', entry: `${R}:${number}` }], fx.fed)).entry_id;
      expect(JSON.parse(storedLinks(db, ownHolder)!)[0]).toMatchObject({ project: HOME, n: number });
      // Section 3, the wider look. A fetch gives target_now only for the caller's own entries, by ID.
      const row = (entry: string) => db.query<Record<string, unknown>, [string]>('SELECT * FROM state_entries WHERE entry_id = ?').get(entry)!;
      const fetched = (entry: string) => (fetchedLinksPart(db, row(entry)) as unknown as { items: Array<Record<string, unknown>> }).items[0];
      expect(fetched(holder).target_now).toBeUndefined();
      expect(fetched(ownHolder).target_now).toEqual({ entry: 'current' });
      // The checks a write makes, and sams_links' observations, read the remote: its entry is disputed, the caller's is not.
      remote.db.run("UPDATE state_entries SET epistemic_status = 'disputed' WHERE entry_id = ?", [`${R}:${number}`]);
      const written = await create(db, 'Relies on beta again.', [{ rel: 'relies_on', entry: `beta:${number}` }], fx.fed);
      const observedAtWrite = await observeWriteLinks(written, () => ({ home: db, root, federationDb: fx.fed }));
      expect((observedAtWrite as any).links.added[0].observed).toMatchObject({ entry: 'current', status: 'disputed' });
      expect((await links({ entry_id: a(holder) }, fx.fed)).rows[0].observed).toMatchObject({ entry: 'current', status: 'disputed' });
      expect((await links({ entry_id: a(ownHolder) }, fx.fed)).rows[0].observed).not.toHaveProperty('status');
      // linked_from on a change to the caller's entry lists only the link stored under the caller's ID.
      const changed = await update(db, own, { content: 'The home entry, revised.' }, fx.fed);
      expect((changed as any).links.linked_from.entries.map((entry: any) => entry.entry_id)).toEqual([ownHolder]);
      // And a reverse lookup of the caller's entry finds only that link.
      expect((await links({ target: a(own), cross_project: true }, fx.fed)).rows.map((r: any) => r.from)).toEqual([`${R}:${n(ownHolder)}`]);
      expect(JSON.parse(storedLinks(db, before)!)[0]).toMatchObject({ project: R, n: number });
    } finally { fx.close(); }
  });

  test('the caller\'s ID forms include the prefix its entries are keyed by: a project without a UUID finds the links others store under its registry ID', async () => {
    const fx = federationFixture();
    try {
      const dev = fx.project('p-dev', 'dev-like-id');
      applyEntryLinksSchema(dev.db);
      dev.db.run("DELETE FROM project_meta WHERE key = 'project_uuid'");
      dev.db.run("INSERT INTO project_meta(key, value) VALUES ('project_id', 'dev-like-id') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
      dev.db.run("UPDATE project_meta SET value = 'dev-like-notes' WHERE key = 'project_name'");
      fx.fed.run("UPDATE projects SET name = 'dev-like-notes' WHERE id = 'dev-like-id'");
      seed(dev.db, 5, { entry_id: 'dev-like-id:5', content: 'An entry of a project without a UUID.', links: JSON.stringify([marker('dev-like-id', 5)]) });
      // The write path stores a link to it under its registry ID, whatever spelling names it.
      const holder = (await create(db, 'Relies on dev-like-notes 5.', [{ rel: 'relies_on', entry: 'dev-like-notes:5' }], fx.fed)).entry_id;
      const stored = JSON.parse(storedLinks(db, holder)!)[0];
      expect(stored).toMatchObject({ project: 'dev-like-id', n: 5 });
      // A registered project on disk holds that link; the project without a UUID, as the caller, finds it.
      const other = project(fx, 'p-other', 'a1000000-0000-4000-8000-0000000000a1', 'other', [7]);
      setLinks(other.db, 'a1000000-0000-4000-8000-0000000000a1:7', [marker('a1000000-0000-4000-8000-0000000000a1', 7), stored]);
      const { result } = await followLinks({ db: dev.db, projectPath: dev.path, federationDb: fx.fed }, { target: 'dev-like-id:5', cross_project: true });
      expect(result.rows.map(row => row.from)).toEqual(['other:7']);
      expect(await reach('other:7', fx.fed, dev.db)).toBe('M:a1000000-0000-4000-8000-0000000000a1:7');
    } finally { fx.close(); }
  });

  test('property: every entry address printed in forward, reverse and gaps results reaches its stored project and number, or is a listed limit', async () => {
    const fx = federationFixture();
    const P = {
      caseNotes: 'd1000000-0000-4000-8000-0000000000d1', scratch: 'd2000000-0000-4000-8000-0000000000d2', cafe: 'd3000000-0000-4000-8000-0000000000d3',
      twinA: 'd4000000-0000-4000-8000-0000000000d4', twinB: 'd5000000-0000-4000-8000-0000000000d5', gammaNamed: 'd8000000-0000-4000-8000-0000000000d8',
      plain: 'da000000-0000-4000-8000-0000000000da', remoteR: 'dc000000-0000-4000-8000-0000000000dc', unlisted: 'dd000000-0000-4000-8000-0000000000dd',
    };
    try {
      // The caller's entries: a target and its successor, a holder of every kind of link, an entry with no relies_on.
      const first = (await create(db, 'The home target, first version.')).entry_id;
      const tNew = (await supersede(db, first, { new_content: 'The home target, revised.' })).new_entry_id as string;
      const census = (await create(db, 'A home entry that relies on nothing.')).entry_id;
      const hh = (await create(db, 'The home holder.')).entry_id;
      const tn = n(tNew);
      setLinks(db, first, [marker(HOME, n(first))]);
      setLinks(db, tNew, [marker(HOME, tn)]);
      setLinks(db, census, [marker(HOME, n(census), 'conflicts_with')]);
      // Other projects: a name with a space, a leading underscore, a non-ASCII letter; two sharing a name; a name equal to
      // another project's ID (and that project, with a non-UUID ID); the pair of L1; an ordinary name; the project named R
      // with the caller's entry number; a project without a UUID whose name differs from its project ID.
      const p1 = project(fx, 'p1', P.caseNotes, 'Case Notes', [7, 8, 9]);
      project(fx, 'p2', P.scratch, '_scratch', [7]);
      const p3 = project(fx, 'p3', P.cafe, 'Café', [7, 8]);
      project(fx, 'p4', P.twinA, 'twin', [7]);
      project(fx, 'p5', P.twinB, 'twin', [7]);
      const pA = project(fx, 'p6', 'alpha', 'beta', [7, 9]);
      project(fx, 'p7', 'beta', 'alpha', [7]);
      project(fx, 'p8', P.gammaNamed, 'gamma-id', [7]);
      project(fx, 'p9', 'gamma-id', 'delta', [7]);
      project(fx, 'p10', P.plain, 'plain', [7]);
      project(fx, 'p12', P.remoteR, 'remote-r', [tn]);
      const nu = project(fx, 'p13', 'nu-id', 'NU Notes', [5, 6]);
      nu.db.run("DELETE FROM project_meta WHERE key = 'project_uuid'");
      nu.db.run("INSERT INTO project_meta(key, value) VALUES ('project_id', 'nu-id') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
      // Replacements: 7 replaced by 8 in Case Notes and Café.
      for (const [p, id] of [[p1, P.caseNotes], [p3, P.cafe]] as const) {
        const seven = p.db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(`${id}:7`)!.id;
        p.db.run("UPDATE state_entries SET invalid_at = '2026-11-16T13:00:00Z' WHERE id = ?", [seven]);
        p.db.run('UPDATE state_entries SET supersedes_id = ? WHERE entry_id = ?', [seven, `${id}:8`]);
      }
      const old = { checked: '2026-01-01T00:00:00Z' }; // checked before the replacement: a problem
      setLinks(db, hh, [marker(HOME, n(hh)),
        ...[P.caseNotes, P.cafe].map(pid => entryLink(hh, pid, 7, 'relies_on', old)),
        ...[P.scratch, P.twinA, P.twinB, 'alpha', P.gammaNamed, 'gamma-id', P.plain, P.unlisted, 'nu-id'].map(pid => entryLink(hh, pid, pid === 'nu-id' ? 5 : 7)),
        entryLink(hh, P.remoteR, tn), entryLink(hh, HOME, tn),
        entryLink(hh, P.scratch, 7, 'conflicts_with'), entryLink(hh, P.gammaNamed, 7, 'conflicts_with')]);
      setLinks(p1.db, `${P.caseNotes}:9`, [marker(P.caseNotes, 9), entryLink(`${P.caseNotes}:9`, HOME, n(first)), entryLink(`${P.caseNotes}:9`, P.plain, 7, 'conflicts_with')]);
      setLinks(pA.db, 'alpha:9', [marker('alpha', 9), entryLink('alpha:9', P.plain, 7, 'conflicts_with')]);
      // The project without a UUID: one own link (stored under its name, the canonical form) and the caller's link above.
      setLinks(nu.db, 'nu-id:5', [marker('nu-id', 5), entryLink('nu-id:5', 'NU Notes', 6, 'relies_on', {}, 'NU Notes')]);
      const holders: Array<[Database, string]> = [[db, hh], [p1.db, `${P.caseNotes}:9`], [pA.db, 'alpha:9'], [nu.db, 'nu-id:5']];
      const stored = holders.map(([target, entry]) => storedLinks(target, entry));
      const successors = new Map([[`${P.caseNotes}:7`, 8], [`${P.cafe}:7`, 8], [`${HOME}:${n(first)}`, tn]]);
      const split = (address: string): [string, number] => [address.slice(0, address.lastIndexOf(':')), Number(address.slice(address.lastIndexOf(':') + 1))];
      // The listed limits (section 5): both projects of L1 (A, which the caller's holder names, and B, which a gaps listing
      // shows), a project the registry does not list, and the own links of a project without a UUID, stored under its name.
      const LIMITS = new Set(['alpha', 'beta', P.unlisted, 'nu notes']);
      for (const callerName of ['Home Notes', P.remoteR]) {
        homeName(callerName);
        const checks: Array<{ printed: string; pid: string; num: number; field: string }> = [];
        const ctx = { db, projectPath: root, federationDb: fx.fed };
        const calls: Array<[Record<string, unknown>, [string, number] | null]> = [
          [{ entry_id: a(hh), depth: 2 }, [HOME, n(hh)]], [{ entry_id: `${P.caseNotes}:9` }, [P.caseNotes, 9]],
          [{ target: a(tNew), cross_project: true }, [HOME, tn]], [{ gaps: {}, cross_project: true }, null], [{ gaps: { problems: true }, cross_project: true }, null],
        ];
        for (const [args, subject] of calls) {
          const { result } = await followLinks(ctx, args as never);
          const header = (result.entry ?? result.target) as Record<string, string> | undefined;
          if (header?.entry_id && subject) checks.push({ printed: header.entry_id, pid: subject[0], num: subject[1], field: 'header' });
          for (const row of result.rows) {
            const note = row.note;
            if (note?.startsWith('M:')) { const [pid, num] = split(note.slice(2)); checks.push({ printed: row.from, pid, num, field: 'from' }); }
            else if (note?.startsWith('L:')) {
              const [h, t] = note.slice(2).split('>');
              const [hp, hn] = split(h); checks.push({ printed: row.from, pid: hp, num: hn, field: 'from' });
              const [tp, tnum] = split(t.slice(0, t.lastIndexOf(':')));
              if (row.kind === 'entry') checks.push({ printed: row.target!, pid: tp, num: tnum, field: 'target' });
              const observed = row.observed as Record<string, unknown> | undefined;
              for (const key of ['successor', 'current_successor'] as const) {
                if (typeof observed?.[key] === 'string') checks.push({ printed: observed[key] as string, pid: tp, num: successors.get(`${tp}:${tnum}`)!, field: key });
              }
            } else if (row.gap === 'no relies_on') checks.push({ printed: row.from, pid: HOME, num: n(census), field: 'census' });
            else throw new Error(`a row the fixture does not explain: ${JSON.stringify(row)}`);
            if (row.earlier_version_of && subject) checks.push({ printed: row.earlier_version_of, pid: subject[0], num: subject[1], field: 'earlier_version_of' });
          }
        }
        const limitsMet = new Set<string>();
        for (const check of checks) {
          const reached = await reach(check.printed, fx.fed);
          const expected = `M:${check.pid}:${check.num}`;
          if (LIMITS.has(check.pid.toLowerCase())) {
            limitsMet.add(check.pid.toLowerCase());
            expect({ ...check, ok: reached.startsWith('error: ') || reached === expected }).toEqual({ ...check, ok: true });
            if (check.pid === 'alpha') expect(reached).toContain('more than one registered project');
          } else {
            expect({ ...check, reached }).toEqual({ ...check, reached: expected });
          }
        }
        expect([...limitsMet].sort()).toEqual([...LIMITS].sort());
        for (const field of ['header', 'from', 'target', 'successor', 'current_successor', 'earlier_version_of', 'census']) {
          expect({ field, seen: checks.some(check => check.field === field) }).toEqual({ field, seen: true });
        }
      }
      expect(holders.map(([target, entry]) => storedLinks(target, entry))).toEqual(stored);
    } finally { fx.close(); }
  }, 120_000);
});
