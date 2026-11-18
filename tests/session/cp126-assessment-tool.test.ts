/**
 * CP-stm-126 T3: the sams_assessment tool. Record (one and a batch), four-part dedup, correct (notes keep a named
 * derivation; agent or assessed session re-derive; refresh after an unreadable host; revalidation; collision refusal),
 * millisecond cutoff, delete, validation before SQL, whole-call rollback, one audit row, permissions, and the sams_sql
 * boundary (ordinary writes refused with the pointer; other tables and maintenance unchanged).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { executeAssessment, AssessmentRefusedError, type AssessmentArgs } from '../../src/session/assessment.js';
import { attributionValid, parseEvidence } from '../../src/session/served-model.js';
import { executeSamsSQL, executeMaintenanceSQL } from '../../src/read/tools.js';
import { applyWriteToolRestrictions, denyWriteTools } from '../../src/plugin/config-hook.js';
import { Database as FileDatabase } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applySchema } from '../../src/core/schema.js';
import { applyServedModelSchema } from '../../src/core/served-model-schema.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { SAMS_WRITE_TOOLS } from '../../src/constants.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { createCp126Db, fixtureReader, reply } from '../fixtures/cp126.js';
import { cleanupDb } from '../fixtures/test-helpers.js';

const SOL = 'openai/gpt-6.1-sol', OPUS = 'anthropic/opus-5-5';
const NOW = Date.parse('2026-11-08T21:00:00.500Z');
const caller = { session_id: 'sm-session', agent: 'state-manager', now: () => NOW };
let db: Database;
beforeEach(() => { db = createCp126Db(); });
afterEach(() => cleanupDb(db));

const rows = () => db.query('SELECT * FROM session_agents ORDER BY id').all() as Array<Record<string, any>>;
const audits = () => db.query("SELECT * FROM tool_write_log WHERE tool_name = 'sams_assessment' ORDER BY id").all() as Array<Record<string, any>>;
const run = (reader: ReturnType<typeof fixtureReader> | null, args: AssessmentArgs, who = caller) => executeAssessment(db, reader, args, who);
const item = (extra: Record<string, unknown> = {}) => ({ session_id: 'dir1', agent_id: 'associate', task_type: 'review',
  quality_rating: 'high', assessed_session_id: 'ses_a', ...extra });

describe('CP-stm-126 T3: record', () => {
  test('one item: named row, created_at in the table form, millisecond as_of, inputs bound', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, NOW - 5_000, { variant: 'max' })] });
    const result = await run(reader, { action: 'record', assessments: [item()] });
    expect(result.text).toBe('row 1: associate · openai/gpt-6.1-sol (named, 1 reply; variant max)');
    const [row] = rows();
    expect(row).toMatchObject({ session_id: 'dir1', agent_id: 'associate', assessed_session_id: 'ses_a', model: SOL,
      model_basis: 'named', created_at: '2026-11-08 21:00:00' });
    expect(parseEvidence(row.model_evidence)).toMatchObject({ v: 1, as_of: NOW, scope: { kind: 'named', session: 'ses_a' },
      inputs: { agent_id: 'associate', session_id: 'dir1', assessed_session_id: 'ses_a', created_at: '2026-11-08 21:00:00' } });
    expect(parseEvidence(row.model_evidence)!.inputs).not.toHaveProperty('notes');
  });
  test('a batch records each item in one transaction and one audit row; one host read per assessed session', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('partner', OPUS, 2)], ses_b: [reply('associate', OPUS, 3)] });
    const result = await run(reader, { action: 'record', assessments: [item(), item({ agent_id: 'partner' }),
      item({ assessed_session_id: 'ses_b' }), item({ agent_id: 'assistant', assessed_session_id: undefined })] });
    expect(result.text.split('\n')).toEqual([
      'row 1: associate · openai/gpt-6.1-sol (named, 1 reply)',
      'row 2: partner · anthropic/opus-5-5 (named, 1 reply)',
      'row 3: associate · anthropic/opus-5-5 (named, 1 reply)',
      'row 4: assistant · unknown (no assessed session named)',
    ]);
    expect(reader.calls.sort()).toEqual(['ses_a', 'ses_b']);
    expect(audits()).toHaveLength(1);
    expect(audits()[0]).toMatchObject({ statement_kind: 'INSERT', target_table: 'session_agents', rows_affected: 4,
      actor_id: 'state-manager', session_id: 'sm-session' });
  });
  test('a repeat of the four-part key inserts nothing and names the row; a different assessed session inserts both', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, 1)], ses_b: [reply('associate', OPUS, 1)] });
    await run(reader, { action: 'record', assessments: [item()] });
    const again = await run(reader, { action: 'record', assessments: [item({ quality_rating: 'low' })] });
    expect(again.text).toBe('row 1: already recorded as row 1');
    expect(rows()).toHaveLength(1);
    const other = await run(reader, { action: 'record', assessments: [item({ assessed_session_id: 'ses_b' })] });
    expect(other.text).toBe('row 2: associate · anthropic/opus-5-5 (named, 1 reply)');
    // NULL task type and NULL assessed session match NULL (IS), as today's three-part key did.
    await run(reader, { action: 'record', assessments: [item({ task_type: null, assessed_session_id: null })] });
    expect((await run(reader, { action: 'record', assessments: [item({ task_type: null, assessed_session_id: null })] })).text)
      .toBe('row 3: already recorded as row 3');
    // Within one batch, a repeat matches the row the batch just inserted.
    const batch = await run(reader, { action: 'record', assessments: [item({ task_type: 'audit' }), item({ task_type: 'audit' })] });
    expect(batch.text.split('\n')).toEqual(['row 4: associate · openai/gpt-6.1-sol (named, 1 reply)', 'row 4: already recorded as row 4']);
  });
  test('mixed and zero-match results say why', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, 1), reply('associate', OPUS, 2)], ses_c: [reply('associate', SOL, 1)] });
    const result = await run(reader, { action: 'record', assessments: [item(), item({ agent_id: 'associate-gpt', assessed_session_id: 'ses_c' })] });
    expect(result.text.split('\n')).toEqual([
      'row 1: associate · mixed (anthropic/opus-5-5, openai/gpt-6.1-sol)',
      'row 2: associate-gpt · unknown (no replies of associate-gpt in ses_c; agents there: associate)',
    ]);
  });
  test('millisecond cutoff: a reply earlier in the recording second counts; one later in that second does not', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, NOW - 100), reply('associate', OPUS, NOW + 100)] });
    expect((await run(reader, { action: 'record', assessments: [item()] })).text).toBe('row 1: associate · openai/gpt-6.1-sol (named, 1 reply)');
  });
  test('host unreadable at record: the row is kept as unknown', async () => {
    const result = await run(fixtureReader({ ses_a: 'SQLITE_BUSY: database is locked' }), { action: 'record', assessments: [item()] });
    expect(result.text).toBe('row 1: associate · unknown (host session record unreadable: SQLITE_BUSY: database is locked)');
    expect(rows()[0]).toMatchObject({ model: null, model_basis: 'unknown' });
  });
});

describe('CP-stm-126 T3: refusals before SQL and whole-call rollback', () => {
  test('enum values, sizes and missing fields are refused before any read or write', async () => {
    const reader = fixtureReader({});
    const refuse = (args: unknown) => expect(run(reader, args as AssessmentArgs)).rejects.toBeInstanceOf(AssessmentRefusedError);
    await refuse({ action: 'record', assessments: [item({ agent_role: 'principal-partner' })] });
    await refuse({ action: 'record', assessments: [item({ quality_rating: 'great' })] });
    await refuse({ action: 'record', assessments: [] });
    await refuse({ action: 'record', assessments: Array.from({ length: 21 }, () => item()) });
    await refuse({ action: 'record', assessments: [item({ agent_id: ' ' })] });
    await refuse({ action: 'correct', id: 1 });
    await refuse({ action: 'delete', id: 1, reason: 'x', notes: 'y' });
    await refuse({ action: 'record', assessments: [item()], id: 3 });
    expect(reader.calls).toEqual([]);
    expect(rows()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });
  test('a foreign-key failure in a batch rolls back every item and writes no audit row', async () => {
    const reader = fixtureReader({ ses_a: [reply('associate', SOL, 1)] });
    await expect(run(reader, { action: 'record', assessments: [item(), item({ session_id: 'no-such-session' })] }))
      .rejects.toThrow(/sessions table; nothing was written/);
    expect(rows()).toHaveLength(0);
    expect(audits()).toHaveLength(0);
  });
});

describe('CP-stm-126 T3: correct and delete', () => {
  const seedNamed = async (reader = fixtureReader({ ses_a: [reply('associate', SOL, 1)], ses_b: [reply('associate', OPUS, 1)],
    ses_p: [reply('principal', OPUS, 1)] })) => { await run(reader, { action: 'record', assessments: [item({ notes: 'first' })] }); return reader; };

  test('correcting notes keeps a named derivation without a host read', async () => {
    const reader = await seedNamed();
    const evidence = rows()[0].model_evidence;
    const calls = reader.calls.length;
    const result = await run(reader, { action: 'correct', id: 1, reason: 'typo', notes: 'second' });
    expect(result.text).toBe('row 1: corrected; associate · openai/gpt-6.1-sol (named, 1 reply) unchanged');
    expect(rows()[0]).toMatchObject({ notes: 'second', model: SOL, model_evidence: evidence });
    expect(reader.calls.length).toBe(calls);
  });
  test('correcting the assessed session or the agent re-derives at the original as-of', async () => {
    const reader = await seedNamed();
    expect((await run(reader, { action: 'correct', id: 1, reason: 'wrong session', assessed_session_id: 'ses_b' })).text)
      .toBe('row 1: corrected; associate · anthropic/opus-5-5 (named, 1 reply)');
    expect(parseEvidence(rows()[0].model_evidence)).toMatchObject({ as_of: NOW, inputs: { assessed_session_id: 'ses_b' } });
    expect((await run(reader, { action: 'correct', id: 1, reason: 'wrong agent', agent_id: 'principal', assessed_session_id: 'ses_p' })).text)
      .toBe('row 1: corrected; principal · anthropic/opus-5-5 (named, 1 reply) unchanged');
    expect(rows()[0]).toMatchObject({ agent_id: 'principal', created_at: '2026-11-08 21:00:00' });
  });
  test('unknown after an unreadable host read; correct with no fields refreshes it at the row\'s as-of', async () => {
    await run(fixtureReader({ ses_a: 'SQLITE_BUSY' }), { action: 'record', assessments: [item()] });
    const later = fixtureReader({ ses_a: [reply('associate', SOL, NOW - 1), reply('associate', OPUS, NOW + 60_000)] });
    expect((await run(later, { action: 'correct', id: 1, reason: 'host readable again' }, { ...caller, now: () => NOW + 120_000 })).text)
      .toBe('row 1: corrected; associate · openai/gpt-6.1-sol (named, 1 reply)');
    expect(parseEvidence(rows()[0].model_evidence)!.as_of).toBe(NOW);
  });
  test('a refresh of a ported row without an assessed session leaves its evidence', async () => {
    const ported = JSON.stringify({ v: 1, inputs: { agent_id: 'partner-opus', session_id: 'dir1', assessed_session_id: null,
      created_at: '2026-07-01 00:00:00', notes: 'n' }, scope: { kind: 'tree', root: 'dir1' }, as_of: 1, models: {}, variants: {} });
    db.query(`INSERT INTO session_agents (session_id, agent_id, task_type, notes, created_at, model, model_basis, model_evidence)
      VALUES ('dir1','partner-opus','x','n','2026-07-01 00:00:00',?, 'tree', ?)`).run(OPUS, ported);
    const reader = fixtureReader({});
    expect((await run(reader, { action: 'correct', id: 1, reason: 'refresh' })).text).toBe('row 1: corrected; partner-opus · anthropic/opus-5-5 (tree) unchanged');
    expect(rows()[0]).toMatchObject({ model: OPUS, model_basis: 'tree', model_evidence: ported });
    expect(reader.calls).toEqual([]);
  });
  test('a correction that changes a ported row\'s inputs reports unknown, never its old model (audit M1)', async () => {
    const created = '2026-07-01 00:00:00', asOf = Date.parse('2026-07-01T00:00:00Z') + 999;
    const seedPorted = (agent: string, task: string, notes: string) => {
      const evidence = JSON.stringify({ v: 1, inputs: { agent_id: agent, session_id: 'dir1', assessed_session_id: null,
        created_at: created, notes }, scope: { kind: 'notes', session: 'ses_old' }, as_of: asOf, models: { [SOL]: { messages: 1, output_tokens: 0 } }, variants: {} });
      db.query(`INSERT INTO session_agents (session_id, agent_id, task_type, quality_rating, notes, created_at, model, model_basis, model_evidence)
        VALUES ('dir1', ?, ?, 'high', ?, ?, ?, 'notes', ?)`).run(agent, task, notes, created, SOL, evidence);
      return evidence;
    };
    const evidence = seedPorted('associate', 'review', 'assessed session: ses_old; old');
    seedPorted('partner-opus', 'audit', 'assessed session: ses_old; old');
    const reader = fixtureReader({ ses_x: [reply('associate', SOL, asOf - 1_000)] });
    const stale = 'unknown (stored notes attribution to openai/gpt-6.1-sol no longer applies: notes changed since it was derived; supply assessed_session_id to derive it)';

    // The notes now bind another session: the row reads as unknown, and the tool says so; the stored evidence stays as history.
    const result = await run(reader, { action: 'correct', id: 1, reason: 'binding', notes: 'assessed session: ses_other; corrected' });
    expect(result.text).toBe(`row 1: corrected; associate · ${stale}`);
    expect(result.outcomes[0]).toMatchObject({ model: null, model_basis: 'unknown' });
    expect(rows()[0]).toMatchObject({ model: SOL, model_basis: 'notes', model_evidence: evidence });
    expect(attributionValid(rows()[0] as never)).toBe(false);
    expect(JSON.parse(audits()[0].params_json).result).toEqual({ model: null, model_basis: 'unknown', stored: { model: SOL, model_basis: 'notes' } });
    // A refresh of the now-stale row cannot report its old model as current.
    const refresh = await run(reader, { action: 'correct', id: 1, reason: 'refresh' });
    expect(refresh.text).toBe(`row 1: corrected; associate · ${stale} unchanged`);
    expect(refresh.outcomes[0].model).toBeNull();
    // A repeat of its four-part key reports it as unknown too.
    const repeat = await run(reader, { action: 'record', assessments: [item({ assessed_session_id: null })] });
    expect(repeat.outcomes[0]).toMatchObject({ outcome: 'duplicate', row: 1, model: null, model_basis: 'unknown' });
    // An agent correction without a named session: unknown, naming the changed input.
    expect((await run(reader, { action: 'correct', id: 2, reason: 'agent', agent_id: 'partner' })).text)
      .toBe('row 2: corrected; partner · unknown (stored notes attribution to openai/gpt-6.1-sol no longer applies: agent_id changed since it was derived; supply assessed_session_id to derive it)');
    // Control: supplying the assessed session derives at the original as-of and restores a valid named attribution.
    expect((await run(reader, { action: 'correct', id: 1, reason: 'bind', assessed_session_id: 'ses_x' })).text)
      .toBe('row 1: corrected; associate · openai/gpt-6.1-sol (named, 1 reply)');
    expect(attributionValid(rows()[0] as never)).toBe(true);
    expect(parseEvidence(rows()[0].model_evidence)).toMatchObject({ as_of: asOf, inputs: { assessed_session_id: 'ses_x' } });
  });
  test('a correction whose row changed between its read and the lock is refused', async () => {
    await seedNamed();
    const racing = fixtureReader({ ses_a: [reply('associate', SOL, 1)] });
    const original = racing.assistantReplies;
    racing.assistantReplies = async (session, upTo) => {
      db.exec("UPDATE session_agents SET quality_rating = 'low' WHERE id = 1");
      return original(session, upTo);
    };
    await expect(run(racing, { action: 'correct', id: 1, reason: 'refresh' })).rejects.toThrow(/changed after it was read/);
    expect(rows()[0].quality_rating).toBe('low');
    expect(audits()).toHaveLength(1);
  });
  test('a correction producing another row\'s four-part key is refused naming that row', async () => {
    const reader = await seedNamed();
    await run(reader, { action: 'record', assessments: [item({ assessed_session_id: 'ses_b' })] });
    await expect(run(reader, { action: 'correct', id: 2, reason: 'merge?', assessed_session_id: 'ses_a' }))
      .rejects.toThrow(/would duplicate row 1/);
    expect(rows()[1].assessed_session_id).toBe('ses_b');
  });
  test('removing the assessed session leaves an honest unknown, not a stale named derivation', async () => {
    const reader = await seedNamed();
    expect((await run(reader, { action: 'correct', id: 1, reason: 'not that session', assessed_session_id: null })).text)
      .toBe('row 1: corrected; associate · unknown (no assessed session named)');
  });
  test('delete removes the row; correct and delete write one audit row each with prior values', async () => {
    const reader = await seedNamed();
    await run(reader, { action: 'correct', id: 1, reason: 'rating', quality_rating: 'excellent' });
    expect((await run(reader, { action: 'delete', id: 1, reason: 'duplicate' })).text).toBe('row 1: deleted');
    expect(rows()).toHaveLength(0);
    const [, corrected, deleted] = audits();
    expect(corrected).toMatchObject({ statement_kind: 'UPDATE', reason: 'rating', rows_affected: 1 });
    expect(JSON.parse(corrected.params_json).prior).toMatchObject({ id: 1, quality_rating: 'high', notes: 'first' });
    expect(deleted).toMatchObject({ statement_kind: 'DELETE', reason: 'duplicate' });
    expect(JSON.parse(deleted.params_json).prior).toMatchObject({ id: 1, quality_rating: 'excellent', model: SOL });
    await expect(run(reader, { action: 'delete', id: 1, reason: 'again' })).rejects.toThrow(/row 1 not found/);
  });
});

describe('CP-stm-126 T3: permissions and the sams_sql boundary', () => {
  test('state-manager only: in SAMS_WRITE_TOOLS, denied to other agents by the config hook', () => {
    expect(SAMS_WRITE_TOOLS).toContain('sams_assessment');
    const config: any = { agent: { 'state-manager': {}, 'associate-gpt': {} } };
    applyWriteToolRestrictions(config);
    expect(config.permission.sams_assessment).toBe('deny');
    expect(config.agent['state-manager'].permission.sams_assessment).toBe('allow');
    // Delivery failure (the state-manager definition could not be loaded): denied to every agent, stale allows replaced.
    denyWriteTools(config);
    expect(config.permission.sams_assessment).toBe('deny');
    expect(config.agent['state-manager'].permission.sams_assessment).toBe('deny');
    expect(config.agent['associate-gpt'].permission.sams_assessment).toBe('deny');
  });
  test('ordinary sams_sql writes to session_agents are refused with the pointer; other write tables are unchanged', () => {
    db.query("INSERT INTO session_agents (session_id, agent_id) VALUES ('dir1','associate')").run();
    for (const query of ["INSERT INTO session_agents (session_id, agent_id) VALUES ('dir1','x')",
      "UPDATE session_agents SET notes = 'x' WHERE id = 1", 'DELETE FROM session_agents WHERE id = 1']) {
      expect(() => executeSamsSQL(db, db, { query, mode: 'write', write_tables: ['session_agents'] } as never))
        .toThrow(/Assessments are recorded, corrected and deleted with sams_assessment\./);
    }
    // A table outside the list keeps the original message, with no pointer.
    expect(() => executeSamsSQL(db, db, { query: "DELETE FROM sessions WHERE id = 'x'", mode: 'write', write_tables: ['sessions'] } as never))
      .toThrow(/write tables\. Allowed: validation_findings_api, delegation_events, project_meta$/);
    // Reads are unchanged.
    expect(executeSamsSQL(db, db, { query: 'SELECT count(*) AS n FROM session_agents' } as never).rows).toEqual([{ n: 1 }]);
  });
  test('maintenance writes to session_agents are still allowed (recovery)', () => {
    db.query("INSERT INTO session_agents (session_id, agent_id) VALUES ('dir1','associate')").run();
    const result = executeMaintenanceSQL(db, { query: 'UPDATE session_agents SET notes = ? WHERE id = ?', params: ['restored', 1],
      write_tables: ['session_agents'], reason: 'recovery' } as never, { session_id: 'sm-session', agent_name: 'state-manager' } as never);
    expect(result.row_count).toBe(1);
    expect(rows()[0].notes).toBe('restored');
  });
  test('the registered tool records through its definition and refuses as text', async () => {
    const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, federationDb: null, projectPath: '/p', sessionDb: null,
      resolvedConfig: CONFIG_DEFAULTS, hostSessionReader: fixtureReader({ ses_a: [reply('associate', SOL, Date.now() - 1000)] }),
      sessionManager: { getOrCreateSession: () => ({ context: { session_id: 'sm-session', agent_name: 'state-manager' } }) } } as never);
    expect(tools.sams_assessment).toBeDefined();
    expect(String(await tools.sams_assessment.execute({ action: 'record', assessments: [item()] } as never, {} as never)))
      .toBe('row 1: associate · openai/gpt-6.1-sol (named, 1 reply)');
    expect(String(await tools.sams_assessment.execute({ action: 'record', assessments: [item({ quality_rating: 'great' })] } as never, {} as never)))
      .toMatch(/^sams_assessment refused: assessments\[0\]: quality_rating "great"/);
  });
});

describe('CP-stm-126 T3: two connections (audit S1)', () => {
  test('a second connection recording the same key while the first waits on the host makes the first a duplicate; without it the first records', async () => {
    for (const competing of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'cp126-dedup-race-'));
      const path = join(dir, 'sams.db');
      const a = new FileDatabase(path, { create: true });
      a.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
      applySchema(a); seedProjectMeta(a, 'p'); applyServedModelSchema(a);
      a.query("INSERT INTO sessions (id, started_at) VALUES ('dir1', '2026-11-01 00:00:00')").run();
      const b = new FileDatabase(path);
      b.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
      try {
        const plain = fixtureReader({ ses_a: [reply('associate', SOL, 1)] });
        let reached!: () => void, release!: () => void;
        const waiting = new Promise<void>(resolve => { reached = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        const gated = { async assistantReplies(session: string, upTo: number) { reached(); await gate; return plain.assistantReplies(session, upTo); } };
        const first = executeAssessment(a, gated, { action: 'record', assessments: [item()] }, caller);
        await waiting; // A has read nothing under the lock yet: it is waiting on the host.
        if (competing) {
          expect((await executeAssessment(b, plain, { action: 'record', assessments: [item()] }, caller)).text)
            .toBe('row 1: associate · openai/gpt-6.1-sol (named, 1 reply)');
        }
        release();
        const result = await first;
        const stored = a.query('SELECT count(*) AS n FROM session_agents').get() as { n: number };
        const affected = (a.query("SELECT rows_affected FROM tool_write_log WHERE tool_name = 'sams_assessment' ORDER BY id").all() as Array<{ rows_affected: number }>)
          .map(row => row.rows_affected);
        expect(stored.n).toBe(1);
        if (competing) {
          expect(result.text).toBe('row 1: already recorded as row 1');
          expect(affected).toEqual([1, 0]);
        } else {
          expect(result.text).toBe('row 1: associate · openai/gpt-6.1-sol (named, 1 reply)');
          expect(affected).toEqual([1]);
        }
      } finally {
        a.close(); b.close();
        // Windows can hold the WAL pair briefly after close; the test supervisor removes its own run directory.
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* left for the supervisor */ }
      }
    }
  });
});
