/**
 * CP-stm-111 adapter unit (CP §8.1, §6.1, §11 gate 6): what file_search tells an agent and how its rows are delivered.
 * Author: Assistant-Sonnet 2026-10-28T03:36-05:00
 *
 * Three groups, none needing a migrated database (written when CP-111 was numbered 21 after CP-108's 20; since the
 * ISC 12723 renumber to 19 a migrated fixture is available, but these tests still build tools over an empty in-memory
 * database or use no database at all):
 *   1. the native tool and the MCP bridge publish one description, one path-pattern text, one heading text and the
 *      DDL's categories, and a drifted copy is detected;
 *   2. the facts those texts claim are true of the real mechanisms they describe (SQLite GLOB, the label bound, the
 *      chunker's UTF-16 offsets and one-line-many-chunks behaviour);
 *   3. offsets and qualifiers reach the agent in whole rows and in CP-099 location rows, while legacy rows and the
 *      page's other members come through exactly as before.
 *
 *   bun run test -- tests/plugin/cp111-adapters.test.ts
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import {
  FILE_SEARCH_DESCRIPTION, FILE_SEARCH_PATH_PATTERN_DESCRIPTION, FILE_SEARCH_SECTION_HEADING_DESCRIPTION,
  fileLocationCue, validSourceOffsets,
} from '../../src/plugin/read-output-text.js';
import { fileLocationRow, presentFileSearchPage } from '../../src/plugin/file-search-page.js';
import { formatSearchOutputText } from '../../src/plugin/search-output.js';
import { getChunker, SECTION_LABEL_MAX_UNITS } from '../../src/files/chunkers.js';
import { FILE_CATEGORIES, FILE_SEARCH_INDEX_STATES } from '../../src/types.js';
import type { FileIndexQualification, FileSearchOutput, FileSearchResult } from '../../src/types.js';
import { createTestDb, cleanupDb } from '../fixtures/test-helpers.js';

const read = (relative: string) => readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8');

// ─── 1. One description, two surfaces ───────────────────────────────────────────────────────────────────────────

/** The cross-project paragraph exactly as Build N shipped it (tools.ts and mcp-bridge.ts were byte-identical); CP §8.1 retains it verbatim. */
const BASE_CROSS_PROJECT_TEXT = 'project_ids (or project_group when project_ids is not given) searches exactly those projects, this project only if named; cross_project alone searches every active project, this one included; cross_project: false keeps the search in this project. Every project is searched the same way and results are merged by score. Searches that ask for other projects return sources: each project searched, how, and its root directory when known (file paths are relative to it), and any that could not be searched or were searched only in part. sources records what was searched, not what exists: a searched project with no rows on the page may still hold relevant files beyond the top results.';

const db = new Database(':memory:');
const nativeTool = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
  projectPath: 'cp111-adapters', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS }).file_search!;
const mcpTool = createMCPTools({ db, readDb: db, embeddingProvider: null }).find(tool => tool.name === 'file_search')!;
db.close();

/** What each surface publishes for the three texts and the category enum, read from the live definitions (not from source text). */
function published(surface: 'native' | 'mcp', override?: { mcpProperties?: Record<string, { description?: string; enum?: unknown }> }) {
  if (surface === 'native') {
    const args = nativeTool.args as Record<string, { description?: string }>;
    return { description: nativeTool.description, path: args.file_path_pattern!.description, heading: args.section_heading!.description };
  }
  const properties = (override?.mcpProperties ?? (mcpTool.inputSchema as { properties: Record<string, { description?: string }> }).properties);
  return { description: mcpTool.description, path: properties.file_path_pattern!.description, heading: properties.section_heading!.description };
}

/** The parity check: names every text on which the two surfaces differ. */
function textsThatDiffer(a: ReturnType<typeof published>, b: ReturnType<typeof published>): string[] {
  return (['description', 'path', 'heading'] as const).filter(key => a[key] !== b[key]);
}

