/** CP-stm-107 P2b1: v1 byte preservation and the shared, frozen instruction split. */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  instructionCases, instructionFixture, PENDING_ID, SESSION_ID, setPending, setStartFit,
  type InstructionCase,
} from './p2-instructions-fixtures.js';

// Captured BEFORE the product edit from clean 0298238 with the receipt script.
// These are not derived from the split or the prompt loader under test.
const V1_BASE = { sha256: 'ac92bff538fcf99cc5d417b5ad5d551de5beb878dca1ea26ac04746ae6bf199d', bytes: 8892 };
const V1_MANAGER = [
  V1_BASE,
  { sha256: '16ad4780e94ddb1df24c97f6f4a0bed3a4e7dc78ae56ec3449cc93ee602ee7bc', bytes: 9430 },
  { sha256: 'acfdeca00579cf4660889e2181437f336ae0050c007b178c4bed1a7bf8e246c4', bytes: 9545 },
  { sha256: 'c19c68c5fc42867c39f5b70a9716c306befb0e5058dbbad131ed9838eeb9c290', bytes: 10083 },
];
const V1_OTHER = {
  primary: V1_BASE,
  subagent: { sha256: '83baffd6eb77649ac3390f477639d36d16d5e462bf0769e47a44adbf6696279f', bytes: 4849 },
  excluded: null,
  'onboarding-manager': { sha256: '4b8eb038c5748c3c20841d268301f86b05b1bec43b49c2e6f11cd0538863cd9a', bytes: 829 },
  setup: { sha256: '33bb0f30b8da18cffbb6e9eef906280d6eac4eca268174e3d77ae3764dfcff74', bytes: 9581 },
};

// Independent literals protect the fact wording, delimiters, and block order.
const PENDING = '\n\n## Pending compact_summary Generation\n\n'
  + 'At the start of this session, the following entries needed concise summaries. Read each via `sams_get_state`; '
  + 'skip any that has been invalidated or superseded, or whose `metadata.compact_summary_source` is no longer `extractive` (another session has already summarized it). '
  + "Otherwise write its summary as your Summaries instructions describe, and set it with `sams_update`'s `compact_summary` parameter.\n\n"
  + '| entry_id | tokens | title |\n|----------|--------|-------|\n| p2-instructions:1 | 9000 | Pending title |\n\n'
  + "If you don't complete all entries, the remaining will be presented to the next state-manager session.";
const START_FIT = '\n\n## Start fit\n\n'
  + 'Session starts sampled in this project showed model entries as summary lines for lack of room on 2 of the last 2 observed start days, '
  + 'at an advisory held allowance of 25,000 rendered tokens. Latest sample (2026-10-14T12:00Z): how the project works 1 of 2 shown as summaries; '
  + 'everything except the index took 25,000 rendered tokens and would take about 27,000 with nothing shortened. '
  + 'This condition is `startfit-a25000-b1-c0-p0`. Assess it within this request as Session-start model curation, item 11, Start fit, describes.';

const open: Database[] = [];
function setup(fixture: InstructionCase = instructionCases[0], pending = false, fit = false) {
  const result = instructionFixture(fixture, pending, fit);
  open.push(result.db);
  return result;
}
afterEach(() => { for (const db of open.splice(0)) db.close(); });

describe('P2-T9 v1 frozen-byte oracle', () => {
  for (const fixture of instructionCases) for (const pending of [false, true]) for (const fit of [false, true]) {
    test(`${fixture.name}/pending=${pending}/fit=${fit}`, () => {
      const { handler } = setup(fixture, pending, fit);
      const combined = handler.getInstructions(fixture.agent, fixture.subagent, SESSION_ID);
      const expected = fixture.name === 'manager' ? V1_MANAGER[Number(pending) * 2 + Number(fit)] : V1_OTHER[fixture.name];
      expect(combined === null ? null : {
        sha256: createHash('sha256').update(combined).digest('hex'), bytes: Buffer.byteLength(combined),
      }).toEqual(expected);

      // Exercise a cold split path, not just the combined getter's cached result.
      const split = setup(fixture, pending, fit).handler;
      const stable = split.getStableInstructions(fixture.agent, fixture.subagent, SESSION_ID);
      const facts = split.getSessionStartFacts(fixture.agent, SESSION_ID);
      if (fixture.name === 'excluded') {
        expect(stable).toBeNull(); expect(facts).toBeNull();
        return;
      }
      const managerFacts = fixture.name === 'manager';
      expect(facts).toBe(`\n\nYour session ID: ${SESSION_ID}`
        + (managerFacts && pending ? PENDING : '') + (managerFacts && fit ? START_FIT : ''));
      expect(stable! + facts!).toBe(combined!);
      expect(stable).not.toContain(SESSION_ID);
      expect(stable).not.toContain('Your session ID:');
      expect(stable).not.toContain('## Pending compact_summary Generation');
      expect(stable).not.toContain('## Start fit');
    });
  }
});

