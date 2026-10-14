/** CP-stm-085 A7 supersedes CP-041's metered display reinforcement, not delivery evidence. */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedEntries, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { GOLDEN_ENTRIES } from '../fixtures/sample-entries.js';
import { getContext } from '../../src/injection/pipeline.js';
import { MODE1_INJECTION_SS_INCREMENT } from '../../src/constants.js';

let db: Database;
beforeEach(() => {
  db = createTestDb().db;
  seedProjectMeta(db, 'test-project');
  seedEntries(db, GOLDEN_ENTRIES);
  db.exec(`INSERT OR REPLACE INTO project_meta(key,value) VALUES ('current_phase','discovery')`);
  db.exec(`INSERT INTO sessions(id,started_at,last_activity_at,primary_agent,session_index)
    VALUES ('ses_test',datetime('now','-1 hour'),datetime('now'),'Principal-Opus',25)`);
});
afterEach(() => cleanupDb(db));

function credit(id: string) {
  return db.query('SELECT access_count,last_accessed_at,storage_strength FROM state_entries WHERE entry_id=?').get(id);
}

describe('CP-stm-085: all Mode-1 categories have no access/time/SS credit', () => {
  test('historical public MODE1_INJECTION_SS_INCREMENT remains 0.02, no longer live', () => {
    expect(MODE1_INJECTION_SS_INCREMENT).toBe(0.02);
  });
  for (const id of ['test-entry-002', 'test-entry-010']) {
    test(`full pin ${id} retains counter/time/storage while still being delivered`, async () => {
      const before = credit(id);
      const result = await getContext(db, { session_id: 'ses_test' });
      expect(result.tier_1_content.map(e => e.entry_id)).toContain(id);
      expect(credit(id)).toEqual(before);
      expect(db.query<{ n: number }, [string]>(`SELECT COUNT(*) n FROM injection_log
        WHERE state_entry_id=(SELECT id FROM state_entries WHERE entry_id=?)`).get(id)!.n).toBe(1);
    });
  }
  test('scored initial delivery leaves existing storage/count/time unchanged, with non-vacuous selected-row proof', async () => {
    const before = credit('test-entry-001');
    const state = await getContext(db, { session_id: 'ses_test' });
    expect(state.tier_2_content.map(e => e.entry_id)).toContain('test-entry-001');
    expect(credit('test-entry-001')).toEqual(before);
    expect(db.query<{ injection_type: string }, []>(`SELECT injection_type FROM injection_log
      WHERE state_entry_id=(SELECT id FROM state_entries WHERE entry_id='test-entry-001')`).get()!.injection_type).toBe('initial');
  });
  test('an entry at the historical storage cap remains unchanged, not re-credited', async () => {
    const before = credit('test-entry-004');
    await getContext(db, { session_id: 'ses_test' });
    expect(credit('test-entry-004')).toEqual(before);
  });
  test('actual scored reintroduction also leaves storage/count/time unchanged', async () => {
    await getContext(db, { session_id: 'ses_test' });
    const before = credit('test-entry-001');
    db.exec(`UPDATE injection_log SET still_in_context=0 WHERE session_id='ses_test'`);
    const second = await getContext(db, { session_id: 'ses_test' });
    expect(second.tier_2_content.find(e => e.entry_id === 'test-entry-001')!.injection_type).toBe('reintroduction');
    expect(credit('test-entry-001')).toEqual(before);
  });
  test('no selected entry receives a display-time last-access refresh', async () => {
    const before = db.query('SELECT entry_id,access_count,last_accessed_at,storage_strength FROM state_entries ORDER BY entry_id').all();
    const result = await getContext(db, { session_id: 'ses_test' });
    expect(result.tier_1_content.length + result.tier_2_content.length).toBeGreaterThan(0);
    expect(db.query('SELECT entry_id,access_count,last_accessed_at,storage_strength FROM state_entries ORDER BY entry_id').all()).toEqual(before);
  });
});
