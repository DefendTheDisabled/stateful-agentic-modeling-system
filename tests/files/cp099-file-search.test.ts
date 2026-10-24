/**
 * CP-stm-099 Part E (§8; gate G-E1): one oversized file chunk cannot hide the rest of a file_search page.
 * Author: Partner-Opus (ses_e963deafdffeJCGKIf9zgX30Gw) 2026-10-24T00:25-05:00
 *
 * The presenter is checked on the CP's fixtures (evidence/cp099/v02-replay/harness/efit099.ts, results/efit099.txt) for
 * exact bytes, then through the real native and bridge tools on a seeded 2.1 MB chunk.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { fileLocationRow, presentFileSearchPage } from '../../src/plugin/file-search-page.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import type { FileSearchResult } from '../../src/types.js';
import { buildCp099World, disposeCp099World, type Cp099World } from '../fixtures/cp099-world.js';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const full = (i: number, content: string, heading = 'Topic'): FileSearchResult => ({ project_id: 'ce0182a2-5f0f-46a0-b1e6-f595542ca501',
  file_path: `docs/candidate-${i}.md`, section_heading: heading, line_start: 1, line_end: 10, chunk_content: content,
  file_category: 'project_file', write_authority: 'project', score: 1 / (i + 1), match_type: 'keyword' } as FileSearchResult);
const page = (rows: FileSearchResult[]) => ({ total_matches: 8, truncated: false, results: rows });
const present = (rows: FileSearchResult[]) => presentFileSearchPage(page(rows) as never, { budget: 49_152 });
const forms = (v: { results: Array<Record<string, unknown>> }) => v.results.map(r => (r.shown === 'location' ? 'L' : 'F')).join('');
/** OpenCode's head rule: bytes of the whole lines the host keeps. */
const hostKeeps = (s: string) => { let b = 0; for (const [i, line] of s.split('\n').entries()) { const sz = bytes(line) + (i > 0 ? 1 : 0); if (b + sz > 51_200) break; b += sz; } return b; };

describe('CP-099 Part E — the location guard on the CP fixtures', () => {
  const seven = Array.from({ length: 7 }, (_, i) => full(i + 1, 'x'));
  test('a page that fits is returned unchanged, byte for byte (45,000 positive control and the recheck\'s 46,500 confusable case)', () => {
    for (const [n, expected] of [[45_000, 47_164], [46_500, 48_664]] as const) {
      const rows = [full(0, 'x'.repeat(n)), ...seven];
      const out = present(rows);
      expect(formatSearchOutputText(out.value)).toBe(formatSearchOutputText(page(rows)));
      expect(bytes(formatSearchOutputText(out.value))).toBe(expected);
      expect(out.locations).toEqual([]);
    }
  });
  test('the stated trade: 47,000 bytes at rank 1 becomes a location and the seven rows stay whole (2,294 bytes)', () => {
    const rows = [full(0, 'x'.repeat(47_000)), ...seven];
    expect(hostKeeps(formatSearchOutputText(page(rows)))).toBe(bytes(formatSearchOutputText(page(rows)))); // today's host keeps it whole
    const out = present(rows);
    expect(forms(out.value as never)).toBe('LFFFFFFF');
    expect(bytes(formatSearchOutputText(out.value))).toBe(2_294);
  });
  test('the smaller-form reservation: twenty short rows below a 44,000-byte chunk stay whole (8,804 bytes)', () => {
    const rows = [full(0, 'x'.repeat(44_000)), ...Array.from({ length: 20 }, (_, i) => full(i + 1, 'y'.repeat(150)))];
    const out = present(rows);
    expect(forms(out.value as never)).toBe('L' + 'F'.repeat(20));
    expect(bytes(formatSearchOutputText(out.value))).toBe(8_804);
  });
  test('a 2.1 MB chunk at rank 3 among 3 KB rows: every row present, only that chunk a location (23,289 bytes)', () => {
    const rows = [full(0, 'a'.repeat(3000)), full(1, 'b'.repeat(3000)), full(2, 'c'.repeat(2_100_000)), ...Array.from({ length: 5 }, (_, i) => full(i + 3, 'd'.repeat(3000)))];
    const out = present(rows);
    expect(forms(out.value as never)).toBe('FFLFFFFF');
    expect(bytes(formatSearchOutputText(out.value))).toBe(23_289);
    expect(out.value.results).toHaveLength(8);
  });
  test('a row whose whole form is smaller than its location form is always whole', () => {
    expect(bytes(JSON.stringify(full(1, 'x')))).toBe(256);
    expect(bytes(JSON.stringify(fileLocationRow(full(1, 'x'))))).toBe(381);
    const rows = [full(0, 'x'.repeat(60_000)), full(1, 'x')];
    expect(forms(present(rows).value as never)).toBe('LF');
  });
  test('location rows: exact fields in order, a heading cut to 200 bytes, the row\'s own line numbers in the cue', () => {
    const row = { ...full(0, 'z'.repeat(70_000), 'H'.repeat(500)), line_start: 12, line_end: 9_000 } as FileSearchResult;
    const loc = fileLocationRow(row);
    expect(Object.keys(loc)).toEqual(['project_id', 'file_path', 'section_heading', 'line_start', 'line_end', 'file_category', 'write_authority',
      'score', 'shown', 'chunk_bytes', 'full_text']);
    expect(bytes(loc.section_heading as string)).toBeLessThanOrEqual(200);
    expect(loc).toMatchObject({ shown: 'location', chunk_bytes: 70_000,
      full_text: 'not shown: too long for this page; read the file near lines 12-9000 (approximate); search that range for your query words' });
  });
  test('the smaller-form residual: a page whose smaller forms still exceed the budget is returned with every row', () => {
    const rows = Array.from({ length: 140 }, (_, i) => full(i, 'q'.repeat(400), 'T'.repeat(150)));
    const out = present(rows);
    expect(out.residual).toBe(true);
    expect(out.value.results).toHaveLength(140);
  });
});

