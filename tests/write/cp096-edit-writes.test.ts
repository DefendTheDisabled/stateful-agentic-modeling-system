/**
 * CP-stm-096 §8 T7 (write path), T10–T20, T24–T25: content edits through updateEntry / supersedeEntry and the
 * native tools; parity of every derived effect with the same complete text sent whole; version guards.
 *
 * Calibration: tagged [CHANGE] tests are new behaviour and fail on d75a812 (no content_edits); [PRESERVE] tests
 * pass on both. This file deliberately imports nothing that d75a812 lacks, so its preservation tests run there.
 * Author: Partner-Opus (ses_ea4f2702bffeA9mLKPz6r5Gh3r) 2026-10-20T16:20-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { updateEntry, supersedeEntry, writeEntry } from '../../src/write/tools.js';
import { EntrySupersededError, VersionConflictError } from '../../src/errors.js';
import { computeSHA256 } from '../../src/write/pipeline.js';
import { normalizeForHashing } from '../../src/injection/anti-feedback.js';
import { installSearchCoverage, coverageTermValue } from '../../src/core/search-coverage-schema.js';
import type { EmbeddingProvider, SessionContext, WriteInput } from '../../src/types.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { GPU_ATTR, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { fixture, seed, body, snapshot, tools, ctx, meta, longContent, federationFixture, UUID, OTHER } from '../fixtures/cp084.js';

const PROJECT = '96960000-0000-4000-8000-000000000096';
const WRITER: SessionContext = {
  session_id: 'ses_cp096_fixture', project_path: 'cp096-fixture', session_index: 7, session_injected: true,
  agent_name: 'cp096-fixture', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-20T16:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
const UNCHANGED = 'content_edits left the text unchanged';

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } } });

/** A deterministic, content-sensitive embedding provider that reports a tabled binding. */
function contentProvider(): EmbeddingProvider {
  const embed = (text: string) => {
    const v = new Float32Array(768);
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
      v[i % 768] += ((h & 0xffff) / 65536) - 0.5;
    }
    let norm = 0; for (const x of v) norm += x * x;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= norm;
    return v;
  };
  return {
    dimensions: 768, modelId: EMBEDDING_MODEL_ID,
    async embedDocument(text: string) { return embed(text); },
    async embedQuery(text: string) { return embed(text); },
    async embedDocumentAttributed(text: string) { return { vector: embed(text), binding: 'webgpu/fp16' as const, attribution: GPU_ATTR }; },
  };
}

