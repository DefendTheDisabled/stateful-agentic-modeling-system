/** CP-stm-089 §8 test 9: in-transaction validity guards G1–G3 (C3), by interleaving a competing write at the embedding await. */
import { test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { EntrySupersededError, ValidationError, VersionConflictError } from '../../src/errors.js';
import { CONFIDENCE_CONTRADICTION_FACTOR } from '../../src/constants.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { fixture, seed, body, snapshot, tools, ctx, vector, longContent } from '../fixtures/cp084.js';

let db: Database;
beforeEach(() => { db = fixture().db; });
afterEach(() => db.close());

/** An embedding provider that, the first time it is awaited, runs `competitor` to completion; `after` captures state then. */
function interleaving(competitor: () => Promise<unknown>): { provider: EmbeddingProvider; after: () => string } {
  let ran = false; let captured = '';
  const v = vector();
  const provider: EmbeddingProvider = {
    dimensions: 768, modelId: 'interleaving-fixture',
    async embedDocument() {
      if (!ran) { ran = true; await competitor(); captured = snapshot(db); }
      return v;
    },
    async embedQuery() { return v; },
  };
  return { provider, after: () => captured };
}
const successors = (id: string) => db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM state_entries WHERE supersedes_id = ?').get(body(db, id).id)!.n;
const sequence = () => db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='entry_sequence'").get()!.value;

test('[CHANGE T9] supersede vs supersede: the second is refused ENTRY_SUPERSEDED and leaves nothing behind', async () => {
  const id = seed(db, 1);
  let first = '';
  const { provider, after } = interleaving(async () => {
    first = (await supersedeEntry(db, { entry_id: id, new_content: 'The first successor.', reason: 'First' }, null)).new_entry_id;
  });
  const refused = supersedeEntry(db, { entry_id: id, new_content: 'The second successor.', reason: 'Second' }, provider);
  await expect(refused).rejects.toBeInstanceOf(EntrySupersededError);
  await expect(refused).rejects.toMatchObject({ entry_id: id, superseded_by: first, superseded_via: 'supersede' });
  expect(successors(id)).toBe(1);
  // FTS, history, audit, lineage, counters, coverage and vectors are exactly as the first call left them.
  expect(snapshot(db)).toBe(after());
});
test('[CHANGE T9] merge vs supersede on a shared source: the merge is refused and no merged entry is written', async () => {
  const a = seed(db, 1); const b = seed(db, 2);
  const { provider, after } = interleaving(() => supersedeEntry(db, { entry_id: a, new_content: 'A successor to source a.', reason: 'Changed' }, null));
  const before = sequence();
  const refused = mergeEntries(db, { source_entry_ids: [a, b], content: 'The merged body.' }, provider);
  await expect(refused).rejects.toBeInstanceOf(ValidationError);
  await expect(refused).rejects.toThrow(`Entry already invalidated: ${a}`);
  expect(Number(sequence())).toBe(Number(before) + 1); // only the competing supersede issued a number
  expect(body(db, b).invalid_at).toBeNull();
  expect(snapshot(db)).toBe(after());
});
test('[CHANGE T9] update vs update at the same version: VERSION_CONFLICT with the pre-check message and current_version', async () => {
  const id = seed(db, 1);
  const { provider } = interleaving(() => updateEntry(db, { entry_id: id, version: 1, content: `${longContent} First writer.` }, null));
  const wrapped = JSON.parse(await tools(db, { embeddingProvider: provider }).sams_update.execute(
    { entry_id: id, version: 1, content: `${longContent} Second writer.` }, ctx));
  const precheck = JSON.parse(await tools(db).sams_update.execute({ entry_id: id, version: 1, content: 'A late third writer.' }, ctx));
  expect(precheck).toEqual({ error: `VERSION_CONFLICT: Expected version 1, found version 2 for entry ${id}. Re-read entry and retry.`, code: 'VERSION_CONFLICT', current_version: 2 });
  expect(wrapped).toEqual(precheck);
  expect(body(db, id).content).toBe(`${longContent} First writer.`);
  expect(body(db, id).version).toBe(2);
  const direct = updateEntry(db, { entry_id: id, version: 2, content: `${longContent} Direct.` },
    interleaving(() => updateEntry(db, { entry_id: id, version: 2, title: 'Competing title' }, null)).provider);
  await expect(direct).rejects.toBeInstanceOf(VersionConflictError);
  await expect(direct).rejects.toMatchObject({ expected_version: 2, actual_version: 3 });
});
test('[CHANGE T9] update vs supersede: the update is refused ENTRY_SUPERSEDED and the trigger is restored', async () => {
  const id = seed(db, 1);
  let successor = '';
  const { provider, after } = interleaving(async () => {
    successor = (await supersedeEntry(db, { entry_id: id, new_content: 'A successor.', reason: 'Changed' }, null)).new_entry_id;
  });
  const refused = updateEntry(db, { entry_id: id, version: 1, content: `${longContent} Late edit.` }, provider);
  await expect(refused).rejects.toBeInstanceOf(EntrySupersededError);
  await expect(refused).rejects.toMatchObject({ superseded_by: successor });
  expect(snapshot(db)).toBe(after());
  expect(db.query("SELECT name FROM sqlite_master WHERE type='trigger' AND name='state_entries_fts_update'").get()).toBeTruthy();
});

// ─── Characterization: the residuals the narrowed promise documents (CP §3, §4.2 P3) ──────
test('[PRESERVE T9 residual] update then supersede: the supersede succeeds and its successor carries pre-update inherited fields', async () => {
  const id = seed(db, 1, { title: 'Before title' });
  const { provider } = interleaving(() => updateEntry(db, { entry_id: id, version: 1, title: 'After title' }, null));
  const result = await supersedeEntry(db, { entry_id: id, new_content: 'A successor.', reason: 'Changed' }, provider);
  expect(body(db, id).title).toBe('After title');
  expect(body(db, result.new_entry_id).title).toBe('Before title');
});
test('[PRESERVE T9 residual] a pin or preserve_until set during the merge await is not detected', async () => {
  const a = seed(db, 1); const b = seed(db, 2);
  const { provider } = interleaving(async () => {
    await updateEntry(db, { entry_id: a, version: 1, injection_priority: 'ALWAYS_LOADED' }, null);
    await updateEntry(db, { entry_id: b, version: 1, preserve_until: '2099-01-01' }, null);
  });
  const result = await mergeEntries(db, { source_entry_ids: [a, b], content: 'The merged body.' }, provider);
  expect(body(db, result.new_entry_id)).toBeTruthy();
  expect(body(db, a).invalid_at).not.toBeNull(); expect(body(db, b).invalid_at).not.toBeNull();
});
test('[PRESERVE T9 residual] an old-build-style unguarded statement after a guarded supersede still rewrites the retired row', async () => {
  const id = seed(db, 1, { confidence: 0.8 });
  await supersedeEntry(db, { entry_id: id, new_content: 'A successor.', reason: 'Changed' }, null);
  const retired = body(db, id);
  expect(retired.confidence).toBeCloseTo(0.8 * CONFIDENCE_CONTRADICTION_FACTOR, 10);
  db.run(`UPDATE state_entries SET invalid_at = datetime('now'), injection_priority = 'ARCHIVE', epistemic_status = 'superseded',
          confidence = confidence * ?, confidence_source = 'bayesian' WHERE id = ?`, [CONFIDENCE_CONTRADICTION_FACTOR, retired.id]);
  expect(body(db, id).confidence).toBeCloseTo(0.8 * CONFIDENCE_CONTRADICTION_FACTOR ** 2, 10);
});
test('[PRESERVE T9] non-overlapping writes are unchanged by the guards', async () => {
  const id = seed(db, 1);
  const updated = await updateEntry(db, { entry_id: id, version: 1, content: `${longContent} Edit.` }, null);
  expect(updated.version).toBe(2);
  const superseded = await supersedeEntry(db, { entry_id: id, new_content: 'A successor.', reason: 'Changed' }, null);
  expect(body(db, superseded.new_entry_id).supersedes_id).toBe(body(db, id).id);
  const a = seed(db, 3); const b = seed(db, 4);
  const merged = await mergeEntries(db, { source_entry_ids: [a, b], content: 'Merged.' }, null);
  expect(merged.source_entries_invalidated).toEqual([a, b]);
});
