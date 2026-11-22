/**
 * CP-stm-091 — complete change history (§8: T1–T7, T10–T12, T11-x, T14–T22).
 *
 * "Reconstruct" starts from the current row and undoes every history row above a recorded boundary, newest
 * first, with a reference decoder written here, independently of production. It must equal a snapshot taken
 * at the boundary on every field of an expected policy enumerated in this file (checked against PRAGMA
 * table_info, not imported from src/write/history.ts). Each positive case has a confusable negative.
 *
 * This file imports only APIs that also exist at SAMS 14a59be, so it can be run there as calibration: the
 * summary, retirement, REINFORCE, validation and stale-read cases must fail on that build.
 * Author: Partner-Opus 2026-10-19T15:05-05:00 (ses_eae5758c2ffe5Tn7J1JtWB2Wh9)
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { executeSamsSQL, executeMaintenanceSQL, getState } from '../../src/read/tools.js';
import { buildSearchReplay } from '../../src/read/search-replay.js';
import { composeSessionStart } from '../../src/injection/snapshot.js';
import { formatStateBlock } from '../../src/injection/formatting.js';
import { checkCriticalEntries } from '../../src/activation/stimulus.js';
import { federationFixture, meta, OTHER, seed, UUID } from '../fixtures/cp084.js';
import type { SessionContext, WriteInput } from '../../src/types.js';

// ─── Independent field policy and reference decoder ─────────────────────────
const EXPECTED_POLICY = [
  'type', 'section', 'title', 'content', 'compact_summary', 'valid_at', 'invalid_at', 'expired_at',
  'subject_type', 'subject_id', 'epistemic_status', 'foundational', 'confidence', 'confidence_source',
  'merge_generation', 'injection_priority', 'supersedes_id', 'supersession_reason', 'preserve_until',
  'tags', 'triggers', 'metadata', 'actor_type', 'actor_id', 'executor_session_id', 'director_session_id',
];
const BOOKKEEPING = [
  'id', 'entry_id', 'created_at', 'estimated_tokens', 'content_hash', 'embedding_status', 'version', 'modified_at',
  'times_derived', 'created_session_index', 'storage_strength', 'retrieval_strength', 'access_count', 'last_accessed_at',
  'access_utility_sum', 'twu', 'twem', 'last_twu_session_index', 'last_useful_accessed_at', 'avg_access_spacing_days',
  'avg_useful_spacing_days', 'negative_feedback_count', 'last_useful_accessed_session_index', 'avg_session_gap',
];
const NULLABLE = new Set(['title', 'section', 'compact_summary', 'valid_at', 'invalid_at', 'expired_at', 'subject_type',
  'subject_id', 'preserve_until', 'tags', 'triggers', 'metadata', 'actor_id', 'executor_session_id', 'director_session_id',
  'supersedes_id', 'supersession_reason']);
const NUMERIC = new Set(['confidence', 'foundational', 'merge_generation', 'supersedes_id']);
function decode(field: string, value: string | null): unknown {
  if (value === null) return null;
  if (NULLABLE.has(field) && value === 'null') return null;
  if (NUMERIC.has(field)) return Number(value);
  return value;
}

let db: Database;
beforeEach(() => { db = createTestDb().db; seedProjectMeta(db); });
afterEach(() => cleanupDb(db));

const LONG = (word: string) => `${word} `.repeat(4) + `An evidenced statement about ${word} and its qualifications. `.repeat(8);
const rowId = (entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
const boundary = () => db.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM state_history').get()!.id;
const snapshot = (id: number) => db.query<Record<string, unknown>, [number]>(
  `SELECT ${EXPECTED_POLICY.join(', ')} FROM state_entries WHERE id = ?`).get(id)!;
function reconstruct(id: number, after: number): Record<string, unknown> {
  const state = { ...snapshot(id) };
  const rows = db.query<{ field_changed: string; old_value: string | null }, [number, number]>(
    'SELECT field_changed, old_value FROM state_history WHERE state_entry_id = ? AND id > ? ORDER BY id DESC').all(id, after);
  for (const row of rows) if (EXPECTED_POLICY.includes(row.field_changed)) state[row.field_changed] = decode(row.field_changed, row.old_value);
  return state;
}
type Row = { id: number; field_changed: string; old_value: string | null; new_value: string; change_reason: string | null; created_at: string };
const rowsAfter = (id: number, after: number) => db.query<Row, [number, number]>(
  'SELECT id, field_changed, old_value, new_value, change_reason, created_at FROM state_history WHERE state_entry_id = ? AND id > ? ORDER BY id').all(id, after);
const fieldsAfter = (id: number, after: number) => rowsAfter(id, after).map(row => row.field_changed);
async function create(fields: Partial<WriteInput> = {}): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', content: LONG('alpha'), skip_audn: true, ...fields } as WriteInput, null);
  return out.entry_id;
}
const version = (entryId: string) => db.query<{ version: number }, [string]>('SELECT version FROM state_entries WHERE entry_id = ?').get(entryId)!.version;

/** A provider whose next document embedding first runs a hook: a write that lands during a writer's embedding wait. */
class HookProvider extends MockEmbeddingProvider {
  hook: (() => unknown) | null = null;
  override async embedDocument(text: string): Promise<Float32Array | null> {
    const hook = this.hook; this.hook = null;
    if (hook) await hook();
    return super.embedDocument(text);
  }
}

