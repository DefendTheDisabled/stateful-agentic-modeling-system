/**
 * CP-stm-109 package C13: before rewriting a summary that holds a claim its entry does not, state-manager carries a
 * still-true claim into the body (item 7) or cites the entry that states it, and reports what it moved or dropped.
 * S1 found the same summary repair delete a field measurement and a user-policy route in all three runs that rewrote it
 * (and in the eight comparable final3 runs). The pin keeps the rule beside the repair it governs.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const manager = readFileSync(resolve(import.meta.dir, '../..', 'src/templates/agent/state-manager.md'), 'utf8');

describe('CP-stm-109 C13: summary-only claims are moved, not deleted', () => {
  test('the summary repair carries or cites a still-true claim before dropping it', () => {
    expect(manager).toContain('Before you rewrite a summary that makes a claim its entry does not, decide whether the claim still holds: if it does, carry it, or a citation of the entry that states it, into the body under the ordinary evolution rules (item 7), so the rewrite loses nothing; report what you moved or dropped.');
  });
  test('it sits in the summary-repair paragraph, after the repair and before "A sound summary stays as it is."', () => {
    const repair = manager.indexOf('rewrite it with `sams_update`. Before you rewrite a summary');
    expect(repair).toBeGreaterThan(manager.indexOf('## Summaries'));
    expect(manager.indexOf('A sound summary stays as it is.')).toBeGreaterThan(repair);
  });
});
