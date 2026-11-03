/**
 * CP-stm-118 5: with no pointer and no promoted limit, the session start is byte-identical to the base build.
 * The golden (`tests/fixtures/cp118/untagged-golden.json`) was rendered by SAMS 421f0ff9 (on 1b00490d) from these same
 * cases before any CP-118 code change; regenerating it from changed code would defeat the test.
 * Author: Partner-Opus 2026-10-31T19:05-05:00 (ses_e6bb62b75ffebjL8IyYoQMySAr)
 * Edited by: Partner-Opus 2026-11-01T19:58-06:00 — CP-stm-117: the golden is unchanged; CP-117's exact differences (C2's
 * count legend, grouped line and footer, C3's index legend, the size lines they move, and the retired source C2 no
 * longer represents) are applied to the expectation below, so every other byte still compares with the base render.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderGoldenCases, type GoldenCase } from './cp118-golden-cases.js';
import { RECENT_COUNT_LEGEND, START_INDEX_LEGEND } from '../../src/injection/formatting.js';

const GOLDEN = join(import.meta.dir, '..', 'fixtures', 'cp118', 'untagged-golden.json');

/** CP-stm-117's declared differences from the base render of these cases. */
const CP117_TEXT: Array<[string, string]> = [
  ["×N: N recorded changes to the line's first entry (creation, content or status revisions, retirement); a retired entry's line names its retirement, otherwise its latest change.",
    RECENT_COUNT_LEGEND],
  ["Each line ends with why it is listed: match (similar to this session's opening message), ",
    START_INDEX_LEGEND.slice(0, START_INDEX_LEGEND.indexOf('cited ('))],
  // C2: p:30 superseded by p:31 is one line for p:31 (p:30's creation and retirement, p:31's creation).
  ['- 2026-10-02 · superseded ×2 · p:30 → p:31 New source (decision) — Summary 31',
    '- 2026-10-02 · changed ×3 · p:31 New source (decision) — Summary 31 (replaces 1 entry)'],
];
const CP117_FOOTER = /^\(These are the (\d+) most recently changed entries, back to (\S+); (\d+) entries changed in the last 7 days\.\)$/;
/** The size lines move with the text above; their wording does not. */
const SIZES = (line: string) => line.startsWith('*End of SAMS snapshot:') || line.startsWith('Over the advisory allowance by ')
  ? line.replace(/\d[\d,]*\.\d\d/g, 'N') : line;

function underCp117(base: GoldenCase): GoldenCase {
  let block = base.block;
  for (const [from, to] of CP117_TEXT) block = block.replace(from, to);
  block = block.split('\n').map(line => line.replace(CP117_FOOTER, (_m, shown, back, changed) =>
    `(These ${shown} lines show the most recently changed entries, each entry once with any replaced versions counted, back to ${back}; ${changed} entries changed in the last 7 days.)`)).join('\n');
  return { ...base, block, represented: base.represented.filter(id => id !== 'p:30') };
}
const sized = (value: GoldenCase) => ({ ...value, block: value.block.split('\n').map(SIZES).join('\n') });

describe('CP-stm-118 untagged golden', () => {
  test('untagged, all-reach, phrase-less scoped, conflicting-tag and open-question limits render exactly as the base did', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, GoldenCase>;
    const actual = await renderGoldenCases();
    expect(Object.keys(actual).sort()).toEqual(Object.keys(golden).sort());
    for (const name of Object.keys(golden)) {
      const expected = underCp117(golden[name]);
      // Each block by itself first, so a failure names the case; only the size figures may differ.
      expect({ name, block: sized(actual[name]).block }).toEqual({ name, block: sized(expected).block });
      expect({ name, ...sized(actual[name]) }).toEqual({ name, ...sized(expected) });
    }
    // The CP-117 differences are real, not skipped: the base text is gone and the new text is there.
    expect(actual.named_roomy.block).toContain('· changed ×3 · p:31 New source (decision) — Summary 31 (replaces 1 entry)');
    expect(actual.named_roomy.block).not.toContain('· superseded ×2 · p:30 → p:31');
    expect(actual.plain_tight.block).toContain(START_INDEX_LEGEND);
    // The golden exercises what it claims: named limits, trigger phrases in the opening, shortening and the task block.
    const expected = golden;
    expect(expected.named_roomy.block).toContain("## This project's entries named in this session's opening message");
    expect(expected.named_roomy.block).toContain('### p:7 · Limit 7 rule · user decision · confidence 0.95');
    expect(expected.named_roomy.block).toContain('**Open questions on authority**');
    expect(Object.values(expected.plain_tight.shortened).some(count => count > 0)).toBe(true);
    expect(expected.named_roomy.block).not.toContain('Limits on particular work');
  });
});
