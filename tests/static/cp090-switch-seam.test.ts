/**
 * CP-stm-090 B-S: the rating-carry switch is a compiled constant read only through ratingCarryEnabled(), per call. Its
 * test-only setter is defined in constants.ts and called from no source file; no tool input, bridge schema, config
 * key or package export reaches either.
 * Author: Partner-Opus 2026-10-19 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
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
const users = (needle: RegExp) => sources.filter(s => needle.test(s.text)).map(s => s.path).sort();

describe('CP-090 rating-carry switch stays private', () => {
  test('the test-only setter is defined once in constants.ts and called from no source file', () => {
    expect(users(/__testOnlySetRatingCarry/)).toEqual(['constants.ts']);
    expect(sources.find(s => s.path === 'constants.ts')!.text.match(/__testOnlySetRatingCarry/g)!.length).toBe(1);
  });

  test('RATING_CARRY is read only by its accessor; the accessor is called inside composeSessionStart, not at module level', () => {
    expect(users(/\bRATING_CARRY\b/)).toEqual(['constants.ts']);
    expect(users(/ratingCarryEnabled\(\)/)).toEqual(['constants.ts', 'injection/snapshot.ts']);
    const snapshot = sources.find(s => s.path === 'injection/snapshot.ts')!.text;
    const compose = snapshot.indexOf('export async function composeSessionStart(');
    expect(compose).toBeGreaterThan(0);
    expect(snapshot.indexOf('ratingCarryEnabled()')).toBeGreaterThan(compose);
  });

  test('no package export, config key or bridge schema exposes the switch', () => {
    expect(sources.find(s => s.path === 'index.ts')!.text).not.toMatch(/RATING_CARRY|ratingCarryEnabled|__testOnlySetRatingCarry/);
    expect(sources.find(s => s.path === 'plugin/config.ts')!.text).not.toMatch(/rating_carry|RATING_CARRY/i);
    expect(sources.find(s => s.path === 'plugin/mcp-bridge.ts')!.text).not.toMatch(/rating_carry|ratingCarry/i);
  });
});
