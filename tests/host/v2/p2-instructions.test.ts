/** CP-stm-107 N2: instruction composition and the retained N+2.1 byte controls. */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { samsControl, skipWithout } from '../../fixtures/external-material.js';
import { loadBaseInstructions, loadSamsCheckInstructions, loadSetupInstructions } from '../../../src/prompts/loader.js';
import {
  instructionCases, instructionFixture, PENDING_ID, SESSION_ID, setPending, setStartFit,
  type InstructionCase,
} from './p2-instructions-fixtures.js';

// Never derive the oracle from the candidate: execute the clean field build's unsplit getter.
// That build is SAMS_TEST_SAMS_CONTROL. Without it the oracle comparisons are
// skipped (and reported) and the candidate's own defaults are used; the rest runs.
const CONTROL = samsControl();
const noOracle = skipWithout(CONTROL, import.meta.path, 'comparisons with the N+2.1 field build');
const buildN = CONTROL.root?.replaceAll('\\', '/') ?? '';
if (!noOracle) {
  const pin = Bun.spawnSync(['git', '-C', buildN, 'rev-parse', 'HEAD'], { stdout: 'pipe', stderr: 'pipe' });
  if (pin.exitCode !== 0 || pin.stdout.toString().trim() !== 'e1d00c60ad02368069f1fa3abb98bc1cef37a22d'
    || Bun.spawnSync(['git', '-C', buildN, 'diff', '--quiet', 'HEAD', '--'], { stdout: 'pipe', stderr: 'pipe' }).exitCode !== 0)
    throw new Error('N2 instruction oracle requires the exact clean N+2.1 control');
}
const BuildNInstructions = noOracle ? null
  : (await import(pathToFileURL(join(buildN, 'src/plugin/system-instructions.ts')).href)).SystemInstructionHandler;
const BUILD_N_DEFAULTS = noOracle ? CONFIG_DEFAULTS : (await import(pathToFileURL(join(buildN, 'src/plugin/config.ts')).href)).CONFIG_DEFAULTS;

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
  + 'This condition is `startfit-a25000-b1-c0-p0-h25000`. Assess it within this request as Session-start model curation, item 11, Start fit, describes.';

const open: Database[] = [];
function setup(fixture: InstructionCase = instructionCases[0], pending = false, fit = false) {
  const result = instructionFixture(fixture, pending, fit);
  open.push(result.db);
  return result;
}
afterEach(() => { for (const db of open.splice(0)) db.close(); });

test('N2 CP119 Maintenance is the field-exact fact suffix, not stable rules; its switch and block order survive', () => {
  for (const enabled of [false, true]) {
    const { db } = setup(instructionCases[0], true, true);
    db.query(`INSERT INTO state_entries(entry_id,type,section,title,content,actor_type,injection_priority)
      VALUES ('p2-instructions:maintenance','constraint','standing-decisions','Untagged limit','Standing limit.','agent','ALWAYS_LOADED')`).run();
    const config = { ...BUILD_N_DEFAULTS, state_update_agents: ['primary'], maintenance_notice: enabled };
    const candidate = new SystemInstructionHandler(db, config);
    if (BuildNInstructions) {
      const control = new BuildNInstructions(db, config);
      expect(candidate.getInstructions('state-manager', true, SESSION_ID)).toBe(control.getInstructions('state-manager', true, SESSION_ID));
    }
    const stable = candidate.getStableInstructions('state-manager', true, SESSION_ID)!;
    const facts = candidate.getSessionStartFacts('state-manager', SESSION_ID)!;
    expect(stable).not.toContain('Upkeep in this project that no request is likely to reach:');
    expect(facts.includes('## Maintenance')).toBe(enabled);
    if (enabled) {
      expect(facts).toContain('standing limits without a reach tag, or scoped without triggers: 1');
      expect(facts.indexOf('## Maintenance')).toBeGreaterThan(facts.indexOf('## Start fit'));
      expect(facts.indexOf('## Start fit')).toBeGreaterThan(facts.indexOf('## Pending compact_summary Generation'));
    }
  }
});

