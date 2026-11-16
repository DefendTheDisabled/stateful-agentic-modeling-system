/**
 * CP-stm-128 stage 5, A10 and A12: `sams_links` through its tool handler (and `followLinks` where a limit is injected).
 * Planted corpora on the migrated writer fixture (project cp106, numbers from 101) and, for other projects, the cp084
 * federation fixture. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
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
import { followLinks, isProblem, LINKS_LIMITS, LINKS_TOOL_MESSAGES, setLinksDefaultsForTests } from '../../src/read/navigation.js';
import { LINK_DATES_NOTE } from '../../src/plugin/read-output-text.js';
import { federationFixture, seed } from '../fixtures/cp084.js';
import { create, update, supersede, merge, writerDb, steppingClock, resetClock, OTHER } from '../write/cp128-fixture.js';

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
    expect(pick(out.rows, ['from', 'gap', 'rel', 'target', 'carried'])).toEqual([
      { from: a(plain), gap: 'no relies_on' },
      { from: a(conflicts), gap: 'no relies_on' },
      { from: a(conflicts), gap: 'conflicts_with', rel: 'conflicts_with', target: a(plain) },
      { from: a(carriedOne), gap: 'no relies_on' },
      { from: a(carriedOne), gap: 'conflicts_with', rel: 'conflicts_with', target: 'records/letter.md', carried: true },
      { from: a(carriedOne), gap: 'carried', rel: 'conflicts_with', target: 'records/letter.md', carried: true },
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
