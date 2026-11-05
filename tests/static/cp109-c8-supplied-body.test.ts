/**
 * CP-stm-109 package C8r (replaces C8): a director-supplied entry text is the starting point and keeps its claims unless
 * state-manager has a reason to change them; curation keeps its discretion (correct, fit, improve); every change and
 * every supplied claim left out is reported, so the director can confirm or reverse it (Sean, 2026-10-28;
 * state-model:1789). Item 7's lifecycle-in-owner rule covers text state-manager writes or revises, and moves a claim
 * only to an owner that states it. The directors' guide states the same contract. These pins make a later edit of any
 * of them a deliberate one, and keep C8's closed "store as written" list from returning unnoticed.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const manager = readFileSync(resolve(SAMS_ROOT, 'src/templates/agent/state-manager.md'), 'utf8');
const guide = readFileSync(resolve(SAMS_ROOT, 'src/templates/skills/sams-state-update/SKILL.md'), 'utf8');

describe('CP-stm-109 C8r: director-supplied text', () => {
  test('deference: start from the supplied text and keep its claims unless there is a reason', () => {
    expect(manager).toContain("A director who supplies an entry's text has decided what it should say, so start from that text and keep its claims, with their meaning, dates and scope, unless you have a reason to change them.");
  });
  test('discretion: curation corrects, fits and improves', () => {
    expect(manager).toContain('You still curate it: correct an error your evidence shows, fit it to existing state and to the duties here');
    expect(manager).toContain('and improve it where your reasoning finds a better entry.');
  });
  test('feedback loop and no silent loss: every change and every omitted supplied claim is reported', () => {
    expect(manager).toContain('Report each change with its reason, naming each claim you add and each supplied claim you alter or leave out, so the director can confirm the change or have it reversed.');
  });
  test("C8's closed store-as-written list is gone", () => {
    expect(manager).not.toContain('has chosen what it says');
    expect(manager).not.toContain('store its claims as written');
    expect(manager).not.toContain('Change it only for these reasons');
    expect(manager).not.toContain('goes in your report, not the entry');
  });
  test("item 7's lifecycle rule covers text written or revised and moves a claim only to an owner that states it", () => {
    expect(manager).toContain("In text you write or revise, state an item's current lifecycle state");
    expect(manager).toContain('and cite that entry elsewhere, once you have read it and found that it states that state; until it does, keep the claim or bring the owner up to date first.');
    expect(manager).not.toContain('In text you word yourself');
  });
  test('the supplied-text rule sits beside the reasoning principle, not in Write Patterns', () => {
    const rule = manager.indexOf("A director who supplies an entry's text");
    expect(rule).toBeGreaterThan(manager.indexOf("Don't mechanically transcribe what agents report"));
    expect(rule).toBeLessThan(manager.indexOf('## Tools'));
  });
  test("the directors' guide states the same contract", () => {
    expect(guide).toContain("When you write out an entry's full text, State-Manager starts from it and keeps its claims, but curates it as it would any entry");
    expect(guide).toContain('It reports each claim it added, altered or left out, with reasons. Read that report, and tell it what to restore or reverse if a change was wrong.');
  });
});
