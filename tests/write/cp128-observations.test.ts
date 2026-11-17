/**
 * CP-stm-128 A5 (the checks a write makes on the links it gave, through the tool handlers) and A4's ordering and
 * byte-bound rows with observations: entry outcomes and `after_check` kinds against readSnapshotData's event rule, the
 * dates note, file outcomes against the project folder (the target's on a `target_project` write), the limits and their
 * precedence, `changed_again`, faults that never fail a stored write, and D18 (a write checks only the links it gave).
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { registerProject } from '../../src/core/federation.js';
import { readSnapshotData } from '../../src/injection/snapshot-data.js';
import { nodeLocatorFs, type LocatorFs } from '../../src/files/locator-check.js';
import { observeWriteLinks, setLinkObservationDefaultsForTests, isCleanObservation } from '../../src/write/link-observations.js';
import { followLinks } from '../../src/read/navigation.js';
import { LINK_DATES_NOTE } from '../../src/plugin/read-output-text.js';
import { federationFixture, seed, OTHER } from '../fixtures/cp084.js';
import { create, update, supersede, linksOf, writerDb, steppingClock, resetClock, OWN } from './cp128-fixture.js';

let db: Database;
let root: string;
let fx: ReturnType<typeof federationFixture>;
/** The default facade of every test here: real files, each call recorded with whether the writer was in a transaction. */
let guard: Awaited<ReturnType<typeof recordingFs>>;
beforeEach(async () => {
  db = writerDb(); steppingClock();
  root = mkdtempSync(join(tmpdir(), 'cp128-observe-'));
  mkdirSync(join(root, 'records'), { recursive: true });
  writeFileSync(join(root, 'records', 'letter.md'), 'We received your request on March 3. We received it.');
  fx = federationFixture();
  guard = await recordingFs();
  setLinkObservationDefaultsForTests({ fs: guard.fs });
});
afterEach(() => {
  setLinkObservationDefaultsForTests(); resetClock();
  const inTransaction = guard.inTransaction.filter(Boolean).length;
  db.close(); fx.close();
  // Audit (stages 3-4), item 3: no filesystem call of an observation is made inside the write's transaction.
  expect(inTransaction).toBe(0);
});

