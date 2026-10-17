/**
 * CP-stm-081 C7 — the `sams_search` description agents read (native tool) and the MCP bridge description carry the
 * same added sentences, word for word: the entry-ID address (C2), what it does not return and how to search for that
 * (C2, DD9 as corrected by the c2-intent check), and the status fields (C5). SPEC §5.1 repeats the bridge text; the
 * parent-repository apply script checks that equality, since the SPEC is outside this repository.
 *
 *   bun run test -- tests/plugin/cp081-descriptions.test.ts
 */
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = resolve(import.meta.dir, '../../src');
const text = (p: string) => readFileSync(resolve(source, p), 'utf8').replace(/\r\n/g, '\n');

function description(block: string, indent: string): string {
  const lines = block.split('\n').filter(l => l.startsWith(`${indent}description: '`));
  expect(lines.length).toBe(1);
  const m = lines[0].match(/^\s*description: '(.*)',$/);
  if (!m) throw new Error(`unparsed description: ${lines[0].slice(0, 80)}`);
  return m[1].replace(/\\'/g, "'");
}

const native = description(text('plugin/tools.ts').split('  tools.sams_search = {')[1].split('    execute:')[0], '    ');
const bridge = description(text('plugin/mcp-bridge.ts').split("      name: 'sams_search',")[1].split('      handler:')[0], '      ');

const ID = 'A query that is exactly one entry ID (name:number or UUID:number) returns that entry alone, including an invalidated entry without include_archived, when the ID resolves unambiguously in this project or in a project the cross-project parameters select and the entry matches the metadata filters; otherwise it is an ordinary search, so confirm the result is the entry you named (its entry_id may use the project\'s UUID).';
const CITE = 'A successful ID lookup returns no entries that cite the ID; to search for them, query the ID with subject or claim terms from the named entry, but those ranked results may be incomplete.';
const STATUS = 'Each result carries epistemic_status; an invalidated result also carries invalid_at and, when its current replacement can be determined, superseded_by: the ID of that replacement (absent means none was determined).';

test('CP-stm-081 C7: native and bridge sams_search descriptions carry the same ID, citing-entry and status sentences', () => {
  for (const d of [native, bridge]) {
    expect(d.startsWith('Search and filter state entries.')).toBe(true);
    expect(d).toContain('hybrid FTS5+vector search with RRF fusion ranking.');
    expect(d).toContain(`${ID} ${CITE}`); // the citing-entry sentence directly follows the address sentence
    expect(d.endsWith(STATUS)).toBe(true);
  }
  // The two surfaces keep their own wording around the shared sentences, so they are not one string.
  expect(native).not.toBe(bridge);
  expect(bridge).toContain('Supports all metadata filters in both modes.');
});
