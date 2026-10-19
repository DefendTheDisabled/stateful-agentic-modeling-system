/**
 * CP-stm-091 C7 - CP-060 identity-migration contract v3 (T-C1-T-C6).
 *
 * T-C1-T-C5 run the real governed supersede core on a test database and compare the predecessor's history with
 * the rows the contract predicts from the bound preimage alone (cp060SupersedeRetirementHistory). Counts are
 * computed from that preimage: n + 1 for the base supersede (the successor's creation row) and n + 2 once the
 * follow-up's tags row is added. T-C6 checks the historical-contract refusal for pre-v3 artifacts.
 * The precondition negative and the CLI path of T-C6 live in tests/integration/agent-identity-cli.test.ts.
 * Author: Partner-Opus 2026-10-19T15:52-05:00 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { writeEntry, supersedeEntry, updateEntry } from '../../src/write/tools.js';
import {
  AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION,
  cp060SupersedeRetirementFields,
  cp060SupersedeRetirementHistory,
  historicalCp060Contract,
  readCp060SemanticEntry,
  type SemanticEntryExpectation,
} from '../../src/migration/agent-identity.js';
import type { WriteInput } from '../../src/types.js';

let db: Database;
beforeEach(() => { db = createTestDb().db; seedProjectMeta(db); });
afterEach(() => cleanupDb(db));

const AUTHORITY = { actor_type: 'agent', actor_id: 'cp060-contract-test', session_id: 'ses_cp091_contract' } as const;
const LONG = (word: string) => `${word} `.repeat(4) + `An evidenced statement about ${word} and its qualifications. `.repeat(8);
const boundary = () => db.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM state_history').get()!.id;
type HistoryRow = {
  entry_id: string; action: string; field_changed: string | null; old_value: string | null; new_value: string | null;
  change_reason: string | null; actor_type: string; actor_id: string | null; session_id: string | null;
};
const historyAfter = (after: number, entryId?: string) => db.query<HistoryRow, [number]>(
  `SELECT e.entry_id, h.action, h.field_changed, h.old_value, h.new_value, h.change_reason, h.actor_type, h.actor_id, h.session_id
     FROM state_history h JOIN state_entries e ON e.id = h.state_entry_id WHERE h.id > ? ORDER BY h.id`,
).all(after).filter(row => entryId === undefined || row.entry_id === entryId);

/** Create an entry, then put its preimage into the class under test (setup, before the boundary). */
async function predecessor(setup: string | null): Promise<SemanticEntryExpectation> {
  const out = await writeEntry(db, {
    type: 'agent_state', content: LONG('profile'), skip_audn: true,
    confidence: 0.9, confidence_source: 'explicit',
  } as WriteInput, null);
  if (setup) db.query(`UPDATE state_entries SET ${setup} WHERE entry_id = ?`).run(out.entry_id);
  return readCp060SemanticEntry(db, out.entry_id)!;
}

/** Run the governed supersede core as CP-060's executor does, then its single tags follow-up. */
async function supersedeAsCp060(before: SemanticEntryExpectation) {
  const action = { disposition: 'SUPERSEDE', reason: 'CP-060 contract test reason', expected_before: before };
  const b = boundary();
  const out = await supersedeEntry(db, {
    entry_id: before.entry_id, new_content: LONG('successor'), reason: action.reason,
    on_behalf_of_actor_id: AUTHORITY.actor_id, on_behalf_of_session_id: AUTHORITY.session_id,
  } as Parameters<typeof supersedeEntry>[1], null);
  const base = historyAfter(b);
  const predicted = cp060SupersedeRetirementHistory(
    db, action as unknown as Parameters<typeof cp060SupersedeRetirementHistory>[1], out.new_entry_id, AUTHORITY,
  );
  await updateEntry(db, {
    entry_id: out.new_entry_id, version: 1, tags: ['cp060-follow-up'], reason: action.reason,
    on_behalf_of_actor_id: AUTHORITY.actor_id, on_behalf_of_session_id: AUTHORITY.session_id,
  } as Parameters<typeof updateEntry>[1], null);
  const complete = historyAfter(b);
  return { out, base, complete, predicted, n: cp060SupersedeRetirementFields(before).length };
}