// Release item M (K-11): the two not_started guidance passages that changed, as retired and as shipped.
const RETIRED_NOT_STARTED = 'Adoption has not started. Inventory all legacy/session sources and obtain an explicit fresh-or-migrate classification.';
const ITEM_M_NOT_STARTED = 'Adoption has not started. SAMS is not yet this project\'s state authority, and the user decides how it starts. '
  + 'With the user, account for every source of earlier project state (state or notes files from ACF or another system, other stores, and OpenCode sessions in this project before this one whose content should carry into SAMS), then ask whether to start SAMS empty or bring that state in. '
  + 'If the user chooses to start empty with nothing to bring in, task state-manager to run `sams_adopt` with classification `fresh-no-legacy`, giving the user\'s decision as its reason. '
  + 'If there is state to bring in, adoption goes through state-manager and the `/state-migration` skill. Until the user has answered, leave the lifecycle as it is. '
  + 'A subagent not directed to settle this returns the question to its caller; state-manager runs `sams_adopt` itself when its caller relays the user\'s decision. '
  + 'Once `sams_adopt` reports adoption, the withholding above and the diagnostic-only rule below no longer apply: SAMS state is authoritative from the next request, although this session keeps these instructions; new sessions start with the normal ones.';
const RETIRED_ADOPTED_BULLET = '- Do not set adopted until the approved migration checks and exclusive neutral-hold closeout are complete.';
const ITEM_M_ADOPTED_BULLET = '- A migrated project is set adopted only after the approved migration checks and the exclusive neutral-hold closeout in `/state-migration` are complete; `sams_adopt` is the one-step route only for a project starting empty.';

describe('P2-T9 instruction composition and retained N+2.1 oracle', () => {
  for (const fixture of instructionCases) for (const pending of [false, true]) for (const fit of [false, true]) {
    test(`${fixture.name}/pending=${pending}/fit=${fit}`, () => {
      const { db, handler } = setup(fixture, pending, fit);
      const combined = handler.getInstructions(fixture.agent, fixture.subagent, SESSION_ID);
      if (fixture.name === 'setup') {
        // Setup now describes v2 only. Check its composition, not equality to retired v1 text.
        expect(combined).toBe([
          loadBaseInstructions(), loadSamsCheckInstructions(), loadSetupInstructions(), `Your session ID: ${SESSION_ID}`,
        ].join('\n\n'));
      } else if (BuildNInstructions) {
        let expected = new BuildNInstructions(db, { ...BUILD_N_DEFAULTS, state_update_agents: [...fixture.agents] })
          .getInstructions(fixture.agent, fixture.subagent, SESSION_ID);
        // Release item M (K-11): the not_started lifecycle guidance now names sams_adopt's one-step route for a
        // new project. Exactly these two passages changed; the rest of the retained oracle must still match.
        if (expected !== null && expected.includes(RETIRED_NOT_STARTED)) {
          const replaced = expected.replace(RETIRED_NOT_STARTED, ITEM_M_NOT_STARTED).replace(RETIRED_ADOPTED_BULLET, ITEM_M_ADOPTED_BULLET);
          expect(replaced).not.toContain(RETIRED_ADOPTED_BULLET);
          expected = replaced;
        }
        console.log('BN_INSTRUCTION_ORACLE', JSON.stringify({ case: fixture.name, pending, fit,
          sha256: expected === null ? null : createHash('sha256').update(expected).digest('hex'),
          bytes: expected === null ? 0 : Buffer.byteLength(expected) }));
        expect(combined).toBe(expected);
      }

      // Exercise a cold split path, not just the combined getter's cached result.
      const split = setup(fixture, pending, fit).handler;
      const stable = split.getStableInstructions(fixture.agent, fixture.subagent, SESSION_ID);
      const facts = split.getSessionStartFacts(fixture.agent, SESSION_ID);
      if (fixture.name === 'excluded') {
        // With or without the oracle, an excluded agent gets no instructions from any getter.
        expect(combined).toBeNull(); expect(stable).toBeNull(); expect(facts).toBeNull();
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