describe('CP-stm-111 §8.1 — the native tool and the MCP bridge publish the same file_search texts', () => {
  test('description, file_path_pattern and section_heading are equal on both surfaces and equal the one exported text', () => {
    const native = published('native');
    const mcp = published('mcp');
    expect(textsThatDiffer(native, mcp)).toEqual([]);
    expect(native.description).toBe(FILE_SEARCH_DESCRIPTION);
    expect(native.path).toBe(FILE_SEARCH_PATH_PATTERN_DESCRIPTION);
    expect(native.heading).toBe(FILE_SEARCH_SECTION_HEADING_DESCRIPTION);
  });

  test('negative control: a schema copy that drifted on either surface is reported, one text at a time', () => {
    const native = published('native');
    const properties = (mcpTool.inputSchema as { properties: Record<string, { description?: string }> }).properties;
    // The pre-CP-111 MCP wording, as someone copying the old schema would reintroduce it.
    const legacyPath = published('mcp', { mcpProperties: { ...properties, file_path_pattern: { description: 'Glob pattern to filter by file path.' } } });
    expect(textsThatDiffer(native, legacyPath)).toEqual(['path']);
    const legacyHeading = published('mcp', { mcpProperties: { ...properties, section_heading: { description: 'Filter by section heading (substring match).' } } });
    expect(textsThatDiffer(native, legacyHeading)).toEqual(['heading']);
    expect(textsThatDiffer({ ...native, description: native.description.replace('beyond the top results.', 'beyond the top result.') }, published('mcp')))
      .toEqual(['description']);
  });

  test("the description is CP §8.1's three new sentences followed by the whole cross-project paragraph, verbatim", () => {
    expect(FILE_SEARCH_DESCRIPTION).toBe(
      "Search indexed project-file contents within each project's configured scope (FTS5 keyword + optional vec0 semantic). "
      + 'Returns matching file chunks with file path, section heading, line range, write authority, and UTF-16 source offsets for rebuilt indexes. '
      + 'Legacy indexes and source changes are qualified in the result. '
      + BASE_CROSS_PROJECT_TEXT);
    expect(FILE_SEARCH_DESCRIPTION.endsWith(` ${BASE_CROSS_PROJECT_TEXT}`)).toBe(true);
    expect(FILE_SEARCH_DESCRIPTION).not.toContain('Search project file contents');
  });

  test("the parameter texts are CP §8.1's, and the old Glob wording is gone from both surfaces", () => {
    expect(FILE_SEARCH_PATH_PATTERN_DESCRIPTION).toBe('SQLite GLOB path filter (case-sensitive; * crosses /; *.md matches root and nested files).');
    expect(FILE_SEARCH_SECTION_HEADING_DESCRIPTION).toBe('Substring of the indexed heading label (rebuilt indexes: at most 512 UTF-16 units).');
    for (const source of [read('src/plugin/tools.ts'), read('src/plugin/mcp-bridge.ts')]) {
      expect(source).not.toContain('Glob pattern for file path filter');
      expect(source).not.toContain('Glob pattern to filter by file path');
      expect(source).not.toContain('Filter by section heading (substring match)');
    }
  });

  test('the MCP file_category enum is the DDL\'s five categories in order, taken from the typed list; no sams_export', () => {
    const { db: schemaDb } = createTestDb(); // applySchema only: the DDL as the source defines it, no migration runner
    try {
      const ddl = schemaDb.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'project_file_manifest'").get()!.sql;
      const checked = /file_category\s+TEXT[^,]*?CHECK\s*\(\s*file_category\s+IN\s*\(([^)]*)\)\s*\)/s.exec(ddl);
      expect(checked).not.toBeNull(); // the parser found the constraint, so the comparison below is not vacuous
      const fromDdl = [...checked![1]!.matchAll(/'([^']+)'/g)].map(match => match[1]);
      expect(fromDdl).toHaveLength(5);
      const enumeration = (mcpTool.inputSchema as { properties: { file_category: { enum: string[] } } }).properties.file_category.enum;
      expect(enumeration).toEqual(fromDdl);
      expect(enumeration).toEqual([...FILE_CATEGORIES]);
      expect(enumeration).toContain('spec');
      expect(enumeration).not.toContain('sams_export');
      // control: Build N's list differs from the DDL, so this comparison discriminates
      expect(['project_file', 'config', 'todo_registry', 'roadmap', 'sams_export']).not.toEqual(fromDdl);
      // the enum is a copy: mutating the published list cannot change the shared typed list
      expect(enumeration).not.toBe(FILE_CATEGORIES as unknown);
    } finally {
      cleanupDb(schemaDb);
    }
  });

  test('read-output-text.ts stays model-free: it imports nothing', () => {
    expect(read('src/plugin/read-output-text.ts')).not.toMatch(/^\s*import\s/m);
  });
});