describe('T-C1-T-C5: the predecessor rows equal the prediction from the bound preimage; counts n + 1 and n + 2', () => {
  test('T-C1 ordinary preimage (SEARCH_AVAILABLE, explicit, asserted): six rows, counts 7 and 8', async () => {
    const before = await predecessor(null);
    expect(before).toMatchObject({ injection_priority: 'SEARCH_AVAILABLE', confidence_source: 'explicit', epistemic_status: 'asserted', expired_at: null });
    const { out, base, complete, predicted, n } = await supersedeAsCp060(before);
    expect(n).toBe(6);
    expect(historyAfter(0, before.entry_id).slice(-n)).toEqual(predicted);
    expect(predicted.map(row => row.field_changed)).toEqual(['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority', 'confidence', 'confidence_source']);
    expect(predicted.find(row => row.field_changed === 'confidence')).toMatchObject({ old_value: '0.9', new_value: '0.45' });
    expect(base).toHaveLength(n + 1);
    expect(base.at(-1)).toMatchObject({ entry_id: out.new_entry_id, field_changed: 'content', old_value: null });
    expect(complete).toHaveLength(n + 2);
    expect(complete.at(-1)).toMatchObject({ entry_id: out.new_entry_id, field_changed: 'tags' });
  });

  test('T-C2 source already bayesian: no source row; counts 6 and 7', async () => {
    const before = await predecessor("confidence_source = 'bayesian'");
    const { base, complete, predicted, n } = await supersedeAsCp060(before);
    expect(n).toBe(5);
    expect(predicted.some(row => row.field_changed === 'confidence_source')).toBe(false);
    expect(base.filter(row => row.entry_id === before.entry_id)).toEqual(predicted);
    expect([base.length, complete.length]).toEqual([6, 7]);
  });

  test('T-C3 confidence 0: no confidence row', async () => {
    const before = await predecessor('confidence = 0');
    const { base, predicted, n } = await supersedeAsCp060(before);
    expect(predicted.map(row => row.field_changed)).toEqual(['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority', 'confidence_source']);
    expect(base.filter(row => row.entry_id === before.entry_id)).toEqual(predicted);
    expect(base).toHaveLength(n + 1);
  });

  test('T-C4 already ARCHIVE: no priority row', async () => {
    const before = await predecessor("injection_priority = 'ARCHIVE'");
    const { base, predicted, n } = await supersedeAsCp060(before);
    expect(predicted.some(row => row.field_changed === 'injection_priority')).toBe(false);
    expect(base.filter(row => row.entry_id === before.entry_id)).toEqual(predicted);
    expect(base).toHaveLength(n + 1);
  });

  test('T-C5 status already superseded (admitted by plan validation): no status row; the footprint begins with invalid_at', async () => {
    const before = await predecessor("epistemic_status = 'superseded'");
    const { base, predicted, n } = await supersedeAsCp060(before);
    expect(predicted[0].field_changed).toBe('invalid_at');
    expect(predicted.every(row => row.change_reason?.startsWith('superseded by '))).toBe(true);
    expect(base.filter(row => row.entry_id === before.entry_id)).toEqual(predicted);
    expect(base).toHaveLength(n + 1);
  });

  test('negative: a prediction from a different preimage class does not match the rows written', async () => {
    const before = await predecessor("confidence_source = 'bayesian'");
    const { base } = await supersedeAsCp060(before);
    const wrongBefore = { ...before, confidence_source: 'explicit' as const };
    const action = { disposition: 'SUPERSEDE', reason: 'CP-060 contract test reason', expected_before: wrongBefore };
    const successor = base.at(-1)!.entry_id;
    const wrong = cp060SupersedeRetirementHistory(db, action as unknown as Parameters<typeof cp060SupersedeRetirementHistory>[1], successor, AUTHORITY);
    expect(base.filter(row => row.entry_id === before.entry_id)).not.toEqual(wrong);
  });
});

describe('T-C6: a pre-v3 artifact is a historical contract, not a failure', () => {
  const plan = (version: unknown) => new TextEncoder().encode(JSON.stringify({ format_version: version, actions: [] }));
  const runner = (revision: unknown) => new TextEncoder().encode(JSON.stringify({ format_version: 5, git_revision: revision }));
  const REVISION = 'a'.repeat(40);

  test('a version-2 plan returns the typed result naming its recorded git_revision', () => {
    expect(AGENT_IDENTITY_SEMANTIC_PLAN_FORMAT_VERSION).toBe(3);
    const result = historicalCp060Contract(plan(2), runner(REVISION));
    expect(result).toMatchObject({
      kind: 'historical_cp060_contract', semantic_plan_format_version: 2, current_format_version: 3, recorded_git_revision: REVISION,
    });
    expect(result!.message).toContain(REVISION);
  });

  test('confusable negatives: the current version, malformed bytes and a non-integer version are left to the strict parse', () => {
    expect(historicalCp060Contract(plan(3), runner(REVISION))).toBeNull();
    expect(historicalCp060Contract(new TextEncoder().encode('{malformed'), runner(REVISION))).toBeNull();
    expect(historicalCp060Contract(plan('2'), runner(REVISION))).toBeNull();
    expect(historicalCp060Contract(plan(2.5), runner(REVISION))).toBeNull();
  });

  test('a missing or unreadable runner source leaves the revision unknown, never invented', () => {
    expect(historicalCp060Contract(plan(2), null)!.recorded_git_revision).toBeNull();
    expect(historicalCp060Contract(plan(2), runner('not-a-revision'))!.recorded_git_revision).toBeNull();
    expect(historicalCp060Contract(plan(2), new TextEncoder().encode('{'))!.recorded_git_revision).toBeNull();
  });
});
