/** Credential-free, in-memory fixtures shared by P2-T9 and its pre-change capture. */
import type { Database } from 'bun:sqlite';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';

export const SESSION_ID = 'ses_p2_instruction_fixture';
export const PENDING_ID = 'p2-instructions:1';

export function setPending(db: Database, present: boolean): void {
  db.query('DELETE FROM state_entries WHERE entry_id = ?').run(PENDING_ID);
  if (present) db.query(`INSERT INTO state_entries
    (entry_id, type, title, content, actor_type, estimated_tokens, compact_summary, metadata)
    VALUES (?, 'working_model', 'Pending title', 'Source', 'agent', 9000,
      'Extractive placeholder summary', '{"compact_summary_source":"extractive"}')`).run(PENDING_ID);
}

export function setStartFit(db: Database, present: boolean): void {
  db.query("DELETE FROM project_meta WHERE key = 'start_fit'").run();
  if (!present) return;
  const days = ['2026-10-14', '2026-10-13'].map(day => ({
    day, at: `${day}T12:00:00.000Z`, session: 'sample', notice_key: null,
    allowance: 25000, shortened: { backbone: 1, collaborators: 0, pins: 0 },
    entries: { backbone: 2, collaborators: 0, pins: 0 },
    held_tokens: 25000, full_fit_tokens: 27000, over_share: 0,
    ids: [PENDING_ID], ids_total: 1,
  }));
  db.query("INSERT INTO project_meta (key, value) VALUES ('start_fit', ?)")
    .run(JSON.stringify({ version: 1, days }));
}

export const instructionCases = [
  { name: 'manager', agent: 'state-manager', subagent: true, status: 'adopted', agents: ['primary'] },
  { name: 'primary', agent: 'ordinary-agent', subagent: false, status: 'adopted', agents: ['primary'] },
  { name: 'subagent', agent: 'principal-confusable', subagent: true, status: 'adopted', agents: ['primary'] },
  { name: 'excluded', agent: 'associate-fresh', subagent: true, status: 'adopted', agents: ['primary'] },
  { name: 'onboarding-manager', agent: 'state-manager', subagent: true, status: 'not_started', agents: ['primary'] },
  { name: 'setup', agent: 'ordinary-agent', subagent: false, status: 'adopted', agents: ['state-manager'] },
] as const;
export type InstructionCase = typeof instructionCases[number];

export function instructionFixture(fixture: InstructionCase, pending = false, startFit = false) {
  const { db } = createTestDb();
  seedProjectMeta(db, 'p2-instructions');
  db.query("UPDATE project_meta SET value = ? WHERE key = 'migration_status'").run(fixture.status);
  setPending(db, pending);
  setStartFit(db, startFit);
  const handler = new SystemInstructionHandler(db, {
    ...CONFIG_DEFAULTS, state_update_agents: [...fixture.agents],
  });
  return { db, handler };
}