// ─── 2. The facts the texts claim ───────────────────────────────────────────────────────────────────────────────

describe('CP-stm-111 §8.1 — the claims in the texts are true of the mechanisms they describe', () => {
  test('file_path_pattern: SQLite GLOB is case-sensitive, * crosses /, and *.md matches root and nested files', () => {
    const glob = new Database(':memory:');
    try {
      const matches = (path: string, pattern: string) => glob.query<{ m: number }, [string, string]>('SELECT ? GLOB ? AS m').get(path, pattern)!.m === 1;
      expect(matches('a.md', '*.md')).toBe(true);
      expect(matches('docs/sub/a.md', '*.md')).toBe(true); // * crosses /
      expect(matches('docs/a.md', 'docs/*.md')).toBe(true);
      expect(matches('A.MD', '*.md')).toBe(false); // case-sensitive
      expect(matches('docs/a.txt', '*.md')).toBe(false);
      // the grammar of the index settings is a different one, which is why the text names SQLite GLOB
      expect(new Bun.Glob('*.md').match('docs/a.md')).toBe(false);
    } finally {
      glob.close();
    }
  });

  test('file_path_pattern: the search applies the filter to the manifest path with GLOB', () => {
    expect(read('src/files/search-snapshot.ts')).toMatch(/file_path\s+GLOB\s+\?/);
  });

  test('section_heading: the bound in the text is the chunker\'s label bound', () => {
    expect(FILE_SEARCH_SECTION_HEADING_DESCRIPTION).toContain(`at most ${SECTION_LABEL_MAX_UNITS} UTF-16 units`);
    expect(SECTION_LABEL_MAX_UNITS).toBe(512);
  });

  /** Index one text the way the rebuilt layout does and return its rows as file_search would carry them. */
  function indexed(text: string): FileSearchResult[] {
    const chunker = getChunker('plaintext');
    return chunker.parseSections(text, 'log.txt').flatMap(section => chunker.chunkSection(section).map((piece): FileSearchResult => ({
      project_id: 'p', file_path: 'log.txt', section_heading: section.sectionHeading, line_start: piece.lineStart, line_end: piece.lineEnd,
      source_start_utf16: piece.sourceStartUtf16!, source_end_utf16: piece.sourceEndUtf16!, chunk_content: piece.chunkContent,
      file_category: 'project_file', write_authority: 'project', score: 1, match_type: 'keyword',
    })));
  }

  test('one 6,000-unit line becomes several chunks: one line range, distinct half-open UTF-16 spans that tile the line', () => {
    const line = 'abcdefghij'.repeat(600);
    const rows = indexed(line);
    expect(rows.length).toBeGreaterThan(1);
    expect(new Set(rows.map(row => `${row.line_start}-${row.line_end}`))).toEqual(new Set(['1-1']));
    let next = 0;
    for (const row of rows) {
      expect(row.source_start_utf16).toBe(next); // end is exclusive: the next span starts exactly where this one ends
      expect(line.slice(row.source_start_utf16!, row.source_end_utf16!)).toBe(row.chunk_content);
      expect(row.source_end_utf16! - row.source_start_utf16!).toBeLessThanOrEqual(2048);
      next = row.source_end_utf16!;
    }
    expect(next).toBe(line.length);
  });

  test('offsets count UTF-16 units, not code points: astral text is cut between pairs, never inside one', () => {
    const line = '\u{1F600}'.repeat(3000); // 6,000 units, 3,000 code points
    const rows = indexed(line);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(line.slice(row.source_start_utf16!, row.source_end_utf16!)).toBe(row.chunk_content);
      expect(row.source_start_utf16! % 2).toBe(0);
      expect(row.source_end_utf16! % 2).toBe(0);
    }
    expect(rows.at(-1)!.source_end_utf16).toBe(6000);
  });
});

// ─── 3. Delivery: offsets and qualifiers in whole rows and in location rows ─────────────────────────────────────────

const row = (extra: Partial<FileSearchResult> = {}, content = 'body'): FileSearchResult => ({
  project_id: 'p', file_path: 'docs/a.md', section_heading: 'Heading', line_start: 12, line_end: 90, chunk_content: content,
  file_category: 'project_file', write_authority: 'project', score: 0.5, match_type: 'keyword', ...extra,
});
const OFFSETS = { source_start_utf16: 100, source_end_utf16: 2100 } as const;
const LEGACY_CUE = 'not shown: too long for this page; read the file near lines 12-90 (approximate); search that range for your query words';
const EXACT_CUE = 'not shown: too long for this page; read the file at lines 12-90; source_start_utf16/source_end_utf16 locate the indexed span (end exclusive) when one line holds several chunks';
const page = (rows: FileSearchResult[], extra: Record<string, unknown> = {}) => ({ total_matches: rows.length, truncated: false, ...extra, results: rows });

