/**
 * CP-stm-099 Part A pagination (§3.5, §4.3; gate G-A3): following next_offset reproduces the unpaginated list.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:22-05:00
 *
 * ≥ 47 matching entries with score ties, a budget of 8,192 so pages hold fewer rows than max_results and the byte
 * backstop defers rows; four routes (local query, merged cross-project query, local filter, merged cross-project
 * filter) with fixed state; and the forced-L1 weaker property page(o, m) = unpaged(max = o + m)[o, o + m).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { __testOnlySetDefaultSearchFamily } from '../../src/read/search.js';
import { utf8Length } from '../../src/plugin/read-output.js';
import { buildCp099World, disposeCp099World, type Cp099World } from '../fixtures/cp099-world.js';

let w: Cp099World;
const summary = (i: number) => `Summary ${i}: ` + 'a summary long enough to make each summary row near a kilobyte, so that a page of them overflows '.repeat(6).slice(0, 560);
beforeAll(async () => {
  w = await buildCp099World();
  for (let i = 0; i < 50; i++) {
    // Pairs share their content, so B2c scores tie and the tie order is exercised.
    await w.create(w.localDb, { title: `Kestrel ${i} ${'t'.repeat(150)}`, section: 'birds', compact_summary: summary(i),
      content: `kestrel observation ${Math.floor(i / 2)} ` + 'hovering over the field at dawn. '.repeat(90) } as never);
  }
  for (let i = 0; i < 20; i++) {
    await w.create(w.remoteDb, { title: `Remote kestrel ${i} ${'r'.repeat(150)}`, section: 'birds', compact_summary: summary(100 + i),
      content: `kestrel remote ${i} ` + 'perched on the wire at noon. '.repeat(90) } as never);
  }
});
afterAll(() => disposeCp099World(w));

async function page(args: Record<string, unknown>, budget: number, label: string) {
  const text = await w.tools({ read_output_max_bytes: budget }).sams_search.execute(args as never, w.ctx(`m-${label}`) as never) as string;
  return { text, value: JSON.parse(text) as { results: Array<{ entry_id: string }>; next_offset: number | null; page: string; total_matches: number } };
}

async function walk(args: Record<string, unknown>, label: string) {
  const ids: string[] = []; let offset: number | null = 0; let pages = 0; let deferredPages = 0;
  while (offset !== null && pages < 100) {
    const { text, value } = await page({ ...args, max_results: 10, offset }, 8_192, `${label}-${pages}`);
    expect(utf8Length(text)).toBeLessThanOrEqual(8_192);
    expect(value.results.length).toBeGreaterThan(0);
    if (value.results.length < 10 && value.next_offset !== null) deferredPages++;
    ids.push(...value.results.map(r => r.entry_id));
    if (value.next_offset !== null) expect(value.next_offset).toBe(offset + value.results.length);
    offset = value.next_offset; pages++;
  }
  return { ids, pages, deferredPages };
}

describe('CP-099 G-A3 pagination', () => {
  for (const [label, args] of [
    ['local query', { query: 'kestrel' }],
    ['merged cross-project query', { query: 'kestrel', cross_project: true }],
    ['local filter', { section: 'birds' }],
    ['merged cross-project filter', { section: 'birds', cross_project: true }],
  ] as const) {
    test(`${label}: pages concatenate to the unpaginated list — no repeat, no skip, null at the end — with real deferral`, async () => {
      const whole = (await page({ ...args, max_results: 100 }, 1_048_576, `${label}-whole`)).value;
      expect(whole.results.length).toBe(whole.total_matches);
      expect(whole.results.length).toBeGreaterThanOrEqual(47);
      const walked = await walk(args, label.replace(/ /g, '-'));
      expect(walked.deferredPages).toBeGreaterThan(0);
      expect(walked.ids).toEqual(whole.results.map(r => r.entry_id));
      expect(new Set(walked.ids).size).toBe(walked.ids.length);
    });
  }

  test('a deferred row is not a Mode-3 carrier on the page that deferred it', async () => {
    const { value } = await page({ query: 'kestrel', max_results: 10 }, 8_192, 'carrier');
    expect(value.results.length).toBeLessThan(10);
    const rows = w.localDb.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM injection_log WHERE carrier_message_id = ?`).get('m-carrier')!.n;
    expect(rows).toBe(value.results.length);
  });

  test('forced L1: page(o, m) equals unpaged(max = o + m)[o, o + m) and later pages disclose that rows can shift', async () => {
    __testOnlySetDefaultSearchFamily('l1');
    try {
      const ten = (await page({ query: 'kestrel', max_results: 10, offset: 10 }, 1_048_576, 'l1-page')).value;
      const twenty = (await page({ query: 'kestrel', max_results: 20 }, 1_048_576, 'l1-whole')).value;
      expect(ten.results.map(r => r.entry_id)).toEqual(twenty.results.slice(10, 20).map(r => r.entry_id));
      expect(ten.page).toContain('each call recomputes, so rows can shift between pages');
    } finally { __testOnlySetDefaultSearchFamily(null); }
  });

  test('offset beyond the end: no rows, the page says so, next_offset null', async () => {
    const { value } = await page({ query: 'kestrel', offset: 500 }, 49_152, 'beyond');
    expect(value.results).toEqual([]);
    expect(value.page).toBe(`no results at offset 500; ${value.total_matches} matching`);
    expect(value.next_offset).toBeNull();
  });
});
