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

test('CP-stm-081 static: injection CTE, scoring helpers and shared status multipliers are unchanged', () => {
  expect(hash(buildInjectionCTE({} as CTEParams))).toBe('444bb0e86da67b553f130f459eead8662f111675bf76803652c187a6cee29847');
  expect(hash(text('utils/scoring-helpers.ts'))).toBe('29c7187fbd5cbdf53b20abef25a85cee5c0b46854c0d2881bf59d84ce5c1bb94');
  expect(hash(block('constants.ts', /export const STATUS_MULTIPLIERS = \{[\s\S]*?\} as const;/)))
    .toBe('8ac35f701a71a563ea26fc8c2a8bea29ed426ab1b9b43f7d2da3dc3aed0036b7');
});

test('CP-stm-083 static: native/bridge sams_search input surfaces and SearchInput pin the new descriptions without exposing tuning', () => {
  const input = block('types.ts', /export interface SearchInput \{[\s\S]*?\n\}/);
  const native = text('plugin/tools.ts').split('  tools.sams_search = {')[1].split('    execute:')[0];
  const bridge = text('plugin/mcp-bridge.ts').split("      name: 'sams_search',")[1].split('      handler:')[0];
  // CP-stm-083 C3 changes only scope descriptions and the SearchInput comment; all names/types stay fixed.
  const withoutDescription = (s: string, indent: string) => s.split('\n').filter(l => !l.startsWith(`${indent}description: '`)).join('\n');
  expect([hash(input), hash(withoutDescription(native, '    ')), hash(withoutDescription(bridge, '      '))])
    .toEqual(['06300220a857aa3172cfc1bff7ff042fa9630555d4990f933d5b1b3d4a259549',
      'f92a9ec15abf01ca4bcbc560d1f6b55986a45dce566d9271af7d60b99f06fe21',
      '8f804bb50460d4a9e4cab0f7c17360f1f9bfff33359586977817b969be537b78']);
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