test('policy lists are complete and disjoint against PRAGMA table_info', () => {
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(state_entries)').all().map(c => c.name).sort();
  expect([...EXPECTED_POLICY, ...BOOKKEEPING].sort()).toEqual(columns);
  expect(new Set([...EXPECTED_POLICY, ...BOOKKEEPING]).size).toBe(columns.length);
});

describe('T1–T4 sams_update journals the summary and metadata a content edit rewrites', () => {
  test('T1 short new content (passthrough): content, summary and metadata restored', async () => {
    const id = await create({ compact_summary: 'Alpha summary, valid and short.' });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await updateEntry(db, { entry_id: id, version: 1, content: 'Short replacement content.', reason: 'T1' }, null);
    expect(out.fields_changed).toEqual(['content', 'compact_summary']);
    expect(fieldsAfter(row, b)).toEqual(['content', 'compact_summary', 'metadata']);
    expect(reconstruct(row, b)).toEqual(snap);
    expect(out.history_id).toBe(rowsAfter(row, b)[0].id);
  });
  test('T1 negative: a title-only edit writes one title row and no summary or metadata row', async () => {
    const id = await create({ compact_summary: 'Alpha summary, valid and short.' });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await updateEntry(db, { entry_id: id, version: 1, title: 'Renamed' }, null);
    expect(out.fields_changed).toEqual(['title']);
    expect(fieldsAfter(row, b)).toEqual(['title']);
    expect(reconstruct(row, b)).toEqual(snap);
  });

  test('T2 valid caller summary: the old summary is restored', async () => {
    const id = await create({ compact_summary: 'Alpha summary, valid and short.' });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await updateEntry(db, { entry_id: id, version: 1, content: LONG('beta'), compact_summary: 'Beta summary, valid and short.' }, null);
    expect(out.fields_changed).toEqual(['content', 'compact_summary']);
    expect(fieldsAfter(row, b)).toEqual(['content', 'compact_summary']); // source stays agent_generated
    expect(reconstruct(row, b)).toEqual(snap);
  });
  test('T2 negative: an identical summary with the source already agent_generated writes only content', async () => {
    const id = await create({ compact_summary: 'Alpha summary, valid and short.' });
    const row = rowId(id); const b = boundary();
    const out = await updateEntry(db, { entry_id: id, version: 1, content: LONG('gamma'), compact_summary: 'Alpha summary, valid and short.' }, null);
    expect(out.fields_changed).toEqual(['content']);
    expect(fieldsAfter(row, b)).toEqual(['content']);
  });

  test('T2b source-only metadata flip: content equal to the stored summary changes only the source', async () => {
    const summary = 'Alpha summary, valid and short.';
    const id = await create({ compact_summary: summary });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await updateEntry(db, { entry_id: id, version: 1, content: summary }, null);
    expect(out.fields_changed).toEqual(['content']);
    expect(fieldsAfter(row, b)).toEqual(['content', 'metadata']);
    expect(JSON.parse(String(snapshot(row).metadata)).compact_summary_source).toBe('content_passthrough');
    expect(reconstruct(row, b)).toEqual(snap);
  });

  test('T3 invalid caller summary (extractive): the old summary and source are restored', async () => {
    const id = await create({ compact_summary: 'Alpha summary, valid and short.' });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await updateEntry(db, { entry_id: id, version: 1, content: LONG('delta'), compact_summary: 'x' }, null);
    expect(out.fields_changed).toEqual(['content', 'compact_summary']);
    expect(fieldsAfter(row, b)).toEqual(['content', 'compact_summary', 'metadata']);
    expect(reconstruct(row, b)).toEqual(snap);
  });

  test('T4 summary-only, extractive to agent: summary and metadata rows', async () => {
    const id = await create();
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    await updateEntry(db, { entry_id: id, version: 1, compact_summary: 'Agent summary one, valid.' }, null);
    expect(fieldsAfter(row, b)).toEqual(['compact_summary', 'metadata']);
    expect(reconstruct(row, b)).toEqual(snap);
  });
  test('T4 negative: agent to agent writes the summary row only', async () => {
    const id = await create({ compact_summary: 'Agent summary one, valid.' });
    const row = rowId(id); const b = boundary();
    await updateEntry(db, { entry_id: id, version: 1, compact_summary: 'Agent summary two, valid.' }, null);
    expect(fieldsAfter(row, b)).toEqual(['compact_summary']);
  });
});

