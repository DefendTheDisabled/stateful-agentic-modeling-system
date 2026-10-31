/**
 * CP-stm-109 C2 (rate home): what a rating does has one home, the `sams_rate_retrieval` description, instead of
 * `/sams-schema` Rating Effects, so ordinary writes need not load the skill to read carried listings; and the
 * search_ref convention that report 75's contribution labels depend on (session 3, ISC 12457) keeps both its homes.
 * Author: Partner-Opus (ses_e804b74a4ffej5J9MkIU2jhlyn) 2026-10-27
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { RATE_DESCRIPTION, SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION } from '../../src/plugin/tools.js';

const SAMS_ROOT = resolve(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(resolve(SAMS_ROOT, rel), 'utf8');
const manager = read('src/templates/agent/state-manager.md');
const schema = read('src/templates/skills/sams-schema/SKILL.md');
const update = read('src/templates/skills/sams-state-update/SKILL.md');

describe('CP-stm-109 C2: what a rating does has one home', () => {
  test('the rate description carries the effects and the carry mechanism', () => {
    expect(RATE_DESCRIPTION).toContain('Every rating is stored as a `retrieval_feedback` row.');
    expect(RATE_DESCRIPTION).toContain('counts, for the rated entry itself, for the session-start rated-useful list (fewer than 30 active project days), endorsement renewal and pin order');
    expect(RATE_DESCRIPTION).toContain("a write that declared `different_subject: true` (stored as `metadata.subject_continuity = 'different'`) stops this carry at that write");
    expect(RATE_DESCRIPTION).toContain("fewer than 15 have passed since the later of the rating's time and the entry's latest renewal");
    expect(RATE_DESCRIPTION).toContain('A fetch is not a renewal.');
    expect(RATE_DESCRIPTION).toContain('While an entry is `disputed`, none of its ratings, own or carried, count at session start; the rows remain.');
  });
  test('the skill and the prompt point to it rather than restating it', () => {
    expect(schema).toContain('The `sams_rate_retrieval` tool description states what a rating does');
    expect(schema).not.toContain('stops this carry at that write');
    expect(manager).toContain("item 10 under Session-start model curation and this tool's description say what reads it.");
    expect(manager).not.toContain('Rating Effects');
  });
  test('the subject decision text still states only the consequence, not the carry mechanism (final3 design)', () => {
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).not.toContain('15');
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).not.toContain('renewal');
  });
});

describe('CP-stm-109: the search_ref convention keeps both homes (session 3, ISC 12457)', () => {
  test('state-manager appends source_search and used_by to a rating reason', () => {
    expect(manager).toContain('When a rating gives a `search_ref` and who used the entry, add `source_search=<search_ref>; used_by=<session>/<agent>` to its `reason`, after the contribution reason.');
  });
  test('directors put the search_ref and who used the entry in the reason', () => {
    expect(update).toContain("For an entry found on a `sams_search` page, add to the `reason` that page's `search_ref` and who used the entry");
  });
});