describe('P2 stable identity and shared CP-079 snapshot', () => {
  test('same-agent sessions and a cold handler have identical stable bytes', () => {
    const { handler } = setup();
    const stable = handler.getStableInstructions('state-manager', true, 'ses_stable_one_83ab');
    expect(stable).not.toBeNull();
    expect(handler.getStableInstructions('state-manager', true, 'two')).toBe(stable);
    expect(setup().handler.getStableInstructions('state-manager', true, 'cold')).toBe(stable);
    expect(stable).not.toContain('ses_stable_one_83ab');
    expect(stable).not.toContain('Your session ID:');
  });

  for (const change of ['pending', 'start-fit'] as const) {
    test(`stable-first snapshot survives a ${change} facts change`, () => {
      const { db, handler } = setup();
      const stable = handler.getStableInstructions('state-manager', true, 'old');
      const facts = handler.getSessionStartFacts('state-manager', 'old');
      if (change === 'pending') setPending(db, true); else setStartFit(db, true);
      expect(handler.getStableInstructions('state-manager', true, 'old')).toBe(stable);
      expect(handler.getSessionStartFacts('state-manager', 'old')).toBe(facts);
      expect(handler.getInstructions('state-manager', true, 'old')).toBe(stable! + facts!);
      expect(handler.getStableInstructions('state-manager', true, 'new')).toBe(stable);
      const next = handler.getSessionStartFacts('state-manager', 'new');
      expect(next).toContain(change === 'pending' ? PENDING : START_FIT);
      if (change === 'start-fit') {
        setStartFit(db, false);
        expect(handler.getStableInstructions('state-manager', true, 'off')).toBe(stable);
        expect(handler.getSessionStartFacts('state-manager', 'off')).not.toContain(START_FIT);
      }
    });
  }

  test('facts-first does not freeze heuristic ancestry; the later known-role call does', () => {
    const { db, handler } = setup(instructionCases[2]);
    expect(handler.getSessionStartFacts('principal-confusable', 'role')).toBe('\n\nYour session ID: role');
    db.query("UPDATE project_meta SET value = 'opted_out' WHERE key = 'migration_status'").run();
    const stable = handler.getStableInstructions('principal-confusable', true, 'role');
    expect(stable).toContain('This project is opted out');
    db.query("UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'").run();
    expect(handler.getStableInstructions('principal-confusable', true, 'role')).toBe(stable);
    expect(handler.getMigrationStatus()).toBe('adopted');
    expect(handler.getStableInstructions('principal-confusable', true, 'other')).not.toContain('Five Principles');
  });

  test('manager facts-first may advance until a known-role stable call captures both halves', () => {
    const { db, handler } = setup();
    const first = handler.getSessionStartFacts('state-manager', 'start');
    expect(first).toBe('\n\nYour session ID: start');
    setPending(db, true);
    const stable = handler.getStableInstructions('state-manager', true, 'start');
    const captured = handler.getSessionStartFacts('state-manager', 'start');
    expect(captured).toBe(first! + PENDING);
    expect(handler.getInstructions('state-manager', true, 'start')).toBe(stable! + captured!);
    setPending(db, false);
    expect(handler.getSessionStartFacts('state-manager', 'start')).toBe(captured);
  });

  test('live authority refresh is not replaced by frozen bytes in either getter', () => {
    const { db, handler } = setup(instructionCases[0], true, true);
    const stable = handler.getStableInstructions('state-manager', true, 'old');
    const facts = handler.getSessionStartFacts('state-manager', 'old');
    db.query("UPDATE project_meta SET value = 'opted_out' WHERE key = 'migration_status'").run();
    expect(handler.getStableInstructions('state-manager', true, 'old')).toBe(stable);
    expect(handler.getMigrationStatus()).toBe('opted_out');
    db.query("UPDATE project_meta SET value = 'in_progress' WHERE key = 'migration_status'").run();
    expect(handler.getSessionStartFacts('state-manager', 'old')).toBe(facts);
    expect(handler.getMigrationStatus()).toBe('in_progress');
    const next = handler.getStableInstructions('state-manager', true, 'new');
    expect(next).toContain('A migration is in progress');
    expect(handler.getSessionStartFacts('state-manager', 'new')).toBe('\n\nYour session ID: new');
  });

  test('switching agents replaces the shared snapshot, and exclusions precede lookup', () => {
    const { db, handler } = setup(instructionCases[0], true, true);
    const manager = handler.getStableInstructions('state-manager', true, 'shared');
    expect(handler.getSessionStartFacts('state-manager', 'shared')).toContain(PENDING_ID);
    expect(handler.getStableInstructions('principal-confusable', true, 'shared')).not.toBe(manager);
    expect(handler.getSessionStartFacts('principal-confusable', 'shared')).toBe('\n\nYour session ID: shared');
    expect(handler.getStableInstructions('associate-fresh', true, 'shared')).toBeNull();
    expect(handler.getSessionStartFacts('associate-fresh', 'shared')).toBeNull();
    db.query("UPDATE project_meta SET value = 'opted_out' WHERE key = 'migration_status'").run();
    expect(handler.getStableInstructions('state-manager', true, 'shared')).toContain('This project is opted out');
  });

  test('no-ID and empty-ID v1 paths keep their exact composition without capturing', () => {
    const { db, handler } = setup(instructionCases[0], true, true);
    const stable = handler.getStableInstructions('state-manager', true);
    for (const id of [undefined, '']) {
      expect(handler.getInstructions('state-manager', true, id)).toBe(stable! + PENDING + START_FIT);
    }
    expect(handler.getSessionStartFacts('state-manager', '')).toBe(PENDING + START_FIT);
    setPending(db, false); setStartFit(db, false);
    expect(handler.getInstructions('state-manager', true)).toBe(stable);
    expect(handler.getSessionStartFacts('state-manager', '')).toBe('');
  });
});