describe('CP-stm-111 §8.1 — the location-row cue and what a location row keeps', () => {
  test('validSourceOffsets accepts only a pair of safe integers 0 <= start < end', () => {
    for (const [start, end] of [[0, 1], [0, 2048], [2048, 4000], [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]] as const) {
      expect(validSourceOffsets(start, end)).toBe(true);
    }
    const rejected: unknown[][] = [[null, null], [undefined, undefined], [null, 5], [5, null], [5, undefined], [5, 5], [9, 5], [-1, 5], [1.5, 9], [0, 2.5],
      ['1', '9'], [Number.NaN, 5], [0, Number.POSITIVE_INFINITY], [0, 2 ** 53], [true, 9], [{}, []]];
    for (const [start, end] of rejected) expect(validSourceOffsets(start, end)).toBe(false);
  });

  test('both valid offsets give the exact cue; every other combination keeps the legacy approximate or no-line cue', () => {
    expect(fileLocationCue(12, 90, 100, 2100)).toBe(EXACT_CUE);
    expect(fileLocationCue(12, 90, 0, 1)).toBe(EXACT_CUE);
    const legacy = 'not shown: too long for this page; read the file near lines 12-90 (approximate); search that range for your query words';
    expect(LEGACY_CUE).toBe(legacy);
    for (const [start, end] of [[null, null], [undefined, undefined], [100, null], [null, 2100], [2100, 100], [100, 100], [-1, 5], [1.5, 9], [Number.NaN, 5]] as const) {
      expect(fileLocationCue(12, 90, start, end)).toBe(LEGACY_CUE);
    }
    expect(fileLocationCue(12, 90)).toBe(LEGACY_CUE); // the two-argument call of CP-099 is unchanged
    // no line numbers: the no-line cue, whatever the offsets are
    const noLines = 'not shown: too long for this page; read the file and search it for your query words';
    expect(fileLocationCue(null, null)).toBe(noLines);
    expect(fileLocationCue(null, null, 100, 2100)).toBe(noLines);
    expect(fileLocationCue(12, null, 100, 2100)).toBe(noLines);
  });

  test('a rebuilt-layout location row keeps its offsets after line_end and carries the exact cue', () => {
    const location = fileLocationRow(row({ ...OFFSETS }, 'z'.repeat(70_000)));
    expect(Object.keys(location)).toEqual(['project_id', 'file_path', 'section_heading', 'line_start', 'line_end', 'source_start_utf16', 'source_end_utf16',
      'file_category', 'write_authority', 'score', 'shown', 'chunk_bytes', 'full_text']);
    expect(location).toMatchObject({ shown: 'location', chunk_bytes: 70_000, source_start_utf16: 100, source_end_utf16: 2100, full_text: EXACT_CUE });
  });

  test('legacy and null-offset rows are the CP-099 location row exactly: no offset keys, the approximate cue, the same bytes', () => {
    const frozen = '{"project_id":"p","file_path":"docs/a.md","section_heading":"Heading","line_start":12,"line_end":90,"file_category":"project_file","write_authority":"project","score":0.5,"shown":"location","chunk_bytes":4,"full_text":"' + LEGACY_CUE + '"}';
    expect(JSON.stringify(fileLocationRow(row()))).toBe(frozen); // key absent
    expect(JSON.stringify(fileLocationRow(row({ source_start_utf16: null, source_end_utf16: null })))).toBe(frozen); // nulls of a legacy row
    expect(JSON.stringify(fileLocationRow(row({ source_start_utf16: 100, source_end_utf16: null })))).toBe(frozen); // half a pair is no pair
    expect(JSON.stringify(fileLocationRow(row({ source_start_utf16: 2100, source_end_utf16: 100 })))).toBe(frozen); // reversed
    // control: with a valid pair the same row is not that string
    expect(JSON.stringify(fileLocationRow(row({ ...OFFSETS })))).not.toBe(frozen);
    // a row with no line range keeps the no-line cue and, having valid offsets, still keeps them
    const noLines = fileLocationRow(row({ line_start: null, line_end: null, ...OFFSETS }));
    expect(noLines.full_text).toBe('not shown: too long for this page; read the file and search it for your query words');
    expect(noLines).toMatchObject({ source_start_utf16: 100, source_end_utf16: 2100 });
  });

  test('a location row relays index_state, decode_lossy and legacy_layout exactly when they apply, in a fixed place', () => {
    for (const state of FILE_SEARCH_INDEX_STATES) expect(fileLocationRow(row({ index_state: state })).index_state).toBe(state);
    expect(fileLocationRow(row({ index_state: 'stale' as never }))).not.toHaveProperty('index_state'); // outside the closed set: dropped
    expect(fileLocationRow(row({ decode_lossy: true }))).toMatchObject({ decode_lossy: true });
    expect(fileLocationRow(row({ decode_lossy: false as never }))).not.toHaveProperty('decode_lossy');
    expect(fileLocationRow(row({ decode_lossy: 'yes' as never }))).not.toHaveProperty('decode_lossy');
    expect(fileLocationRow(row({ legacy_layout: true }))).toMatchObject({ legacy_layout: true, full_text: LEGACY_CUE });
    expect(fileLocationRow(row({ legacy_layout: false as never }))).not.toHaveProperty('legacy_layout');
    const all = fileLocationRow(row({ ...OFFSETS, index_state: 'source_changed', decode_lossy: true, legacy_layout: true }));
    expect(Object.keys(all)).toEqual(['project_id', 'file_path', 'section_heading', 'line_start', 'line_end', 'source_start_utf16', 'source_end_utf16',
      'file_category', 'write_authority', 'index_state', 'decode_lossy', 'legacy_layout', 'score', 'shown', 'chunk_bytes', 'full_text']);
  });
});

