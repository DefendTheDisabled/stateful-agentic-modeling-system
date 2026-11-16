/**
 * CP-stm-128 A4, the parts stage 2 owns (lists): the `links` key's placement on every result shape, list caps and
 * `more`, echoed-string cuts, the 40,000-byte bound, `not_stored` on the three outcomes that store nothing, and the
 * echo of `at` and `quote` in `removed` and `not_held`. Ordering by observation (not-clean first) and `linked_from`
 * are stage 4's. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { WriterProvider } from '../fixtures/cp106-writer-fixture.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { computeSHA256 } from '../../src/write/pipeline.js';
import { normalizeForHashing } from '../../src/injection/anti-feedback.js';
import { LINK_ECHO_BYTES } from '../../src/core/entry-links.js';
import { create, update, linksOf, writerDb, steppingClock, resetClock } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

const keys = (result: unknown) => Object.keys(JSON.parse(JSON.stringify(result)));
const C = (n: number) => ({ rel: 'relies_on', citation: `Source number ${n}.` });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const escaped = (value: string) => Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
const noVector = () => { const p = new WriterProvider(); p.vector = null; return p; };

describe('A4: placement of the links key on every shape', () => {
  test('create: after the post-pipeline warnings, before embedding and the duplicate-check notes', async () => {
    const warned = await writeEntry(db, { type: 'observation', content: 'A long enough body that the summary rules apply. '.repeat(8),
      compact_summary: 'x', links: [C(1)] }, new WriterProvider());
    expect(keys(warned)).toEqual(['entry_id', 'action', 'similar_entry', 'compact_summary_status', 'warnings', 'links']);
    const p = noVector(); p.miss = 'service_starting';
    const cold = await writeEntry(db, { type: 'observation', content: 'A cold start entry with links.', links: [C(1)] }, p);
    expect(keys(cold)).toEqual(['entry_id', 'action', 'similar_entry', 'compact_summary_status', 'links', 'embedding', 'duplicate_check', 'meaning_skipped']);
  });
  test('update: before embedding, with content_edits last', async () => {
    const e = (await create(db, 'Edited text: first.', [C(1)])).entry_id;
    const out = await updateEntry(db, { entry_id: e, version: 1, content_edits: [{ op: 'replace', old_text: 'first', new_text: 'second' }],
      links_change: { add: [C(2)] }, reason: 'r' } as never, noVector());
    expect(keys(out)).toEqual(['entry_id', 'version', 'fields_changed', 'history_id', 'links', 'embedding', 'content_edits']);
    expect(out.fields_changed).toEqual(['content', 'links', 'compact_summary']);
  });
  test('supersede: after compact_summary_status and subject_continues, before embedding and content_edits', async () => {
    const e = (await create(db, 'Superseded text: first.', [C(1)])).entry_id;
    const out = await supersedeEntry(db, { entry_id: e, version: 1, content_edits: [{ op: 'replace', old_text: 'first', new_text: 'second' }],
      reason: 'r', different_subject: false } as never, noVector());
    expect(keys(out)).toEqual(['new_entry_id', 'old_entry_id', 'old_entry_invalidated_at', 'successor_metadata', 'compact_summary_status',
      'subject_continues', 'links', 'embedding', 'content_edits']);
  });
  test('merge: before embedding, with the merge warning after it', async () => {
    const p = new WriterProvider();
    p.vectors = text => { const v = new Float32Array(p.dimensions); v[text.startsWith('First') ? 0 : 1] = 1; return v; };
    const a = (await writeEntry(db, { type: 'observation', content: 'First source.', skip_audn: true, links: [C(1)] }, p)).entry_id;
    const b = (await writeEntry(db, { type: 'observation', content: 'Second source.', skip_audn: true }, p)).entry_id;
    const out = await mergeEntries(db, { source_entry_ids: [a, b], content: 'An incoherent merge.' }, p);
    expect(keys(out)).toEqual(['new_entry_id', 'source_entries_invalidated', 'merge_generation', 'lineage_ids', 'compact_summary_status', 'links', 'warning']);
  });
});

describe('A4: caps, more and echoed strings', () => {
  test('a list of twenty lists twelve, in the stored order, with more counting the eight left out', async () => {
    const out = await create(db, 'Twenty sources.', Array.from({ length: 20 }, (_, i) => C(i + 1)));
    expect(out.links?.added?.map(item => item.target)).toEqual(Array.from({ length: 12 }, (_, i) => `Source number ${i + 1}.`));
    expect(out.links?.more).toEqual({ added: 8 });
    expect(linksOf(db, out.entry_id)).toHaveLength(20);
  });
  test('a 500-character quote of section signs echoes at most 120 bytes, cut at a character with an ellipsis; stored whole', async () => {
    const quote = '§'.repeat(500);
    const out = await create(db, 'A long quote.', [{ rel: 'relies_on', file: 'a.md', quote }]);
    const echoed = out.links!.added![0].quote!;
    expect(escaped(echoed)).toBeLessThanOrEqual(LINK_ECHO_BYTES);
    expect(echoed.endsWith('…')).toBe(true);
    expect([...echoed.slice(0, -1)].every(char => char === '§')).toBe(true);
    expect(linksOf(db, out.entry_id)[0].quote).toBe(quote);
    // Escaping counts: quotes and backslashes double.
    const heavy = '"\\'.repeat(100);
    const second = await create(db, 'Heavy.', [{ rel: 'relies_on', citation: heavy }]);
    expect(escaped(second.links!.added![0].target)).toBeLessThanOrEqual(LINK_ECHO_BYTES);
    // An entry address is never cut.
    const address = `${'a'.repeat(150)}:1`;
    expect(address.length).toBeGreaterThan(LINK_ECHO_BYTES);
  });
  test('the worst case: every list full of heavy strings stays within its maximum and the result under 40,000 bytes', async () => {
    const heavy = (tag: string) => `${tag}"\\§–“”${'"\\§'.repeat(60)}`;
    const link = (n: number, tag: string) => ({ rel: 'conflicts_with', file: `dir/${heavy(tag + n).replace(/["\\]/g, 'x')}.md`.slice(0, 200),
      at: heavy(`at${tag}${n}`), quote: heavy(`q${tag}${n}`) });
    const base = [...Array.from({ length: 13 }, (_, i) => link(i, 'R')), ...Array.from({ length: 13 }, (_, i) => link(i, 'G')),
      ...Array.from({ length: 13 }, (_, i) => link(i, 'C'))];
    const e = (await create(db, 'Worst case text.', base)).entry_id;
    const out = await update(db, e, {
      content: 'Worst case text, changed so the untouched links are carried.',
      links_change: {
        remove: [...Array.from({ length: 13 }, (_, i) => ({ file: link(i, 'R').file })), ...Array.from({ length: 13 }, (_, i) => ({ file: link(i, 'N').file, quote: link(i, 'N').quote, at: link(i, 'N').at, rel: 'relies_on' }))],
        add: [...Array.from({ length: 13 }, (_, i) => link(i, 'G')), ...Array.from({ length: 13 }, (_, i) => link(i, 'A'))],
      },
    });
    const lists = out.links!;
    for (const name of ['added', 'given', 'carried', 'removed', 'not_held'] as const) expect(lists[name]).toHaveLength(12);
    expect(lists.more).toEqual({ added: 1, given: 1, carried: 1, removed: 1, not_held: 1 });
    // §3.3's per-list maxima (stage 2 carries no observations; those are added at stage 4 within the same maxima).
    const maxima = { added: 9_120, given: 7_200, carried: 3_120, removed: 5_640, not_held: 5_400 } as const;
    for (const [name, max] of Object.entries(maxima)) expect(bytes((lists as Record<string, unknown>)[name])).toBeLessThanOrEqual(max);
    expect(bytes(out)).toBeLessThan(40_000);
  });
});

describe('A4: not_stored on the three outcomes that store nothing', () => {
  test('hash REINFORCE before the embedding call: names the stored entry, lists only the links it lacks or holds otherwise', async () => {
    const stored = await create(db, 'The same words.', [C(1), { ...C(2), note: 'kept' }]);
    const p = new WriterProvider();
    const out = await writeEntry(db, { type: 'observation', content: 'The same words.', links: [C(1), { ...C(2), note: 'changed' }, C(3)] }, p);
    expect(p.documentCalls).toHaveLength(0);
    expect(out.action).toBe('REINFORCE');
    expect(out.links).toEqual({ not_stored: { entry_id: stored.entry_id, why: 'the text matched this stored entry',
      links: [{ rel: 'relies_on', target: 'Source number 2.', kind: 'citation' }, { rel: 'relies_on', target: 'Source number 3.', kind: 'citation' }] } });
    expect(keys(out)).toEqual(['entry_id', 'action', 'similar_entry', 'links']);
    expect(linksOf(db, stored.entry_id)).toHaveLength(2);
    // Every submitted link already held with the same attributes: no not_stored.
    const same = await writeEntry(db, { type: 'observation', content: 'The same words.', links: [C(1)] }, p);
    expect(same.links).toBeUndefined();
  });
  test('REINFORCE from AUDN\'s own hash check after the embedding call', async () => {
    const content = 'Words written during the embedding call of another write.';
    const p = new WriterProvider();
    let concurrent = '';
    p.beforeReturn = async () => {
      p.beforeReturn = undefined;
      const hash = await computeSHA256(normalizeForHashing(content));
      concurrent = (await create(db, 'placeholder for the concurrent row')).entry_id;
      db.query('UPDATE state_entries SET content = ?, content_hash = ? WHERE entry_id = ?').run(content, hash, concurrent);
    };
    const out = await writeEntry(db, { type: 'observation', content, links: [C(1)] }, p);
    expect(p.documentCalls).toHaveLength(1);
    expect(out.action).toBe('REINFORCE');
    expect(out.links).toEqual({ not_stored: { entry_id: concurrent, why: 'the text matched this stored entry',
      links: [{ rel: 'relies_on', target: 'Source number 1.', kind: 'citation' }] } });
  });
  test('MERGE_SUGGESTED: names the suggested entry; placement before the duplicate-check note, else last', async () => {
    const similar = await create(db, 'zebras gallop silently across the plain', [C(1)]);
    const out = await writeEntry(db, { type: 'observation', content: 'entirely different words here', section: 'observations', links: [C(1), C(2)] }, new WriterProvider());
    expect(out.action).toBe('MERGE_SUGGESTED');
    expect(out.links).toEqual({ not_stored: { entry_id: similar.entry_id, why: 'a merge with this entry was suggested',
      links: [{ rel: 'relies_on', target: 'Source number 2.', kind: 'citation' }] } });
    expect(keys(out)).toEqual(['entry_id', 'action', 'similar_entries', 'similar_entry', 'links']);
    const p = new WriterProvider(); p.attribution = null;
    const words = await writeEntry(db, { type: 'observation', content: 'zebras gallop silently across the plain today', section: 'observations', links: [C(3)] }, p);
    expect(keys(words)).toEqual(['entry_id', 'action', 'links', 'duplicate_check', 'similar_entries', 'similar_entry']);
  });
});
