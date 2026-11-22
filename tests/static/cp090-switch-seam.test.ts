/**
 * CP-stm-090 B-S: the rating-carry switch is a compiled constant read only through ratingCarryEnabled(), per call. Its
 * test-only setter is defined in constants.ts and called from no source file; no tool input, config key or package
 * export reaches either. (E1-B: the package index `src/index.ts` and the MCP bridge schema this once also named were
 * retired; the check on the first is now on the root entries the host loads, the second on the native tool source.)
 * CP-stm-102 §7.4: the one warranted second reader is the `carried_unrenewed` curation class inside
 * getMaintenanceCandidates (it returns an empty class without reading when carry is off). Nothing else may read the
 * switch, and the carried life (CARRIED_RATING_LIFE_ACTIVE_DAYS) is a compiled constant with the same privacy.
 * Author: Partner-Opus 2026-10-19 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 * Edited by: Assistant-Sonnet 2026-10-25T02:03-05:00 - CP-stm-102: admit the carried_unrenewed reader; pin the life constant's privacy
 */
import { describe, expect, test } from 'bun:test';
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
/** The package's public entries: the root shims the v2 host loads, beside `src`. */
const entries = ['server.ts', 'tui.ts', 'rpc.ts'].map(name => ({ name, text: readFileSync(join(SRC, '..', name), 'utf8') }));
const users = (needle: RegExp) => sources.filter(s => needle.test(s.text)).map(s => s.path).sort();

describe('CP-090 rating-carry switch stays private', () => {
  test('the test-only setter is defined once in constants.ts and called from no source file', () => {
    expect(users(/__testOnlySetRatingCarry/)).toEqual(['constants.ts']);
    expect(sources.find(s => s.path === 'constants.ts')!.text.match(/__testOnlySetRatingCarry/g)!.length).toBe(1);
  });

  test('RATING_CARRY is read only by its accessor; the accessor is called inside composeSessionStart and, for the carried_unrenewed class, inside getMaintenanceCandidates, never at module level', () => {
    expect(users(/\bRATING_CARRY\b/)).toEqual(['constants.ts']);
    expect(users(/ratingCarryEnabled\(\)/)).toEqual(['constants.ts', 'injection/snapshot.ts', 'lifecycle/maintenance.ts']);
    const snapshot = sources.find(s => s.path === 'injection/snapshot.ts')!.text;
    const compose = snapshot.indexOf('export async function composeSessionStart(');
    expect(compose).toBeGreaterThan(0);
    expect(snapshot.indexOf('ratingCarryEnabled()')).toBeGreaterThan(compose);
    // CP-102 C-7: every call in maintenance.ts sits after the declaration of getMaintenanceCandidates, i.e. inside it.
    const maintenance = sources.find(s => s.path === 'lifecycle/maintenance.ts')!.text;
    const candidates = maintenance.indexOf('export async function getMaintenanceCandidates(');
    expect(candidates).toBeGreaterThan(0);
    const calls = [...maintenance.matchAll(/ratingCarryEnabled\(\)/g)].map(match => match.index!);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(index => index > candidates)).toBe(true);
  });

  test('no package entry, config key or tool definition exposes the switch', () => {
    for (const entry of entries) expect(entry.text).not.toMatch(/RATING_CARRY|ratingCarryEnabled|__testOnlySetRatingCarry/);
    expect(sources.find(s => s.path === 'plugin/config.ts')!.text).not.toMatch(/rating_carry|RATING_CARRY/i);
    expect(sources.find(s => s.path === 'plugin/tools.ts')!.text).not.toMatch(/rating_carry|ratingCarry/i);
  });
});

describe('CP-102 C-1 the carried life is one compiled constant with no public surface', () => {
  test('CARRIED_RATING_LIFE_ACTIVE_DAYS is defined once, in constants.ts, as 15', () => {
    const constants = sources.find(s => s.path === 'constants.ts')!.text;
    expect(constants.match(/export const CARRIED_RATING_LIFE_ACTIVE_DAYS\s*=\s*15\b/g)!.length).toBe(1);
    expect(users(/\bCARRIED_RATING_LIFE_ACTIVE_DAYS\s*=/)).toEqual(['constants.ts']);
  });

  test('no package entry, config key or tool definition exposes the life', () => {
    const exposure = /CARRIED_RATING_LIFE|carried_rating_life|carry_life|carried_life/i;
    for (const entry of entries) expect(entry.text).not.toMatch(exposure);
    expect(sources.find(s => s.path === 'plugin/config.ts')!.text).not.toMatch(exposure);
    expect(sources.find(s => s.path === 'plugin/tools.ts')!.text).not.toMatch(exposure);
  });
});
