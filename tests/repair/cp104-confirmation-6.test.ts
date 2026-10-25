/**
 * CP-stm-104 code audit, Confirmation 6 (v0.9: f72fcf8 / 206dd3bb): regressions for I1 and I2, adapted from the
 * auditor's probe (cp104-audit/v09/confirmation-6.ts, M2 and C3). Every database is in memory.
 *
 * I1: a database another build stamped at slot 17 keeps its session-index rows and progress cursor at startup; index
 *     reconstruction refuses the foreign stamp before it drops anything, as it does for slot 16.
 * I2: a repoint to the cited entry's actual current head is a repoint however long the chain; a target the bounded walk
 *     cannot place is 'unresolved', never 'wider'.
 */
import { describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import { runMigrations } from '../../src/core/migrations.js';
import { ensureIndexTables, SESSION_INDEX_PROGRESS_KEYS } from '../../src/core/schema.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { citationRepointOnly, successorChain, executeFinding } from '../../src/repair/findings.js';
import { ownProjectForms } from '../../src/core/citations.js';
import { entryNumber, staleKey, unitRecordId } from '../../src/repair/keys.js';

const NAME = 'confirm6', UUID = '10410400-0000-4000-8000-000000006666', num = entryNumber;
const ctx: any = {
  session_id: 'ses_sm', agent_name: 'state-manager', project_path: 'memory-only-cp104', session_index: 3, session_injected: true,
  entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
  last_activity_at: new Date().toISOString(), recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
function fresh(): Database {
  const db = createTestDb().db;
  seedProjectMeta(db, NAME);
  db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES('project_uuid',?)").run(UUID);
  db.query("INSERT OR REPLACE INTO project_meta(key,value) VALUES('project_name',?)").run(NAME);
  const result = runMigrations(db);
  if (!result.success) throw new Error(result.error);
  db.query("INSERT OR IGNORE INTO sessions(id,started_at) VALUES('ses_sm',datetime('now','-5 minutes'))").run();
  return db;
}
const row = (db: Database, id: string) => db.query<any, any>('SELECT * FROM state_entries WHERE entry_id=?').get(id)!;
const create = async (db: Database, content: string, extra: any = {}) =>
  (await writeEntry(db, { type: 'project_state', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE', title: 'Audit entry', content, ...extra } as any, null, ctx)).entry_id as string;

describe('CP-104 Confirmation 6 I1: slot 17 is guarded before index reconstruction', () => {
  for (const mode of ['own', 'foreign16', 'foreign17'] as const) {
    test(mode, () => {
      const db = fresh();
      db.exec('DROP TABLE IF EXISTS vec_session_messages');
      db.exec(`INSERT INTO session_message_embeddings(session_id,message_index,chunk_index,role,content_hash,embedding_status)
        VALUES('ses_cached',0,0,'user','retained','skipped')`);
      db.exec('DROP TABLE session_content_fts');
      const key = SESSION_INDEX_PROGRESS_KEYS[0];
      db.query('INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)').run(key, '42');
      if (mode !== 'own') db.query('UPDATE schema_migrations SET name=? WHERE version=?').run('cp093_other_slot_owner', mode === 'foreign16' ? 16 : 17);
      const rebuilt = ensureIndexTables(db, { vecLoaded: false });
      const migration = runMigrations(db);
      const rows = db.query<any, any>('SELECT COUNT(*) n FROM session_message_embeddings').get()!.n;
      const cursor = db.query<any, any>('SELECT value FROM project_meta WHERE key=?').get(key)?.value ?? null;
      if (mode === 'own') {
        expect(rebuilt.outcome).not.toBe('refused');
        expect(rebuilt.created).toContain('session_content_fts');
        expect(migration.success).toBe(true);
      } else {
        expect(rebuilt.outcome).toBe('refused');
        expect(rebuilt.error).toContain(`schema version ${mode === 'foreign16' ? 16 : 17}`);
        expect(migration.success).toBe(false);
        expect(rows).toBe(1);
        expect(cursor).toBe('42');
      }
      db.close();
    });
  }
});

describe('CP-104 Confirmation 6 I2: successor evidence for the actual target', () => {
  for (const hops of [64, 65]) {
    test(`a repoint to the current head after ${hops} supersessions is a span`, async () => {
      const db = fresh();
      const old = await create(db, 'Owner revision zero.', { type: 'decision' });
      const sentence = `The front belongs to ${NAME}:${num(old)}.`;
      const unit = await create(db, `${sentence} ${'Other facts remain unchanged. '.repeat(25)}`, { compact_summary: sentence });
      let head = old;
      for (let i = 1; i <= hops; i++) {
        head = (await supersedeEntry(db, { entry_id: head, new_content: `Owner revision ${i}.`, reason: 'Chain progression' } as any, null, ctx)).new_entry_id as string;
      }
      const forms = ownProjectForms(db);
      expect(successorChain(db, forms, num(old)).has(num(head))).toBe(true);
      const fixed = sentence.replace(`${NAME}:${num(old)}`, `${NAME}:${num(head)}`);
      const write = await updateEntry(db, { entry_id: unit, version: row(db, unit).version, content_edits: [{ op: 'replace', old_text: sentence, new_text: fixed }], compact_summary: fixed } as any, null, ctx);
      const result: any = executeFinding(db, {
        action: 'resolve', item: unitRecordId(staleKey(num(old), 'superseded', sentence), num(unit)), outcome: 'repaired',
        diagnosis: 'stale_pointer', reason: 'Repointed the citation', trigger: 'notice', correction: String(write.history_id),
      } as any, { session_id: 'ses_sm', agent: 'state-manager' } as any);
      expect(result.repair.write).toBe('span');
      db.close();
    }, 60_000);
  }

  test('a completed walk proves absence; an exhausted one is unresolved, not wider', async () => {
    const db = fresh();
    const old = await create(db, 'Owner revision zero.', { type: 'decision' });
    const other = await create(db, 'An unrelated entry.', { type: 'decision' });
    const next = (await supersedeEntry(db, { entry_id: old, new_content: 'Owner revision one.', reason: 'Chain progression' } as any, null, ctx)).new_entry_id as string;
    const forms = ownProjectForms(db);
    const chain = successorChain(db, forms, num(old));
    expect(chain.has(num(next))).toBe(true);
    expect(chain.has(num(other))).toBe(false);
    const before = `Owned by ${NAME}:${num(old)}.`;
    expect(citationRepointOnly(before, `Owned by ${NAME}:${num(next)}.`, num(old), chain, forms, null)).toBe(1);
    expect(citationRepointOnly(before, `Owned by ${NAME}:${num(other)}.`, num(old), chain, forms, null)).toBeNull();
    // A lookup that cannot place the target (a walk out of steps) leaves the repoint unresolved.
    const exhausted = { has: () => null };
    expect(citationRepointOnly(before, `Owned by ${NAME}:${num(other)}.`, num(old), exhausted, forms, null)).toBe('unresolved');
    // Anything else changed is still not a repoint, whatever the lookup says.
    expect(citationRepointOnly(before, `Owned only by ${NAME}:${num(other)}.`, num(old), exhausted, forms, null)).toBeNull();
    db.close();
  });
});
