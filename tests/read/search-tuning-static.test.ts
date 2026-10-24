/** CP-stm-081 preservation controls initially generated from B0 325bf41 by phase1/harness/static-pins.ts.
 * The search-CTE pin tracks the approved candidate; the other preservation pins retain B0 (see each test).
 */
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { buildSearchCTE, buildInjectionCTE } from '../../src/scoring/cte.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { hybridSearch } from '../../src/read/search.js';
import type { CTEParams } from '../../src/types.js';
const source = resolve(import.meta.dir, '../../src');
const text = (p: string) => readFileSync(resolve(source, p), 'utf8').replace(/\r\n/g, '\n');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function block(p: string, pattern: RegExp): string {
  const m = text(p).match(pattern); if (!m) throw new Error(`Missing exact static surface ${p}`); return m[0];
}

test('CP-stm-081 static: unset asOf search CTE retains the approved phase guard and session-distance clamp; replay changes both validity clauses', () => {
  const baseline = buildSearchCTE({} as CTEParams);
  // This candidate's own SQL change detector, not a proof of B0 equivalence. The prior phase-guard comparison is
  // evidence/cp081/phase4/harness/phase-sql.ts; F adds the full-distance clamp, with separate behavioral fixtures
  // and preservation evidence under evidence/cp081/phase3-stage2/selection/f-preservation/.
  expect(hash(baseline)).toBe('707e39829f837428d5020ee2553ca85ff60c9c3edb925a4992bec2c2d4042dee');
  expect(buildSearchCTE({} as CTEParams, undefined, undefined)).toBe(baseline);
  const predicate = 'se.created_at <= $search_as_of AND (se.invalid_at IS NULL OR se.invalid_at > $search_as_of)';
  const replay = buildSearchCTE({} as CTEParams, predicate);
  expect(replay.split(`WHERE ${predicate}`).length - 1).toBe(2);
  expect(hash(replay)).not.toBe(hash(baseline)); // confusable negative uses the same generated SQL path
  expect(buildSearchCTE({} as CTEParams, predicate, '(SELECT * FROM state_entries)')
    .split('FROM (SELECT * FROM state_entries) se').length - 1).toBe(2);
});

test('CP-stm-081 static: injection CTE (CP-stm-085 A8 bound only), scoring helpers and shared status multipliers are pinned', () => {
  // CP-081 left the injection copy untouched (B0/CP-084 pin 444bb0e8...). CP-stm-085 A8 then bounds Mode 1's copy:
  // a stored session index above the current counter takes the calendar branch, and retrieval strength is capped at 1.0.
  // That 13-line stability_calc hunk is the only change; the retained CP-084 control reproduces 444bb0e8..., the search
  // CTE pin above is unchanged on both. Re-pinned by the CP-085 verifier (Partner-Opus); any further edit fails here.
  expect(hash(buildInjectionCTE({} as CTEParams))).toBe('973ec4b01378827d1f3472816042cdd57ad274fcc49be68855709080548fe986');
  expect(hash(text('utils/scoring-helpers.ts'))).toBe('29c7187fbd5cbdf53b20abef25a85cee5c0b46854c0d2881bf59d84ce5c1bb94');
  expect(hash(block('constants.ts', /export const STATUS_MULTIPLIERS = \{[\s\S]*?\} as const;/)))
    .toBe('8ac35f701a71a563ea26fc8c2a8bea29ed426ab1b9b43f7d2da3dc3aed0036b7');
});