describe('CP-stm-111 §6.1 — delivery of offsets, qualifiers and the file_index qualification through the CP-099 page', () => {
  const qualification: FileIndexQualification = {
    phase: 'reconciling', incomplete_source: true, exception_files: null, unresolved_scopes: 2, note: 'the file index is still being rebuilt',
  };

  test('a page that fits is returned unchanged, byte for byte, new fields and file_index included (full rows keep every field)', () => {
    const rows = [
      row({ ...OFFSETS, index_state: 'source_unverified', decode_lossy: true }),
      row({ file_path: 'docs/old.md', source_start_utf16: null, source_end_utf16: null, legacy_layout: true }),
      row({ file_path: 'docs/plain.md' }), // a construction that predates every new field
    ];
    const raw = page(rows, { file_index: qualification });
    const out = presentFileSearchPage(raw as never, { budget: 49_152 });
    expect(out.locations).toEqual([]);
    expect(out.value).toBe(raw);
    expect(formatSearchOutputText(out.value)).toBe(formatSearchOutputText(raw));
    const text = formatSearchOutputText(out.value);
    expect(text).toContain('"source_start_utf16":100,"source_end_utf16":2100');
    expect(text).toContain('"index_state":"source_unverified"');
    expect(text).toContain('"legacy_layout":true');
    expect(JSON.parse(text).file_index).toEqual(qualification);
  });

  test('one 6,000-unit line: chunks shown by location keep distinct offsets and one line range; the page keeps order, scores and file_index', () => {
    const line = 'abcdefghij'.repeat(600);
    const chunker = getChunker('plaintext');
    const rows: FileSearchResult[] = chunker.parseSections(line, 'one-line.txt').flatMap(section => chunker.chunkSection(section).map((piece, index): FileSearchResult => row({
      file_path: 'logs/one-line.txt', section_heading: section.sectionHeading, line_start: piece.lineStart, line_end: piece.lineEnd,
      source_start_utf16: piece.sourceStartUtf16!, source_end_utf16: piece.sourceEndUtf16!, score: 1 - index / 10,
    }, piece.chunkContent)));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const ordinary = row({ file_path: 'docs/short.md', line_start: 3, line_end: 4, ...OFFSETS, score: 0.01 }, 'short');
    const raw = page([...rows, ordinary], { file_index: qualification });
    // A budget well under the chunks' whole size forces the location form; the short row's whole form is smaller than its location form.
    const out = presentFileSearchPage(raw as never, { budget: 3_000 });
    const delivered = out.value.results as Array<Record<string, unknown>>;
    expect(delivered).toHaveLength(rows.length + 1);
    expect(delivered.map(r => r.file_path)).toEqual([...rows.map(r => r.file_path), 'docs/short.md']); // rank order untouched
    expect(delivered.map(r => r.score)).toEqual([...rows.map(r => r.score), 0.01]);
    const located = delivered.filter(r => r.shown === 'location');
    expect(located.length).toBeGreaterThanOrEqual(2);
    for (const loc of located) {
      const source = rows.find(r => r.source_start_utf16 === loc.source_start_utf16)!;
      expect(loc.source_end_utf16).toBe(source.source_end_utf16);
      expect(`${loc.line_start}-${loc.line_end}`).toBe('1-1');
      expect(loc.full_text).toBe('not shown: too long for this page; read the file at lines 1-1; source_start_utf16/source_end_utf16 locate the indexed span (end exclusive) when one line holds several chunks');
      expect(line.slice(loc.source_start_utf16 as number, loc.source_end_utf16 as number)).toBe(source.chunk_content);
    }
    expect(new Set(located.map(r => r.source_start_utf16)).size).toBe(located.length); // distinct offsets, same line
    expect(delivered.at(-1)).toMatchObject({ file_path: 'docs/short.md', ...OFFSETS, chunk_content: 'short' }); // whole rows keep their fields
    expect(out.value.file_index).toEqual(qualification);
    expect(out.value.total_matches).toBe(raw.total_matches);
  });

  test('a mixed page: a rebuilt row and a legacy row are each cued from their own fields', () => {
    const big = 'q'.repeat(60_000);
    const raw = page([row({ file_path: 'new.md', ...OFFSETS, index_state: 'source_changed' }, big), row({ file_path: 'old.md', legacy_layout: true }, big)]);
    const out = presentFileSearchPage(raw as never, { budget: 49_152 });
    const [fresh, old] = out.value.results as Array<Record<string, unknown>>;
    expect(out.locations).toEqual([0, 1]);
    expect(fresh).toMatchObject({ shown: 'location', index_state: 'source_changed', source_start_utf16: 100, source_end_utf16: 2100, full_text: EXACT_CUE });
    expect(old).toMatchObject({ shown: 'location', legacy_layout: true, full_text: LEGACY_CUE });
    expect(old).not.toHaveProperty('source_start_utf16');
  });

  test('a page of legacy rows is delivered exactly as CP-099 did: location rows carry no new key', () => {
    const big = 'q'.repeat(60_000);
    const raw = page([row({ file_path: 'a.md', source_start_utf16: null, source_end_utf16: null }, big), row({ file_path: 'b.md' }, 'tiny')]);
    const out = presentFileSearchPage(raw as never, { budget: 49_152 });
    const [first, second] = out.value.results as Array<Record<string, unknown>>;
    expect(Object.keys(first!)).toEqual(['project_id', 'file_path', 'section_heading', 'line_start', 'line_end', 'file_category', 'write_authority',
      'score', 'shown', 'chunk_bytes', 'full_text']);
    expect(first!.full_text).toBe(LEGACY_CUE);
    expect(second).toBe(raw.results[1] as unknown as Record<string, unknown>); // the row that fit is the caller's own object
  });
});

describe('CP-stm-111 §6.1 — the exported shapes accept existing constructions and the new ones', () => {
  test('FileSearchOutput and FileSearchResult compile with and without the new members', () => {
    const minimal: FileSearchOutput = { results: [row()], total_matches: 1, truncated: false };
    const qualified: FileSearchOutput = {
      results: [row({ ...OFFSETS, index_state: 'source_error', decode_lossy: true }), row({ source_start_utf16: null, source_end_utf16: null, legacy_layout: true })],
      total_matches: 2, truncated: false,
      file_index: { phase: 'legacy_layout', legacy_layout: true, exception_files: null, unresolved_scopes: 0 },
    };
    const withProducerMember: FileIndexQualification = { phase: 'error', incomplete_source: true, exception_files: 3, unresolved_scopes: 1, note: 'n', later_member: 1 };
    expect(minimal).not.toHaveProperty('file_index');
    expect(JSON.parse(JSON.stringify(qualified)).file_index).toEqual({ phase: 'legacy_layout', legacy_layout: true, exception_files: null, unresolved_scopes: 0 });
    expect(withProducerMember.later_member).toBe(1);
  });
});