describe('T5–T6 retirement rows', () => {
  test('T5 supersede of an ALWAYS_LOADED entry: six rows in order, one time with the successor creation row', async () => {
    const id = await create({ injection_priority: 'ALWAYS_LOADED', confidence: 0.8, confidence_source: 'explicit' });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await supersedeEntry(db, { entry_id: id, new_content: LONG('successor'), reason: 'T5 reason' }, null);
    const rows = rowsAfter(row, b);
    expect(rows.map(r => r.field_changed)).toEqual(['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority', 'confidence', 'confidence_source']);
    expect(rows.map(r => r.change_reason)).toEqual(['T5 reason', ...Array(5).fill(`superseded by ${out.new_entry_id}`)]);
    expect(rows.find(r => r.field_changed === 'confidence')).toMatchObject({ old_value: '0.8', new_value: '0.4' });
    const creation = rowsAfter(rowId(out.new_entry_id), 0);
    expect(creation.map(r => r.field_changed)).toEqual(['content']);
    expect(new Set([...rows, ...creation].map(r => r.created_at)).size).toBe(1);
    expect(reconstruct(row, b)).toEqual(snap);
  });
  test('T5 negative: an entry already ARCHIVE, bayesian and superseded writes invalid_at, expired_at and confidence only', async () => {
    const id = await create();
    db.query("UPDATE state_entries SET injection_priority = 'ARCHIVE', confidence_source = 'bayesian', epistemic_status = 'superseded' WHERE entry_id = ?").run(id);
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    await supersedeEntry(db, { entry_id: id, new_content: LONG('successor'), reason: 'T5 negative' }, null);
    expect(fieldsAfter(row, b)).toEqual(['invalid_at', 'expired_at', 'confidence']);
    expect(reconstruct(row, b)).toEqual(snap);
  });

  // CP-stm-091 C7: keep the governed history cases independently of the retired CP-060 operator.
  const ordinaryFields = ['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority', 'confidence', 'confidence_source'];
  const variants = [
    { name: 'ordinary predecessor', setup: null, fields: ordinaryFields },
    { name: 'bayesian source', setup: "confidence_source = 'bayesian'", fields: ordinaryFields.slice(0, 5) },
    { name: 'zero confidence', setup: 'confidence = 0', fields: ordinaryFields.filter(f => f !== 'confidence') },
    { name: 'already ARCHIVE', setup: "injection_priority = 'ARCHIVE'", fields: ordinaryFields.filter(f => f !== 'injection_priority') },
    { name: 'already superseded status with no invalid_at', setup: "epistemic_status = 'superseded'", fields: ordinaryFields.slice(1) },
  ];
  for (const { name, setup, fields } of variants) {
    test(`C7 predecessor history (${name}) and a tags-only successor follow-up`, async () => {
      const id = await create({ type: 'agent_state', injection_priority: 'SEARCH_AVAILABLE',
        confidence: 0.9, confidence_source: 'explicit' });
      if (setup) db.query(`UPDATE state_entries SET ${setup} WHERE entry_id = ?`).run(id);
      const row = rowId(id); const b = boundary(); const snap = snapshot(row);
      const out = await supersedeEntry(db, { entry_id: id, new_content: LONG('successor'), reason: 'C7 reason' }, null);
      const next = rowId(out.new_entry_id);
      const retired = rowsAfter(row, b);
      expect(retired.map(r => r.field_changed)).toEqual(fields);
      expect(retired.map(r => r.change_reason)).toEqual(fields.map(field => field === 'epistemic_status'
        ? 'C7 reason' : `superseded by ${out.new_entry_id}`));
      if (fields.includes('confidence')) {
        expect(retired.find(r => r.field_changed === 'confidence')).toMatchObject({ old_value: '0.9', new_value: '0.45' });
      }
      expect(reconstruct(row, b)).toEqual(snap);
      expect(rowsAfter(next, b)).toEqual([expect.objectContaining({ field_changed: 'content', old_value: null })]);
      const afterSupersede = boundary();
      await updateEntry(db, { entry_id: out.new_entry_id, version: 1, tags: ['follow-up'], reason: 'C7 follow-up' }, null);
      expect(rowsAfter(row, b)).toEqual(retired);
      expect(fieldsAfter(next, afterSupersede)).toEqual(['tags']);
      expect(db.query('SELECT COUNT(*) AS n FROM state_history WHERE id > ?').get(b)).toEqual({ n: fields.length + 2 });
    });
  }

  test('T6 merge: each source gets status, times and priority rows, no confidence row, at the merged creation time', async () => {
    const a = await create({ content: LONG('mergeone') }); const c = await create({ content: LONG('mergetwo') });
    const rows = [rowId(a), rowId(c)]; const b = boundary(); const snaps = rows.map(snapshot);
    const out = await mergeEntries(db, { source_entry_ids: [a, c], content: LONG('merged') }, null);
    const all: Row[] = [];
    for (const [index, row] of rows.entries()) {
      const journaled = rowsAfter(row, b);
      expect(journaled.map(r => r.field_changed)).toEqual(['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority']);
      expect(new Set(journaled.map(r => r.change_reason))).toEqual(new Set([`merged into ${out.new_entry_id}`]));
      expect(reconstruct(row, b)).toEqual(snaps[index]);
      all.push(...journaled);
    }
    all.push(...rowsAfter(rowId(out.new_entry_id), 0));
    expect(new Set(all.map(r => r.created_at)).size).toBe(1);
  });
  test('T6 negative: a source already ARCHIVE gets no priority row', async () => {
    const a = await create({ content: LONG('mergeone') }); const c = await create({ content: LONG('mergetwo') });
    db.query("UPDATE state_entries SET injection_priority = 'ARCHIVE' WHERE entry_id = ?").run(a);
    const b = boundary();
    await mergeEntries(db, { source_entry_ids: [a, c], content: LONG('merged') }, null);
    expect(fieldsAfter(rowId(a), b)).toEqual(['epistemic_status', 'invalid_at', 'expired_at']);
    expect(fieldsAfter(rowId(c), b)).toEqual(['epistemic_status', 'invalid_at', 'expired_at', 'injection_priority']);
  });
});

