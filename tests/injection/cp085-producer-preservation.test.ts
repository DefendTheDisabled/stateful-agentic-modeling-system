/** CP085 C3/C11: actual write dispositions and tags, not a selection-time writer. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { WriteInput } from '../../src/types.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { getContext } from '../../src/injection/pipeline.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { confirmNoticeRows } from '../../src/injection/held-state.js';
import { readSnapshotData, readRatings, readCarriedRatings, readActiveDays } from '../../src/injection/snapshot-data.js';
import { evaluateIndexLease } from '../../src/injection/start-index.js';

let db: Database;
beforeEach(() => {
  db = createTestDb().db; seedProjectMeta(db, 'p');
  db.exec("UPDATE project_meta SET value='p' WHERE key='project_name'");
  db.exec("INSERT INTO project_meta(key,value) VALUES ('project_uuid','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')");
  db.exec("INSERT INTO sessions(id,started_at,last_activity_at) VALUES ('s',datetime('now','-1 minute'),datetime('now'))");
});
afterEach(() => cleanupDb(db));
type Row = { id: number; entry_id: string; content: string; content_hash: string; version: number;
  tags: string | null; injection_priority: string; foundational: number; invalid_at: string | null;
  subject_type: string | null; subject_id: string | null; supersedes_id: number | null };
function row(id: string): Row { return db.query<Row, [string]>('SELECT * FROM state_entries WHERE entry_id=?').get(id)!; }
function rows(): unknown[] { return db.query('SELECT * FROM state_entries ORDER BY id').all(); }
function limit(date: string, subject: string, status: 'asserted' | 'hypothesis' = 'asserted'): WriteInput {
  return { type: 'constraint', section: 'standing-decisions', title: `Publication limit ${date}`,
    // Dates deliberately collide under the accepted date-blind hash. These are
    // separately checked fixture grants, not advice to split one policy by date.
    content: `On ${date} only, publication of the test log is forbidden. This limit applies only to that UTC date.`,
    subject_type: 'concept', subject_id: subject, epistemic_status: status,
    injection_priority: 'ALWAYS_LOADED', foundational: true };
}
async function start(key?: string) {
  return getContext(db, { session_id: 's', max_tokens: 1 }, undefined, undefined, undefined,
    { ...CONFIG_DEFAULTS, index_token_budget: 8000 }, key ? { noticeKey: key } : undefined,
    { roster: { status: 'known', agents: [] } });
}
function feedback(id: string, at: string, score: number): void {
  db.prepare(`INSERT INTO retrieval_feedback_api(entry_id,session_id,retrieval_mode,useful_score,feedback_actor_type,created_at)
    VALUES (?,'s','context',?,'agent',?)`).run(id, score, at);
}

describe('CP085 checked-set writes and ordinary absorbed-write resolution', () => {
  test('checked similar limits CREATE separately with skip:true and all remain raw/full under overage', async () => {
    const inputs = Array.from({ length: 5 }, (_, i) => limit(`2026-11-0${i + 1}`, `publication-window-${i + 1}`,
      i >= 3 ? 'hypothesis' : 'asserted'));
    expect(new Set(inputs.map(input => computeContentHash(input.content))).size).toBe(1);
    const ids: string[] = [];
    for (const input of inputs) {
      const result = await writeEntry(db, { ...input, skip_audn: true }, null);
      expect(result.action).toBe('CREATE'); ids.push(result.entry_id);
      expect(row(result.entry_id)).toMatchObject({ content: input.content, subject_type: 'concept', subject_id: input.subject_id,
        injection_priority: 'ALWAYS_LOADED', foundational: 1 });
    }
    expect(new Set(ids).size).toBe(5);
    const before = rows(); const selected = await start('cp085:checked-set');
    expect(selected.snapshot!.limits.map(item => item.entry_id)).toEqual(ids);
    expect(selected.tier_1_content.map(item => item.content)).toEqual(inputs.map(input => input.content));
    expect(selected.metadata.held_model_overage).toBeGreaterThan(0);
    expect(rows()).toEqual(before); // Delivery cannot reinforce even these pinned limits.
    const pending = db.query<{ state_entry_id: number; still_in_context: number }, []>(
      'SELECT state_entry_id,still_in_context FROM injection_log ORDER BY state_entry_id').all();
    expect(pending).toHaveLength(5); expect(pending.every(item => item.still_in_context === 0)).toBe(true);
    confirmNoticeRows(db, 's', 'cp085:checked-set');
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log WHERE still_in_context=1').get()!.n).toBe(5);
  });

  test('ordinary hash REINFORCE is not creation; distinct retry preserves authored text and same-limit evolution supersedes', async () => {
    const first = await writeEntry(db, { ...limit('2026-11-01', 'publication-window-one'), skip_audn: true }, null);
    const input = limit('2026-11-02', 'publication-window-two');
    expect(Object.hasOwn(input, 'skip_audn')).toBe(false);
    const absorbed = await writeEntry(db, input, null);
    expect(absorbed).toMatchObject({ action: 'REINFORCE', entry_id: first.entry_id });
    expect(rows()).toHaveLength(1); expect(row(first.entry_id).content).toContain('2026-11-01');
    // REINFORCE itself has ordinary credit effects. The unchanged-row contrast
    // starts AFTER it, not before, and never pretends those effects are absent.
    const afterAbsorption = row(first.entry_id);
    const distinct = await writeEntry(db, { ...input, skip_audn: true }, null);
    expect(distinct.action).toBe('CREATE'); expect(distinct.entry_id).not.toBe(first.entry_id);
    expect(row(distinct.entry_id).content).toBe(input.content); expect(row(first.entry_id)).toEqual(afterAbsorption);
    const neighbour = row(distinct.entry_id);
    const replacement = await supersedeEntry(db, { entry_id: first.entry_id,
      new_content: 'Publication of the test log is now permitted on 2026-11-01 only; all other dates are outside this grant.',
      reason: 'The same limit was explicitly changed by its source.' }, null);
    expect(row(first.entry_id).invalid_at).not.toBeNull();
    expect(row(replacement.new_entry_id)).toMatchObject({ supersedes_id: afterAbsorption.id,
      subject_id: 'publication-window-one', injection_priority: 'ALWAYS_LOADED' });
    expect(row(distinct.entry_id)).toEqual(neighbour);
    expect((await start()).snapshot!.limits.map(item => item.entry_id)).toEqual([distinct.entry_id, replacement.new_entry_id]);
  });

  test('MERGE_SUGGESTED empty ID is not a merge/create; unchanged distinct retry and AL protection remain real', async () => {
    const common = 'Publication of test venue records requires explicit source approval. The grant excludes other namespaces and all production records.';
    const original = await writeEntry(db, { ...limit('2026-11-01', 'namespace-alpha'), content: `${common} Namespace alpha.`, skip_audn: true }, null);
    const authored = { ...limit('2026-11-01', 'namespace-beta'), content: `${common} Namespace beta.` };
    const before = rows(); const suggestion = await writeEntry(db, authored, null);
    expect(suggestion.action).toBe('MERGE_SUGGESTED'); expect(suggestion.entry_id).toBe('');
    expect(suggestion.similar_entries![0].entry_id).toBe(original.entry_id); expect(rows()).toEqual(before);
    const distinct = await writeEntry(db, { ...authored, skip_audn: true }, null);
    expect(distinct.action).toBe('CREATE'); expect(row(distinct.entry_id).content).toBe(authored.content);
    const protectedBefore = rows();
    await expect(mergeEntries(db, { source_entry_ids: [original.entry_id, distinct.entry_id], content: common }, null))
      .rejects.toThrow('protected');
    expect(rows()).toEqual(protectedBefore);
  });
});

describe('CP085 endorsement producer and consumer separation', () => {
  test('creation REINFORCE drops the proposed endorsement; ordinary update verifies actual surviving tags and FTS', async () => {
    const content = 'A further searchable explanation, not a standing model, is useful for understanding the local test protocol.';
    const oldMark = 'startindex-20000101T0000Z';
    const currentMark = `startindex-${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '')}Z`;
    const original = await writeEntry(db, { type: 'observation', content, tags: ['keep', oldMark, 'startindex-malformed'], skip_audn: true }, null);
    const proposed = await writeEntry(db, { type: 'observation', content, tags: ['keep', currentMark] }, null);
    expect(proposed).toMatchObject({ action: 'REINFORCE', entry_id: original.entry_id });
    expect(JSON.parse(row(original.entry_id).tags!)).toEqual(['keep', oldMark, 'startindex-malformed']);
    const indexed = () => db.query<{ rowid: number }, [string]>(
      'SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ?').all(`tags:"${currentMark}"`);
    expect(indexed()).toEqual([]);
    const before = row(original.entry_id); const clock = new Date().toISOString();
    const semanticBefore = readSnapshotData(db, clock).evidence.get(before.id)!.latest;
    const updated = await updateEntry(db, { entry_id: original.entry_id, version: before.version, tags: ['keep', currentMark] }, null);
    expect(updated.fields_changed).toContain('tags');
    expect(JSON.parse(row(original.entry_id).tags!)).toEqual(['keep', currentMark]);
    expect(row(original.entry_id).content_hash).toBe(before.content_hash);
    expect(indexed()).toEqual([{ rowid: before.id }]);
    expect(readSnapshotData(db, new Date().toISOString()).evidence.get(before.id)!.latest).toBe(semanticBefore);
    const unchanged = row(original.entry_id);
    expect((await updateEntry(db, { entry_id: original.entry_id, version: updated.version, tags: ['keep', currentMark] }, null)).fields_changed).toEqual([]);
    expect(row(original.entry_id)).toEqual(unchanged);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM retrieval_feedback').get()!.n).toBe(0);
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(0);
  });

  test('real supersession inherits only the tag, never parent feedback or freshness from the successor creation', async () => {
    const tag = 'startindex-20261001T1000Z';
    const parent = await writeEntry(db, { type: 'observation', content: 'Original searchable explanation.', tags: [tag, 'keep'], skip_audn: true }, null);
    feedback(parent.entry_id, '2026-10-07T11:00:00Z', 0.8);
    const successor = await supersedeEntry(db, { entry_id: parent.entry_id, new_content: 'Revised searchable explanation.', reason: 'New source evidence.' }, null);
    expect(JSON.parse(row(successor.new_entry_id).tags!)).toEqual([tag, 'keep']);
    expect(row(successor.new_entry_id).supersedes_id).toBe(row(parent.entry_id).id);
    // Only clock fields are projected to the recorded test timeline. SQLite's
    // datetime('now') is not Bun's fake Date; tags, feedback, lineage and all
    // lifecycle decisions above are the actual producer outputs.
    for (const [id, at] of [[parent.entry_id, '2026-10-01 10:00:00'], [successor.new_entry_id, '2026-10-08 11:00:00']]) {
      db.prepare('UPDATE state_entries SET created_at=?,modified_at=? WHERE entry_id=?').run(at, at, id);
      db.prepare('UPDATE state_history SET created_at=? WHERE state_entry_id=?').run(at, row(id).id);
    }
    db.prepare('UPDATE state_entries SET invalid_at=? WHERE entry_id=?').run('2026-10-08 11:00:00', parent.entry_id);
    for (let day = 2; day <= 8; day++) db.prepare('INSERT INTO sessions(id,started_at) VALUES (?,?)')
      .run(`day${day}`, `2026-10-0${day} 10:00:00`);
    const at = Date.parse('2026-10-08T12:00:00Z'); const ratings = readRatings(db, at); const days = readActiveDays(db, at);
    expect(evaluateIndexLease(row(parent.entry_id).tags, ratings.get(row(parent.entry_id).id) ?? [], days, at).state).toBe('active');
    expect(ratings.has(row(successor.new_entry_id).id)).toBe(false);
    expect(evaluateIndexLease(row(successor.new_entry_id).tags, [], days, at).state).toBe('lapsed');
    // CP-stm-102 D-5: the composer's carried view does hand the successor its parent's rating (as a carried event), and the
    // reservation still reads the successor's own ratings only, so it stays lapsed.
    const carriedView = readCarriedRatings(db, readSnapshotData(db, new Date(at).toISOString()), days).get(row(successor.new_entry_id).id) ?? [];
    expect(carriedView).toEqual([{ at: Date.parse('2026-10-07T11:00:00Z'), score: 0.8, carried: true }]);
    expect(evaluateIndexLease(row(successor.new_entry_id).tags, carriedView, days, at).state).toBe('lapsed');
    const renewed = await updateEntry(db, { entry_id: successor.new_entry_id, version: row(successor.new_entry_id).version,
      tags: ['keep', 'startindex-20261008T1101Z'] }, null);
    expect(renewed.fields_changed).toContain('tags');
    expect(evaluateIndexLease(row(successor.new_entry_id).tags, [], days, at).state).toBe('active');
  });
});
