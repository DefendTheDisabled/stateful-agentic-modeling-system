/**
 * CP-stm-128 A4's `linked_from` rows (§3.3, v1.2 rulings §3): which writes list the linking entries, what a row is,
 * their order and count, `more.linked_from`, the scope sentence, absence when none is found, and a query that fails
 * without failing the stored write. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { LINKED_FROM_SQL } from '../../src/core/entry-links.js';
import { LINKING_ENTRY_SQL, LINKING_FILE_SQL } from '../../src/read/navigation.js';
import { LINKED_FROM_SCOPE } from '../../src/plugin/read-output-text.js';
import { updateEntry } from '../../src/write/tools.js';
import { create, update, supersede, merge, linksOf, writerDb, steppingClock, resetClock, provider, registry, OTHER } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { resetClock(); db.close(); });

const n = (entryId: string) => Number(entryId.split(':').at(-1));
const to = (entryId: string, extra: Record<string, unknown> = {}) => ({ rel: 'relies_on', entry: `cp106:${n(entryId)}`, ...extra });
const against = (entryId: string, extra: Record<string, unknown> = {}) => ({ rel: 'conflicts_with', entry: `cp106:${n(entryId)}`, ...extra });

describe('A4: when linked_from appears', () => {
  test('each trigger lists the linking entries; other writes, checked/note-only changes and equal re-adds do not', async () => {
    const target = (await create(db, 'The target entry.')).entry_id;
    const linking = (await create(db, 'Relies on the target.', [to(target)])).entry_id;
    const row = [{ entry_id: linking, rel: 'relies_on', names: target }];
    const listed = (out: { links?: { linked_from?: unknown } }) => out.links?.linked_from;
    const expected = { count: 1, entries: row, scope: LINKED_FROM_SCOPE };

    // Triggers on update: a text change; a status change to disputed and to eliminated; a link added, removed or relabelled.
    expect(listed(await update(db, target, { content: 'The target, revised.' }))).toEqual(expected);
    expect(listed(await update(db, target, { epistemic_status: 'disputed' }))).toEqual(expected);
    expect(listed(await update(db, target, { epistemic_status: 'verified' }))).toBeUndefined();
    expect(listed(await update(db, target, { epistemic_status: 'eliminated' }))).toEqual(expected);
    const source = { rel: 'relies_on', citation: 'A source of the target.' };
    expect(listed(await update(db, target, { links_change: { add: [source] } }))).toEqual(expected);
    // Given again with a new `checked` or `note` only: the same identities, no trigger.
    expect(listed(await update(db, target, { links_change: { add: [{ ...source, note: 'why' }] } }))).toBeUndefined();
    expect(listed(await update(db, target, { links: [{ ...source, checked: '2026-11-16T09:00-06:00' }] }))).toBeUndefined();
    // Removed and given back in one write: the identities are unchanged.
    expect(listed(await update(db, target, { links_change: { remove: [{ citation: source.citation }], add: [source] } }))).toBeUndefined();
    // A changed relation is a removal and an addition.
    expect(listed(await update(db, target, { links: [{ ...source, rel: 'conflicts_with' }] }))).toEqual(expected);
    expect(listed(await update(db, target, { links_change: { remove: [{ citation: source.citation }] } }))).toEqual(expected);
    // Other updates: a title, tags, a summary.
    expect(listed(await update(db, target, { title: 'A new title' }))).toBeUndefined();
    expect(listed(await update(db, target, { tags: ['t'] }))).toBeUndefined();
    // Every supersede.
    expect(listed(await supersede(db, target, { new_content: 'The successor of the target.' }))).toEqual(expected);
  });

  test('a create lists none, even of a number other entries already name; a write with no linking entry has no key', async () => {
    // Entries name the next numbers before they exist (a well-formed target is accepted).
    const next = n((await create(db, 'Probe for the next number.')).entry_id) + 2;
    await create(db, 'Names a future entry.', [{ rel: 'relies_on', entry: `cp106:${next}` }]);
    const created = await create(db, 'The entry those links name.');
    expect(n(created.entry_id)).toBe(next);
    expect(created).not.toHaveProperty('links');
    // That entry's first text change finds them.
    expect((await update(db, created.entry_id, { content: 'Changed.' })).links?.linked_from).toMatchObject({ count: 1 });
    // An entry nothing names: no key on a trigger.
    const alone = (await create(db, 'Nothing links here.')).entry_id;
    const out = await update(db, alone, { content: 'Changed alone.' });
    expect(out).not.toHaveProperty('links');
  });

  test('every merge lists one row per source, naming that source', async () => {
    const a = (await create(db, 'Source A.')).entry_id;
    const b = (await create(db, 'Source B.')).entry_id;
    const onA = (await create(db, 'Relies on A.', [to(a)])).entry_id;
    const onB = (await create(db, 'Conflicts with B.', [against(b)])).entry_id;
    const out = await merge(db, [a, b], { content: 'A and B merged.' });
    expect(out.links?.linked_from).toEqual({ count: 2, scope: LINKED_FROM_SCOPE, entries: [
      { entry_id: onA, rel: 'relies_on', names: a }, { entry_id: onB, rel: 'conflicts_with', names: b }] });
  });
});

describe('A4: what a row is, order, count and more', () => {
  test('two links of one relation are one row; both relations are two rows; order by entry, relation, named entry', async () => {
    const target = (await create(db, 'Named many ways.')).entry_id;
    const both = (await create(db, 'Names it with both relations.', [against(target), to(target, { at: 'p1' })])).entry_id;
    const twice = (await create(db, 'Names it twice with one relation.', [to(target, { at: 'p1' }), to(target, { at: 'p2' })])).entry_id;
    const out = await update(db, target, { content: 'Changed.' });
    expect(out.links?.linked_from).toEqual({ count: 3, scope: LINKED_FROM_SCOPE, entries: [
      { entry_id: both, rel: 'relies_on', names: target }, { entry_id: both, rel: 'conflicts_with', names: target },
      { entry_id: twice, rel: 'relies_on', names: target }] });
  });

  test('a link to the same number in another project is not a row: the list is this project\'s links to this entry', async () => {
    const fed = registry([[OTHER, 'other-project']]);
    try {
      const target = (await create(db, 'Named here and elsewhere.')).entry_id;
      const here = (await create(db, 'Names it here.', [to(target)])).entry_id;
      await create(db, 'Names the same number in another project.', [{ rel: 'relies_on', entry: `other-project:${n(target)}` }], fed);
      const out = await update(db, target, { content: 'Changed.' });
      expect(out.links?.linked_from).toEqual({ count: 1, scope: LINKED_FROM_SCOPE, entries: [{ entry_id: here, rel: 'relies_on', names: target }] });
    } finally { fed.close(); }
  });

  test('a number is matched whole: links to 1011 and to 10 are not rows for entry 101', async () => {
    const target = (await create(db, 'Entry one hundred and one.')).entry_id;
    expect(n(target)).toBe(101);
    await create(db, 'Names a longer number.', [{ rel: 'relies_on', entry: 'cp106:1011' }]);
    await create(db, 'Names a shorter number.', [{ rel: 'relies_on', entry: 'cp106:10' }]);
    const exact = (await create(db, 'Names the entry itself.', [to(target)])).entry_id;
    const out = await update(db, target, { content: 'Changed.' });
    expect(out.links?.linked_from).toEqual({ count: 1, scope: LINKED_FROM_SCOPE, entries: [{ entry_id: exact, rel: 'relies_on', names: target }] });
  });

  test('twelve linking entries: count 12, the first ten listed, more.linked_from 2; entries replaced since are not counted', async () => {
    const target = (await create(db, 'Widely relied on.')).entry_id;
    const linking: string[] = [];
    for (let i = 0; i < 12; i++) linking.push((await create(db, `Relies on the target, ${i}.`, [to(target)])).entry_id);
    // One linking entry is superseded; its successor carries the link, so twelve current entries still link.
    const successor = (await supersede(db, linking[11], { new_content: 'A successor that still relies on it.' })).new_entry_id;
    const out = await update(db, target, { content: 'Changed for many.' });
    const lf = out.links?.linked_from as { count: number; entries: Array<{ entry_id: string }> };
    const current = db.query<{ entry_id: string }, []>(
      "SELECT entry_id FROM state_entries WHERE invalid_at IS NULL AND links IS NOT NULL AND links LIKE '%\"n\":" + n(target) + "%' ORDER BY id").all()
      .map(row => row.entry_id);
    expect(current).toHaveLength(12);
    expect(lf.count).toBe(12);
    expect(lf.entries.map(row => row.entry_id)).toEqual(current.slice(0, 10));
    expect(out.links?.more).toEqual({ linked_from: 2 });
    expect(current).toContain(successor);
    expect(current).not.toContain(linking[11]);
  });
});

describe('A4: a linked_from query that fails', () => {
  test('gives { not_checked: "fault" } with no count, and the write is stored', async () => {
    const target = (await create(db, 'The target.')).entry_id;
    await create(db, 'Relies on it.', [to(target)]);
    const failing = new Proxy(db, { get(base, key) {
      if (key === 'query') return (sql: string) => { if (sql === LINKED_FROM_SQL) throw new Error('forced'); return base.query(sql); };
      const value = (base as any)[key]; return typeof value === 'function' ? value.bind(base) : value;
    } }) as Database;
    const version = db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(target)!.version;
    const out = await updateEntry(failing, { entry_id: target, version, content: 'Changed despite the fault.', reason: 'r' } as never, provider());
    expect(out.links?.linked_from).toEqual({ not_checked: 'fault' });
    expect(out.version).toBe(version + 1);
    expect(db.query<{ content: string }, [string]>('SELECT content FROM state_entries WHERE entry_id = ?').get(target)!.content)
      .toBe('Changed despite the fault.');
    expect(linksOf(db, target)).toEqual([]);
  });
});

describe('the linking-entry statements read the partial index of linked current entries', () => {
  // Found by A11's first run: with `type IN (...)` the planner chose the type index and read every current entry's
  // `links` past its content, 16 ms per write at 5,000 entries with none linked; through the partial index, 0.4 ms.
  test('linked_from and both reverse lookups of sams_links: the plan names idx_entries_links_current, not the type index', async () => {
    const target = (await create(db, 'The target.')).entry_id;
    await create(db, 'Relies on it.', [to(target)]);
    const plans = [[LINKED_FROM_SQL, '[1]'], [LINKING_ENTRY_SQL, '["cp106:1"]'], [LINKING_FILE_SQL, 'a.md']].map(([sql, param]) =>
      db.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`).all(param).map(row => row.detail).join(' | '));
    for (const plan of plans) {
      expect(plan).toContain('idx_entries_links_current');
      expect(plan).not.toContain('idx_entries_current_type');
    }
  });

  test('each statement returns the same rows with the partial index present and absent', async () => {
    // Linked entries of several kinds: current and retired holders, an inactive type, entry and file links, two targets.
    const first = (await create(db, 'The first target.')).entry_id;
    const second = (await create(db, 'The second target.')).entry_id;
    await create(db, 'Relies on both.', [to(first), to(second), { rel: 'relies_on', file: 'a.md' }]);
    await create(db, 'Conflicts with the first and quotes a file.', [{ rel: 'conflicts_with', entry: `cp106:${n(first)}` }, { rel: 'relies_on', file: 'a.md', quote: 'x' }]);
    const retired = (await create(db, 'Will be replaced.', [to(first)])).entry_id;
    await supersede(db, retired, { new_content: 'Its successor, relying on the second.', links: [to(second)] });
    // `context_consolidated` is a type the schema still allows for retained rows but no read treats as active
    // (`agent_state`, used here before re-read 2, is an active type and proved nothing about exclusion).
    const inactive = (await create(db, 'An entry of a type that does not hold links in reads.', [to(first), { rel: 'relies_on', file: 'a.md' }])).entry_id;
    db.run("UPDATE state_entries SET type = 'context_consolidated' WHERE entry_id = ?", [inactive]);
    await create(db, 'Holds nothing.');
    const cases: Array<[string, string]> = [
      [LINKED_FROM_SQL, JSON.stringify([n(first), n(second)])],
      [LINKING_ENTRY_SQL, JSON.stringify([`cp106:${n(first)}`, `c1060000-0000-4000-8000-000000000001:${n(second)}`])],
      [LINKING_FILE_SQL, 'a.md'],
    ];
    const run = () => cases.map(([sql, param]) => db.query(sql).all(param));
    const withIndex = run();
    for (const rows of withIndex) expect(rows.length).toBeGreaterThan(0);
    // The inactive holder names both targets and the file, and no statement returns it: the exclusion itself.
    const holders = (rows: unknown[]) => rows.map(row => (row as { entry_id: string }).entry_id);
    for (const rows of withIndex) expect(holders(rows)).not.toContain(inactive);
    db.exec('DROP INDEX idx_entries_links_current');
    expect(db.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${LINKED_FROM_SQL}`).all('[1]').map(row => row.detail).join(' | '))
      .not.toContain('idx_entries_links_current');
    const without = run();
    // LINKED_FROM_SQL has no ORDER BY (linkedFrom sorts what it returns): the same rows as a set. The two reverse
    // statements order by entry and link position: the same rows in the same order.
    const asSet = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).sort();
    expect(asSet(without[0])).toEqual(asSet(withIndex[0]));
    expect(without.slice(1)).toEqual(withIndex.slice(1));
    for (const rows of without) expect(holders(rows)).not.toContain(inactive);
  });
});
