/**
 * CP-stm-109 C2 (prompt): Cascade review, item 7, item 10, the pinned-state audit and the citation-form rule call
 * `sams_citers` where the prompt carried a hand-built GLOB recipe; the judgement text stays.
 * Author: Partner-Opus (ses_e804b74a4ffej5J9MkIU2jhlyn) 2026-10-27
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');

describe('CP-stm-109 C2: citer lookup in the prompt', () => {
  test('Cascade review calls sams_citers, with phrases for restatements, and keeps its judgement text', () => {
    expect(manager).toContain('Find them with `sams_citers`: pass the entries the write changes and, where a changed claim may also be restated without citing them, its distinctive figures or wording as `phrases`.');
    expect(manager).toContain("It reads this project only: for an entry you change in another project, search that project's entries with a scoped read-only `sams_sql` (`project` target) for the same citation shapes and, where the claim may be restated, for its distinctive wording in `content` and `compact_summary`. Report material limits of that search.");
    expect(manager).toContain('Beyond the citers, use `sams_search` with entry references');
    expect(manager).toContain('Decide for each citer whether its claim still holds');
    expect(manager).toContain('Bound discovery by the affected claim and its plausible dependencies; report material search limits.');
  });
  test('the GLOB recipe and its summary-only scan are gone; sams_sql stays for genuine queries', () => {
    expect(manager).not.toContain('GLOB');
    expect(manager).not.toContain('the citer search the next paragraph describes');
    expect(manager).not.toContain('Find marks by scoped read-only `sams_sql`');
    expect(manager).toContain('Load `/sams-schema` before using `sams_sql` for complex queries.');
  });
  test('item 7, the pinned-state audit, item 10 and the citation form name the tool', () => {
    expect(manager).toContain('(`sams_citers` finds those that cite it)');
    expect(manager).toContain('(`sams_citers` finds qualifiers that cite it)');
    expect(manager).toContain("Read an entry's marks from the `tags` that `sams_get_state` returns (`sams_citers` shows a citer's endorsement tags as `marks`), and marks across the project with a scoped read-only `sams_sql`");
    expect(manager).toContain('`sams_citers` reports a citation in this form as certain, and older shapes only as possible ones.');
    expect(manager).toContain("| `sams_citers` | Cascade review's citer search");
  });
});