/** A twin project: core schema, vec0 when available, the word-coverage store, project identity. */
function twin(): { db: Database; vec: boolean } {
  const { db, vecAvailable } = createTestDb();
  open.push(db);
  seedProjectMeta(db, 'cp096');
  meta(db, 'project_uuid', PROJECT); meta(db, 'project_name', 'cp096');
  installSearchCoverage(db);
  return { db, vec: vecAvailable };
}
async function create(db: Database, content: string, extra: Record<string, unknown> = {}): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE',
    title: 'Parity entry', content, compact_summary: 'A faithful agent summary of the parity entry.', ...extra } as WriteInput, contentProvider(), WRITER);
  expect(out.action).toBe('CREATE');
  return out.entry_id;
}
const rowid = (db: Database, entryId: string) => db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(entryId)!.id;
const counter = (db: Database) => Number(db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key = 'backup_change_counter'").get()!.value);
const match = (db: Database, term: string) => db.query<{ rowid: number }, [string]>('SELECT rowid FROM state_entries_fts WHERE state_entries_fts MATCH ? ORDER BY rowid').all(term).map(r => r.rowid);
function postings(db: Database, id: number): string[] {
  return db.query<{ term_key: Uint8Array }, [number]>(`SELECT t.term_key FROM search_cov_posting p JOIN search_cov_term t ON t.term_id = p.term_id
    WHERE p.entry_rowid = ?`).all(id).map(r => coverageTermValue(new Uint8Array(r.term_key))).sort();
}
function vectorHex(db: Database, id: number): string | null {
  try {
    const row = db.query<{ content_embedding: Uint8Array }, [number]>('SELECT content_embedding FROM vec_state_entries WHERE rowid = ?').get(id);
    return row ? Buffer.from(row.content_embedding).toString('hex') : null;
  } catch { return 'vec-unavailable'; }
}
/** Everything a content write derives for one entry row, minus ids and times. */
function derived(db: Database, id: number) {
  return {
    row: db.query('SELECT entry_id, content, content_hash, estimated_tokens, compact_summary, metadata, version, embedding_status, title, type, section, tags, triggers, confidence, invalid_at IS NULL AS current, supersedes_id FROM state_entries WHERE id = ?').get(id),
    vector: vectorHex(db, id),
    attribution: db.query('SELECT execution_binding, embedding_path FROM vector_provenance WHERE vec_table = ? AND vec_rowid = ?').get('vec_state_entries', id),
    history: db.query('SELECT sequence_number, field_changed, old_value, new_value, change_reason, actor_type, actor_id, session_id FROM state_history WHERE state_entry_id = ? ORDER BY sequence_number').all(id),
    postings: postings(db, id),
  };
}
const audit = (db: Database) => db.query<{ action: string; target_state_entry_id: number; decision_reason: string; actor_type: string; actor_id: string; session_id: string | null }, []>(
  'SELECT action, target_state_entry_id, decision_reason, actor_type, actor_id, session_id FROM write_audit_log ORDER BY id').all();
const lineage = (db: Database) => db.query('SELECT synthesized_state_entry_id, source_state_entry_id, source_session_id, contribution_type FROM state_lineage ORDER BY id').all();

// An LF base with a distinctive term to remove, and an independently specified final string.
const BASE = [
  'Front one: the coordinator recorded the cohort at 92 starts across four projects.',
  'Front two: the zebracorn harness stays sealed until the freeze completes.',
  'Front three: the backup copy is taken after the collection end, then the manifest is written.',
  'Front four: nothing here is fielded or merged; each gate keeps its own decision.',
].join('\n\n') + '\n';
const FINAL = [
  'Front one: the coordinator recorded the cohort at 93 starts across four projects.',
  'Front two: the quokkafish harness stays sealed until the freeze completes.',
  'Front three: the backup copy is taken after the collection end, then the manifest is written.',
  'Front four: nothing here is fielded or merged; each gate keeps its own decision.',
  'Front five: a dated note added on October 20.',
].join('\n\n') + '\n';
const EDITS = [
  { op: 'replace', old_text: 'at 92 starts', new_text: 'at 93 starts' },
  { op: 'replace', old_text: 'the zebracorn harness', new_text: 'the quokkafish harness' },
  { op: 'append', text: 'Front five: a dated note added on October 20.\n' },
];

describe('CP-stm-096 T17 parity: edits and the same complete text derive identical state', () => {
  test('[CHANGE T17] update: row, hash, tokens, summary, vector, attribution, history, postings, counter, audit', async () => {
    const A = twin(); const B = twin();
    const idA = await create(A.db, BASE); const idB = await create(B.db, BASE);
    expect(idA).toBe(idB);
    const r = rowid(A.db, idA);
    const cA = counter(A.db); const cB = counter(B.db); const aA = audit(A.db).length; const aB = audit(B.db).length;
    const outA = await updateEntry(A.db, { entry_id: idA, version: 1, content_edits: EDITS, reason: 'Edit' } as any, contentProvider(), WRITER);
    const outB = await updateEntry(B.db, { entry_id: idB, version: 1, content: FINAL, reason: 'Edit' } as any, contentProvider(), WRITER);
    const dA = derived(A.db, r); const dB = derived(B.db, r);
    expect((dA.row as any).content).toBe(FINAL);
    expect(dA).toEqual(dB);
    expect((dA.row as any).embedding_status).toBe('complete');
    if (A.vec) { expect(dA.vector).not.toBeNull(); expect(dA.attribution).toEqual({ execution_binding: 'webgpu/fp16', embedding_path: 'scalar' }); }
    expect(dA.history.length).toBeGreaterThan(0);
    expect(outA.fields_changed).toEqual(outB.fields_changed);
    expect(outA.version).toBe(outB.version);
    expect(counter(A.db) - cA).toBe(counter(B.db) - cB);
    expect(counter(A.db) - cA).toBe(1);
    const newA = audit(A.db).slice(aA); const newB = audit(B.db).slice(aB);
    expect(newA.map(({ decision_reason, ...rest }) => rest)).toEqual(newB.map(({ decision_reason, ...rest }) => rest));
    expect(newA.map(a => a.decision_reason)).toEqual(newB.map(b => `${b.decision_reason} (3 content edits)`));
    // Keyword index and word coverage: the inserted term is findable and the removed term is gone, in both arms.
    for (const { db } of [A, B]) {
      expect(match(db, 'quokkafish')).toEqual([r]);
      expect(match(db, 'zebracorn')).toEqual([]);
      expect(postings(db, r)).toContain('quokkafish');
      expect(postings(db, r)).not.toContain('zebracorn');
    }
  });

  test('[CHANGE T17] supersede: successor and retired predecessor, lineage, history, postings, counter, audit', async () => {
    const A = twin(); const B = twin();
    const idA = await create(A.db, BASE); const idB = await create(B.db, BASE);
    const r = rowid(A.db, idA);
    const cA = counter(A.db); const cB = counter(B.db); const aA = audit(A.db).length; const aB = audit(B.db).length;
    const outA = await supersedeEntry(A.db, { entry_id: idA, version: 1, content_edits: EDITS, reason: 'Revised' } as any, contentProvider(), WRITER);
    const outB = await supersedeEntry(B.db, { entry_id: idB, new_content: FINAL, reason: 'Revised' }, contentProvider(), WRITER);
    expect(outA.new_entry_id).toBe(outB.new_entry_id);
    const s = rowid(A.db, outA.new_entry_id);
    const dA = derived(A.db, s); const dB = derived(B.db, s);
    expect((dA.row as any).content).toBe(FINAL);
    expect(dA).toEqual(dB);
    expect(derived(A.db, r)).toEqual(derived(B.db, r));
    expect(lineage(A.db)).toEqual(lineage(B.db));
    expect(lineage(A.db)).toHaveLength(1);
    expect(outA.successor_metadata).toEqual(outB.successor_metadata);
    expect(outA.compact_summary_status).toBe(outB.compact_summary_status);
    expect(counter(A.db) - cA).toBe(counter(B.db) - cB);
    const newA = audit(A.db).slice(aA); const newB = audit(B.db).slice(aB);
    expect(newA.map(({ decision_reason, ...rest }) => rest)).toEqual(newB.map(({ decision_reason, ...rest }) => rest));
    expect(newA.map(a => a.decision_reason)).toEqual(newB.map(b => b.action === 'CREATE' ? `${b.decision_reason} (3 content edits)` : b.decision_reason));
    for (const { db } of [A, B]) {
      expect(match(db, 'quokkafish')).toEqual([s]);
      expect(match(db, 'zebracorn')).not.toContain(s);
      expect(postings(db, s)).toContain('quokkafish');
      expect(postings(db, s)).not.toContain('zebracorn');
    }
  });

  test('[PRESERVE T17 calibration] a twin with skipped FTS sync fails MATCH while its FTS row read matches; a one-character twin differs', async () => {
    const A = twin(); const C = twin(); const D = twin();
    const id = await create(A.db, BASE); await create(C.db, BASE); await create(D.db, BASE);
    const r = rowid(A.db, id);
    await updateEntry(A.db, { entry_id: id, version: 1, content: FINAL, reason: 'Edit' }, contentProvider(), WRITER);
    // C: the content changes without the FTS posting sync (the trigger is dropped and no manual sync runs).
    C.db.exec('DROP TRIGGER IF EXISTS state_entries_fts_update');
    C.db.run('UPDATE state_entries SET content = ? WHERE id = ?', [FINAL, r]);
    const ftsRead = (db: Database) => db.query<{ content: string }, [number]>('SELECT content FROM state_entries_fts WHERE rowid = ?').get(r)!.content;
    expect(ftsRead(C.db)).toBe(ftsRead(A.db));
    expect(match(C.db, 'quokkafish')).toEqual([]);
    expect(match(C.db, 'zebracorn')).toEqual([r]);
    expect(match(A.db, 'quokkafish')).toEqual([r]);
    // D: one non-date, non-whitespace character differs.
    const oneOff = FINAL.replace('quokkafish', 'quokkafisk');
    await updateEntry(D.db, { entry_id: id, version: 1, content: oneOff, reason: 'Edit' }, contentProvider(), WRITER);
    const dA = derived(A.db, r); const dD = derived(D.db, r);
    expect((dD.row as any).content_hash).not.toBe((dA.row as any).content_hash);
    if (A.vec) expect(dD.vector).not.toBe(dA.vector);
    expect(dD.history).not.toEqual(dA.history);
  });
});

describe('CP-stm-096 T18 summary cases through edits', () => {
  const LONG = BASE;
  const cases: Array<[string, string, Record<string, unknown>, string, unknown[]]> = [
    ['short passthrough', 'Short note about alpha.', {}, 'Short note about beta.', [{ op: 'replace', old_text: 'alpha', new_text: 'beta' }]],
    ['long with a valid summary', LONG, { compact_summary: 'A new faithful summary for the revised fronts.' }, FINAL, EDITS],
    ['long without a summary', LONG, {}, FINAL, EDITS],
  ];
  for (const [label, base, extra, final, edits] of cases) {
    test(`[CHANGE T18] update, ${label}: the edited outcome equals the full-text outcome`, async () => {
      const A = twin(); const B = twin();
      const id = await create(A.db, base); await create(B.db, base);
      const outA = await updateEntry(A.db, { entry_id: id, version: 1, content_edits: edits, ...extra } as any, null, WRITER);
      const outB = await updateEntry(B.db, { entry_id: id, version: 1, content: final, ...extra } as any, null, WRITER);
      expect(derived(A.db, rowid(A.db, id))).toEqual(derived(B.db, rowid(B.db, id)));
      expect(outA.warnings).toEqual(outB.warnings);
      expect(outA.fields_changed).toEqual(outB.fields_changed);
    });
    test(`[CHANGE T18] supersede, ${label}: the edited outcome equals the full-text outcome`, async () => {
      const A = twin(); const B = twin();
      const id = await create(A.db, base); await create(B.db, base);
      const outA = await supersedeEntry(A.db, { entry_id: id, version: 1, content_edits: edits, reason: 'r', ...extra } as any, null, WRITER);
      const outB = await supersedeEntry(B.db, { entry_id: id, new_content: final, reason: 'r', ...extra } as any, null, WRITER);
      expect(derived(A.db, rowid(A.db, outA.new_entry_id))).toEqual(derived(B.db, rowid(B.db, outB.new_entry_id)));
      expect(outA.compact_summary_status).toBe(outB.compact_summary_status);
      expect(outA.warnings).toEqual(outB.warnings);
    });
  }
  test('[CHANGE T18 negative] a long edit without a summary does not keep the old agent summary', async () => {
    const A = twin();
    const id = await create(A.db, BASE);
    const before = A.db.query<{ compact_summary: string }, [string]>('SELECT compact_summary FROM state_entries WHERE entry_id = ?').get(id)!.compact_summary;
    expect(before).toBe('A faithful agent summary of the parity entry.');
    await updateEntry(A.db, { entry_id: id, version: 1, content_edits: EDITS } as any, null, WRITER);
    const after = A.db.query<{ compact_summary: string; metadata: string }, [string]>('SELECT compact_summary, metadata FROM state_entries WHERE entry_id = ?').get(id)!;
    expect(after.compact_summary).not.toBe(before);
    expect(JSON.parse(after.metadata).compact_summary_source).toBe('extractive');
  });
});

describe('CP-stm-096 T7 CRLF entries through the write path', () => {
  test('[CHANGE T7] an identity edit on a CRLF entry is a content change: version +1, CRLF->LF history, same hash, tokens recomputed', async () => {
    const A = twin();
    const crlf = BASE.replace(/\n/g, '\r\n');
    const id = await create(A.db, crlf);
    const r = rowid(A.db, id);
    const before = A.db.query<{ content_hash: string; estimated_tokens: number }, [number]>('SELECT content_hash, estimated_tokens FROM state_entries WHERE id = ?').get(r)!;
    const out = await updateEntry(A.db, { entry_id: id, version: 1, content_edits: [{ op: 'replace', old_text: 'Front one', new_text: 'Front one' }] } as any, null, WRITER);
    expect(out.version).toBe(2);
    expect(out.fields_changed).toContain('content');
    expect(out.content_edits).toEqual({ applied: 1, chars_before: crlf.length, chars_after: BASE.length, line_endings_normalized: true });
    expect(out.warnings ?? []).not.toContain(UNCHANGED);
    const row = A.db.query<{ content: string; content_hash: string; estimated_tokens: number }, [number]>('SELECT content, content_hash, estimated_tokens FROM state_entries WHERE id = ?').get(r)!;
    expect(row.content).toBe(BASE);
    expect(row.content_hash).toBe(before.content_hash);
    expect(row.content_hash).toBe(await computeSHA256(normalizeForHashing(crlf)));
    expect(row.estimated_tokens).toBe(Math.ceil(BASE.length / 4));
    expect(row.estimated_tokens).not.toBe(before.estimated_tokens);
    const content = A.db.query<{ old_value: string; new_value: string }, [number]>("SELECT old_value, new_value FROM state_history WHERE state_entry_id = ? AND field_changed = 'content' ORDER BY sequence_number DESC LIMIT 1").get(r)!;
    expect(content).toEqual({ old_value: crlf, new_value: BASE });
  });
  test('[CHANGE T7 negative] the same identity edit on an LF entry takes the unchanged-text path', async () => {
    const A = twin();
    const id = await create(A.db, BASE);
    const out = await updateEntry(A.db, { entry_id: id, version: 1, content_edits: [{ op: 'replace', old_text: 'Front one', new_text: 'Front one' }] } as any, null, WRITER);
    expect(out).toEqual({ entry_id: id, version: 1, fields_changed: [], history_id: 0, warnings: [UNCHANGED] });
  });
});

describe('CP-stm-096 T10–T11 one text form', () => {
  test('[CHANGE T10] update with content and content_edits is VALIDATION; content_edits alone succeeds', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const t = tools(db);
    const both = JSON.parse(await t.sams_update.execute({ entry_id: id, version: 1, content: 'X', content_edits: [{ op: 'append', text: 'Y' }] }, ctx));
    expect(both).toEqual({ error: "Validation error on field 'content_edits': give either content or content_edits, not both", code: 'VALIDATION', field: 'content_edits' });
    expect(body(db, id).version).toBe(1);
    const alone = JSON.parse(await t.sams_update.execute({ entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'A dated note.' }] }, ctx));
    expect(alone.version).toBe(2);
    expect(body(db, id).content).toBe(`${longContent}\n\nA dated note.`);
  });
  // S3-01/S3-02 regression (round-3 audit): a given form is one whose argument is not undefined, so an empty
  // string is given. A truthiness guard (`input.content_edits && input.content`) would accept this and commit v2.
  test('[CHANGE T10 S3-02] update with content: \'\' beside content_edits is still two forms, nothing written', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const before = snapshot(db);
    const native = JSON.parse(await tools(db).sams_update.execute({ entry_id: id, version: 1, content: '', content_edits: [{ op: 'append', text: 'Note.' }] }, ctx));
    expect(native).toEqual({ error: "Validation error on field 'content_edits': give either content or content_edits, not both", code: 'VALIDATION', field: 'content_edits' });
    await expect(updateEntry(db, { entry_id: id, version: 1, content: '', content_edits: [{ op: 'append', text: 'Note.' }] } as any, null))
      .rejects.toMatchObject({ name: 'ValidationError', field: 'content_edits' });
    expect(snapshot(db)).toBe(before);
    expect(body(db, id).version).toBe(1);
  });
  test('[CHANGE T11] supersede: edits without version, two forms, and neither form are each refused', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const t = tools(db);
    const noVersion = JSON.parse(await t.sams_supersede.execute({ entry_id: id, content_edits: [{ op: 'append', text: 'Y' }], reason: 'r' }, ctx));
    expect(noVersion).toEqual({ error: "Validation error on field 'version': content_edits needs version: the version of the entry you read", code: 'VALIDATION', field: 'version' });
    const two = JSON.parse(await t.sams_supersede.execute({ entry_id: id, version: 1, new_content: '', content_edits: [{ op: 'append', text: 'Y' }], reason: 'r' }, ctx));
    expect(two).toEqual({ error: "Validation error on field 'content_edits': give either new_content or content_edits, not both", code: 'VALIDATION', field: 'content_edits' });
    const neither = JSON.parse(await t.sams_supersede.execute({ entry_id: id, version: 1, reason: 'r' }, ctx));
    expect(neither).toEqual({ error: "Validation error on field 'new_content': new_content is required and must be non-empty", code: 'VALIDATION', field: 'new_content' });
    expect(body(db, id).invalid_at).toBeNull();
  });
  test('[CHANGE T11 negative] edits with version succeed', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const out = JSON.parse(await tools(db).sams_supersede.execute({ entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Y.' }], reason: 'r' }, ctx));
    expect(body(db, out.new_entry_id).content).toBe(`${longContent}\n\nY.`);
  });
  test('[PRESERVE T11 negative] new_content without version still succeeds', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const out = JSON.parse(await tools(db).sams_supersede.execute({ entry_id: id, new_content: 'A whole successor.', reason: 'r' }, ctx));
    expect(body(db, out.new_entry_id).content).toBe('A whole successor.');
    const empty = JSON.parse(await tools(db).sams_supersede.execute({ entry_id: out.new_entry_id, new_content: '   ', reason: 'r' }, ctx));
    expect(empty.code).toBe('VALIDATION');
    expect(empty.field).toBe('new_content');
  });
});

