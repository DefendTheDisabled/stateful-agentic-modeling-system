/**
 * CP-stm-087 BD8: the ranking family is an internal compiled constant. The only override is the private per-call
 * `tuning.family` seam and the test-only default pin; neither may be reachable from production code, a tool input,
 * the MCP bridge schema, config or the package index. The verbatim frozen coverage kernel stays byte-identical.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T19:05-05:00
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SRC = resolve(import.meta.dir, '../../src');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? (name === 'templates' ? [] : files(path)) : path.endsWith('.ts') ? [path] : [];
  });
}
const sources = files(SRC).map(path => ({ path: path.slice(SRC.length + 1).replaceAll('\\', '/'), text: readFileSync(path, 'utf8') }));

describe('CP-087 family seam stays private', () => {
  test('the test-only default pin is defined in read/search.ts and referenced by no other source file', () => {
    const users = sources.filter(s => s.text.includes('__testOnlySetDefaultSearchFamily')).map(s => s.path);
    expect(users).toEqual(['read/search.ts']);
    const search = sources.find(s => s.path === 'read/search.ts')!.text;
    expect(search.match(/__testOnlySetDefaultSearchFamily/g)!.length).toBe(1); // definition only
  });

  test('no production caller passes a family; the package index, tool args and bridge schema expose none', () => {
    const passing = sources.filter(s => /\bfamily:\s*['"](b2c|l1|r0f)['"]/.test(s.text)).map(s => s.path);
    // read/search.ts builds its own internal L1 fallback tuning; nothing else may select a family.
    expect(passing).toEqual(['read/search.ts']);
    expect(sources.find(s => s.path === 'index.ts')!.text).not.toMatch(/SEARCH_RANKING_FAMILY|resolveSearchFamily|__testOnly/);
    const bridge = sources.find(s => s.path === 'plugin/mcp-bridge.ts')!.text;
    expect(bridge).not.toMatch(/family:\s*\{\s*type/);
    expect(sources.find(s => s.path === 'plugin/config.ts')!.text).not.toMatch(/ranking_family|SEARCH_RANKING_FAMILY/);
  });

  test('Appendix A model-visible text: the B2 opening only for b2c, the A1 tail always, verbatim', async () => {
    const { SEARCH_RANKING_DESCRIPTION, SEARCH_LABEL_DESCRIPTION } = await import('../../src/plugin/tools.js');
    const { SEARCH_RANKING_FAMILY } = await import('../../src/constants.js');
    // CP-stm-114 re-pin: the b2c sentence now states the OWL regime's ranking, the `lane` rows and the literal route, and keeps
    // the preference-weighted ranking only as the earlier regime's (the unconditional preference wording is retired).
    expect(SEARCH_RANKING_DESCRIPTION).toBe(SEARCH_RANKING_FAMILY === 'b2c'
      ? 'word, meaning and declared-trigger matches, ranked by how fully the query\'s words occur together in one passage and by meaning similarity of the entry\'s opening. A `lane` row can follow the ranked rows for a long entry whose best meaning match is in a later passage; it has no rank and is not counted in total_matches or paging. A query that is only one CP identifier (CP-stm-114) or one double-quoted phrase returns just the entries containing it, or is ranked as above when none does. Where a searched project is on an earlier embedding model or the current model is unavailable, the earlier ranking can apply instead: it also weighs entry type, confidence and status, and has no lane rows or literal routing.'
      : 'hybrid FTS5+vector search with RRF fusion ranking.');
    expect(SEARCH_LABEL_DESCRIPTION).toBe(' class is current, record (ARCHIVE priority), ruled_out or retired; overlays lists disputed and/or status_inconsistent when superseded status and invalid_at disagree. Labels describe the entry, not its relevance or rank.');
  });

  test('the frozen coverage kernel is byte-identical to e1060cb (sha256 pinned in the tokenizer identity)', () => {
    const bytes = readFileSync(join(SRC, 'read/search-coverage.ts'));
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(sha).toBe('d0e1811495c058231c7ca2ab8f7bcf218c58406ffffe60259d77cf57b13a7a37');
    expect(sources.find(s => s.path === 'core/search-coverage-schema.ts')!.text).toContain(`sha256:${sha}`);
  });
});
