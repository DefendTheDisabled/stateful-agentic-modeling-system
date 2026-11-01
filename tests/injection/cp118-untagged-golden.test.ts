/**
 * CP-stm-118 §5: with no pointer and no promoted limit, the session start is byte-identical to the base build.
 * The golden (`tests/fixtures/cp118/untagged-golden.json`) was rendered by SAMS 421f0ff9 (on 1b00490d) from these same
 * cases before any CP-118 code change; regenerating it from changed code would defeat the test.
 * Author: Partner-Opus 2026-10-31T19:05-05:00 (ses_e6bb62b75ffebjL8IyYoQMySAr)
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderGoldenCases, type GoldenCase } from './cp118-golden-cases.js';

const GOLDEN = join(import.meta.dir, '..', 'fixtures', 'cp118', 'untagged-golden.json');

describe('CP-stm-118 untagged golden', () => {
  test('untagged, all-reach, phrase-less scoped, conflicting-tag and open-question limits render exactly as the base did', async () => {
    const expected = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, GoldenCase>;
    const actual = await renderGoldenCases();
    expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
    for (const name of Object.keys(expected)) {
      // Each block by itself first, so a failure names the case.
      expect({ name, block: actual[name].block }).toEqual({ name, block: expected[name].block });
      expect({ name, ...actual[name] }).toEqual({ name, ...expected[name] });
    }
    // The golden exercises what it claims: named limits, trigger phrases in the opening, shortening and the task block.
    expect(expected.named_roomy.block).toContain("## This project's entries named in this session's opening message");
    expect(expected.named_roomy.block).toContain('### p:7 · Limit 7 rule · user decision · confidence 0.95');
    expect(expected.named_roomy.block).toContain('**Open questions on authority**');
    expect(Object.values(expected.plain_tight.shortened).some(count => count > 0)).toBe(true);
    expect(expected.named_roomy.block).not.toContain('Limits on particular work');
  });
});