describe('CP-stm-096 T12 edits that leave the text unchanged behave as the same full-text call', () => {
  // The seeded fixture text repeats one sentence, so every quote in it is ambiguous; these cases use BASE.
  const identity = [{ op: 'replace', old_text: 'Front one', new_text: 'Front one' }];
  async function arms(extra: Record<string, unknown>) {
    const A = fixture().db; const B = fixture().db; open.push(A, B);
    const idA = seed(A, 1, { content: BASE }); const idB = seed(B, 1, { content: BASE });
    const cA = counter(A); const cB = counter(B); const aA = audit(A).length; const aB = audit(B).length;
    const outA = await updateEntry(A, { entry_id: idA, version: 1, content_edits: identity, ...extra } as any, null);
    const outB = await updateEntry(B, { entry_id: idB, version: 1, content: BASE, ...extra } as any, null);
    return { A, B, idA, outA, outB, dCounterA: counter(A) - cA, dCounterB: counter(B) - cB, auditA: audit(A).slice(aA), auditB: audit(B).slice(aB) };
  }
  const strip = (o: any) => { const { warnings, ...rest } = JSON.parse(JSON.stringify(o)); return { rest, warnings: warnings ?? [] }; };

  test('[CHANGE T12a] no summary: a no-op, version unchanged, with the warning', async () => {
    const x = await arms({});
    expect(x.outA).toEqual({ entry_id: x.idA, version: 1, fields_changed: [], history_id: 0, warnings: [UNCHANGED] });
    expect(strip(x.outA).rest).toEqual(strip(x.outB).rest);
    expect(x.dCounterA).toBe(0); expect(x.auditA).toEqual([]);
  });
  test('[CHANGE T12b] the same valid summary: today\'s version/audit/counter path with fields_changed [], plus the warning', async () => {
    const x = await arms({ compact_summary: 'The previous faithful summary.' });
    expect(strip(x.outA).rest).toEqual(strip(x.outB).rest);
    expect(x.outA.version).toBe(2);
    expect(x.outA.fields_changed).toEqual([]);
    expect(x.outA.warnings).toEqual([UNCHANGED]);
    expect(x.dCounterA).toBe(x.dCounterB); expect(x.dCounterA).toBe(1);
    expect(x.auditA.map(a => a.decision_reason)).toEqual(x.auditB.map(b => `${b.decision_reason} (1 content edits)`));
    expect('content_edits' in x.outA).toBe(false);
  });
  test('[CHANGE T12c] a different valid summary: an ordinary summary update, plus the warning', async () => {
    const x = await arms({ compact_summary: 'A different and still faithful summary.' });
    expect(strip(x.outA).rest).toEqual(strip(x.outB).rest);
    expect(x.outA.fields_changed).toEqual(['compact_summary']);
    expect(x.outA.warnings).toEqual([UNCHANGED]);
    expect(body(x.A, x.idA).compact_summary).toBe('A different and still faithful summary.');
  });
  test('[CHANGE T12d negative] with a tag change the version bumps, content is unchanged, warning present', async () => {
    const x = await arms({ tags: ['new'] });
    expect(strip(x.outA).rest).toEqual(strip(x.outB).rest);
    expect(x.outA.version).toBe(2);
    expect(x.outA.fields_changed).toEqual(['tags']);
    expect(x.outA.warnings).toEqual([UNCHANGED]);
    expect(body(x.A, x.idA).content).toBe(BASE);
  });
  test('[PRESERVE T12 negative] without edits no warnings key appears on the unchanged-content no-op', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const out = await updateEntry(db, { entry_id: id, version: 1, content: longContent }, null);
    expect(out).toEqual({ entry_id: id, version: 1, fields_changed: [], history_id: 0 });
    expect('warnings' in out).toBe(false);
  });
  test('[CHANGE T12] an unchanged-text supersede proceeds, with the warning and a receipt', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1, { content: BASE });
    const out = await supersedeEntry(db, { entry_id: id, version: 1, content_edits: identity, reason: 'r' } as any, null);
    expect(body(db, out.new_entry_id).content).toBe(BASE);
    expect(out.warnings).toEqual([UNCHANGED]);
    expect((out as any).content_edits).toEqual({ applied: 1, chars_before: BASE.length, chars_after: BASE.length });
  });
});

