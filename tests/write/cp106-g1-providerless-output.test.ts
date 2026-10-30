/**
 * CP-stm-106 G1 R-2: a write with NO embedding producer keeps the pre-CP-106 result shape.
 *
 * CP-060's semantic executor writes with a null provider and its post-execution verifier pins the exact
 * core-output key sets (agent-identity.ts, "core-output evidence mismatch"). On bdc0a00 every such write
 * gained `embedding: {status:'pending', ...}`, so the CP-060 production command failed verification after
 * committing. The note still reports a requested vector that was not stored (confusable positive below).
 */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { WriterProvider, writerDb, status } from '../fixtures/cp106-writer-fixture.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); resetEmbeddingHealthForTests(); });
const fresh = () => { const db = writerDb(); opened.push(db); return db; };
const rowId = (db: Database, entryId: string) =>
  db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id=?').get(entryId)!.id;

test('R-2 DISCRIMINATING: create, content update and supersede with no producer add no embedding note; rows stay pending', async () => {
  const db = fresh();
  const created = await writeEntry(db, { type: 'observation', content: 'providerless create for G1', skip_audn: true }, null);
  expect(created.action).toBe('CREATE');
  expect('embedding' in created).toBe(false);
  expect(Object.keys(created).filter(k => k !== 'warnings').sort()).toEqual(['action', 'compact_summary_status', 'entry_id', 'similar_entry']);
  expect(status(db, 'vec_state_entries', rowId(db, created.entry_id!))).toBe('pending');

  const updated = await updateEntry(db, { entry_id: created.entry_id!, content: 'providerless update for G1', version: 1 }, null);
  expect('embedding' in updated).toBe(false);
  expect(status(db, 'vec_state_entries', rowId(db, created.entry_id!))).toBe('pending');

  const superseded = await supersedeEntry(db, { entry_id: created.entry_id!, new_content: 'providerless successor for G1', reason: 'G1 R-2 test' }, null);
  expect('embedding' in superseded).toBe(false);
  expect(Object.keys(superseded).filter(k => k !== 'warnings').sort())
    .toEqual(['compact_summary_status', 'new_entry_id', 'old_entry_id', 'old_entry_invalidated_at', 'successor_metadata']);
  expect(status(db, 'vec_state_entries', rowId(db, superseded.new_entry_id!))).toBe('pending');
});

test('R-2 CONFUSABLE POSITIVE: a supplied producer that returns no vector still gets the pending note', async () => {
  const db = fresh();
  const p = new WriterProvider(); p.vector = null;
  const created = await writeEntry(db, { type: 'observation', content: 'producer without a vector', skip_audn: true }, p);
  expect(created.embedding?.status).toBe('pending');
  expect(created.embedding?.reason).toBe('embedding_unavailable');
  const superseded = await supersedeEntry(db, { entry_id: created.entry_id!, new_content: 'producer successor without a vector', reason: 'G1 R-2 test' }, p);
  expect(superseded.embedding?.status).toBe('pending');
});
