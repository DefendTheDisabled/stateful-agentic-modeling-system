/**
 * CP-stm-090 B-D (8 T-B13, with T-B5's write-path half): the different-subject declaration at sams_supersede and
 * sams_merge. true writes `subject_continuity: 'different'` and reports subject_continues false; false or omitted
 * writes nothing and reports true; a non-boolean is refused before any write by the native tool and the scaffold; a
 * misspelled key is refused by the native wrapper. A later sams_update keeps the flag; a later successor does not
 * inherit it.
 * Author: Partner-Opus 2026-10-19 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { fixture, seed, body, snapshot, tools, ctx, UUID } from '../fixtures/cp084.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SUPERSEDE_DESCRIPTION, SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION, MERGE_DIFFERENT_SUBJECT_DESCRIPTION } from '../../src/plugin/tools.js';
import type { SessionContext } from '../../src/types.js';

let db: Database;
beforeEach(() => { db = fixture().db; });
afterEach(() => db.close());

const session: SessionContext = {
  session_id: 'cp084-session', project_path: 'C:/cp084-fixture', session_index: 25, session_injected: true, agent_name: 'state-manager',
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: '2026-10-19T00:00:00', recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 0,
};
const scaffold = (name: string) => createMCPTools({ db, readDb: db, embeddingProvider: null, sessionContext: session })
  .find(tool => tool.name === name)!;
const metadata = (id: string) => JSON.parse(body(db, id).metadata ?? '{}');
const supersede = async (args: Record<string, unknown>) => JSON.parse(await tools(db).sams_supersede.execute(
  { new_content: 'A changed account of the same question, with its new evidence.', reason: 'cp090 test', ...args } as never, ctx));
const merge = async (args: Record<string, unknown>) => JSON.parse(await tools(db).sams_merge.execute(
  { content: 'One coherent entry about the subject both sources answer.', ...args } as never, ctx));

describe('T-B13 sams_supersede', () => {
  test('true records the declaration and reports subject_continues false', async () => {
    const old = seed(db, 1);
    const result = await supersede({ entry_id: old, different_subject: true });
    expect(result.subject_continues).toBe(false);
    expect(metadata(result.new_entry_id).subject_continuity).toBe('different');
  });

  test('confusable: false records nothing and reports subject_continues true; omitted records nothing and keeps the output shape', async () => {
    const declaredFalse = await supersede({ entry_id: seed(db, 1), different_subject: false });
    expect(declaredFalse.subject_continues).toBe(true);
    expect(metadata(declaredFalse.new_entry_id)).not.toHaveProperty('subject_continuity');
    const omitted = await supersede({ entry_id: seed(db, 2) });
    // The default output is unchanged from 06dbba6 (exact-key consumers such as the CP-060 verifier pin it).
    expect(Object.keys(omitted).sort()).toEqual(['compact_summary_status', 'new_entry_id', 'old_entry_id', 'old_entry_invalidated_at', 'successor_metadata', ...('warnings' in omitted ? ['warnings'] : [])].sort());
    expect(metadata(omitted.new_entry_id)).not.toHaveProperty('subject_continuity');
  });

  test('a non-boolean is refused before any write, natively and through the scaffold; a misspelling is an unknown parameter', async () => {
    const old = seed(db, 1);
    const before = snapshot(db);
    for (const value of ['true', 1]) {
      const refused = await supersede({ entry_id: old, different_subject: value });
      expect(refused.error ?? refused.message ?? JSON.stringify(refused)).toContain('different_subject');
      expect(refused.new_entry_id).toBeUndefined();
      expect(snapshot(db)).toBe(before);
      await expect(scaffold('sams_supersede').handler({ entry_id: old, new_content: 'x'.repeat(40), reason: 'r', different_subject: value }))
        .rejects.toThrow('different_subject');
      expect(snapshot(db)).toBe(before);
    }
    const misspelled = await supersede({ entry_id: old, differentSubject: true });
    expect(misspelled.code).toBe('UNKNOWN_PARAMETER');
    expect(snapshot(db)).toBe(before);
  });

  test('T-B5 write path: a later sams_update keeps the flag; the next successor does not inherit it', async () => {
    const old = seed(db, 1);
    const declared = await supersede({ entry_id: old, different_subject: true });
    const version = body(db, declared.new_entry_id).version;
    const updated = JSON.parse(await tools(db).sams_update.execute({ entry_id: declared.new_entry_id, version,
      title: 'A refined title', reason: 'cp090 test' } as never, ctx));
    expect(updated.error).toBeUndefined();
    expect(metadata(declared.new_entry_id).subject_continuity).toBe('different');
    const next = await supersede({ entry_id: declared.new_entry_id });
    expect(next).not.toHaveProperty('subject_continues');
    expect(metadata(next.new_entry_id)).not.toHaveProperty('subject_continuity');
  });
});

describe('T-B13 sams_merge', () => {
  test('true records the declaration on the merged entry; omitted records nothing', async () => {
    const a = seed(db, 1); const b = seed(db, 2);
    const declared = await merge({ source_entry_ids: [a, b], different_subject: true });
    expect(declared.subject_continues).toBe(false);
    expect(metadata(declared.new_entry_id).subject_continuity).toBe('different');
    const c = seed(db, 3); const d = seed(db, 4);
    const plain = await merge({ source_entry_ids: [c, d] });
    expect(plain).not.toHaveProperty('subject_continues');
    expect(metadata(plain.new_entry_id)).not.toHaveProperty('subject_continuity');
    expect(metadata(plain.new_entry_id).merge_sources).toEqual([c, d]);
  });

  test('confusable: a string flag is refused before any write, natively and through the scaffold', async () => {
    const a = seed(db, 1); const b = seed(db, 2);
    const before = snapshot(db);
    const refused = await merge({ source_entry_ids: [a, b], different_subject: 'yes' });
    expect(refused.new_entry_id).toBeUndefined();
    expect(snapshot(db)).toBe(before);
    await expect(scaffold('sams_merge').handler({ content: 'x'.repeat(40), source_entry_ids: [a, b], different_subject: 'yes' }))
      .rejects.toThrow('different_subject');
    expect(snapshot(db)).toBe(before);
  });
});

describe('model-visible text', () => {
  test('the native and scaffold schemas carry the same descriptions; SUPERSEDE_DESCRIPTION names the carry', () => {
    const native = tools(db);
    expect((native.sams_supersede.args as any).different_subject.description).toBe(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION);
    expect((native.sams_merge.args as any).different_subject.description).toBe(MERGE_DIFFERENT_SUBJECT_DESCRIPTION);
    expect((scaffold('sams_supersede').inputSchema as any).properties.different_subject).toEqual({ type: 'boolean', description: SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION });
    expect((scaffold('sams_merge').inputSchema as any).properties.different_subject).toEqual({ type: 'boolean', description: MERGE_DIFFERENT_SUBJECT_DESCRIPTION });
    expect(SUPERSEDE_DESCRIPTION.endsWith(' The old entry\'s ratings count for the successor unless different_subject is true.')).toBe(true);
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).toContain('whenever you are unsure');
    expect(SUPERSEDE_DIFFERENT_SUBJECT_DESCRIPTION).toContain('it cannot be changed afterwards');
    void UUID;
  });
});
