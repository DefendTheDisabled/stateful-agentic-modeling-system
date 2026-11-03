/**
 * CP-stm-099 code audit finding 1: a partial search row's summary comes from the same row read as its content (C-A4).
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T01:44-05:00
 *
 * A second connection commits a new content and summary immediately after the search has read the entry's content and
 * before it would have read anything else. Metadata (local and the reported cross-project route) and forced-L1 search
 * must still show the content's own summary; the next search shows the new pair. B2c (read snapshot) and the exact-ID
 * route (one SELECT *) are controls. On 4db016f, which read the summary in a second statement outside a snapshot, the
 * metadata and L1 cases show the new summary beside the old passages and fail.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { __testOnlySetDefaultSearchFamily } from '../../src/read/search.js';
import { buildCp099World, disposeCp099World, type Cp099World } from '../fixtures/cp099-world.js';

let w: Cp099World;
beforeAll(async () => { w = await buildCp099World(); });
afterAll(() => disposeCp099World(w));

const body = (marker: string, word: string) =>
  `${marker} revision. The ${word} ledger records the ${marker} position. ` + `Filler sentence about unrelated matters number ${marker}. `.repeat(400);

/** Runs `call` with the local connection's statements wrapped: after the first statement whose SQL matches `after`
 * returns, another connection commits the NEW pair for `entryId`. Returns the call's result and whether it fired. */
async function withWriterBetween<T>(after: RegExp, entryId: string, word: string, call: () => Promise<T>): Promise<{ result: T; fired: boolean }> {
  const db = w.localDb as unknown as { query: (sql: string) => unknown };
  const original = db.query;
  let fired = false;
  const writer = new Database(w.localDb.filename);
  db.query = function (this: unknown, sql: string) {
    const stmt = original.call(w.localDb, sql) as Record<string, unknown>;
    if (fired || !after.test(sql)) return stmt;
    return new Proxy(stmt, {
      get(target, prop) {
        const value = (target as Record<string | symbol, unknown>)[prop];
        if ((prop === 'all' || prop === 'get') && typeof value === 'function') {
          return (...args: unknown[]) => {
            const out = (value as (...a: unknown[]) => unknown).apply(target, args);
            if (!fired) {
              fired = true;
              writer.query('UPDATE state_entries SET content = ?, compact_summary = ? WHERE entry_id = ?')
                .run(body('NEW', word), 'NEW summary: the position is reversed.', entryId);
            }
            return out;
          };
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  try { return { result: await call(), fired }; }
  finally { db.query = original; writer.close(); }
}

type Row = { entry_id: string; shown?: string; summary?: string; passages?: Array<{ text: string }>; content?: string };
async function search(args: Record<string, unknown>, label: string): Promise<Row[]> {
  const text = await w.tools().sams_search.execute(args as never, w.ctx(`m-assoc-${label}`) as never) as string;
  return (JSON.parse(text) as { results: Row[] }).results;
}

async function seeded(word: string, section: string): Promise<string> {
  return w.create(w.localDb, { title: `Ledger ${word}`, section, content: body('OLD', word), compact_summary: 'OLD summary: the position holds.' } as never);
}

function expectPair(row: Row | undefined, marker: 'OLD' | 'NEW') {
  expect(row?.shown).toBe('passages');
  expect(row!.summary!.startsWith(`${marker} summary`)).toBe(true);
  const shown = row!.passages!.map(p => p.text).join(' ');
  expect(shown).toContain(marker);
  expect(shown).not.toContain(marker === 'OLD' ? 'NEW' : 'OLD');
}

describe('CP-099 audit finding 1: summary read with its content', () => {
  for (const [label, args, after] of [
    ['metadata, local', (s: string) => ({ section: s, max_results: 5 }), /ORDER BY se\.modified_at DESC/],
    ['metadata, reported cross-project route', (s: string) => ({ section: s, max_results: 5, cross_project: true }), /ORDER BY se\.modified_at DESC/],
  ] as const) {
    test(`${label}: a writer between reads cannot pair the old passages with the new summary`, async () => {
      const section = `assoc-${label.replace(/[^a-z]/g, '')}`;
      const id = await seeded('quillwort', section);
      const { result, fired } = await withWriterBetween(after, id, 'quillwort', () => search(args(section), label));
      expect(fired).toBe(true);
      expectPair(result.find(r => r.entry_id === id), 'OLD');
      expectPair((await search(args(section), `${label}-after`)).find(r => r.entry_id === id), 'NEW');
    });
  }

  test('forced L1: a writer after the candidate read cannot pair the old passages with the new summary', async () => {
    const id = await seeded('marshwort', 'assoc-l1');
    __testOnlySetDefaultSearchFamily('l1');
    try {
      const { result, fired } = await withWriterBetween(/FROM state_entries WHERE id IN \(/, id, 'marshwort',
        () => search({ query: 'marshwort ledger', max_results: 5 }, 'l1'));
      expect(fired).toBe(true);
      expectPair(result.find(r => r.entry_id === id), 'OLD');
      expectPair((await search({ query: 'marshwort ledger', max_results: 5 }, 'l1-after')).find(r => r.entry_id === id), 'NEW');
    } finally { __testOnlySetDefaultSearchFamily(null); }
  });

  test('controls: B2c (read snapshot) and the exact-ID route keep their pair', async () => {
    const b2c = await seeded('pennywort', 'assoc-b2c');
    const { result, fired } = await withWriterBetween(/SELECT id, title, content/, b2c, 'pennywort',
      () => search({ query: 'pennywort ledger', max_results: 5 }, 'b2c'));
    expect(fired).toBe(true);
    expectPair(result.find(r => r.entry_id === b2c), 'OLD');

    const exact = await seeded('figwort', 'assoc-exact');
    const ex = await withWriterBetween(/SELECT \*/, exact, 'figwort', () => search({ query: exact }, 'exact'));
    expect(ex.fired).toBe(true);
    // An addressed entry that fits is shown whole (exact-ID full preference): its one row read gives the old content.
    const row = ex.result.find(r => r.entry_id === exact);
    expect(row?.shown).toBeUndefined();
    expect(row!.content!.startsWith('OLD revision.')).toBe(true);
    expect(row!.content).not.toContain('NEW');
  });
});
