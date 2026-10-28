/**
 * CP-stm-109 package C16: state-manager's existence and absence checks request 15 search rows (session 3's evidence,
 * ISC 12925: on spent set 1, labels v2, 15 rows fixes 2 of 6 state-manager calls that missed a needed entry; the CP-114 8B
 * blockers sit at ranks 9-12). One home: the sams_search row of the tool table.
 * Author: Partner-Opus 2026-10-28
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const manager = readFileSync(resolve(import.meta.dir, '../..', 'src/templates/agent/state-manager.md'), 'utf8');
const CLAUSE = 'For a check that state already holds or lacks something, set `max_results` to 15: a needed entry can rank just past the tenth row.';

describe('CP-stm-109 C16: search rows for existence checks', () => {
  test('the sams_search row carries the clause', () => {
    const row = manager.split(/\r?\n/).find(l => l.startsWith('| `sams_search` |')) ?? '';
    expect(row).toContain(CLAUSE);
  });
  test('it has one home', () => {
    expect(manager.split(CLAUSE).length).toBe(2);
    expect(manager.match(/max_results/g)?.length).toBe(1);
  });
});
