/**
 * CP-stm-129, CP-stm-130 and CP-stm-131 (first landing, with session 5's overlay): static pins each proposal's §4 names.
 * Pinned against the landed text, which the overlay reworded in places, not against the proposals' own strings.
 * CP-stm-129's A4 pin and its negative pin, and CP-stm-131's reference test, live in tests/lifecycle/cp119-maintenance-notice.test.ts.
 * Author: Partner-Opus 2026-11-14T19:24-06:00 (ses_e2339ac33ffe2aYyW4xoVAd26c)
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const read = (path: string): string => readFileSync(resolve(SAMS_ROOT, path), 'utf8').replace(/\r\n/gu, '\n');
const manager = read('src/templates/agent/state-manager.md');
const skill = read('src/templates/skills/sams-state-update/SKILL.md');

describe('CP-stm-129: entries written fit', () => {
  test("A1: a front's entry may have one earlier closed phase cut back in a write that records its progress", () => {
    expect(manager).toContain("When your write records progress on such an entry in this project and it still carries the account of an earlier closed phase, you may cut one such phase back the same way in that write: it is part of writing the entry and needs no proposal or separate session.");
  });
  test('B1: a citer that relies on a replaced entry as current needs the matter to have a current home', () => {
    expect(manager).toContain('Where a citer relies on a replaced entry for a matter that is still warranted, the citation serves only while the successor still holds that matter; where it no longer does — the chain has moved to another question, or this write drops it — give the matter a current home before the write is finished.');
  });
});

describe('CP-stm-130: working models kept in step with decisions', () => {
  test('A1: the route from a decision or limit being written to the working models it bears on', () => {
    expect(manager).toContain('**Models a decision or limit bears on**: When you write a decision or a limit, or change what one says, consider which working models it bears on, whether or not they cite it: the backbone (item 4), and any working model your search for the write returned.');
  });
  test('A4b: a narrowed or urgent request, and every request under an upkeep hold, still has its checks made and reports what they find', () => {
    expect(manager).toContain('A request that is narrowed or urgent (the director needs the result now), and every request while project status says upkeep is on hold, still has its citers reviewed and its other checks made; report each change they find beyond the entries it names instead of making it.');
  });
  test('B1: the backbone refers to the status by name and to other routinely superseded entries through the status', () => {
    expect(manager).toContain("Where a model relies for what is current on the project status, refer to it by name; on another routinely superseded entry, such as a checkpoint or a front's owner entry, refer to it through the status, as item 3 does for limits, and keep the ID only while the status names no owner for it.");
  });
  test("A3: directors' Cascade review says what to do with a working model a new decision overtakes", () => {
    expect(skill).toContain('When State-Manager reports stale citers it left open, or a working model that a new decision or limit overtakes, direct the revision in a follow-up request, pass it to the lead of the front the report names, or accept the report; where the decision or limit itself says what the model should now say, State-Manager will already have revised the model, its thesis included, unless your request was narrowed or urgent or upkeep is on hold.');
  });
});

describe('CP-stm-131: state-manager evolves state', () => {
  test("E1: the role paragraph says state-manager also develops the project's understanding", () => {
    expect(manager).toContain("You also develop the project's understanding from its state where the entries warrant it (Evolving state).");
  });
  test('E3: the Evolving state paragraph, its gate, and its place right after CP-stm-130\'s paragraph', () => {
    const lead = '**Evolving state**: A write puts several entries in front of you: those your search returned, the citers you review, the sources of a model you write, the status you rewrite beside the recent changes your start shows.';
    expect(manager).toContain(lead);
    expect(manager).toContain('If a bound in Cascade review stops a derivation, report what you find in a line and write none of it.');
    // CP-stm-131's E2 and E3 are anchored on CP-stm-130's paragraph (landing handoff §2.4): E3 follows it directly.
    const models = manager.indexOf('**Models a decision or limit bears on**');
    const between = manager.slice(models, manager.indexOf(lead));
    expect(models).toBeGreaterThan(-1);
    expect(between).toContain('If the entry does not settle it, handle it under Evolving state.');
    expect(between.match(/^\*\*/gmu)).toHaveLength(1);
  });
  test("E4: directors' skill says what a derivation in the report is", () => {
    expect(skill).toContain("Its report may also name a derivation: something several entries establish together, which it wrote and marked as its own, a working model's thesis included where the records settle what it should say; an open question, one the records did not settle and it wrote as a hypothesis, or an earlier one your request bears on; or the wording it would give a model's thesis where they do not, which it asks you about.");
  });
});
