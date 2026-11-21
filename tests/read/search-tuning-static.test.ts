/** CP-stm-081 preservation controls initially generated from B0 325bf41 by phase1/harness/static-pins.ts.
 * The search-CTE pin tracks the approved candidate; the other preservation pins retain B0 (see each test).
 */
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { buildSearchCTE, buildInjectionCTE } from '../../src/scoring/cte.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { hybridSearch, type SearchTuning } from '../../src/read/search.js';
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
  // CP-stm-107 §16.30 adds only the bound Worker's request envelope to this description.
  // Retain the old pin after reversing exactly that one line; all other edits still fail.
  const workerDescription = '    description: deps.fileSearchReader ? `${FILE_SEARCH_DESCRIPTION} max_results must be a whole number from 1 to 200.` : FILE_SEARCH_DESCRIPTION,\n';
  expect(nativeFile.split(workerDescription)).toHaveLength(2);
  const nativeFileBeforeEnvelope = nativeFile.replace(workerDescription, '    description: FILE_SEARCH_DESCRIPTION,\n');
  // Fix B deliberately replaces the old description-excluding pins with complete descriptor-block pins.
  // Generated after exact SPEC/source warning parity passed; names/types and CTE/helper pins stay fixed.
  expect([hash(input), hash(native), hash(bridge), hash(nativeFileBeforeEnvelope), hash(bridgeFile)])
    // CP-stm-099 re-pin (Partner-Opus 2026-10-24): SearchInput gains `offset` and both sams_search descriptors gain the
    // `offset` argument (CP Appendix A.1/A.2), without a description (prompt-craft A5, G-T1 v2), verified by line diff
    // against d75a812 to be the only change in each surface
    // (evidence/cp099/implementation/results/pins099-strings.txt); the two file_search hashes are unchanged.
    .toEqual(['1d33de17b62372baa7188a1f088a708c63382e0cab45f5e0b55768031f51787d',
      // CP-stm-087 re-pin: the two sams_search descriptions now compose SEARCH_RANKING_DESCRIPTION/SEARCH_LABEL_DESCRIPTION
      // (Appendix A text, pinned verbatim in tests/static/cp087-family-seam.test.ts); file_search and SearchInput unchanged.
      // CP-stm-114 F4/N1: HEAD241 blocks plus only the reviewed request-wide ranking sentence reproduce these hashes;
      // descriptor args/schemas, SearchInput/file_search and every other preservation pin are unchanged.
      // CP-stm-128 C9 re-pin (stage 5): session 3's clause (SEARCH_LINKS_CLAUSE, ISC 18323) inserted after the ID-lookup
      // sentence of the native description; line diff against c5cb9206 shows that one insertion and nothing else.
      // Previous pin 0c9a052b.. The bridge pin below moves with the scaffold's one CP-128 change, by the same insertion
      // and nothing else (line diff against c5cb9206). Previous pin 5deab0a0..
      'cd5286b74e191fd7b0d00cd738278b8fdc805629255f609cf5d88d5c0e5613fb',
      '82b5852a24b9c607868bf0c0b0fb70bcd49269290b56e1ca4ea086a6c2cbf4fd',
      // CP-stm-111 8.1 re-pin (branch Full, 2026-10-28): both file_search descriptors now take FILE_SEARCH_DESCRIPTION and
      // the path/heading descriptions from read-output-text.ts (text pinned verbatim in tests/plugin/cp111-adapters.test.ts),
      // and the bridge enum comes from FILE_CATEGORIES. Previous pins 096052cf.., 5377f42a..
      '085ed746edcaa6a4747f7ed3d6a11403025c16b14486a3146f470c967ea9874c',
      '7733c10acb9cc4182630d55d23a7b03520316f322eb6f003cb9a98d5922fbecf']);
  // CP-stm-099: the single home of the read tools' model-visible strings (descriptions' offset/parts text, notes, cues,
  // page and part text, hints). Any wording change there is deliberate and re-pins here.
  // CP-stm-100 C-R4 re-pin: READ_NOTE_CITED_CURRENCY and READ_NOTE_UNVERIFIED_CURRENCY (CP Appendix A.3) added.
  // CP-stm-111 8.1 re-pin (branch Full, 2026-10-28): the file_search description, path/heading argument descriptions
  // and exact-offset cue move here (verbatim in tests/plugin/cp111-adapters.test.ts). Previous pin 40e71bcf..
  // CP-stm-128 stage 3 re-pin: READ_NOTE_LINKS (proposal §3.5 item 6) added; nothing else in the file changed. Previous pin e2a4d7bd..
  // CP-stm-128 stage 4 re-pin: LINKED_FROM_SCOPE (§3.5 item 14's scope sentence) and LINK_DATES_NOTE (§3.2/§3.6) added
  // after it; nothing else changed. Previous pin 8604a8e3..
  // CP-stm-128 b2 re-pin (audit of 4db8dc80, ruling of 17:32 and 18:34): LINKS_PART_HEADER, sams_links' part-header
  // words, added before READ_HOW_MESSAGES; nothing else changed. Previous pin 874435f6..
  expect(hash(text('plugin/read-output-text.ts'))).toBe('d7436203c11b816e73164c6500053f58efac0578d9a3e807ab0e0588c41adb67');
  for (const setting of ['idLookup', 'kFts', 'kVector', 'kImportance', 'importanceCredit', 'candidateSource', 'typeBoost', 'minListDepth', 'asOf', 'expectedEntryIds', 'SearchTuning', 'forceCoverageUncached', 'family:']) {
    for (const surface of [input, native, bridge, nativeFile, bridgeFile, text('plugin/config.ts')]) expect(surface.includes(setting)).toBe(false);
  }
});

test('CP-stm-081 static: no replay queries or predicates run with no hook or an explicitly unset asOf', async () => {
  async function capture(tuning?: Partial<SearchTuning>) {
    const { db } = createTestDb(); seedProjectMeta(db);
    db.query(`INSERT INTO state_entries(entry_id, type, content, actor_type) VALUES ('local:1', 'observation', 'nebula', 'agent')`).run();
    const original = db.query.bind(db);
    const calls: string[] = [];
    // Preserve every exact SQL string, including the legitimate first-use TEMP-helper inventory.
    db.query = ((sql: string) => { calls.push(sql); return original(sql); }) as typeof db.query;
    try {
      const out = await hybridSearch(db, { query: 'nebula' }, undefined, undefined, undefined, undefined, undefined, undefined, tuning);
      return { calls, out };
    } finally { db.query = original as typeof db.query; cleanupDb(db); }
  }
  // Separate identically seeded handles: both cases exercise cold SQL, not cold versus already-ensured helpers.
  const omitted = await capture(), unset = await capture({ asOf: undefined });
  expect(unset.calls).toEqual(omitted.calls);
  expect(unset.out).toEqual(omitted.out);
  expect(omitted.out.results.map(row => row.entry_id)).toEqual(['local:1']);
  expect(omitted.out.total_matches).toBe(1);
  for (const { calls } of [omitted, unset]) {
    expect(calls.some(sql => sql.includes('$search_as_of') || sql.includes('state_history'))).toBe(false);
  }
});
