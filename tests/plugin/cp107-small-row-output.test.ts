/** CP-stm-107 small1: recover full-size parts only on CP-099's existing minimum-part fallback. */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { formatLinedArray, formatLinedOutput } from '../../src/plugin/search-output.js';
import { READ_HOW_ENTRIES, describeItems, fitToolOutput, formatOutputCursor, itemRanges, lineCount,
  outputFingerprint, utf8Length, type FitOptions } from '../../src/plugin/read-output.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { contentMarker } from '../../src/core/entry-links.js';
import { writerDb } from '../fixtures/cp106-writer-fixture.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const head = (text: string) => JSON.parse(text.split('\n', 1)[0]).output_part;
const body = (text: string) => text.slice(text.indexOf('\n') + 1);
const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function collect(text: string, options: FitOptions): string[] {
  const parts: string[] = [];
  let outputCursor: unknown = options.outputCursor;
  for (let i = 0; i < 10_000; i++) {
    const result = fitToolOutput(text, { ...options, outputCursor });
    parts.push(result.text);
    if (result.part === null || !head(result.text).continue_with) return parts;
    outputCursor = head(result.text).continue_with.output_cursor;
  }
  throw new Error('continuation did not terminate');
}

test('10,000 small rows no longer collapse to minimum-size parts; every part fits and the first is largest-fitting', () => {
  const text = formatLinedOutput({ entries: Array.from({ length: 10_000 }, (_, i) => ({ entry_id: `p:${i}` })) }, ['entries']);
  const ranges = itemRanges(text, 1);
  const describe = describeItems(ranges, i => ({ entry_id: `p:${i}`, refers: 'cites' }), 'entries');
  const budget = 49_152;
  const args = { entry_ids: ['p:1'] };
  // The confusable normal case has a small estimated header; this one really reaches the old fallback.
  expect(utf8Length(JSON.stringify(describe(0, budget)))).toBeGreaterThan(budget);
  const parts = collect(text, { budget, args, describe, how: READ_HOW_ENTRIES });
  expect(parts.length).toBeLessThan(50);
  expect(parts.map(body).join('')).toBe(text);
  for (const part of parts) {
    expect(utf8Length(part.split('\n', 1)[0])).toBeLessThan(budget);
    expect(utf8Length(part)).toBeLessThanOrEqual(budget);
    expect(lineCount(part)).toBeLessThanOrEqual(2_000);
  }
  // Independently check every possible row-boundary part in the first budget window.
  const first = head(parts[0]);
  const bytes = new TextEncoder().encode(text);
  let largest = 0;
  for (const range of ranges) {
    const end = range.end + 1;
    if (end > budget) break;
    const candidate = { ...first, bytes: `0-${end} of ${bytes.length}`, ...describe(0, end),
      continue_with: { ...args, output_cursor: formatOutputCursor(end, outputFingerprint(bytes.subarray(0, end))) } };
    if (utf8Length(JSON.stringify({ output_part: candidate })) + 1 + end <= budget) largest = end;
  }
  expect(Number(first.bytes.split(' of ')[0].split('-')[1])).toBe(largest);
});