/** An embedding provider that, the first time it is awaited, runs `competitor` to completion and captures state. */
function interleaving(db: Database, competitor: () => Promise<unknown>): { provider: EmbeddingProvider; after: () => string } {
  let ran = false; let captured = '';
  const v = new Float32Array(768); v[0] = 1;
  return {
    provider: {
      dimensions: 768, modelId: 'cp096-interleaving',
      async embedDocument() { if (!ran) { ran = true; await competitor(); captured = snapshot(db); } return v; },
      async embedQuery() { return v; },
    },
    after: () => captured,
  };
}

describe('CP-stm-096 T13–T16, T19 version guards', () => {
  test('[CHANGE T13] update race: an update during embedding makes the edit call VERSION_CONFLICT, nothing written', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const { provider, after } = interleaving(db, () => updateEntry(db, { entry_id: id, version: 1, title: 'Competing title' }, null));
    const refused = updateEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Late note.' }] } as any, provider);
    await expect(refused).rejects.toBeInstanceOf(VersionConflictError);
    await expect(refused).rejects.toMatchObject({ expected_version: 1, actual_version: 2 });
    expect(snapshot(db)).toBe(after());
    expect(body(db, id).content).toBe(longContent);
  });
  test('[CHANGE T13 negative] without the competing write the same call commits', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const out = await updateEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Late note.' }] } as any, interleaving(db, async () => {}).provider);
    expect(out.version).toBe(2);
    expect(body(db, id).content).toBe(`${longContent}\n\nLate note.`);
  });
  test('[CHANGE T14] a stale version is VERSION_CONFLICT before any splice error', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    await updateEntry(db, { entry_id: id, version: 1, title: 'Moved on' }, null);
    const stale = JSON.parse(await tools(db).sams_update.execute({ entry_id: id, version: 1, content_edits: [{ op: 'replace', old_text: 'no such text', new_text: 'x' }] }, ctx));
    expect(stale).toEqual({ error: `VERSION_CONFLICT: Expected version 1, found version 2 for entry ${id}. Re-read entry and retry.`, code: 'VERSION_CONFLICT', current_version: 2 });
  });
  test('[CHANGE T14 negative] at the current version the non-matching quote is CONTENT_EDIT not_found', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    await updateEntry(db, { entry_id: id, version: 1, title: 'Moved on' }, null);
    const out = JSON.parse(await tools(db).sams_update.execute({ entry_id: id, version: 2, content_edits: [{ op: 'replace', old_text: 'no such text', new_text: 'x' }] }, ctx));
    expect(out).toMatchObject({ code: 'CONTENT_EDIT', problem: 'not_found', edit: 1, failed_edits: [1] });
    expect(out.error).toContain(`in ${id} version 2.`);
  });
  test('[CHANGE T15] supersede with version and edits: an update during embedding is VERSION_CONFLICT and leaves nothing behind', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const { provider, after } = interleaving(db, () => updateEntry(db, { entry_id: id, version: 1, title: 'Competing title' }, null));
    const refused = supersedeEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Successor note.' }], reason: 'r' } as any, provider);
    await expect(refused).rejects.toBeInstanceOf(VersionConflictError);
    await expect(refused).rejects.toMatchObject({ expected_version: 1, actual_version: 2 });
    expect(body(db, id).invalid_at).toBeNull();
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_entries').get()!.n).toBe(1);
    expect(snapshot(db)).toBe(after()); // no successor, history, audit, lineage, coverage or counter change
  });
  test('[CHANGE T15 negative] an intervening retirement is ENTRY_SUPERSEDED (currency first)', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    let first = '';
    const { provider, after } = interleaving(db, async () => {
      first = (await supersedeEntry(db, { entry_id: id, new_content: 'The first successor.', reason: 'First' }, null)).new_entry_id;
    });
    const refused = supersedeEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Second.' }], reason: 'Second' } as any, provider);
    await expect(refused).rejects.toBeInstanceOf(EntrySupersededError);
    await expect(refused).rejects.toMatchObject({ entry_id: id, superseded_by: first });
    expect(snapshot(db)).toBe(after());
  });
  // S3-01 regression (round-3 audit): the conjunction. The separate cases above pass under a version-before-currency
  // re-read; only a predecessor that is both updated (v1 → v2) and retired tells the two orders apart.
  test('[CHANGE T15 S3-01] updated AND retired during embedding: ENTRY_SUPERSEDED with its replacement, not VERSION_CONFLICT', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    let first = '';
    const { provider, after } = interleaving(db, async () => {
      await updateEntry(db, { entry_id: id, version: 1, title: 'Changed' }, null);
      first = (await supersedeEntry(db, { entry_id: id, version: 2, new_content: 'The first successor.', reason: 'First' } as any, null)).new_entry_id;
    });
    const refused = supersedeEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Second.' }], reason: 'Second' } as any, provider);
    await expect(refused).rejects.toBeInstanceOf(EntrySupersededError);
    await expect(refused).rejects.toMatchObject({ entry_id: id, superseded_by: first });
    expect(snapshot(db)).toBe(after()); // the losing call writes nothing
  });
  test('[CHANGE T15 S3-01] updated AND retired before the call: the pre-check also reports ENTRY_SUPERSEDED first', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    await updateEntry(db, { entry_id: id, version: 1, title: 'Changed' }, null);
    const first = (await supersedeEntry(db, { entry_id: id, new_content: 'The first successor.', reason: 'First' }, null)).new_entry_id;
    const before = snapshot(db);
    await expect(supersedeEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Second.' }], reason: 'Second' } as any, null))
      .rejects.toMatchObject({ name: 'EntrySupersededError', superseded_by: first });
    expect(snapshot(db)).toBe(before);
  });
  test('[CHANGE T16] supersede new_content with a stale version is VERSION_CONFLICT (pre-check and in-transaction)', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    await updateEntry(db, { entry_id: id, version: 1, title: 'Moved on' }, null);
    const stale = JSON.parse(await tools(db).sams_supersede.execute({ entry_id: id, version: 1, new_content: 'Whole successor.', reason: 'r' }, ctx));
    expect(stale).toEqual({ error: `VERSION_CONFLICT: Expected version 1, found version 2 for entry ${id}. Re-read entry and retry.`, code: 'VERSION_CONFLICT', current_version: 2 });
    const { provider, after } = interleaving(db, () => updateEntry(db, { entry_id: id, version: 2, title: 'Again' }, null));
    const raced = supersedeEntry(db, { entry_id: id, version: 2, new_content: 'Whole successor.', reason: 'r' } as any, provider);
    await expect(raced).rejects.toMatchObject({ expected_version: 2, actual_version: 3 });
    expect(snapshot(db)).toBe(after());
  });
  // Passes on d75a812 too, where `version` is ignored: the success path is unchanged by the guard.
  test('[PRESERVE T16 negative] new_content with the current version succeeds', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const out = await supersedeEntry(db, { entry_id: id, version: 1, new_content: 'Whole successor.', reason: 'r' } as any, null);
    expect(body(db, out.new_entry_id).content).toBe('Whole successor.');
    expect(body(db, id).invalid_at).not.toBeNull();
  });
  test('[PRESERVE T19] supersede new_content without version after an intervening update succeeds (the documented gap)', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1, { title: 'Before title' });
    const { provider } = interleaving(db, () => updateEntry(db, { entry_id: id, version: 1, title: 'After title' }, null));
    const out = await supersedeEntry(db, { entry_id: id, new_content: 'A successor.', reason: 'Changed' }, provider);
    expect(body(db, out.new_entry_id).title).toBe('Before title');
    expect(body(db, id).invalid_at).not.toBeNull();
  });
});