test('CP-stm-083 static: full native/bridge state/file descriptions and input surfaces are pinned without exposing tuning', () => {
  const input = block('types.ts', /export interface SearchInput \{[\s\S]*?\n\}/);
  const native = text('plugin/tools.ts').split('  tools.sams_search = {')[1].split('    execute:')[0];
  const bridge = text('plugin/mcp-bridge.ts').split("      name: 'sams_search',")[1].split('      handler:')[0];
  const nativeFile = text('plugin/tools.ts').split('  tools.file_search = {')[1].split('    execute:')[0];
  const bridgeFile = text('plugin/mcp-bridge.ts').split("      name: 'file_search',")[1].split('      handler:')[0];
  // Fix B deliberately replaces the old description-excluding pins with complete descriptor-block pins.
  // Generated after exact SPEC/source warning parity passed; names/types and CTE/helper pins stay fixed.
  expect([hash(input), hash(native), hash(bridge), hash(nativeFile), hash(bridgeFile)])
    // CP-stm-099 re-pin (Partner-Opus 2026-10-24): SearchInput gains `offset` and both sams_search descriptors gain the
    // `offset` argument (CP Appendix A.1/A.2), without a description (prompt-craft A5, G-T1 v2), verified by line diff
    // against d75a812 to be the only change in each surface
    // (evidence/cp099/implementation/results/pins099-strings.txt); the two file_search hashes are unchanged.
    .toEqual(['1d33de17b62372baa7188a1f088a708c63382e0cab45f5e0b55768031f51787d',
      // CP-stm-087 re-pin: the two sams_search descriptions now compose SEARCH_RANKING_DESCRIPTION/SEARCH_LABEL_DESCRIPTION
      // (Appendix A text, pinned verbatim in tests/static/cp087-family-seam.test.ts); file_search and SearchInput unchanged.
      '4cf38785e6c15b367e5b84f5090eb62c70a997f949cfe56314500a38fee36f22',
      '6bd19fb99cf9a304034e1969067ee90e488ebb7274d7a70aacea713cbb185e72',
      '096052cfc70a6ad44622fb98b5390175f6ecd0fe67a43de48650d88e36445f5b',
      '5377f42aee4c36cdce0a0d1237abd57fbfe1a7c67938a6c304b0d255bb9ada3c']);
  // CP-stm-099: the single home of the read tools' model-visible strings (descriptions' offset/parts text, notes, cues,
  // page and part text, hints). Any wording change there is deliberate and re-pins here.
  // CP-stm-100 C-R4 re-pin: READ_NOTE_CITED_CURRENCY and READ_NOTE_UNVERIFIED_CURRENCY (CP Appendix A.3) added.
  expect(hash(text('plugin/read-output-text.ts'))).toBe('40e71bcfb960358bb86e330654acd1462c437d5ad43ca52d06d1c31e422fb2ce');
  for (const setting of ['idLookup', 'kFts', 'kVector', 'kImportance', 'importanceCredit', 'candidateSource', 'typeBoost', 'minListDepth', 'asOf', 'expectedEntryIds', 'SearchTuning', 'forceCoverageUncached', 'family:']) {
    for (const surface of [input, native, bridge, nativeFile, bridgeFile, text('plugin/config.ts')]) expect(surface.includes(setting)).toBe(false);
  }
});

test('CP-stm-081 static: no replay queries or predicates run with no hook or an explicitly unset asOf', async () => {
  const { db } = createTestDb(); seedProjectMeta(db);
  db.query(`INSERT INTO state_entries(entry_id, type, content, actor_type) VALUES ('local:1', 'observation', 'nebula', 'agent')`).run();
  const original = db.query.bind(db);
  const calls: string[] = [];
  // The query interposer preserves the exact generated strings, rather than normalizing SQL.
  db.query = ((sql: string) => { calls.push(sql); return original(sql); }) as typeof db.query;
  try {
    await hybridSearch(db, { query: 'nebula' });
    const defaultSql = [...calls]; calls.length = 0;
    await hybridSearch(db, { query: 'nebula' }, undefined, undefined, undefined, undefined, undefined, undefined, { asOf: undefined });
    expect(calls).toEqual(defaultSql);
    expect(calls.some(sql => sql.includes('$search_as_of') || sql.includes('state_history'))).toBe(false);
  } finally { db.query = original as typeof db.query; cleanupDb(db); }
});
