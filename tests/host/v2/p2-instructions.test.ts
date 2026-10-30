/** CP-stm-107 BN: v1 byte preservation against the independently owned final3 control. */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  instructionCases, instructionFixture, PENDING_ID, SESSION_ID, setPending, setStartFit,
  type InstructionCase,
} from './p2-instructions-fixtures.js';

// final3 revised the prompt bodies. Never re-pin to a hash obtained from the candidate:
// run the original unsplit getter from an exact, clean, independently installed final3.
const buildN = 'C:/ai-work/DTD/_agent-worktrees/state-model/sams/cp107-bn/control';
const pin = Bun.spawnSync(['git', '-C', buildN, 'rev-parse', 'HEAD'], { stdout: 'pipe', stderr: 'pipe' });
if (pin.exitCode !== 0 || pin.stdout.toString().trim() !== '2e87a360ba771a810855dbfacb15a0a427452b2a'
  || Bun.spawnSync(['git', '-C', buildN, 'diff', '--quiet', 'HEAD', '--'], { stdout: 'pipe', stderr: 'pipe' }).exitCode !== 0)
  throw new Error('BN instruction oracle requires the exact clean final3 control');
const { SystemInstructionHandler: BuildNInstructions } = await import(`file:///${buildN}/src/plugin/system-instructions.ts`);
const { CONFIG_DEFAULTS: BUILD_N_DEFAULTS } = await import(`file:///${buildN}/src/plugin/config.ts`);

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

describe('P2-T9 v1 final3 frozen-control byte oracle', () => {
  for (const fixture of instructionCases) for (const pending of [false, true]) for (const fit of [false, true]) {
    test(`${fixture.name}/pending=${pending}/fit=${fit}`, () => {
      const { db, handler } = setup(fixture, pending, fit);
      const combined = handler.getInstructions(fixture.agent, fixture.subagent, SESSION_ID);
      const expected = new BuildNInstructions(db, { ...BUILD_N_DEFAULTS, state_update_agents: [...fixture.agents] })
        .getInstructions(fixture.agent, fixture.subagent, SESSION_ID);
      console.log('BN_INSTRUCTION_ORACLE', JSON.stringify({ case: fixture.name, pending, fit,
        sha256: expected === null ? null : createHash('sha256').update(expected).digest('hex'),
        bytes: expected === null ? 0 : Buffer.byteLength(expected) }));
      expect(combined).toBe(expected);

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