describe('CP-stm-096 T20 output key sets and the receipt', () => {
  const keys = (o: unknown) => Object.keys(JSON.parse(JSON.stringify(o))).sort();
  // CP-stm-106 G1 R-2: restored to CP-096's original PRESERVE contract. These writes supply no embedding producer,
  // so CP-106 adds no `embedding` note (write/pipeline.ts pendingEmbeddingNote); a supplied producer that stores no
  // vector still gets the note (tests/write/cp106-g1-providerless-output.test.ts, cp106-g1-g2-key-order.test.ts).
  test('[PRESERVE T20] default update and supersede outputs have exactly today\'s key sets', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    const up = await updateEntry(db, { entry_id: id, version: 1, content: `${longContent} More.` }, null);
    expect(keys(up)).toEqual(['entry_id', 'fields_changed', 'history_id', 'version']);
    const sup = await supersedeEntry(db, { entry_id: id, new_content: `${longContent} Successor.`, reason: 'r' }, null);
    expect(keys(sup)).toEqual(['compact_summary_status', 'new_entry_id', 'old_entry_id', 'old_entry_invalidated_at', 'successor_metadata']);
    const noop = await updateEntry(db, { entry_id: sup.new_entry_id, version: 1, content: `${longContent} Successor.` }, null);
    expect(keys(noop)).toEqual(['entry_id', 'fields_changed', 'history_id', 'version']);
  });
  test('[CHANGE T20 negative] with edits: the receipt with exact values; flag only for CRLF; identity update has none, identity supersede has one', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1, { content: BASE });
    const up = await updateEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Note.' }, { op: 'replace', old_text: 'Front one', new_text: 'Front 1' }] } as any, null);
    const expectedAfter = `${BASE.replace('Front one', 'Front 1')}\nNote.`;
    expect(body(db, id).content).toBe(expectedAfter);
    expect(up.content_edits).toEqual({ applied: 2, chars_before: BASE.length, chars_after: expectedAfter.length });
    expect(keys(up)).toEqual(['content_edits', 'entry_id', 'fields_changed', 'history_id', 'version']);
    const ident = await updateEntry(db, { entry_id: id, version: 2, content_edits: [{ op: 'replace', old_text: 'Note.', new_text: 'Note.' }] } as any, null);
    expect('content_edits' in ident).toBe(false);
    const sup = await supersedeEntry(db, { entry_id: id, version: 2, content_edits: [{ op: 'replace', old_text: 'Note.', new_text: 'Note.' }], reason: 'r' } as any, null);
    expect(sup.content_edits).toEqual({ applied: 1, chars_before: expectedAfter.length, chars_after: expectedAfter.length });
    expect(keys(sup)).toEqual(['compact_summary_status', 'content_edits', 'new_entry_id', 'old_entry_id', 'old_entry_invalidated_at', 'successor_metadata', 'warnings']);
    const crlfId = seed(db, 2, { content: 'line one\r\nline two\r\n' });
    const crlf = await updateEntry(db, { entry_id: crlfId, version: 1, content_edits: [{ op: 'replace', old_text: 'two', new_text: '2' }] } as any, null);
    expect(crlf.content_edits).toEqual({ applied: 1, chars_before: 20, chars_after: 16, line_endings_normalized: true });
  });
});