const ctx = { sessionID: 'ses_cp128_observe', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;
const tools = (fed: Database | null = fx.fed, projectPath = root) => createOpenCodeTools({ db, readDb: db, embeddingProvider: null,
  sessionManager: new SessionManager(), federationDb: fed, projectPath, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS,
  sessionOperations: pendingSessionOperations, observationHost: pendingObservationHost } as never);
const run = async (tool: string, args: Record<string, unknown>, fed: Database | null = fx.fed) =>
  JSON.parse(await (tools(fed) as any)[tool].execute(args, ctx));
const write = (content: string, links: unknown[], extra: Record<string, unknown> = {}) =>
  run('sams_write', { type: 'observation', content, skip_audn: true, links, ...extra });
const versionOf = (entryId: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;
const numberOf = (entryId: string) => Number(entryId.split(':').at(-1));
const dateOf = (ms: number | null) => ms === null ? 'unknown' : new Date(ms).toISOString().slice(0, 10);
/** last_changed as session start's event rule dates the entry. */
const startDate = (entryId: string) => {
  const data = readSnapshotData(db, new Date(Date.now() + 86_400_000).toISOString());
  return dateOf(data.evidence.get(data.byId.get(entryId)!.id)!.latest);
};

/** A facade that records each call, and whether the writer was then in a transaction, and passes to the real filesystem. */
async function recordingFs(): Promise<{ fs: LocatorFs; calls: string[]; inTransaction: boolean[] }> {
  const real = await nodeLocatorFs();
  const calls: string[] = [];
  const inTransaction: boolean[] = [];
  const note = (call: string) => { calls.push(call); inTransaction.push(db.inTransaction); };
  return { calls, inTransaction, fs: {
    lstat: path => { note(`lstat ${path}`); return real.lstat(path); },
    realpath: path => { note(`realpath ${path}`); return real.realpath(path); },
    read: (path, max) => { note(`read ${path}`); return real.read(path, max); },
  } };
}

describe('A5: entry targets, through the write handler', () => {
  test('current, disputed, replaced, not_found and project_unreachable; after_check kinds; last_changed by the start event rule', async () => {
    const early = '2026-01-01T00:00:00Z';
    const late = '2099-01-01T00:00:00+00:00';
    const revised = (await create(db, 'A target that will be revised.')).entry_id;
    // Created on an earlier day than its revision, so the date shows which event the rule took.
    db.run("UPDATE state_entries SET created_at = '2026-01-15 10:00:00' WHERE entry_id = ?", [revised]);
    await update(db, revised, { content: 'A target, revised.' });
    expect(startDate(revised)).not.toBe('2026-01-15');
    const disputed = (await create(db, 'A target that becomes disputed.')).entry_id;
    await update(db, disputed, { epistemic_status: 'disputed' });
    const old = (await create(db, 'A target replaced twice.')).entry_id;
    const middle = (await supersede(db, old, { new_content: 'The middle version.' })).new_entry_id;
    const last = (await supersede(db, middle, { new_content: 'The last version.' })).new_entry_id;
    registerProject(fx.fed, 'dddddddd-0000-4000-8000-0000000000dd', join(root, 'no-such-project'), 'gone-project');

    const out = await write('An entry relying on several entries.', [
      { rel: 'relies_on', entry: `cp106:${numberOf(revised)}`, checked: early },
      { rel: 'relies_on', entry: `cp106:${numberOf(revised)}`, at: 'later', checked: late },
      { rel: 'relies_on', entry: `cp106:${numberOf(disputed)}`, checked: early },
      { rel: 'relies_on', entry: `cp106:${numberOf(old)}`, checked: early },
      { rel: 'relies_on', entry: 'cp106:999' },
      { rel: 'relies_on', entry: 'gone-project:4' },
    ]);
    expect(out.action).toBe('CREATE');
    const byAt = new Map(out.links.added.map((item: any) => [`${item.target}|${item.at ?? ''}`, item.observed]));
    expect(byAt.get(`cp106:${numberOf(revised)}|`)).toEqual({ entry: 'current', last_changed: startDate(revised), after_check: ['revised'] });
    expect(byAt.get(`cp106:${numberOf(revised)}|later`)).toEqual({ entry: 'current', last_changed: startDate(revised) });
    expect(byAt.get(`cp106:${numberOf(disputed)}|`)).toEqual({ entry: 'current', status: 'disputed', last_changed: startDate(disputed), after_check: ['status_changed'] });
    expect(byAt.get(`cp106:${numberOf(old)}|`)).toEqual({ entry: 'replaced', via: 'supersede', successor: `cp106:${numberOf(middle)}`,
      current_successor: `cp106:${numberOf(last)}`, last_changed: startDate(old), after_check: ['replaced'] });
    expect(byAt.get('cp106:999|')).toEqual({ entry: 'not_found' });
    expect(byAt.get('gone-project:4|')).toEqual({ entry: 'project_unreachable' });
    expect(out.links.dates_note).toBe(LINK_DATES_NOTE);
    // Not clean first, then stored order: only the late-checked current link is clean, so it is listed last.
    expect(out.links.added.at(-1)).toMatchObject({ at: 'later' });
  });

  test("another project's entry is read through its own database; a quote is counted in the named version's text", async () => {
    const other = fx.project('other', OTHER);
    try {
      seed(other.db, 7, { entry_id: `${OTHER}:7`, content: 'Foreign words, and foreign words again.' });
      const own = (await create(db, 'Own words that will change.')).entry_id;
      const next = (await supersede(db, own, { new_content: 'Different successor text.' })).new_entry_id;
      const out = await write('Relies on quoted entries.', [
        { rel: 'relies_on', entry: 'other:7', quote: 'foreign WORDS' },
        { rel: 'relies_on', entry: 'other:7', quote: 'not there' },
        { rel: 'relies_on', entry: `cp106:${numberOf(own)}`, quote: 'Own words that will change' },
      ]);
      const observed = out.links.added.map((item: any) => item.observed);
      expect(observed[0]).toMatchObject({ entry: 'current', quote: 'present_more_than_once' });
      expect(observed[1]).toMatchObject({ entry: 'current', quote: 'not_present' });
      expect(observed[2]).toMatchObject({ entry: 'replaced', successor: `cp106:${numberOf(next)}`, quote: 'present_once' });
    } finally { other.db.close(); }
  });
});

describe('Audit M1: after_check reads the whole history, not its newest 200 rows', () => {
  test('a status change, then 200 revisions, both after checked: after_check names both kinds', async () => {
    const target = (await create(db, 'A target that changes status, then text many times.')).entry_id;
    await update(db, target, { epistemic_status: 'disputed' });
    for (let i = 0; i < 200; i++) await update(db, target, { content: `Revision ${i} of the target.` });
    const out = await write('Relies on a much-revised target.', [{ rel: 'relies_on', entry: `cp106:${numberOf(target)}`, checked: '2026-01-01T00:00:00Z' }]);
    expect(out.links.added[0].observed).toMatchObject({ entry: 'current', status: 'disputed', after_check: ['revised', 'status_changed'] });
    expect(out.links.added[0].observed.last_changed).toBe(startDate(target));
  });

  test('the converse: one revision, then 200 status changes, both after checked', async () => {
    const target = (await create(db, 'A target revised once, then its status changes many times.')).entry_id;
    await update(db, target, { content: 'The one revision.' });
    for (let i = 0; i < 200; i++) await update(db, target, { epistemic_status: i % 2 === 0 ? 'disputed' : 'hypothesis' });
    const out = await write('Relies on a target whose status keeps changing.', [{ rel: 'relies_on', entry: `cp106:${numberOf(target)}`, checked: '2026-01-01T00:00:00Z' }]);
    expect(out.links.added[0].observed).toMatchObject({ entry: 'current', after_check: ['revised', 'status_changed'] });
  });
});

describe('Audit F6: last_changed is the latest event by instant over the whole history; each target is read once a call', () => {
  test('a revision dated Jan 5, then 200 later status changes dated Jan 3: last_changed is Jan 5, with and without checked', async () => {
    const target = (await create(db, 'A target written under a clock that went back.')).entry_id;
    await update(db, target, { content: 'The revision of January 5.' });
    for (let i = 0; i < 200; i++) await update(db, target, { epistemic_status: i % 2 === 0 ? 'disputed' : 'hypothesis' });
    const id = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(target)!.id;
    db.run("UPDATE state_entries SET created_at = '2026-01-01 09:00:00' WHERE id = ?", [id]);
    db.run("UPDATE state_history SET created_at = '2026-01-05 09:00:00' WHERE state_entry_id = ? AND field_changed = 'content'", [id]);
    db.run("UPDATE state_history SET created_at = '2026-01-03 09:00:00' WHERE state_entry_id = ? AND field_changed <> 'content'", [id]);
    // Session start dates it by instant, not by sequence.
    expect(startDate(target)).toBe('2026-01-05');
    const out = await write('Relies on the target, checked and unchecked.', [
      { rel: 'relies_on', entry: `cp106:${numberOf(target)}`, at: 'unchecked' },
      { rel: 'relies_on', entry: `cp106:${numberOf(target)}`, at: 'checked', checked: '2026-01-04T00:00:00Z' },
    ]);
    const byAt = new Map(out.links.added.map((item: any) => [item.at, item.observed]));
    expect(byAt.get('unchecked')).toEqual({ entry: 'current', last_changed: '2026-01-05' });
    expect(byAt.get('checked')).toEqual({ entry: 'current', last_changed: '2026-01-05', after_check: ['revised'] });
  });

  test('three links to one target: its history is read once, in a write and in sams_links', async () => {
    const target = (await create(db, 'One target, named three times.')).entry_id;
    await update(db, target, { content: 'The target, revised.' });
    const statements: string[] = [];
    const proxy = new Proxy(db, {
      get(object, key) {
        const value = (object as unknown as Record<PropertyKey, unknown>)[key];
        if (typeof value !== 'function') return value;
        if (key === 'query' || key === 'prepare') return (sql: string) => { statements.push(String(sql)); return (value as Function).call(object, sql); };
        return (value as Function).bind(object);
      },
    });
    const historyReads = () => statements.filter(sql => sql.includes('FROM state_history sh JOIN state_entries se')).length;
    const three = ['first', 'second', 'third'].map(at => ({ rel: 'relies_on', entry: `cp106:${numberOf(target)}`, at }));
    const handler = createOpenCodeTools({ db: proxy, readDb: proxy, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: fx.fed,
      projectPath: root, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, sessionOperations: pendingSessionOperations,
      observationHost: pendingObservationHost } as never) as any;
    const out = JSON.parse(await handler.sams_write.execute({ type: 'observation', content: 'Names one target three times.', skip_audn: true, links: three }, ctx));
    expect(out.links.added.map((item: any) => item.observed.entry)).toEqual(['current', 'current', 'current']);
    expect(historyReads()).toBe(1);
    statements.length = 0;
    const listed = await followLinks({ db: proxy, projectPath: root, federationDb: null }, { entry_id: `cp106:${numberOf(out.entry_id)}` });
    expect(listed.result.rows).toHaveLength(3);
    expect(historyReads()).toBe(1);
  });
});

describe('Audit (stages 3-4) item 5: after_check at an equal instant and across offsets; a chain that ends retired', () => {
  test('a change at the checked instant is not after it, in any offset spelling; a millisecond earlier it is', async () => {
    const target = (await create(db, 'A target revised at a known instant.')).entry_id;
    await update(db, target, { content: 'Revised at the known instant.' });
    const id = db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(target)!.id;
    db.run("UPDATE state_entries SET created_at = '2026-02-01 00:00:00' WHERE id = ?", [id]);
    db.run("UPDATE state_history SET created_at = '2026-03-01 10:00:00' WHERE state_entry_id = ?", [id]);
    const at = (checked: string, place: string) => ({ rel: 'relies_on', entry: `cp106:${numberOf(target)}`, at: place, checked });
    const out = await write('Relies on one target, checked at several instants.', [
      at('2026-03-01T10:00:00Z', 'equal, Z'),
      at('2026-03-01T04:00:00-06:00', 'equal, -06:00'),
      at('2026-03-01T15:30:00+05:30', 'equal, +05:30'),
      at('2026-03-01T09:59:59.999Z', 'a millisecond before'),
      at('2026-03-01T03:59:59-06:00', 'a second before, -06:00'),
      at('2026-03-01T15:29:00+05:30', 'a minute before, +05:30'),
      at('2026-03-01T10:00:00.001+00:00', 'a millisecond after'),
    ]);
    const byPlace = new Map(out.links.added.map((item: any) => [item.at, item.observed.after_check ?? []]));
    for (const place of ['equal, Z', 'equal, -06:00', 'equal, +05:30', 'a millisecond after']) expect(byPlace.get(place)).toEqual([]);
    for (const place of ['a millisecond before', 'a second before, -06:00', 'a minute before, +05:30']) expect(byPlace.get(place)).toEqual(['revised']);
  });

  test('a target whose chain of replacements ends retired: successor shown, no current successor', async () => {
    const old = (await create(db, 'The first version of a retired line.')).entry_id;
    const last = (await supersede(db, old, { new_content: 'The last version, later retired.' })).new_entry_id;
    db.run("UPDATE state_entries SET invalid_at = '2026-03-02T00:00:00.000Z' WHERE entry_id = ?", [last]);
    const out = await write('Relies on a retired line.', [
      { rel: 'relies_on', entry: `cp106:${numberOf(old)}` },
      { rel: 'relies_on', entry: `cp106:${numberOf(last)}` },
    ]);
    const observed = new Map(out.links.added.map((item: any) => [item.target, item.observed]));
    expect(observed.get(`cp106:${numberOf(old)}`)).toMatchObject({ entry: 'replaced', via: 'supersede', successor: `cp106:${numberOf(last)}`, current_successor: null });
    expect(observed.get(`cp106:${numberOf(last)}`)).toMatchObject({ entry: 'replaced', via: null, successor: null, current_successor: null });
  });
});

describe('A5: file and citation targets, limits, D18', () => {
  test('file outcomes against the project folder; a citation is not_checkable; a result without dates carries no dates note', async () => {
    writeFileSync(join(root, '.env'), 'SECRET=1');
    const out = await write('Relies on files.', [
      { rel: 'relies_on', file: 'records/letter.md', quote: 'received your request on March 3' },
      { rel: 'relies_on', file: 'records/letter.md', quote: 'we received' },
      { rel: 'relies_on', file: 'records/letter.md', quote: 'never written' },
      { rel: 'relies_on', file: 'records/letter.md' },
      { rel: 'relies_on', file: 'records/none.md' },
      { rel: 'relies_on', file: '.env' },
      { rel: 'conflicts_with', citation: 'Poe R. A null result. 2022.' },
    ]);
    const seen = Object.fromEntries(out.links.added.map((item: any) => [`${item.quote ?? item.target}`, item.observed]));
    expect(seen['received your request on March 3']).toEqual({ file: 'present_once' });
    expect(seen['we received']).toEqual({ file: 'present_more_than_once' });
    expect(seen['never written']).toEqual({ file: 'not_present' });
    expect(seen['records/letter.md']).toEqual({ file: 'found' });
    expect(seen['records/none.md']).toEqual({ file: 'file_not_found' });
    expect(seen['.env']).toEqual({ file: 'refused', why: 'secret_style_name' });
    expect(seen['Poe R. A null result. 2022.']).toEqual({ citation: 'not_checkable' });
    expect(out.links.dates_note).toBeUndefined();
    // The transaction guard is not vacuous: these checks went through it, every one outside a transaction.
    expect(guard.calls.some(call => call.startsWith('read '))).toBe(true);
    expect(guard.inTransaction.every(flag => !flag)).toBe(true);
  });

  test('a target_project write resolves files in the target project\'s folder', async () => {
    const other = fx.project('other', OTHER);
    try {
      const { applyEntryLinksSchema } = await import('../../src/core/entry-links-schema.js');
      applyEntryLinksSchema(other.db);
      mkdirSync(join(other.path, 'notes'), { recursive: true });
      writeFileSync(join(other.path, 'notes', 'only-there.md'), 'Words found only in the target folder.');
      const out = await write('Routed with a file link.', [
        { rel: 'relies_on', file: 'notes/only-there.md', quote: 'only in the target folder' },
        { rel: 'relies_on', file: 'records/letter.md' },
      ], { target_project: 'other' });
      // Not clean first: the path that exists only in this project's folder is not found in the target's.
      expect(out.links.added.map((item: any) => [item.target, item.observed])).toEqual([
        ['records/letter.md', { file: 'file_not_found' }], ['notes/only-there.md', { file: 'present_once' }]]);
    } finally { other.db.close(); }
  });

  test('D18: a text-only update of an entry holding file links makes no filesystem call and reports them carried', async () => {
    const created = await write('Holds file links.', [{ rel: 'relies_on', file: 'records/letter.md', quote: 'March 3' }]);
    const recorded = await recordingFs();
    setLinkObservationDefaultsForTests({ fs: recorded.fs });
    const out = await run('sams_update', { entry_id: created.entry_id, version: versionOf(created.entry_id), content: 'New text.', reason: 'r' });
    expect(out.links).toEqual({ carried: [expect.objectContaining({ target: 'records/letter.md', observed: { not_checked: 'carried' } })] });
    expect(recorded.calls).toEqual([]);
  });

  test('the time budget: links after it is spent are not_checked: time, the stored write intact', async () => {
    // The clock: the call starts at 0; the first link is checked at 0 (twice: before the target and in the file check);
    // by the second link 600 ms have passed, past the 500 ms budget.
    const times = [0, 0, 0, 600];
    setLinkObservationDefaultsForTests({ fs: guard.fs, now: () => times.length > 1 ? times.shift()! : times[0] });
    const out = await write('Time-limited.', [
      { rel: 'relies_on', file: 'records/letter.md', quote: 'March 3' },
      { rel: 'relies_on', citation: 'A source.' },
      { rel: 'relies_on', file: 'records/letter.md' },
    ]);
    // Not clean first: the two cut by time, then the one observed.
    expect(out.links.added.map((item: any) => [item.target, item.observed])).toEqual([
      ['A source.', { not_checked: 'time' }], ['records/letter.md', { not_checked: 'time' }], ['records/letter.md', { file: 'present_once' }]]);
    expect(linksOf(db, out.entry_id)).toHaveLength(3);
  });

  test('the file cap: later quoted links on new paths are file_cap; a path already read is served; unquoted links still observed', async () => {
    writeFileSync(join(root, 'records', 'b.md'), 'beta');
    setLinkObservationDefaultsForTests({ fs: guard.fs, limits: { maxFileBytes: 4 * 1024 * 1024, maxFilesRead: 1, timeBudgetMs: 500 } });
    const out = await write('Capped.', [
      { rel: 'relies_on', file: 'records/letter.md', quote: 'March 3' },
      { rel: 'relies_on', file: 'records/b.md', quote: 'beta' },
      { rel: 'relies_on', file: 'records/letter.md', quote: 'received it' },
      { rel: 'relies_on', file: 'records/b.md' },
    ]);
    const seen = new Map(out.links.added.map((item: any) => [`${item.target}|${item.quote ?? ''}`, item.observed]));
    expect(seen.get('records/letter.md|March 3')).toEqual({ file: 'present_once' });
    expect(seen.get('records/b.md|beta')).toEqual({ not_checked: 'file_cap' });
    expect(seen.get('records/letter.md|received it')).toEqual({ file: 'present_once' });
    expect(seen.get('records/b.md|')).toEqual({ file: 'found' });
  });
});

describe('A5: changed_again and faults never fail a stored write', () => {
  test('the entry revised again before its check: every given link is not_checked: changed_again', async () => {
    const { writeEntry } = await import('../../src/write/tools.js');
    const result = await writeEntry(db, { type: 'observation', content: 'Checked late.', skip_audn: true,
      links: [{ rel: 'relies_on', citation: 'A source.' }] }, null, undefined, null);
    await update(db, result.entry_id, { content: 'Revised before the check ran.' });
    await observeWriteLinks(result, () => ({ home: db, root, federationDb: null }));
    expect(result.links!.added![0].observed).toEqual({ not_checked: 'changed_again' });
  });

  test('a check that throws marks its own link fault; a context that cannot be built marks every listed link fault', async () => {
    const { writeEntry } = await import('../../src/write/tools.js');
    const target = (await create(db, 'A target.')).entry_id;
    const result = await writeEntry(db, { type: 'observation', content: 'Fault-prone.', skip_audn: true,
      links: [{ rel: 'relies_on', entry: `cp106:${numberOf(target)}` }, { rel: 'relies_on', citation: 'A source.' }] }, null, undefined, null);
    const throwing = new Proxy(db, { get(base, key) {
      if (key === 'query') return (sql: string) => { if (sql.includes('FROM state_history')) throw new Error('forced'); return base.query(sql); };
      const value = (base as any)[key]; return typeof value === 'function' ? value.bind(base) : value;
    } }) as Database;
    await observeWriteLinks(result, () => ({ home: throwing, root, federationDb: null }));
    expect(result.links!.added!.map(item => item.observed)).toEqual([{ not_checked: 'fault' }, { citation: 'not_checkable' }]);

    const again = await writeEntry(db, { type: 'observation', content: 'No context.', skip_audn: true,
      links: [{ rel: 'relies_on', citation: 'A source.' }] }, null, undefined, null);
    await observeWriteLinks(again, () => { throw new Error('no context'); });
    expect(again.links!.added![0].observed).toEqual({ not_checked: 'fault' });
    expect(linksOf(db, again.entry_id)).toHaveLength(1);
  });

  test('nothing in the observer throws, from its first line: a result whose links cannot be read is returned as it came', async () => {
    const odd = { entry_id: 'x', get links(): never { throw new Error('unreadable result'); } };
    expect(await observeWriteLinks(odd, () => { throw new Error('never built'); })).toBe(odd);
    expect(await observeWriteLinks(null as never, () => { throw new Error('never built'); })).toBeNull();
  });
});

describe('A4 with observations: ordering and the byte bound', () => {
  test('20 links of which 8 not clean: the 8 first, then stored order, more: 8; a disputed current target sorts not clean', async () => {
    const disputed = (await create(db, 'Disputed target.')).entry_id;
    await update(db, disputed, { epistemic_status: 'disputed' });
    const links: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      if (i % 5 === 2) links.push({ rel: 'relies_on', entry: `cp106:${900 + i}` });           // not_found: not clean (4)
      else if (i % 5 === 4) links.push({ rel: 'relies_on', entry: `cp106:${numberOf(disputed)}`, at: `p${i}` }); // disputed (4)
      else links.push({ rel: 'relies_on', citation: `Source ${i}.` });                         // clean (12)
    }
    const out = await write('Twenty links.', links);
    const listed = out.links.added.map((item: any) => item.at ?? item.target);
    expect(listed).toEqual(['cp106:902', 'p4', 'cp106:907', 'p9', 'cp106:912', 'p14', 'cp106:917', 'p19',
      'Source 0.', 'Source 1.', 'Source 3.', 'Source 5.']);
    expect(out.links.more).toEqual({ added: 8 });
    expect(isCleanObservation({ entry: 'current', last_changed: '2026-11-16', status: 'disputed' } as never)).toBe(false);
    expect(isCleanObservation({ entry: 'current', last_changed: '2026-11-16' } as never)).toBe(true);
  });

  test('the worst case with observations: every list within its stated maximum, the whole result under 40,000 bytes', async () => {
    // Strings heavy in characters that grow when escaped or encoded: `"` and `\` double in JSON, § and dashes take
    // several bytes in UTF-8.
    const heavy = (seed: string) => `"\\§—“${seed}`.repeat(80);
    const quote = heavy('q');
    const t = (await create(db, `${quote} and again ${quote}`)).entry_id;
    await update(db, t, { content: `${quote} revised; ${quote}` });
    await update(db, t, { epistemic_status: 'disputed' });
    const t2 = (await supersede(db, t, { new_content: 'Second version.' })).new_entry_id;
    const t3 = (await supersede(db, t2, { new_content: 'Third version.' })).new_entry_id;
    // The largest observation: a replaced entry with both successors, a date, all three after_check kinds and a quote.
    const link = (i: number) => ({ rel: 'conflicts_with', entry: `cp106:${numberOf(t)}`, at: heavy(`a${i}`), quote,
      checked: '2026-01-01T00:00:00Z', note: heavy('n') });
    const kept = Array.from({ length: 12 }, (_, i) => link(i));
    const dropped = Array.from({ length: 12 }, (_, i) => ({ rel: 'relies_on', citation: heavy(`c${i}`), at: heavy(`x${i}`), quote: heavy(`y${i}`) }));
    const e = (await write('The entry under the worst case.', [...kept, ...dropped])).entry_id;
    for (let i = 0; i < 12; i++) await create(db, `Links to the worst case, ${i}.`, [{ rel: 'relies_on', entry: `cp106:${numberOf(e)}` }]);
    const out = await run('sams_update', { entry_id: e, version: versionOf(e), content: 'A new text for the worst case.', reason: 'r',
      links_change: {
        remove: [...dropped.map(item => ({ citation: item.citation })),
          ...Array.from({ length: 12 }, (_, i) => ({ citation: heavy(`none${i}`), at: heavy('a'), quote: heavy('q') }))],
        add: [...kept, ...Array.from({ length: 12 }, (_, i) => link(100 + i))],
      } });
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    expect(out.links.added).toHaveLength(12);
    expect(out.links.given).toHaveLength(12);
    expect(out.links.removed).toHaveLength(12);
    expect(out.links.not_held).toHaveLength(12);
    expect(out.links.added[0].observed).toEqual({ entry: 'replaced', via: 'supersede', successor: `cp106:${numberOf(t2)}`,
      current_successor: `cp106:${numberOf(t3)}`, last_changed: expect.any(String),
      after_check: ['revised', 'status_changed', 'replaced'], quote: 'present_more_than_once' });
    expect(out.links.given[0].observed).toEqual(out.links.added[0].observed);
    expect(out.links.linked_from).toMatchObject({ count: 12 });
    expect(bytes(out.links.added)).toBeLessThanOrEqual(9_120);
    expect(bytes(out.links.given)).toBeLessThanOrEqual(7_200);
    expect(bytes(out.links.removed)).toBeLessThanOrEqual(5_640);
    expect(bytes(out.links.not_held)).toBeLessThanOrEqual(5_400);
    expect(bytes(out.links.linked_from)).toBeLessThanOrEqual(1_950);
    expect(bytes(out.links.more)).toBeLessThanOrEqual(150);
    expect(bytes(out)).toBeLessThan(40_000);
  });

  test('clean is the closed set of §3.3 and nothing wider', () => {
    const clean = [{ entry: 'current', last_changed: 'unknown' }, { entry: 'current', last_changed: 'x', quote: 'present_once' },
      { file: 'present_once' }, { file: 'found' }, { citation: 'not_checkable' }];
    const notClean = [{ entry: 'current', last_changed: 'x', after_check: ['revised'] }, { entry: 'current', last_changed: 'x', quote: 'not_present' },
      { entry: 'current', last_changed: 'x', status: 'eliminated' }, { entry: 'replaced' }, { entry: 'not_found' }, { entry: 'project_unreachable' },
      { file: 'present_once', lossy_decode: true }, { file: 'present_more_than_once' }, { file: 'too_large' }, { file: 'refused', why: 'link' },
      { not_checked: 'carried' }, { not_checked: 'time' }, { not_checked: 'fault' }];
    for (const observed of clean) expect(isCleanObservation(observed as never)).toBe(true);
    for (const observed of notClean) expect(isCleanObservation(observed as never)).toBe(false);
  });
});
