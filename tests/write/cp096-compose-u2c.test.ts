/**
 * CP-stm-096 §8 T27 (G-COMPOSE, composed tree only: CP-096 + CP-090 U2-C revision 1 + CP-095): an edited supersede
 * with different_subject omitted, false and true records U2-C's metadata and subject_continues and carries CP-096's
 * receipt; a stale-version refusal leaves no successor, metadata, lineage or continuity effect.
 * Author: Partner-Opus (ses_ea4f2702bffeA9mLKPz6r5Gh3r) 2026-10-20T16:35-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { supersedeEntry, updateEntry } from '../../src/write/tools.js';
import { VersionConflictError } from '../../src/errors.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { fixture, seed, body, snapshot, tools, ctx } from '../fixtures/cp084.js';

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } } });
const BASE = 'Front one: the cohort is 92 starts.\n\nFront two: the harness stays sealed.\n';
const EDITS = [{ op: 'replace', old_text: '92 starts', new_text: '93 starts' }];
const FINAL = 'Front one: the cohort is 93 starts.\n\nFront two: the harness stays sealed.\n';
const RECEIPT = { applied: 1, chars_before: BASE.length, chars_after: FINAL.length };

describe('CP-stm-096 T27 edited supersede with U2-C different_subject', () => {
  for (const [label, flag, continuity, continues] of [
    ['omitted', undefined, undefined, undefined],
    ['false', false, undefined, true],
    ['true', true, 'different', false],
  ] as const) {
    test(`[T27] different_subject ${label}: U2-C metadata and subject_continues, CP-096 receipt, key order`, async () => {
      const { db } = fixture(); open.push(db);
      const id = seed(db, 1, { content: BASE });
      const args: Record<string, unknown> = { entry_id: id, version: 1, content_edits: EDITS, reason: 'r' };
      if (flag !== undefined) args.different_subject = flag;
      const out = JSON.parse(await tools(db).sams_supersede.execute(args, ctx));
      expect(out.code).toBeUndefined();
      const succ = body(db, out.new_entry_id);
      expect(succ.content).toBe(FINAL);
      expect(JSON.parse(succ.metadata).subject_continuity).toBe(continuity);
      expect(out.subject_continues).toBe(continues);
      expect('subject_continues' in out).toBe(flag !== undefined);
      expect(out.content_edits).toEqual(RECEIPT);
      const keys = Object.keys(out);
      expect(keys.indexOf('content_edits')).toBe(keys.length - 1);
      if (flag !== undefined) expect(keys.indexOf('subject_continues')).toBe(keys.indexOf('compact_summary_status') + 1);
    });
  }
  test('[T27 negative] a stale version leaves no successor, metadata, lineage or continuity effect (pre-check and in-transaction)', async () => {
    const { db } = fixture(); open.push(db);
    const id = seed(db, 1, { content: BASE });
    await updateEntry(db, { entry_id: id, version: 1, title: 'Moved on' }, null);
    const before = snapshot(db);
    const stale = JSON.parse(await tools(db).sams_supersede.execute({ entry_id: id, version: 1, content_edits: EDITS, reason: 'r', different_subject: true }, ctx));
    expect(stale.code).toBe('VERSION_CONFLICT');
    expect(snapshot(db)).toBe(before);
    // In-transaction: an update lands during embedding.
    let ran = false; let after = '';
    const v = new Float32Array(768); v[0] = 1;
    const provider: EmbeddingProvider = {
      dimensions: 768, modelId: 'cp096-t27',
      async embedDocument() { if (!ran) { ran = true; await updateEntry(db, { entry_id: id, version: 2, title: 'Again' }, null); after = snapshot(db); } return v; },
      async embedQuery() { return v; },
    };
    const raced = supersedeEntry(db, { entry_id: id, version: 2, content_edits: EDITS, reason: 'r', different_subject: true } as any, provider);
    await expect(raced).rejects.toBeInstanceOf(VersionConflictError);
    expect(snapshot(db)).toBe(after);
    expect(body(db, id).invalid_at).toBeNull();
    expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM state_lineage').get()!.n).toBe(0);
  });
});
