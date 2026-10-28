/**
 * CP-stm-109 text candidate, package C8: a director-supplied entry text is stored as written, changed only where a
 * named duty requires it or held evidence shows a supplied claim wrong, with each change reported; item 7's
 * lifecycle-in-owner rule applies to text state-manager words itself. These pins make a later edit of either rule a
 * deliberate one.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');

describe('CP-stm-109 C8: director-supplied text', () => {
  test('the supplied-text rule names its exceptions and the report', () => {
    expect(manager).toContain("A director who supplies an entry's text has chosen what it says.");
    expect(manager).toContain('store its claims as written, with their meaning, dates and scope.');
    expect(manager).toContain('Change it only for these reasons: a qualifier you must carry or cite (item 7), the project status\'s directory form (item 2)');
    expect(manager).toContain('or evidence you hold that a supplied claim is wrong.');
    expect(manager).toContain('goes in your report, not the entry.');
    expect(manager).toContain('Report each change and its reason.');
  });
  test("item 7's lifecycle-in-owner rule covers text state-manager words itself", () => {
    expect(manager).toContain("In text you word yourself, state an item's current lifecycle state");
    expect(manager).not.toContain("In text you write or revise, state an item's current lifecycle state");
  });
  test('the supplied-text rule sits beside the reasoning principle it scopes, not in Write Patterns', () => {
    const rule = manager.indexOf("A director who supplies an entry's text");
    expect(rule).toBeGreaterThan(manager.indexOf("Don't mechanically transcribe what agents report"));
    expect(rule).toBeLessThan(manager.indexOf('## Tools'));
  });
});
