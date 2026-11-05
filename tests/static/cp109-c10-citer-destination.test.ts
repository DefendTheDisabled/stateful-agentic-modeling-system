/**
 * CP-stm-109 text candidate, package C10: a citer revision cites the successor or owner in place of a restated fact
 * only after reading that the destination states what the citer needs (CP-stm-095 T1 as in its clean split, without
 * the T3 handle).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');

describe('CP-stm-109 C10: a citer cites a destination only after reading that it states what the citer needs', () => {
  test("CP-095 T1's clause, without the T3 handle", () => {
    expect(manager).toContain(
      'read the entry that now records it — the successor after a supersession or merge, or the state\'s owner under item 7 — and, where it states what the citer needs (the current state or qualification, with its scope), the revision can cite it in place of the restated fact. The revision keeps the citer\'s other claims.',
    );
    expect(manager).not.toContain('Keep what a change leaves true');
  });
});