describe('T7 REINFORCE journals confidence and its source', () => {
  test('T7a exact-hash fast path; a second REINFORCE writes the confidence row only', async () => {
    const id = await create({ content: LONG('reinforce'), skip_audn: false });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    const out = await writeEntry(db, { type: 'observation', content: LONG('reinforce') }, null);
    expect(out.action).toBe('REINFORCE');
    const rows = rowsAfter(row, b);
    expect(rows.map(r => r.field_changed)).toEqual(['confidence', 'confidence_source']);
    expect(new Set(rows.map(r => r.change_reason))).toEqual(new Set(['Exact content hash match (SHA-256)']));
    expect(reconstruct(row, b)).toEqual(snap);
    const b2 = boundary();
    await writeEntry(db, { type: 'observation', content: LONG('reinforce') }, null);
    expect(fieldsAfter(row, b2)).toEqual(['confidence']);
  });
  test('T7b post-embedding exact-hash recheck: an identical entry written during the wait is reinforced', async () => {
    const provider = new HookProvider();
    let twin = '';
    provider.hook = async () => { twin = (await writeEntry(db, { type: 'observation', content: LONG('racing'), skip_audn: true }, null)).entry_id; };
    const b = boundary();
    const out = await writeEntry(db, { type: 'observation', content: LONG('racing') }, provider);
    expect(out.action).toBe('REINFORCE');
    expect(out.entry_id).toBe(twin);
    expect(fieldsAfter(rowId(twin), b)).toEqual(['content', 'confidence', 'confidence_source']);
  });
  test('T7 negative: a high-similarity, non-identical write is MERGE_SUGGESTED and journals nothing', async () => {
    const id = await create({ content: 'alpha beta gamma delta epsilon zeta eta theta iota kappa', skip_audn: false });
    const row = rowId(id); const b = boundary(); const before = snapshot(row);
    const out = await writeEntry(db, { type: 'observation', content: 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda' }, null);
    expect(out.action).toBe('MERGE_SUGGESTED');
    expect(rowsAfter(row, b)).toEqual([]);
    expect(snapshot(row)).toEqual(before);
  });
});

describe('T8 validation finding through validation_findings_api', () => {
  const insert = (entryId: string, severity: string, findingId: string) => executeSamsSQL(db, db, {
    mode: 'write', write_tables: ['validation_findings_api'], reason: 'T8 finding',
    query: 'INSERT INTO validation_findings_api (finding_id, entry_id, session_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?, ?)',
    params: [findingId, entryId, 'ses-t8', 'factual_error', severity, 'open'],
  });
  test('critical: confidence and source rows with the validation reason; reconstruction exact', async () => {
    const id = await create({ confidence: 0.8, confidence_source: 'explicit' });
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    insert(id, 'critical', 'f-critical');
    const rows = rowsAfter(row, b);
    expect(rows.map(r => r.field_changed)).toEqual(['confidence', 'confidence_source']);
    expect(new Set(rows.map(r => r.change_reason))).toEqual(new Set(['[VALIDATION_FINDING] severity critical']));
    expect(reconstruct(row, b)).toEqual(snap);
  });
  test('negative: severity low changes nothing and writes no row', async () => {
    const id = await create({ confidence: 0.8 });
    const row = rowId(id); const b = boundary(); const before = snapshot(row);
    insert(id, 'low', 'f-low');
    expect(rowsAfter(row, b)).toEqual([]);
    expect(snapshot(row)).toEqual(before);
  });
  test('exact int64 target (audit I2): journaled on the exact row above MAX_SAFE_INTEGER, never on its rounded sibling', () => {
    const exact = 9007199254740993n; const sibling = 9007199254740992n; // Number(exact) === Number(sibling)
    const row = db.prepare(`INSERT INTO state_entries (id, entry_id, type, title, content, section, actor_type, confidence)
      VALUES (?, ?, 'observation', ?, ?, 'misc', 'agent', 0.8)`);
    row.run(sibling, 'int64-sibling', 'Sibling', 'sibling content');
    row.run(exact, 'int64-exact', 'Exact', 'exact content');
    const historyOf = (id: string) => db.query<{ field_changed: string; old_value: string; new_value: string; change_reason: string }, [string]>(
      `SELECT field_changed, old_value, new_value, change_reason FROM state_history
       WHERE CAST(state_entry_id AS TEXT) = ? ORDER BY sequence_number`).all(id);
    insert('int64-exact', 'high', 'f-int64');
    expect(historyOf('9007199254740993')).toEqual([
      { field_changed: 'confidence', old_value: '0.8', new_value: '0.4', change_reason: '[VALIDATION_FINDING] severity high' },
      { field_changed: 'confidence_source', old_value: 'inferred', new_value: 'bayesian', change_reason: '[VALIDATION_FINDING] severity high' },
    ]);
    expect(historyOf('9007199254740992')).toEqual([]);
    const confidence = (entryId: string) => db.query<{ c: number }, [string]>('SELECT confidence AS c FROM state_entries WHERE entry_id = ?').get(entryId)!.c;
    expect(confidence('int64-exact')).toBe(0.4);
    expect(confidence('int64-sibling')).toBe(0.8);
  });
});

describe('T10 automatic writers never journal bookkeeping', () => {
  test('the full chain writes no bookkeeping row', async () => {
    await chain();
    const named = db.query<{ field_changed: string }, []>('SELECT DISTINCT field_changed FROM state_history').all().map(r => r.field_changed);
    for (const field of named) expect(EXPECTED_POLICY).toContain(field);
  });
  test('negative: a maintenance edit of storage_strength still journals it', async () => {
    const id = await create();
    const row = rowId(id); const b = boundary();
    executeMaintenanceSQL(db, { query: 'UPDATE state_entries SET storage_strength = ? WHERE entry_id = ?', params: [2.5, id],
      write_tables: ['state_entries'], reason: 'T10 maintenance', max_rows: 1 });
    expect(fieldsAfter(row, b)).toEqual(['storage_strength']);
  });
});

describe('T11 no-op and zero-difference updates (version policy unchanged)', () => {
  test('a no-op update writes no row and does not bump version', async () => {
    const id = await create({ title: 'Same' });
    const b = boundary();
    const out = await updateEntry(db, { entry_id: id, version: 1, title: 'Same' }, null);
    expect(out).toMatchObject({ fields_changed: [], history_id: 0, version: 1 });
    expect(boundary()).toBe(b);
  });
  test('negative: a change a concurrent write already made bumps version, writes no row and reports history_id 0', async () => {
    const id = await create();
    const row = rowId(id);
    const provider = new HookProvider();
    // The concurrent write lands during the update's embedding wait and leaves version unchanged, as REINFORCE does.
    provider.hook = () => db.query(`UPDATE state_entries SET content = 'Short concurrent content.', compact_summary = 'Short concurrent content.',
      metadata = json_set(metadata, '$.compact_summary_source', 'content_passthrough') WHERE id = ?`).run(row);
    const b = boundary();
    const out = await updateEntry(db, { entry_id: id, version: 1, content: 'Short concurrent content.' }, provider);
    expect(out).toMatchObject({ fields_changed: [], history_id: 0, version: 2 });
    expect(rowsAfter(row, b)).toEqual([]);
  });
});

describe('T11-x cross-project update', () => {
  test('rows land in the target database with target-local sequences', async () => {
    const fed = federationFixture();
    const local = fed.project('own-name', UUID); const target = fed.project('other', OTHER);
    try {
      meta(local.db, 'session_counter', '10'); meta(target.db, 'session_counter', '10');
      const id = seed(target.db, 1, { entry_id: `${OTHER}:1`, content: LONG('remote'), compact_summary: 'Remote summary, valid.',
        metadata: JSON.stringify({ compact_summary_source: 'agent_generated' }) });
      const internal = target.db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(id)!.id;
      target.db.query("INSERT INTO state_history(state_entry_id, sequence_number, field_changed, new_value, actor_type) VALUES (?, 1, 'content', 'x', 'agent')").run(internal);
      await updateEntry(local.db, { entry_id: id, version: 1, content: 'Short remote replacement.', target_project: 'other' } as any, null, undefined, fed.fed);
      const rows = target.db.query<{ field_changed: string; sequence_number: number }, [number]>(
        'SELECT field_changed, sequence_number FROM state_history WHERE state_entry_id = ? ORDER BY sequence_number').all(internal);
      expect(rows).toEqual([
        { field_changed: 'content', sequence_number: 1 }, { field_changed: 'content', sequence_number: 2 },
        { field_changed: 'compact_summary', sequence_number: 3 }, { field_changed: 'metadata', sequence_number: 4 }]);
      expect(local.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_history').get()!.n).toBe(0);
    } finally { fed.close(); local.db.close(); target.db.close(); }
  });
});

describe('T12 stale-read closure', () => {
  test("the update's confidence row starts from the value a concurrent write set during the embedding wait", async () => {
    const id = await create({ confidence: 0.5 });
    const row = rowId(id);
    const provider = new HookProvider();
    provider.hook = () => db.query("UPDATE state_entries SET confidence = 0.7, confidence_source = 'bayesian' WHERE id = ?").run(row);
    const b = boundary();
    await updateEntry(db, { entry_id: id, version: 1, content: LONG('stale'), confidence: 0.9 }, provider);
    expect(rowsAfter(row, b).find(r => r.field_changed === 'confidence')).toMatchObject({ old_value: '0.7', new_value: '0.9' });
  });
});

// ─── T14 end-to-end chain, reused by T10 ───────────────────────────────────
async function chain(): Promise<{ id: string; row: number; checkpoints: Array<{ label: string; boundary: number; snapshot: Record<string, unknown> }> }> {
  const id = await create({ content: LONG('chain'), compact_summary: 'Chain summary, valid and short.', confidence: 0.8, confidence_source: 'explicit' });
  const row = rowId(id);
  const checkpoints: Array<{ label: string; boundary: number; snapshot: Record<string, unknown> }> = [];
  const mark = (label: string) => checkpoints.push({ label, boundary: boundary(), snapshot: snapshot(row) });
  mark('content-edit');
  await updateEntry(db, { entry_id: id, version: version(id), content: LONG('chain2'), reason: 'content edit' }, null);
  mark('summary-edit');
  await updateEntry(db, { entry_id: id, version: version(id), compact_summary: 'Chain summary two, valid.' }, null);
  mark('tags-priority-edit');
  await updateEntry(db, { entry_id: id, version: version(id), tags: ['chain'], injection_priority: 'ALWAYS_LOADED' }, null);
  mark('reinforce');
  await writeEntry(db, { type: 'observation', content: LONG('chain2') }, null);
  mark('validation');
  executeMaintenanceSQL(db, { query: 'INSERT INTO validation_findings (finding_id, state_entry_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?)',
    params: ['f-chain', row, 'factual_error', 'high', 'open'], write_tables: ['validation_findings'], reason: 'chain finding', max_rows: 1 });
  mark('supersede');
  await supersedeEntry(db, { entry_id: id, new_content: LONG('chain-successor'), reason: 'chain supersede' }, null);
  return { id, row, checkpoints };
}

test('T14 end-to-end chain: reconstruction at every boundary equals the snapshot taken there', async () => {
  const { row, checkpoints } = await chain();
  expect(checkpoints.map(c => c.label)).toEqual(['content-edit', 'summary-edit', 'tags-priority-edit', 'reinforce', 'validation', 'supersede']);
  for (const checkpoint of checkpoints) expect({ at: checkpoint.label, state: reconstruct(row, checkpoint.boundary) })
    .toEqual({ at: checkpoint.label, state: checkpoint.snapshot });
});

describe('T15 search as-of projection', () => {
  const AS_OF = '2026-06-01 00:00:00';
  const backdate = (...ids: string[]) => { for (const id of ids) db.query("UPDATE state_entries SET created_at = '2026-01-01 00:00:00' WHERE entry_id = ?").run(id); };
  test('a journaled merge source restores its status exactly under rule 1; a supersede reverses its journaled confidence', async () => {
    const a = await create({ content: LONG('nebula'), epistemic_status: 'hypothesis' }); const c = await create({ content: LONG('peer') });
    const s = await create({ content: LONG('superseded'), confidence: 0.7 });
    backdate(a, c, s);
    await mergeEntries(db, { source_entry_ids: [a, c], content: LONG('merged') }, null);
    await supersedeEntry(db, { entry_id: s, new_content: LONG('next'), reason: 'T15' }, null);
    const replay = buildSearchReplay(db, AS_OF);
    const source = replay.byEntryId.get(a)!;
    expect(source).toMatchObject({ epistemic_status: 'hypothesis', uncertain_status: false });
    expect(source.rules).toContain(1);
    expect(replay.byEntryId.get(s)!).toMatchObject({ confidence: 0.7, uncertain_confidence: false });
    expect(replay.trace.rule_counts).toMatchObject({ rule1: 3, rule2: 0, rule4: 0 });
    expect(replay.trace.uncertain_entries).toEqual([]);
  });
  test('negative: a legacy-shaped merge (retirement rows removed) still takes rule 2 and stays limited', async () => {
    const a = await create({ content: LONG('nebula'), epistemic_status: 'hypothesis' }); const c = await create({ content: LONG('peer') });
    backdate(a, c);
    await mergeEntries(db, { source_entry_ids: [a, c], content: LONG('merged') }, null);
    db.query("DELETE FROM state_history WHERE change_reason LIKE 'merged into %'").run();
    const replay = buildSearchReplay(db, AS_OF);
    expect(replay.byEntryId.get(a)!).toMatchObject({ epistemic_status: 'asserted', uncertain_status: true });
    expect(replay.trace.rule_counts).toMatchObject({ rule1: 0, rule2: 2 });
  });
});

describe('T16 session-start bytes', () => {
  const INSTANTS = ['2030-01-01T00:00:00.000Z', '2030-02-01T00:00:00.000Z', '2031-01-01T00:00:00.000Z'];
  const compose = async (at: string) => formatStateBlock(await composeSessionStart(db, {
    projectId: 'test-project', projectName: 'Test Project', selectedAt: at, sessionBoundary: null,
    modelBudget: 100000, indexBudget: 8000, notifications: [], roster: { status: 'known', agents: [] },
  }));
  async function fixture() {
    const pinned = await create({ type: 'working_model', content: LONG('model'), compact_summary: 'Model summary, valid.', injection_priority: 'ALWAYS_LOADED' });
    await updateEntry(db, { entry_id: pinned, version: 1, content: LONG('model2'), reason: 'revise' }, null);
    await updateEntry(db, { entry_id: pinned, version: 2, compact_summary: 'Model summary two, valid.' }, null);
    const old = await create({ type: 'decision', content: LONG('decision'), injection_priority: 'ALWAYS_LOADED', confidence: 0.8, confidence_source: 'explicit' });
    await supersedeEntry(db, { entry_id: old, new_content: LONG('decision2'), reason: 'replace' }, null);
    const a = await create({ content: LONG('mergeone') }); const c = await create({ content: LONG('mergetwo') });
    await mergeEntries(db, { source_entry_ids: [a, c], content: LONG('merged') }, null);
    return pinned;
  }
  /** What an older build would have journaled: no summary/metadata/retirement-field rows and no merge-source rows. */
  const legacyJournal = () => db.query(`DELETE FROM state_history WHERE change_reason LIKE 'merged into %'
    OR field_changed IN ('compact_summary', 'metadata', 'invalid_at', 'expired_at', 'injection_priority', 'confidence', 'confidence_source')`).run();
  test('the complete journal composes the same start as the older, incomplete journal at three instants', async () => {
    await fixture();
    const complete = await Promise.all(INSTANTS.map(compose));
    legacyJournal();
    const legacy = await Promise.all(INSTANTS.map(compose));
    expect(complete).toEqual(legacy);
  });
  test('negative: one extra content row on a current entry changes the start', async () => {
    const pinned = await fixture();
    const before = await compose(INSTANTS[0]);
    const row = rowId(pinned);
    const seq = db.query<{ s: number }, [number]>('SELECT MAX(sequence_number) AS s FROM state_history WHERE state_entry_id = ?').get(row)!.s + 1;
    db.query("INSERT INTO state_history(state_entry_id, sequence_number, field_changed, old_value, new_value, actor_type) VALUES (?, ?, 'content', 'a', 'b', 'agent')").run(row, seq);
    expect(await compose(INSTANTS[0])).not.toBe(before);
  });
});

describe('T17 critical notices', () => {
  const session = (): SessionContext => ({
    session_id: 's17', project_path: '/isolated/cp091', session_index: 1, session_injected: true, entries_created: 0,
    entries_modified: 0, entries_accessed: 0, queries_executed: 0, entries_loaded: 0, context_peak_pct: null,
    last_activity_at: '2026-06-01T00:00:00', recent_term_windows: new Map(), recentTurns: [],
    last_critical_check_at: '2026-06-01 00:00:00', message_count: 0,
  });
  test('summary-only, REINFORCE and validation rows on a never-told foundational entry produce no critical line; a content edit does', async () => {
    const id = await create({ content: LONG('critical'), foundational: true, compact_summary: 'Critical summary, valid.' });
    // The entry and its creation row predate the session's last check.
    db.query("UPDATE state_entries SET created_at = '2026-01-01 00:00:00' WHERE entry_id = ?").run(id);
    db.query("UPDATE state_history SET created_at = '2026-01-01 00:00:00' WHERE state_entry_id = ?").run(rowId(id));
    await updateEntry(db, { entry_id: id, version: 1, compact_summary: 'Critical summary two, valid.' }, null);
    await writeEntry(db, { type: 'observation', content: LONG('critical') }, null);
    executeSamsSQL(db, db, { mode: 'write', write_tables: ['validation_findings_api'], reason: 'T17',
      query: 'INSERT INTO validation_findings_api (finding_id, entry_id, session_id, finding_type, severity, disposition) VALUES (?, ?, ?, ?, ?, ?)',
      params: ['f17', id, 's17', 'factual_error', 'critical', 'open'] });
    expect(checkCriticalEntries(db, session()).map(c => c.entry_id)).toEqual([]);
    await updateEntry(db, { entry_id: id, version: version(id), content: LONG('critical2') }, null);
    expect(checkCriticalEntries(db, session()).map(c => c.entry_id)).toEqual([id]);
  });
});

test('T18 include_history shows the summary pair a content edit rewrote', async () => {
  const id = await create({ compact_summary: 'Alpha summary, valid and short.' });
  await updateEntry(db, { entry_id: id, version: 1, content: 'Short replacement content.' }, null);
  const history = getState(db, { entry_ids: [id], include_history: true }).entries[0].history as Array<Record<string, unknown>>;
  expect(history.find(h => h.field_changed === 'compact_summary')).toMatchObject({
    old_value: 'Alpha summary, valid and short.', new_value: 'Short replacement content.' });
});

describe('T20 history-insert failure rolls the whole write back', () => {
  const state = () => JSON.stringify({
    entries: db.query('SELECT * FROM state_entries ORDER BY id').all(),
    history: db.query('SELECT * FROM state_history ORDER BY id').all(),
    audit: db.query('SELECT COUNT(*) AS n FROM write_audit_log').get(),
    lineage: db.query('SELECT COUNT(*) AS n FROM state_lineage').get(),
    meta: db.query("SELECT key, value FROM project_meta WHERE key IN ('entry_sequence', 'backup_change_counter') ORDER BY key").all(),
    fts: db.query('SELECT COUNT(*) AS n FROM state_entries_fts').get(),
  });
  test('a trigger aborting the second history insert of a supersede leaves everything as before', async () => {
    const id = await create({ injection_priority: 'ALWAYS_LOADED' });
    const row = rowId(id);
    const next = db.query<{ s: number }, [number]>('SELECT MAX(sequence_number) AS s FROM state_history WHERE state_entry_id = ?').get(row)!.s + 2;
    db.exec(`CREATE TEMP TRIGGER cp091_abort_second BEFORE INSERT ON main.state_history
      WHEN NEW.state_entry_id = ${row} AND NEW.sequence_number = ${next} BEGIN SELECT RAISE(ABORT, 'forced history failure'); END`);
    const before = state();
    await expect(supersedeEntry(db, { entry_id: id, new_content: LONG('failing'), reason: 'T20' }, null)).rejects.toThrow(/forced history failure/);
    expect(state()).toBe(before);
  });
  test('negative: without the trigger the same supersede commits state, history, audit, lineage and counters', async () => {
    const id = await create({ injection_priority: 'ALWAYS_LOADED' });
    const before = state();
    await supersedeEntry(db, { entry_id: id, new_content: LONG('failing'), reason: 'T20' }, null);
    expect(state()).not.toBe(before);
  });
});

describe('T21 one timestamp per write across forced second boundaries', () => {
  const nextSecond = () => { const s = Math.floor(Date.now() / 1000); while (Math.floor(Date.now() / 1000) === s) { /* spin */ } const t = Date.now() + 15; while (Date.now() < t) { /* margin */ } };
  /** Test instrumentation: wraps the connection and waits for the next wall-clock second before chosen statements. */
  function instrumented(waitBefore: (sql: string, call: number) => boolean, onBegin?: () => void) {
    let calls = 0;
    const wrapStatement = (statement: any, sql: string) => new Proxy(statement, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function' || !['get', 'all', 'run'].includes(String(prop))) return typeof value === 'function' ? value.bind(target) : value;
        return (...args: unknown[]) => { if (waitBefore(sql, ++calls)) nextSecond(); return value.apply(target, args); };
      },
    });
    return new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'query' || prop === 'prepare') return (sql: string) => wrapStatement(value.call(target, sql), sql);
        if (prop === 'exec') return (sql: string) => { const out = value.call(target, sql); if (/^BEGIN IMMEDIATE/.test(sql.trim())) onBegin?.(); return out; };
        return value.bind(target);
      },
    }) as Database;
  }
  const now = () => db.query<{ t: string }, []>("SELECT datetime('now') AS t").get()!.t;
  test('a boundary between retirement and successor creation: one time, at least invalid_at and the successor created_at', async () => {
    const id = await create({ injection_priority: 'ALWAYS_LOADED' });
    const row = rowId(id); const b = boundary();
    let beginTime = '';
    const wrapped = instrumented(sql => /INSERT INTO state_entries/.test(sql), () => { beginTime = now(); });
    const out = await supersedeEntry(wrapped, { entry_id: id, new_content: LONG('boundary'), reason: 'T21' }, null);
    const retired = db.query<{ invalid_at: string }, [number]>('SELECT invalid_at FROM state_entries WHERE id = ?').get(row)!;
    const successor = db.query<{ id: number; created_at: string }, [string]>('SELECT id, created_at FROM state_entries WHERE entry_id = ?').get(out.new_entry_id)!;
    expect(successor.created_at > retired.invalid_at).toBe(true); // the instrument forced the boundary
    const times = new Set([...rowsAfter(row, b), ...rowsAfter(successor.id, 0)].map(r => r.created_at));
    expect(times.size).toBe(1);
    const at = [...times][0];
    expect(at >= retired.invalid_at && at >= successor.created_at).toBe(true);
    // Calibration: a time captured at BEGIN would precede the successor's creation and fail the bound above.
    expect(beginTime < successor.created_at).toBe(true);
  });
  test('a boundary between history insertions: the rows still share one time a per-insert default would split', async () => {
    const id = await create({ injection_priority: 'ALWAYS_LOADED' });
    const row = rowId(id); const b = boundary();
    let historyCalls = 0; let firstInsertTime = ''; let secondInsertTime = '';
    const wrapped = instrumented(sql => {
      if (!/INSERT INTO state_history/.test(sql)) return false;
      historyCalls += 1;
      if (historyCalls === 1) firstInsertTime = now();
      if (historyCalls === 2) { nextSecond(); secondInsertTime = now(); }
      return false;
    });
    await supersedeEntry(wrapped, { entry_id: id, new_content: LONG('boundary'), reason: 'T21b' }, null);
    expect(secondInsertTime > firstInsertTime).toBe(true); // a per-insert datetime('now') default would differ here
    expect(new Set(rowsAfter(row, b).map(r => r.created_at)).size).toBe(1);
  });
});

describe('T22 codec', () => {
  test("content 'null' round-trips as literal text", async () => {
    const id = await create();
    await updateEntry(db, { entry_id: id, version: 1, content: 'null' }, null);
    const row = rowId(id); const b = boundary(); const snap = snapshot(row);
    await updateEntry(db, { entry_id: id, version: 2, content: 'Something else entirely.' }, null);
    expect(reconstruct(row, b).content).toBe('null');
    expect(snap.content).toBe('null');
  });
  test("collision (DP3 limit): a nullable title holding literal 'null' reconstructs as NULL", async () => {
    const id = await create();
    await updateEntry(db, { entry_id: id, version: 1, title: 'null' }, null);
    const row = rowId(id); const b = boundary();
    expect(snapshot(row).title).toBe('null');
    await updateEntry(db, { entry_id: id, version: 2, title: 'x' }, null);
    expect(reconstruct(row, b).title).toBeNull();
  });
});