test('non-fallback CP-099 paged outputs retain their exact base bytes, including escapes and refusal', () => {
  const big = (n: number, size: number) => formatLinedOutput({ entries: Array.from({ length: n }, (_, i) =>
    ({ entry_id: `p:${i}`, content: `${i} ` + 'é漢x'.repeat(size) })) }, ['entries']);
  const labelled = big(6, 6_000);
  const cases = {
    large_rows: collect(big(5, 6_000), { budget: 49_152, args: {}, how: READ_HOW_ENTRIES }),
    labelled_rows: collect(labelled, { budget: 20_000, args: {}, how: READ_HOW_ENTRIES,
      describe: describeItems(itemRanges(labelled, 1), i => ({ i }), 'entries') }),
    escapes: collect(formatLinedArray(['é漢😀\\\u0001'.repeat(3_000)]), { budget: 8_192, args: {}, how: READ_HOW_ENTRIES }),
    line_limited: collect(formatLinedArray(Array.from({ length: 2_104 }, (_, i) => i)), { budget: 49_152, args: {} }),
    refused: collect(big(3, 6_000), { budget: 8_192, args: { entry_ids: Array.from({ length: 400 }, (_, i) => `long-project-identifier:${i}`) } }),
  };
  // Captured from the unchanged fitter at 772f55dd828153bed610e218b3936ee4bada9f87.
  expect(Object.fromEntries(Object.entries(cases).map(([name, parts]) => [name, { parts: parts.length, sha256: digest(parts) }]))).toEqual({
    large_rows: { parts: 5, sha256: 'd806048ee5a77953b1ad005b09fef1ff298b2ce592ae082efa7f9f97893643c6' },
    labelled_rows: { parts: 12, sha256: '067a9c6ba7a3b181ab019e3f057de2a084d5c378dd82afa64bc292e67a29785d' },
    escapes: { parts: 7, sha256: '89d381f270898a28aad65c196958d377781d3f33464efa10a0b1aed82a6cf4cf' },
    line_limited: { parts: 2, sha256: '461bcf52d2badacff8c0454e550b8f2c4ee198a9fcbd91629095c0013c42c9a4' },
    refused: { parts: 1, sha256: 'da654e5d053ad0dfb904df2a33133bb1ed4e029559bfac8b80a9eeceacf3d918' },
  });
});

test('ordinary sams_citers and sams_links continuations are byte-identical to the base tool goldens', async () => {
  const db = writerDb();
  const root = createIsolatedTestDir('cp107-output-golden-');
  try {
    const insert = db.query(`INSERT INTO state_entries
      (id,entry_id,type,title,content,content_hash,section,actor_type,created_at,modified_at,links)
      VALUES (?,?,'observation',?,?,?,'test','agent','2026-01-01 00:00:00','2026-01-01 00:00:00',?)`);
    const id = (n: number) => `c1060000-0000-4000-8000-000000000001:${n}`;
    insert.run(900, id(900), 'Target', 'The target.', contentMarker('The target.'), '[]');
    for (let i = 1; i <= 60; i++) {
      const content = `Relies on cp106:900 for item ${i}. ${'x'.repeat(200)}`;
      insert.run(900 + i, id(900 + i), `Citer ${i}`, content, contentMarker(content), JSON.stringify([{ rel: 'relies_on',
        kind: 'entry', project: 'c1060000-0000-4000-8000-000000000001', n: 900, written: 'cp106:900',
        recorded: '2026-01-01T00:00:00Z', given_for: contentMarker(content), note: `dependent ${i}` }]));
    }
    const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(),
      federationDb: null, projectPath: root, sessionDb: null,
      resolvedConfig: { ...CONFIG_DEFAULTS, read_output_max_bytes: 4_096 } } as never);
    const results: Record<string, { parts: number; sha256: string }> = {};
    for (const [tool, args] of [['sams_citers', { entry_ids: ['cp106:900'] }], ['sams_links', { target: 'cp106:900' }]] as const) {
      const parts: string[] = [];
      let next: Record<string, unknown> | null = args;
      while (next) {
        if (parts.length >= 1_000) throw new Error('tool continuation did not terminate');
        const part: string = String(await tools[tool].execute(next as never, {} as never));
        if (!part.startsWith('{"output_part":')) throw new Error(`${tool} did not page: ${part}`);
        expect(utf8Length(part)).toBeLessThanOrEqual(4_096);
        parts.push(part); next = head(part).continue_with;
      }
      expect(parts.length).toBeGreaterThan(1);
      results[tool] = { parts: parts.length, sha256: digest(parts) };
    }
    expect(results).toEqual({
      sams_citers: { parts: 9, sha256: 'b92cb7c569e556e7a166f309117b2862b0ef27af49dd9d18981ad8cb8bad4fe7' },
      sams_links: { parts: 3, sha256: 'f0d7c19c0501494862014d998e9c6c1dbb4e6f0985a8cd50f52c44eb05899e90' },
    });
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