describe('CP-099 Part E — through the native and bridge tools (G-E1)', () => {
  let w: Cp099World;
  const seed = (path: string, content: string, line = 1) => {
    const manifest = w.localDb.query<{ id: number }, [string]>(`INSERT INTO project_file_manifest
      (file_path,file_hash,file_mtime,file_size,parser_type,file_category,write_authority,index_status)
      VALUES (?,'fixture',0,0,'markdown','project_file','project','indexed') RETURNING id`).get(path)!;
    w.localDb.query(`INSERT INTO project_files (file_id,section_key,section_hash,chunk_index,chunk_content,section_heading,line_start,line_end,embedding_status)
      VALUES (?,?,'fixture',0,?,'Heading',?,?,'complete')`).run(manifest.id, path, content, line, line + 40);
  };
  beforeEach(async () => { w = await buildCp099World(); });
  afterEach(() => disposeCp099World(w));

  for (const rank of [1, 5]) test(`a 2.1 MB single-line chunk at rank ${rank} among nine ordinary chunks: every row present within the budget`, async () => {
    // FTS rank follows term frequency: the big chunk repeats the term so it ranks first; for rank 5, four chunks repeat it more.
    for (let i = 0; i < 9; i++) seed(`docs/ordinary-${i}.md`, `osprey ${i < 4 && rank === 5 ? 'osprey osprey osprey osprey osprey ' : ''}nest notes ${i} ` + 'z'.repeat(2_000), 10 * i + 1);
    seed('docs/huge.md', 'osprey osprey osprey ' + 'x'.repeat(2_100_000), 500);
    const text = await w.tools().file_search.execute({ query: 'osprey', max_results: 10 } as never, w.ctx(`e1-${rank}`) as never) as string;
    expect(bytes(text)).toBeLessThanOrEqual(49_152);
    const out = JSON.parse(text);
    expect(out.results).toHaveLength(10);
    const huge = out.results.find((r: any) => r.file_path === 'docs/huge.md');
    expect(out.results.indexOf(huge) + 1).toBe(rank);
    expect(huge).toMatchObject({ shown: 'location', line_start: 500, line_end: 540 });
    expect(huge.full_text).toContain('near lines 500-540');
    expect(out.results.filter((r: any) => r.shown === 'location')).toHaveLength(1);
    const bridged = await w.bridge().find(t => t.name === 'file_search')!.handler({ query: 'osprey', max_results: 10 }) as any;
    expect(bridged.results.map((r: any) => [r.file_path, r.shown ?? 'whole'])).toEqual(out.results.map((r: any) => [r.file_path, r.shown ?? 'whole']));
    // Negative control: the unpresented page under the host rule loses the rows after the cut.
    const lines = formatSearchOutputText({ ...out, results: out.results.map((r: any) => (r.shown === 'location' ? { ...r, chunk_content: 'x'.repeat(2_100_000) } : r)) }).split('\n');
    expect(hostKeeps(lines.join('\n'))).toBeLessThan(bytes(lines.join('\n')));
  });
});
