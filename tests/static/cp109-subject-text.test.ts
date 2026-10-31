/**
 * CP-stm-109 text candidate C5: the subject decision's wording at its three homes.
 *
 * The decision is whether an agent that found the old entry useful would find the successor useful for the same
 * question and work (Sean's subject-usefulness semantics, state-model:1337), not how much of the old entry the successor keeps.
 * These pins keep the three homes on one test, keep frequency words that pre-form the answer out, and make the
 * closure disposition a deliberate, visible choice: flipping it means changing the pins below.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { MERGE_DIFFERENT_SUBJECT_DESCRIPTION, SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION } from '../../src/plugin/tools.js';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');
const bullet = manager.split('\n').find((line) => line.startsWith('- **Ratings follow the subject.**')) ?? '';

describe('CP-stm-109 C5: one subject test, stated at each home', () => {
  test('the agent prompt and both parameter descriptions test continued usefulness', () => {
    expect(bullet).toContain('would find the successor useful for that same question and work');
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).toContain('would not find the successor useful for the same question or work');
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).toContain("narrowing, broadening and consolidation that continue the old entry's question");
    expect(MERGE_DIFFERENT_SUBJECT_DESCRIPTION).toContain('would not find it useful for the same question or work');
  });
  test('the share of the old entry kept is not the test', () => {
    expect(bullet).not.toContain('no more than a minor part');
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).not.toContain('minor part');
  });
  test('no frequency words lean the decision', () => {
    for (const text of [bullet, SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION, MERGE_DIFFERENT_SUBJECT_DESCRIPTION]) {
      expect(text).not.toMatch(/most supersessions|is rare|so this is rare|Set true only when/u);
    }
  });
  test('the harm asymmetry and the unsure default stay', () => {
    expect(bullet).toContain('A wrong declaration permanently stops the earlier ratings at that write');
    expect(bullet).toContain('**So when the comparison leaves you unsure, omit the declaration.**');
  });
  test('closure disposition: a closure or retirement record about the subject continues it (flip here deliberately)', () => {
    expect(bullet).toContain('A closure or retirement record about the subject continues it.');
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).toContain('for a closure or retirement record about the same subject,');
    expect(bullet).not.toContain('closure or retirement record that ends');
  });
});

describe("CP-stm-109 C5 (review S2): the directors' guide holds no second subject test", () => {
  const guide = readFileSync(resolve(import.meta.dir, '../..', 'src/templates/skills/sams-state-update/SKILL.md'), 'utf8');
  test('it says ratings follow the continuing question and work, and leaves the test to state-manager', () => {
    expect(guide).toContain('**Ratings follow the subject.** Ratings carry at their original times while the successor continues the question and work the old entry informed. Describe any intended change of subject in your request; state-manager applies its subject-continuity test when it writes.');
    expect(guide).not.toContain('A corrected or reversed claim about the same topic is the same subject.');
    expect(guide).not.toContain('state-manager then declares `different_subject`');
  });
});