describe('CP-stm-096 T24 cross-project edits', () => {
  test('[CHANGE T24] a cross-project update by edits writes the target entry; the source project is unchanged', async () => {
    const fed = federationFixture();
    const local = fed.project('own-name', UUID); const target = fed.project('other', OTHER);
    try {
      const id = seed(target.db, 1, { entry_id: `${OTHER}:1` });
      const localBefore = snapshot(local.db);
      const out = await updateEntry(local.db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Remote note.' }], target_project: 'other' } as any, null, undefined, fed.fed);
      expect(out.version).toBe(2);
      expect(body(target.db, id).content).toBe(`${longContent}\n\nRemote note.`);
      expect(snapshot(local.db)).toBe(localBefore);
    } finally { fed.close(); }
  });
  test('[PRESERVE T24 negative] a wrong target_project is TARGET_NOT_FOUND', async () => {
    const fed = federationFixture();
    const local = fed.project('own-name', UUID);
    try {
      await expect(updateEntry(local.db, { entry_id: `${OTHER}:1`, version: 1, content: 'x', target_project: 'missing' } as any, null, undefined, fed.fed))
        .rejects.toThrow('TARGET_NOT_FOUND');
      await expect(updateEntry(local.db, { entry_id: `${OTHER}:1`, version: 1, content_edits: [{ op: 'append', text: 'x' }], target_project: 'missing' } as any, null, undefined, fed.fed))
        .rejects.toThrow('TARGET_NOT_FOUND');
    } finally { fed.close(); }
  });
});

describe('CP-stm-096 T25 audit reason', () => {
  test('[CHANGE T25] edited writes get the (n content edits) suffix', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1, { content: BASE });
    await updateEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'A.' }, { op: 'insert_before', anchor: 'Front one', text: 'Pre. ' }] } as any, null);
    const sup = await supersedeEntry(db, { entry_id: id, version: 2, content_edits: [{ op: 'append', text: 'B.' }], reason: 'Why' } as any, null);
    expect(audit(db).map(a => [a.action, a.decision_reason])).toEqual([
      ['UPDATE', 'Updated fields: content, compact_summary (2 content edits)'],
      ['SUPERSEDE', `Superseded by ${sup.new_entry_id}: Why`],
      ['CREATE', `Supersession replacement for ${id} (1 content edits)`],
    ]);
  });
  test('[PRESERVE T25 negative] full-text writes keep today\'s reason exactly', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1);
    await updateEntry(db, { entry_id: id, version: 1, content: `${longContent} A.` }, null);
    const sup = await supersedeEntry(db, { entry_id: id, new_content: 'Whole.', reason: 'Why' }, null);
    expect(audit(db).map(a => [a.action, a.decision_reason])).toEqual([
      ['UPDATE', 'Updated fields: content, compact_summary'],
      ['SUPERSEDE', `Superseded by ${sup.new_entry_id}: Why`],
      ['CREATE', `Supersession replacement for ${id}`],
    ]);
  });
});
