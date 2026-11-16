/**
 * CP-stm-128 A3 and A3b: the revision table of §3.3 for every tool, row and column, read from the stored set and
 * the derived carried mark, and the merge union, remove-then-add, remove matching and the race case (ruling A).
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { contentMarker } from '../../src/core/entry-links.js';
import { updateEntry } from '../../src/write/tools.js';
import { WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { create, update, supersede, merge, linksOf, rawLinks, contentOf, carried, writerDb, steppingClock, resetClock } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

const C1 = { rel: 'relies_on', citation: 'Poe R. A null result. 2022.' } as const;
const F2 = { rel: 'relies_on', file: 'records/deposition.md', at: '45:12-18', quote: 'I do not recall' } as const;
const E3 = { rel: 'conflicts_with', entry: 'cp106:50' } as const;
const C4 = { rel: 'relies_on', citation: 'Roe S. A replication. 2024.' } as const;
const TEXT = 'An entry about one claim, with three sources.';

async function three(content = TEXT): Promise<string> {
  return (await create(db, content, [C1, F2, E3])).entry_id;
}
const marks = (db: Database, entryId: string) => linksOf(db, entryId).map(link => ({
  target: link.text ?? link.path ?? link.written, carried: carried(db, entryId, link), recorded: link.recorded }));
const targets = (items: Array<{ target: string }> | undefined) => (items ?? []).map(item => item.target);

describe('A3: update that does not change the text', () => {
  test('no links argument: links unchanged, nothing reported', async () => {
    const e = await three();
    const before = rawLinks(db, e);
    const out = await update(db, e, { tags: ['x'] });
    expect(rawLinks(db, e)).toBe(before);
    expect(out.links).toBeUndefined();
    expect(out.fields_changed).toEqual(['tags']);
  });
  test('links: the list becomes the entry\'s links, given for its text; a link given again keeps recorded', async () => {
    const e = await three();
    const [l1] = linksOf(db, e);
    const out = await update(db, e, { links: [C1, C4] });
    expect(linksOf(db, e).map(link => link.text)).toEqual([C1.citation, C4.citation]);
    expect(linksOf(db, e)[0].recorded).toBe(l1.recorded);
    expect(linksOf(db, e)[1].recorded).not.toBe(l1.recorded);
    expect(marks(db, e).every(mark => !mark.carried)).toBe(true);
    expect(targets(out.links?.given)).toEqual([C1.citation]);
    expect(targets(out.links?.added)).toEqual([C4.citation]);
    expect(out.links?.removed?.map(item => [item.target, item.why])).toEqual([[F2.file, 'left out of the list'], ['cp106:50', 'left out of the list']]);
    expect(out.fields_changed).toEqual(['links']);
  });
  test('an empty list removes every link and stores NULL', async () => {
    const e = await three();
    const out = await update(db, e, { links: [] });
    expect(rawLinks(db, e)).toBeNull();
    expect(out.links?.removed).toHaveLength(3);
  });
  test('links_change: added links are added, removed links removed, the rest keep their marks', async () => {
    const e = await three();
    await update(db, e, { content: 'A changed text makes the three carried.' });
    const before = linksOf(db, e);
    const out = await update(db, e, { links_change: { add: [C4], remove: [{ file: F2.file }] } });
    const after = linksOf(db, e);
    expect(after.map(link => link.text ?? link.path ?? link.written)).toEqual([C1.citation, 'cp106:50', C4.citation]);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toEqual(before[2]);
    expect(marks(db, e).map(mark => mark.carried)).toEqual([true, true, false]);
    expect(targets(out.links?.added)).toEqual([C4.citation]);
    expect(targets(out.links?.removed)).toEqual([F2.file]);
    expect(targets(out.links?.carried)).toEqual([C1.citation, 'cp106:50']);
  });
  test('content_edits that leave the text unchanged are not a change: nothing becomes carried', async () => {
    const e = await three();
    const out = await update(db, e, { content_edits: [{ op: 'replace', old_text: 'one claim', new_text: 'one claim' }] });
    expect(out.links).toBeUndefined();
    expect(marks(db, e).every(mark => !mark.carried)).toBe(true);
  });
});

describe('A3: update that changes the text', () => {
  test('no links argument: links stay, carried; the result lists every carried link', async () => {
    const e = await three();
    const before = rawLinks(db, e);
    const out = await update(db, e, { content: 'The claim, revised.' });
    expect(rawLinks(db, e)).toBe(before);
    expect(marks(db, e).every(mark => mark.carried)).toBe(true);
    expect(targets(out.links?.carried)).toEqual([C1.citation, F2.file, 'cp106:50']);
    expect(out.links?.carried?.[0].observed).toEqual({ not_checked: 'carried' });
    expect(out.fields_changed).not.toContain('links');
  });
  test('a change confined to an ISO date makes them carried (the exact-text marker, not content_hash)', async () => {
    const e = (await create(db, 'Checked on 2026-11-10 against the record.', [C1])).entry_id;
    const hash = db.query<{ h: string }, [string]>('SELECT content_hash AS h FROM state_entries WHERE entry_id = ?').get(e)!.h;
    await update(db, e, { content: 'Checked on 2026-11-16 against the record.' });
    expect(db.query<{ h: string }, [string]>('SELECT content_hash AS h FROM state_entries WHERE entry_id = ?').get(e)!.h).toBe(hash);
    expect(marks(db, e)[0].carried).toBe(true);
  });
  test('links: given for the new text', async () => {
    const e = await three();
    await update(db, e, { content: 'The claim, revised.', links: [C1] });
    expect(linksOf(db, e)).toHaveLength(1);
    expect(linksOf(db, e)[0].given_for).toBe(contentMarker('The claim, revised.'));
  });
  test('links_change: the added links are given for the new text; the rest stay, carried', async () => {
    const e = await three();
    const out = await update(db, e, { content: 'The claim, revised.', links_change: { add: [C4] } });
    expect(marks(db, e).map(mark => mark.carried)).toEqual([true, true, true, false]);
    expect(targets(out.links?.added)).toEqual([C4.citation]);
    expect(targets(out.links?.carried)).toEqual([C1.citation, F2.file, 'cp106:50']);
  });
});

describe('A3: supersede', () => {
  test('no links argument: links carry with their given_for and recorded; carried where the text differs', async () => {
    const e = await three();
    const before = linksOf(db, e);
    const out = await supersede(db, e, { new_content: 'The successor claim.' });
    expect(linksOf(db, out.new_entry_id)).toEqual(before);
    expect(linksOf(db, e)).toEqual(before);
    expect(marks(db, out.new_entry_id).every(mark => mark.carried)).toBe(true);
    expect(targets(out.links?.carried)).toEqual([C1.citation, F2.file, 'cp106:50']);
  });
  test('a byte-identical successor text shows them as not carried', async () => {
    const e = await three();
    const out = await supersede(db, e, { new_content: TEXT });
    expect(marks(db, out.new_entry_id).every(mark => !mark.carried)).toBe(true);
    expect(out.links).toBeUndefined();
  });
  test('different_subject: nothing carries; each is named removed for a different subject; the predecessor keeps its links', async () => {
    const e = await three();
    const before = rawLinks(db, e);
    const out = await supersede(db, e, { new_content: 'Another question.', different_subject: true });
    expect(rawLinks(db, out.new_entry_id)).toBeNull();
    expect(rawLinks(db, e)).toBe(before);
    expect(out.links?.removed?.map(item => item.why)).toEqual(['different subject', 'different subject', 'different subject']);
  });
  test('different_subject with links_change: a remove names nothing held (not_held); an add is a new link', async () => {
    const e = await three();
    const out = await supersede(db, e, { new_content: 'Another question.', different_subject: true,
      links_change: { remove: [{ citation: C1.citation }], add: [C1] } });
    expect(out.links?.not_held).toEqual([{ target: C1.citation, kind: 'citation' }]);
    expect(targets(out.links?.added)).toEqual([C1.citation]);
    expect(out.links?.removed?.map(item => item.target)).toEqual([F2.file, 'cp106:50']);
    expect(linksOf(db, out.new_entry_id)[0].recorded).not.toBe(linksOf(db, e)[0].recorded);
  });
  test('links: the list becomes the successor\'s links, given for it', async () => {
    const e = await three();
    const out = await supersede(db, e, { new_content: 'The successor claim.', links: [F2, C4] });
    const links = linksOf(db, out.new_entry_id);
    expect(links.map(link => link.path ?? link.text)).toEqual([F2.file, C4.citation]);
    expect(links.every(link => link.given_for === contentMarker('The successor claim.'))).toBe(true);
    expect(links[0].recorded).toBe(linksOf(db, e)[1].recorded);
    expect(targets(out.links?.given)).toEqual([F2.file]);
    expect(targets(out.links?.removed)).toEqual([C1.citation, 'cp106:50']);
  });
  test('links_change: applied to what carries', async () => {
    const e = await three();
    const out = await supersede(db, e, { new_content: 'The successor claim.', links_change: { add: [C4], remove: [{ entry: 'cp106:50' }] } });
    expect(marks(db, out.new_entry_id).map(mark => [mark.target, mark.carried])).toEqual([
      [C1.citation, true], [F2.file, true], [C4.citation, false]]);
    expect(targets(out.links?.removed)).toEqual(['cp106:50']);
  });
  test('audit S2: an explicit empty list leaves the successor with none, each named removed; the predecessor keeps its links', async () => {
    const e = await three();
    const before = rawLinks(db, e);
    const out = await supersede(db, e, { new_content: 'The successor claim.', links: [] });
    expect(rawLinks(db, out.new_entry_id)).toBeNull();
    expect(out.links?.removed?.map(item => [item.target, item.why])).toEqual([
      [C1.citation, 'left out of the list'], [F2.file, 'left out of the list'], ['cp106:50', 'left out of the list']]);
    expect(out.links?.carried).toBeUndefined();
    expect(rawLinks(db, e)).toBe(before);
  });
});

describe('A3: merge', () => {
  test('audit S2: an explicit empty list leaves the merged entry with none; every union link and the source link named', async () => {
    const a = (await create(db, 'Source A.', [C1])).entry_id;                               // 101
    const b = (await create(db, 'Source B.', [C4, { rel: 'relies_on', entry: 'cp106:101' }])).entry_id; // 102
    const out = await merge(db, [a, b], { links: [] });
    expect(rawLinks(db, out.new_entry_id)).toBeNull();
    expect(out.links?.removed?.map(item => [item.target, item.why])).toEqual([
      ['cp106:101', 'points at a merged source'], [C1.citation, 'left out of the list'], [C4.citation, 'left out of the list']]);
  });
  test('audit S2: different_subject with a links list: only the list, given for the merged text; the union is named removed', async () => {
    const a = (await create(db, 'Source A.', [C1])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const recordedA = linksOf(db, a)[0].recorded;
    const out = await merge(db, [a, b], { different_subject: true, links: [C1, F2] });
    const links = linksOf(db, out.new_entry_id);
    expect(links.map(link => link.text ?? link.path)).toEqual([C1.citation, F2.file]);
    expect(links.every(link => link.given_for === contentMarker('A merged text.'))).toBe(true);
    // A new subject: a link given again is a new judgment, `added` with this write's date (ruling 2).
    expect(links[0].recorded).not.toBe(recordedA);
    expect(targets(out.links?.added)).toEqual([C1.citation, F2.file]);
    expect(out.links?.removed?.map(item => [item.target, item.why])).toEqual([[C4.citation, 'different subject']]);
  });
  test('audit S2: different_subject with links_change: a remove names nothing held; an add is a new link', async () => {
    const a = (await create(db, 'Source A.', [C1])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const out = await merge(db, [a, b], { different_subject: true, links_change: { remove: [{ citation: C4.citation }], add: [F2] } });
    expect(linksOf(db, out.new_entry_id).map(link => link.path)).toEqual([F2.file]);
    expect(out.links?.not_held).toEqual([{ target: C4.citation, kind: 'citation' }]);
    expect(targets(out.links?.added)).toEqual([F2.file]);
    expect(out.links?.removed?.map(item => [item.target, item.why])).toEqual([[C1.citation, 'different subject'], [C4.citation, 'different subject']]);
  });
  test('audit S2: the merge copy is chosen by instant, not by text; equal instants keep the first listed source\'s copy', async () => {
    const pair = async (first: string, second: string, tag: string) => {
      const a = (await create(db, `Source A ${tag}.`, [{ ...C1, checked: first, note: 'first' }])).entry_id;
      const b = (await create(db, `Source B ${tag}.`, [{ ...C1, checked: second, note: 'second' }])).entry_id;
      return linksOf(db, (await merge(db, [a, b], { content: `Merged ${tag}.` })).new_entry_id)[0];
    };
    // 09:00-06:00 is 15:00Z, later than 14:30Z, though it sorts first as text.
    expect(await pair('2026-11-11T09:00-06:00', '2026-11-11T14:30Z', 'offsets')).toMatchObject({ checked: '2026-11-11T09:00-06:00', note: 'first' });
    expect(await pair('2026-11-11T14:30Z', '2026-11-11T09:00-06:00', 'reversed')).toMatchObject({ checked: '2026-11-11T09:00-06:00', note: 'second' });
    // A fractional second decides.
    expect(await pair('2026-11-11T15:00:00.250Z', '2026-11-11T15:00:00.100Z', 'fraction')).toMatchObject({ note: 'first' });
    expect(await pair('2026-11-11T15:00:00.100Z', '2026-11-11T15:00:00.250Z', 'fraction2')).toMatchObject({ note: 'second' });
    // Equal instants written with different offsets: the first listed source's copy, its own spelling.
    expect(await pair('2026-11-11T09:00-06:00', '2026-11-11T15:00Z', 'equal')).toMatchObject({ checked: '2026-11-11T09:00-06:00', note: 'first' });
    expect(await pair('2026-11-11T15:00Z', '2026-11-11T09:00-06:00', 'equal2')).toMatchObject({ checked: '2026-11-11T15:00Z', note: 'first' });
  });
  test('no links argument: the union carries, less links to a merged source, every link carried', async () => {
    const a = (await create(db, 'Source A.', [C1, F2])).entry_id;                       // 101
    const b = (await create(db, 'Source B.', [C4, { rel: 'relies_on', entry: 'cp106:101' }, F2])).entry_id; // 102
    const out = await merge(db, [a, b]);
    const links = linksOf(db, out.new_entry_id);
    expect(links.map(link => link.text ?? link.path ?? link.written)).toEqual([C1.citation, F2.file, C4.citation]);
    expect(links.every(link => link.given_for === undefined)).toBe(true);
    expect(marks(db, out.new_entry_id).every(mark => mark.carried)).toBe(true);
    expect(out.links?.removed).toEqual([{ rel: 'relies_on', target: 'cp106:101', kind: 'entry', why: 'points at a merged source' }]);
    expect(targets(out.links?.carried)).toEqual([C1.citation, F2.file, C4.citation]);
  });
  test('the union of one identity (ruling G): earliest recorded, latest checked with its note, first source\'s note without checked', async () => {
    const a = (await create(db, 'Source A.', [{ ...C1, note: 'a note' }, { ...F2, checked: '2026-11-10T09:00-06:00', note: 'a checked' }])).entry_id;
    const b = (await create(db, 'Source B.', [{ ...C1, note: 'b note' }, { ...F2, checked: '2026-11-11T09:00-06:00', note: 'b checked' }])).entry_id;
    const recordedA = linksOf(db, a).map(link => link.recorded);
    expect(linksOf(db, b).map(link => link.recorded)).not.toEqual(recordedA);
    // Merge order a, b: the later checked copy is the second source's, and supplies every field but recorded.
    const out = await merge(db, [a, b]);
    const [c1, f2] = linksOf(db, out.new_entry_id);
    expect(c1).toMatchObject({ note: 'a note', recorded: recordedA[0] });
    expect(f2).toMatchObject({ checked: '2026-11-11T09:00-06:00', note: 'b checked', recorded: recordedA[1] });
    // Merge order b, a, no checked: the first listed source's copy (its note), and still the earliest recorded.
    const a2 = (await create(db, 'Source A2.', [{ ...C4, note: 'a2 note' }])).entry_id;
    const b2 = (await create(db, 'Source B2.', [{ ...C4, note: 'b2 note' }])).entry_id;
    const recordedA2 = linksOf(db, a2)[0].recorded;
    const second = await merge(db, [b2, a2]);
    expect(linksOf(db, second.new_entry_id)[0]).toMatchObject({ note: 'b2 note', recorded: recordedA2 });
    expect(c1.given_for).toBeUndefined();
    expect(f2.given_for).toBeUndefined();
  });
  test('different_subject: nothing carries', async () => {
    const a = (await create(db, 'Source A.', [C1])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const out = await merge(db, [a, b], { different_subject: true });
    expect(rawLinks(db, out.new_entry_id)).toBeNull();
    expect(out.links?.removed?.map(item => item.why)).toEqual(['different subject', 'different subject']);
  });
  test('links: the list becomes the merged entry\'s links, given for the merged text', async () => {
    const a = (await create(db, 'Source A.', [C1, F2])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const out = await merge(db, [a, b], { links: [C1, C4] });
    expect(linksOf(db, out.new_entry_id).every(link => link.given_for === contentMarker('A merged text.'))).toBe(true);
    expect(targets(out.links?.given)).toEqual([C1.citation, C4.citation]);
    expect(targets(out.links?.removed)).toEqual([F2.file]);
  });
  test('links_change: applied to the union', async () => {
    const a = (await create(db, 'Source A.', [C1, F2])).entry_id;
    const b = (await create(db, 'Source B.', [C4])).entry_id;
    const out = await merge(db, [a, b], { links_change: { remove: [{ citation: C4.citation }], add: [E3] } });
    expect(marks(db, out.new_entry_id).map(mark => [mark.target, mark.carried])).toEqual([[C1.citation, true], [F2.file, true], ['cp106:50', false]]);
  });
});

describe('A3: corrections and remove matching', () => {
  const QA = { rel: 'conflicts_with', file: 'records/smith.md', quote: 'I do not recall seeing it' } as const;
  const QB = { rel: 'conflicts_with', file: 'records/smith.md', quote: 'not before April' } as const;
  test('a correction by a narrowed remove: the corrected link given; the sibling keeps its marks and recorded, carried stays carried', async () => {
    const e = (await create(db, 'A disputed account.', [QA, QB])).entry_id;
    await update(db, e, { content: 'A disputed account, revised.' });
    const sibling = linksOf(db, e)[1];
    const out = await update(db, e, { links_change: { remove: [{ file: QA.file, quote: QA.quote }],
      add: [{ ...QA, at: '45:12-18', quote: 'I do not recall seeing it before April' }] } });
    const links = linksOf(db, e);
    expect(links[0]).toEqual(sibling);
    expect(carried(db, e, links[0])).toBe(true);
    expect(carried(db, e, links[1])).toBe(false);
    expect(out.links?.removed).toMatchObject([{ quote: QA.quote, why: 'removed by links_change' }]);
    expect(out.links?.added).toMatchObject([{ quote: 'I do not recall seeing it before April', at: '45:12-18' }]);
  });
  test('remove-then-add on a bare target: the wrong link goes, the right one is added, both listed; an add equal to a removed link keeps recorded and is given', async () => {
    const e = (await create(db, 'An account.', [QA, QB])).entry_id;
    const [qa] = linksOf(db, e);
    const out = await update(db, e, { links_change: { remove: [{ file: QA.file }], add: [{ ...QA, quote: 'corrected words' }, QA] } });
    expect(linksOf(db, e).map(link => link.quote)).toEqual([QA.quote, 'corrected words']);
    expect(linksOf(db, e)[0].recorded).toBe(qa.recorded);
    expect(out.links?.given).toMatchObject([{ target: QA.file }]);
    expect(out.links?.added).toHaveLength(1);
    expect(out.links?.removed).toMatchObject([{ quote: QB.quote }]);
  });
  test('a corrected quote and a source given again with the other relation are each a removal and an addition dated from the change', async () => {
    const e = (await create(db, 'An account.', [QA])).entry_id;
    const [qa] = linksOf(db, e);
    const relation = await update(db, e, { links: [{ ...QA, rel: 'relies_on' }] });
    expect(relation.links?.added).toHaveLength(1);
    expect(relation.links?.removed).toHaveLength(1);
    expect(linksOf(db, e)[0].recorded).not.toBe(qa.recorded);
  });
  test('remove matching: one item takes two links; at alone narrows; a quote equal after trim and NFC matches; overlapping items list each link once', async () => {
    const e = (await create(db, 'An account.', [QA, QB, { ...QB, at: 'p. 2', quote: 'café' }])).entry_id;
    const byAt = await update(db, e, { links_change: { remove: [{ file: QA.file, at: 'p. 2' }] } });
    expect(byAt.links?.removed).toMatchObject([{ at: 'p. 2' }]);
    await update(db, e, { links_change: { add: [{ ...QB, quote: 'café' }] } });
    const nfc = await update(db, e, { links_change: { remove: [{ file: QA.file, quote: ' cafe\u0301' }] } });
    expect(nfc.links?.removed).toMatchObject([{ quote: 'café' }]);
    const both = await update(db, e, { links_change: { remove: [{ file: QA.file }, { file: QA.file, quote: QA.quote }] } });
    expect(both.links?.removed).toHaveLength(2);
    expect(both.links?.not_held).toBeUndefined();
    expect(rawLinks(db, e)).toBeNull();
  });
  test('remove items match the set before any removal, so their order does not matter', async () => {
    const e1 = (await create(db, 'One.', [QA, QB])).entry_id;
    const e2 = (await create(db, 'Two.', [QA, QB])).entry_id;
    const items = [{ file: QA.file, quote: QA.quote }, { file: QA.file }, { citation: 'never held' }];
    const one = await update(db, e1, { links_change: { remove: items } });
    const two = await update(db, e2, { links_change: { remove: [...items].reverse() } });
    expect(one.links?.removed?.map(item => item.quote)).toEqual([QA.quote, QB.quote]);
    expect(two.links?.removed?.map(item => item.quote)).toEqual([QA.quote, QB.quote]);
    expect(one.links?.not_held).toEqual([{ target: 'never held', kind: 'citation' }]);
    expect(two.links?.not_held).toEqual([{ target: 'never held', kind: 'citation' }]);
  });
  test('a narrowed remove that matches none is listed in not_held with its fields; the rest of the write is stored', async () => {
    const e = (await create(db, 'An account.', [QA])).entry_id;
    const out = await update(db, e, { links_change: { remove: [{ file: QA.file, rel: 'relies_on', quote: 'other words', at: 'p. 9' }], add: [C1] } });
    expect(out.links?.not_held).toEqual([{ target: QA.file, kind: 'file', rel: 'relies_on', at: 'p. 9', quote: 'other words' }]);
    expect(linksOf(db, e)).toHaveLength(2);
  });
  test('a remove-then-add of an equal link on an update that changes no text keeps recorded, is given, and changes nothing stored', async () => {
    const e = (await create(db, 'An account.', [QA])).entry_id;
    const before = rawLinks(db, e);
    const version = db.query<{ v: number }, [string]>('SELECT version AS v FROM state_entries WHERE entry_id = ?').get(e)!.v;
    const out = await update(db, e, { links_change: { remove: [{ file: QA.file }], add: [QA] } });
    expect(rawLinks(db, e)).toBe(before);
    expect(out.links).toEqual({ given: [{ rel: 'conflicts_with', target: QA.file, kind: 'file', recorded: linksOf(db, e)[0].recorded }] });
    expect(out.version).toBe(version);
    expect(out.fields_changed).toEqual([]);
  });
  test('ruling 4: a carried link given again unchanged is a stored change: the version bumps, the change is journaled, the link is given', async () => {
    for (const [i, args] of [{ links_change: { add: [C1] } }, { links: [C1, C4] }].entries()) {
      const e = (await create(db, `An account, number ${i}.`, [C1, C4])).entry_id;
      await update(db, e, { content: `The account, revised (${i}).` });
      await update(db, e, { links_change: { remove: [{ citation: C4.citation }], add: [C4] } });
      const [c1Before] = linksOf(db, e);
      expect(carried(db, e, c1Before)).toBe(true);
      const raw = rawLinks(db, e);
      const version = db.query<{ v: number }, [string]>('SELECT version AS v FROM state_entries WHERE entry_id = ?').get(e)!.v;
      const out = await update(db, e, args);
      const [c1After] = linksOf(db, e);
      expect(out.version).toBe(version + 1);
      expect(out.fields_changed).toEqual(['links']);
      expect(c1After).toEqual({ ...c1Before, given_for: contentMarker(`The account, revised (${i}).`) });
      expect(carried(db, e, c1After)).toBe(false);
      expect(out.links?.given?.[0]).toEqual({ rel: 'relies_on', target: C1.citation, kind: 'citation', recorded: c1Before.recorded });
      expect(out.links?.carried).toBeUndefined();
      const rows = db.query('SELECT field_changed, old_value, new_value FROM state_history WHERE id = ?').all(out.history_id);
      expect(rows).toEqual([{ field_changed: 'links', old_value: raw, new_value: rawLinks(db, e) }]);
      // Given again a second time, nothing stored differs, the marker included: an empty write.
      const repeat = await update(db, e, args);
      expect(repeat.version).toBe(version + 1);
      expect(repeat.fields_changed).toEqual([]);
    }
  });
});

describe('A3: the race case (ruling A): the stored set is computed inside the transaction', () => {
  test('an update landing during a supersede\'s embedding wait is carried, in the store and in the result', async () => {
    const e = (await create(db, 'The entry.', [C1])).entry_id;
    const p = new WriterProvider();
    p.beforeReturn = async () => {
      p.beforeReturn = undefined;
      await updateEntry(db, { entry_id: e, version: 1, links_change: { add: [C4] }, reason: 'meanwhile' } as never, null);
    };
    const { supersedeEntry } = await import('../../src/write/tools.js');
    const out = await supersedeEntry(db, { entry_id: e, new_content: 'The successor.', reason: 'race' } as never, p);
    expect(linksOf(db, out.new_entry_id).map(link => link.text)).toEqual([C1.citation, C4.citation]);
    expect(targets(out.links?.carried)).toEqual([C1.citation, C4.citation]);
  });
  test('an update to a source during a merge\'s embedding wait is in the union', async () => {
    const a = (await create(db, 'Source A.', [C1])).entry_id;
    const b = (await create(db, 'Source B.')).entry_id;
    const p = new WriterProvider();
    p.beforeReturn = async () => {
      p.beforeReturn = undefined;
      await updateEntry(db, { entry_id: b, version: 1, links: [C4], reason: 'meanwhile' } as never, null);
    };
    const { mergeEntries } = await import('../../src/write/tools.js');
    const out = await mergeEntries(db, { source_entry_ids: [a, b], content: 'Merged.' } as never, p);
    expect(linksOf(db, out.new_entry_id).map(link => link.text)).toEqual([C1.citation, C4.citation]);
    expect(targets(out.links?.carried)).toEqual([C1.citation, C4.citation]);
  });
});

describe('A3b: a maintenance sequence over carried and given links', () => {
  test('four steps; after each, every link\'s carried, recorded and given_for match what the step gave, and the lists name exactly the changes', async () => {
    const e = await three();
    await update(db, e, { content: 'Revision zero: all three carried.' });
    const [r1, r2, r3] = linksOf(db, e).map(link => link.recorded);
    const state = () => linksOf(db, e).map(link => ({ target: link.text ?? link.path ?? link.written, recorded: link.recorded,
      given_for: link.given_for, carried: carried(db, e, link) }));

    // (1) gains one source by links_change.
    const s1 = await update(db, e, { links_change: { add: [C4] } });
    const r4 = linksOf(db, e)[3].recorded;
    expect(state()).toEqual([
      { target: C1.citation, recorded: r1, given_for: contentMarker(TEXT), carried: true },
      { target: F2.file, recorded: r2, given_for: contentMarker(TEXT), carried: true },
      { target: 'cp106:50', recorded: r3, given_for: contentMarker(TEXT), carried: true },
      { target: C4.citation, recorded: r4, given_for: contentMarker('Revision zero: all three carried.'), carried: false },
    ]);
    expect([targets(s1.links?.added), targets(s1.links?.carried), s1.links?.removed, s1.links?.given])
      .toEqual([[C4.citation], [C1.citation, F2.file, 'cp106:50'], undefined, undefined]);

    // (2) revised with no links argument: all four carried.
    const s2 = await update(db, e, { content: 'Revision two.' });
    expect(state().map(link => link.carried)).toEqual([true, true, true, true]);
    expect(state().map(link => link.recorded)).toEqual([r1, r2, r3, r4]);
    expect([s2.links?.added, targets(s2.links?.carried), s2.links?.removed]).toEqual([undefined, [C1.citation, F2.file, 'cp106:50', C4.citation], undefined]);

    // (3) a full links list naming two of the four.
    const s3 = await update(db, e, { links: [F2, C4] });
    expect(state()).toEqual([
      { target: F2.file, recorded: r2, given_for: contentMarker('Revision two.'), carried: false },
      { target: C4.citation, recorded: r4, given_for: contentMarker('Revision two.'), carried: false },
    ]);
    expect([targets(s3.links?.given), s3.links?.added, s3.links?.carried, s3.links?.removed?.map(item => [item.target, item.why])])
      .toEqual([[F2.file, C4.citation], undefined, undefined, [[C1.citation, 'left out of the list'], ['cp106:50', 'left out of the list']]]);

    // (4) superseded with no links argument: both carry, carried.
    const s4 = await supersede(db, e, { new_content: 'Successor.' });
    const successor = linksOf(db, s4.new_entry_id);
    expect(successor.map(link => [link.recorded, link.given_for])).toEqual([[r2, contentMarker('Revision two.')], [r4, contentMarker('Revision two.')]]);
    expect(successor.every(link => carried(db, s4.new_entry_id, link))).toBe(true);
    expect([targets(s4.links?.carried), s4.links?.added, s4.links?.removed]).toEqual([[F2.file, C4.citation], undefined, undefined]);
    expect(contentOf(db, s4.new_entry_id)).toBe('Successor.');
  });
});
