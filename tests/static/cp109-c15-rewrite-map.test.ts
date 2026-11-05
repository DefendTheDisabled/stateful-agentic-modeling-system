/**
 * CP-stm-109 package C15: before a write that replaces most of an entry's text, state-manager lists the old text's
 * conditions, gates, obligations and scope qualifiers, with their limiting words, and settles each in the same write
 * (kept, changed with reason, moved to a read and cited owner, or dropped with reason), reporting the changed, moved and
 * dropped ones. The trigger is the breadth of the change, not whether it is sent as complete text. It targets
 * qualifiers lost inside reworded sentences (S1 R022 F22-1/F22-2), which C9's lexical receipt cannot list. Narrow edits
 * pay nothing. The pins keep the trigger, the four outcomes and the placement under item 7.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const manager = readFileSync(resolve(import.meta.dir, '../..', 'src/templates/agent/state-manager.md'), 'utf8');

describe('CP-stm-109 C15: the rewrite map', () => {
  test('a broad rewrite maps the old conditions, gates, obligations and scope qualifiers first', () => {
    expect(manager).toContain("When a write rewrites or condenses most of an entry, or merges entries, first list each source entry's conditions, gates, obligations and scope qualifiers, each with the words that limit it.");
  });
  test('each is settled in the same write, with dropping-for-the-request a first-class outcome, and reported', () => {
    expect(manager).toContain('Then, in the same write, settle each one: kept, in the same or other words; changed, with the reason; moved to an entry you have read that states it, cited; or dropped, with the reason, such as a removal the request asks for or a supplied text makes.');
    expect(manager).toContain('Keep the list as a working check, and report the changed, moved and dropped items to the director with their reasons or destinations. A narrow change needs no list, even when sent as a complete text.');
  });
  test("item 7's same-request completion covers a loss the writer's own check finds, with no receipt", () => {
    expect(manager).toContain("or your check of the old text's conditions (next paragraph) finds one the successor lost unintentionally, `sams_update` that successor, in the same request, to carry, cite or restore it: that completes the supersession or merge");
    expect(manager).not.toContain('`dropped` list');
  });
  test('a standing condition is not settled by its current case (M6, R022-r3)', () => {
    expect(manager).toContain('A condition that applies to each case of a step, such as field tests before each merge, still applies to the cases to come when the current case meets it or a newer condition is added: keep it unless the request or the current state ends it.');
  });
  test('it sits under item 7, before item 8, away from the subject paragraph', () => {
    const map = manager.indexOf('When a write rewrites or condenses most of an entry');
    expect(map).toBeGreaterThan(manager.indexOf('7. **Qualifications in the body.**'));
    expect(map).toBeLessThan(manager.indexOf('8. **History.**'));
    expect(map).toBeGreaterThan(manager.indexOf('**Ratings follow the subject.**') + 2000);
  });
});
