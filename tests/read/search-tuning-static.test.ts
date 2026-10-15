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

test('CP-stm-081 static: native/bridge sams_search input surfaces and SearchInput retain the exact B0 contract', () => {
  const input = block('types.ts', /export interface SearchInput \{[\s\S]*?\n\}/);
  const native = text('plugin/tools.ts').split('  tools.sams_search = {')[1].split('    execute:')[0];
  const bridge = text('plugin/mcp-bridge.ts').split("      name: 'sams_search',")[1].split('      handler:')[0];
  expect(hash(input)).toBe('78bf4545c8b78b7b71c16691c35c2f9f3dd8988f4b9281591428e436a13bfcc4');
  // CP-stm-081 C7 rewrites the tool-level description line (tests/plugin/cp081-descriptions.test.ts); the pins are
  // B0 325bf41's blocks without that one line, so every parameter and its description stay exactly B0's.
  const withoutDescription = (s: string, indent: string) => s.split('\n').filter(l => !l.startsWith(`${indent}description: '`)).join('\n');
  expect(hash(withoutDescription(native, '    '))).toBe('012b878862373de88acfee326d0aeb1f4fc0ce7af6983f454bd4510021965118');
  expect(hash(withoutDescription(bridge, '      '))).toBe('875a7c1febdee300f15d083842c9b12c2973e2d48ec736bb3ffbfecf87686906');
  for (const setting of ['idLookup', 'kFts', 'kVector', 'kImportance', 'importanceCredit', 'candidateSource', 'typeBoost', 'minListDepth', 'asOf', 'expectedEntryIds', 'SearchTuning']) {
    for (const surface of [input, native, bridge, text('plugin/config.ts')]) expect(surface.includes(setting)).toBe(false);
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
