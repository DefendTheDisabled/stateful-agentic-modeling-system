/**
 * CP-stm-106 G1 / G2 interface ruling (Principal): when an edited update or supersede stores no vector, the
 * pending `embedding` note comes BEFORE CP-096's `content_edits` receipt, which stays the last output key.
 * On bdc0a00 the note followed the receipt (write/tools.ts update and supersede returns).
 */
import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { WriterProvider, writerDb } from '../fixtures/cp106-writer-fixture.js';
import { writeEntry, updateEntry, supersedeEntry } from '../../src/write/tools.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); resetEmbeddingHealthForTests(); });
const EDITS = [{ op: 'replace', old_text: 'Front one', new_text: 'Front two' }];

async function seeded(): Promise<{ db: Database; entryId: string }> {
  const db = writerDb(); opened.push(db);
  const out = await writeEntry(db, { type: 'observation', content: 'Front one of the G2 ordering fixture.', skip_audn: true }, null);
  return { db, entryId: out.entry_id! };
}
const noVector = () => { const p = new WriterProvider(); p.vector = null; return p; };

test('G2: edited update with a pending vector puts embedding before content_edits, receipt last', async () => {
  const { db, entryId } = await seeded();
  const out = await updateEntry(db, { entry_id: entryId, version: 1, content_edits: EDITS, reason: 'G2' } as never, noVector());
  const keys = Object.keys(JSON.parse(JSON.stringify(out)));
  expect(out.embedding?.status).toBe('pending');
  expect(keys.at(-1)).toBe('content_edits');
  expect(keys.indexOf('embedding')).toBe(keys.length - 2);
});

test('G2: edited supersede with a pending vector puts embedding before content_edits, receipt last', async () => {
  const { db, entryId } = await seeded();
  const out = await supersedeEntry(db, { entry_id: entryId, version: 1, content_edits: EDITS, reason: 'G2' } as never, noVector());
  const keys = Object.keys(JSON.parse(JSON.stringify(out)));
  expect(out.embedding?.status).toBe('pending');
  expect(keys.at(-1)).toBe('content_edits');
  expect(keys.indexOf('embedding')).toBe(keys.length - 2);
});

test('G2 CONTROL: a stored vector adds no note, and the receipt is still last', async () => {
  const { db, entryId } = await seeded();
  const out = await updateEntry(db, { entry_id: entryId, version: 1, content_edits: EDITS, reason: 'G2' } as never, new WriterProvider());
  const keys = Object.keys(JSON.parse(JSON.stringify(out)));
  expect('embedding' in out).toBe(false);
  expect(keys.at(-1)).toBe('content_edits');
});
