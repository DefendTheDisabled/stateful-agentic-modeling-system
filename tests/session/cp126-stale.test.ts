/**
 * CP-stm-126 T8 (frame review F7): a row counts as attributed only while its stored derivation inputs equal its current
 * determinants. Writes the tool does not intercept — an older build's sams_sql UPDATE, a maintenance edit — make a row
 * read as unknown; a whole-row restore makes it attributed again; correct with only an id re-derives. Ported rows also
 * depend on their notes; named rows do not.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { executeAssessment } from '../../src/session/assessment.js';
import { attributionValid, type AttributionRow } from '../../src/session/served-model.js';
import { readAttributedAssessments } from '../../src/injection/collaborators.js';
import { executeMaintenanceSQL } from '../../src/read/tools.js';
import { createCp126Db, fixtureReader, reply } from '../fixtures/cp126.js';
import { cleanupDb } from '../fixtures/test-helpers.js';

const SOL = 'openai/gpt-6.1-sol';
const NOW = Date.parse('2026-11-08T21:00:00.000Z');
const caller = { session_id: 'sm', agent: 'state-manager', now: () => NOW };
let db: Database;
beforeEach(() => { db = createCp126Db(); });
afterEach(() => cleanupDb(db));
const row = (id = 1) => db.query('SELECT * FROM session_agents WHERE id = ?').get(id) as AttributionRow & Record<string, any>;
const attributedAtStart = () => readAttributedAssessments(db, NOW + 86_400_000).length;
const record = async () => executeAssessment(db, fixtureReader({ ses_a: [reply('associate', SOL, NOW - 10)] }),
  { action: 'record', assessments: [{ session_id: 'dir1', agent_id: 'associate', task_type: 'review', quality_rating: 'high',
    notes: 'first', assessed_session_id: 'ses_a' }] }, caller);
const maintenance = (query: string, params: unknown[]) => executeMaintenanceSQL(db, { query, params, write_tables: ['session_agents'],
  reason: 'test' } as never, { session_id: 'sm', agent_name: 'state-manager' } as never);

describe('CP-stm-126 T8: stale attribution', () => {
  test('an older-build UPDATE of agent_id makes the row unknown at start; correct with only an id re-derives it', async () => {
    await record();
    expect(attributedAtStart()).toBe(1);
    db.exec("UPDATE session_agents SET agent_id = 'associate-gpt' WHERE id = 1"); // what a v1 build's sams_sql could still do
    expect(attributionValid(row())).toBe(false);
    expect(attributedAtStart()).toBe(0);
    const refreshed = await executeAssessment(db, fixtureReader({ ses_a: [reply('associate-gpt', SOL, NOW - 10)] }),
      { action: 'correct', id: 1, reason: 'refresh after an edit outside the tool' }, caller);
    // Not "unchanged": the stale row read as unknown before the refresh (audit M1), and is named again after it.
    expect(refreshed.text).toBe('row 1: corrected; associate-gpt · openai/gpt-6.1-sol (named, 1 reply)');
    expect(attributedAtStart()).toBe(1);
  });
  test('an UPDATE of created_at makes it unknown; a maintenance whole-row restore makes it attributed again', async () => {
    await record();
    const original = row();
    maintenance('UPDATE session_agents SET created_at = ? WHERE id = ?', ['2026-11-09 00:00:00', 1]);
    expect(attributedAtStart()).toBe(0);
    maintenance(`UPDATE session_agents SET session_id = ?, agent_id = ?, assessed_session_id = ?, created_at = ?, notes = ?, model = ?,
      model_basis = ?, model_evidence = ? WHERE id = ?`, [original.session_id, original.agent_id, original.assessed_session_id,
      original.created_at, original.notes, original.model, original.model_basis, original.model_evidence, 1]);
    expect(attributionValid(row())).toBe(true);
    expect(attributedAtStart()).toBe(1);
  });
  test('a named row stays attributed when its notes change; a ported row does not', async () => {
    await record();
    db.exec("UPDATE session_agents SET notes = 'edited' WHERE id = 1");
    expect(attributionValid(row())).toBe(true);
    const ported = (basis: string, notes: string) => {
      const evidence = JSON.stringify({ v: 1, inputs: { agent_id: 'partner-opus', session_id: 'dir2', assessed_session_id: null,
        created_at: '2026-07-01 00:00:00', notes }, scope: { kind: basis }, as_of: 0, models: {}, variants: {} });
      return Number(db.query(`INSERT INTO session_agents (session_id, agent_id, task_type, notes, created_at, model, model_basis, model_evidence)
        VALUES ('dir2','partner-opus',?,?,'2026-07-01 00:00:00','anthropic/opus-4-8-thinking',?,?)`).run(basis, notes, basis, evidence).lastInsertRowid);
    };
    const notesRow = ported('notes', 'assessed session: ses_A; good work');
    const treeRow = ported('tree', 'good work');
    expect(attributionValid(row(notesRow))).toBe(true);
    expect(attributionValid(row(treeRow))).toBe(true);
    db.query("UPDATE session_agents SET notes = 'assessed session: ses_B; good work' WHERE id = ?").run(notesRow);
    db.query("UPDATE session_agents SET notes = 'assessed session: ses_C; good work' WHERE id = ?").run(treeRow);
    expect(attributionValid(row(notesRow))).toBe(false);
    expect(attributionValid(row(treeRow))).toBe(false);
  });
  test('a basis that attributes nothing, or a model without its basis, never counts', async () => {
    await record();
    db.exec("UPDATE session_agents SET model_basis = 'mixed' WHERE id = 1");
    expect(attributionValid(row())).toBe(false);
    db.exec("UPDATE session_agents SET model_basis = 'named', model_evidence = NULL WHERE id = 1");
    expect(attributionValid(row())).toBe(false);
  });
});
