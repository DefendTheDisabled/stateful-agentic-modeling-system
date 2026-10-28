/**
 * CP-stm-109 C9: the dropped-text receipt (src/write/dropped.ts). Unit cases mirror the registered calibration units
 * (Artifacts_Agents/evidence/cp109/c9/calibration/, registration de95fe6d): a whole sentence the new text drops is
 * listed (R022 F22-4); a sentence reworded with its words kept is not (D8-r1's retained falsifier); a summary-only
 * claim the new summary and body both drop is listed under summary (the 1260 repair), while one the body holds is not;
 * a sentence that moved into a cited entry is not listed. Integration: the tool layer (droppedBefore, the unchanged
 * core write, droppedAfter, withDropped) adds the receipt before CP-096's edit receipt, which stays the last key; a
 * write that drops nothing gets none; the core write outputs never carry it (CP-060's verifier checks their keys).
 * Author: Partner-Opus 2026-10-28
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { supersedeEntry, updateEntry, writeEntry } from '../../src/write/tools.js';
import {
  DROPPED_MAX_CONTENT_LINES, DROPPED_NOTE, distinctiveTokens, droppedAfter, droppedBefore, droppedReceipt, listDropped, sentencesOf, withDropped,
} from '../../src/write/dropped.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installSearchCoverage } from '../../src/core/search-coverage-schema.js';
import type { EmbeddingProvider, SessionContext, WriteInput } from '../../src/types.js';
import { seedProjectMeta } from '../fixtures/test-helpers.js';
import { GPU_ATTR, createWriterTestDb as createTestDb } from '../fixtures/cp106-writer-fixture.js';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } } });
const WRITER: SessionContext = {
  session_id: 'ses_cp109_c9', project_path: 'cp109-c9', session_index: 3, session_injected: true,
  agent_name: 'cp109-c9', entries_created: 0, entries_modified: 0, entries_accessed: 0, queries_executed: 0,
  entries_loaded: 0, context_peak_pct: null, last_activity_at: '2026-10-28T12:00:00-05:00',
  recent_term_windows: new Map(), recentTurns: [], last_critical_check_at: null, message_count: 1,
};
function provider(): EmbeddingProvider {
  const embed = (text: string) => { const v = new Float32Array(768); for (let i = 0; i < text.length; i++) v[i % 768] += (text.charCodeAt(i) % 7) - 3; let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map(x => x / n); };
  return { dimensions: 768, modelId: EMBEDDING_MODEL_ID, async embedDocument(t: string) { return embed(t); }, async embedQuery(t: string) { return embed(t); },
    async embedDocumentAttributed(t: string) { return { vector: embed(t), binding: 'webgpu/fp16' as const, attribution: GPU_ATTR }; } };
}
function project(): Database {
  const { db } = createTestDb();
  open.push(db);
  seedProjectMeta(db, 'cp109');
  db.query("INSERT OR REPLACE INTO project_meta (key, value) VALUES ('project_name', 'cp109')").run();
  installSearchCoverage(db);
  return db;
}
async function create(db: Database, content: string, summary = 'A faithful agent summary of this test entry and its scope.'): Promise<string> {
  const out = await writeEntry(db, { type: 'project_state', section: 'implementation-tracking/test', skip_audn: true, injection_priority: 'SEARCH_AVAILABLE',
    title: 'C9 entry', content, compact_summary: summary } as WriteInput, provider(), WRITER);
  expect(out.action).toBe('CREATE');
  return out.entry_id;
}

const OLD = [
  'Stage A merges first, ahead of CP-stm-081/083/084/085.',
  'R3 now requires per-session enumeration statements under 100ms warm on largest sessions.',
  'Field tests precede each merge.',
  'Restored backups appear to lack session-index tables (inferred, unreproduced).',
].join(' ');

describe('CP-stm-109 C9: the listing rule', () => {
  test("report 71's sentence split and distinctive tokens", () => {
    expect(sentencesOf('One sentence. Two!\nThree')).toEqual(['One sentence. ', 'Two!\n', 'Three']);
    expect(distinctiveTokens('Field tests precede each merge.')).toEqual(['precede']);
    expect(distinctiveTokens('See `read=0` at state-model:1137, 2.5%.')).toEqual(['read=0', 'state-model:1137', '2.5%']);
  });
  test('a dropped whole sentence is listed; kept and reworded sentences are not (F22-4 vs F22-3)', () => {
    const next = 'Stage A merges first, ahead of CP-stm-081/083/084/085. R3 requires warm per-session enumeration statements under 100 ms. Restored backups may lack session-index tables; this is inferred and unreproduced.';
    const { listed, kept, total } = listDropped(OLD, next, '');
    expect(listed).toEqual(['Field tests precede each merge.']);
    expect([kept, total]).toEqual([1, 4]);
  });
  test('matching ignores whitespace (statements<100ms equals statements <100 ms)', () => {
    expect(listDropped('Each statement<100ms warm per-session holds.', 'Each statement <100 ms warm per-session holds now.', '').listed).toEqual([]);
  });
  test("a falsifier kept in a reworded sentence is not listed; one replaced by another condition is (D8-r1 vs D8-r2)", () => {
    const old = 'Falsify the opportunity if request-level instrumentation materially shrinks the strict `read=0` population.';
    expect(listDropped(old, 'Reassess the earlier opportunity claim if request-level instrumentation materially shrinks the strict `read=0` population.', '').listed).toEqual([]);
    expect(listDropped(old, 'Reassess the opportunity if workload or TTL materially changes.', '').listed).toEqual([old]);
  });
  test('a sentence that moved into an entry the new text cites is not listed', () => {
    expect(listDropped(OLD, 'Stage A merges first, ahead of CP-stm-081/083/084/085.', 'Field tests precede each merge. R3 requires per-session enumeration statements under 100ms warm on largest sessions. Restored backups appear to lack session-index tables (inferred, unreproduced).').listed).toEqual([]);
  });
});

describe('CP-stm-109 C9: write results', () => {
  test('sams_supersede lists the dropped sentence, the summary-only claim, and no kept claim', async () => {
    const db = project();
    const id = await create(db, `${OLD} CP-037 is default-off with 1h-only enablement.`,
      'CP-037 is default-off. A new field scan measures delegation at ~0.7%, not 2.5–5.3%, of cache-write. Retaining or rescoping requires user policy.');
    const before = droppedBefore(db, [id])!;
    const core = await supersedeEntry(db, { entry_id: id, version: 1, reason: 'Stage A in field test',
      new_content: 'Stage A merges first, ahead of CP-stm-081/083/084/085. R3 requires per-session enumeration statements under 100ms warm on largest sessions. Restored backups appear to lack session-index tables (inferred, unreproduced). CP-037 is default-off with 1h-only enablement.',
      compact_summary: 'Stage A merges first; CP-037 is default-off with 1h-only enablement; restored backups may lack index tables.' } as any, provider(), WRITER);
    expect('dropped' in core).toBe(false);
    const out: any = withDropped(core, droppedAfter(db, before, core.new_entry_id));
    expect(out.dropped?.note).toBe(DROPPED_NOTE);
    expect(DROPPED_NOTE).toContain('its meaning may survive in other words');
    expect(out.dropped?.content).toEqual(['Field tests precede each merge.']);
    expect(out.dropped?.summary?.join(' ')).toContain('~0.7%');
    expect(out.dropped?.summary?.join(' ')).toContain('user policy');
    expect(out.dropped?.summary?.join(' ')).not.toContain('default-off');
    expect(out.dropped?.kept_verbatim).toBe('3 of 5 old sentences');
  });
  test('sams_update with content_edits keeps CP-096 receipt last; a write that drops nothing has no receipt', async () => {
    const db = project();
    const id = await create(db, OLD);
    const before = droppedBefore(db, [id])!;
    const core = await updateEntry(db, { entry_id: id, version: 1, reason: 'edit',
      content_edits: [{ op: 'replace', old_text: 'Field tests precede each merge.', new_text: 'Sean decides each merge.' }] } as any, provider(), WRITER);
    expect('dropped' in core).toBe(false);
    const out: any = withDropped(core, droppedAfter(db, before, core.entry_id));
    expect(out.dropped?.content).toEqual(['Field tests precede each merge.']);
    const keys = Object.keys(out);
    expect(keys[keys.length - 1]).toBe('content_edits');
    expect(keys.indexOf('dropped')).toBeLessThan(keys.indexOf('content_edits'));
    const before2 = droppedBefore(db, [id])!;
    const quiet = await updateEntry(db, { entry_id: id, version: 2, reason: 'add',
      content_edits: [{ op: 'insert_after', anchor: 'Sean decides each merge.', text: ' The field test continues.' }] } as any, provider(), WRITER);
    expect(droppedAfter(db, before2, quiet.entry_id)).toBeUndefined();
    expect(droppedBefore(db, [id], 'another-project')).toBeUndefined();
  });
  test('a cited entry counts as a holder only while current (current holder vs superseded holder)', async () => {
    const db = project();
    const gate = 'Field tests precede each merge, including Stage B.';
    const holder = await create(db, `Release gates for the session-index work. ${gate} Sean decides each merge.`);
    const n = holder.split(':').pop();
    const target = await create(db, `Stage A is in field test. ${gate} The canonical line is the rollback.`);
    const rewrite = `Stage A is in field test; gates are held in cp109:${n}. The canonical line is the rollback.`;
    const t1 = (await updateEntry(db, { entry_id: target, version: 1, reason: 'move', content: rewrite } as any, provider(), WRITER)).entry_id;
    const current = droppedReceipt(db, { oldContent: `Stage A is in field test. ${gate} The canonical line is the rollback.`, newContent: rewrite, exclude: [] });
    expect(current).toBeUndefined();
    await supersedeEntry(db, { entry_id: holder, version: 1, reason: 'gates changed', new_content: 'Release gates for the session-index work: Sean decides each merge.' } as any, provider(), WRITER);
    const stale = droppedReceipt(db, { oldContent: `Stage A is in field test. ${gate} The canonical line is the rollback.`, newContent: rewrite, exclude: [] });
    expect(stale?.content).toEqual([gate]);
    expect(t1).toBe(target);
  });
  test('the receipt caps its content list and counts the rest', () => {
    const db = project();
    const many = Array.from({ length: 50 }, (_, i) => `Obligation number${i} constrains deployment${i} permanently.`).join(' ');
    const r = droppedReceipt(db, { oldContent: many, newContent: 'Nothing remains.', exclude: [] })!;
    expect(r.content).toHaveLength(DROPPED_MAX_CONTENT_LINES);
    expect(r.more).toBe(50 - DROPPED_MAX_CONTENT_LINES);
  });
});

describe('CP-stm-109 C9: where the receipt is wired', () => {
  const root = resolve(import.meta.dir, '../..');
  const plugin = readFileSync(resolve(root, 'src/plugin/tools.ts'), 'utf8');
  const manager = readFileSync(resolve(root, 'src/templates/agent/state-manager.md'), 'utf8');
  test('the three content-writing tools add it; the core write functions do not', () => {
    expect(plugin).toContain('withDropped(result, droppedAfter(deps.db, before, result.entry_id))');
    expect(plugin.split('withDropped(result, droppedAfter(deps.db, before, result.new_entry_id))').length).toBe(3);
    expect(readFileSync(resolve(root, 'src/write/tools.ts'), 'utf8')).not.toContain('droppedAfter');
  });
  test("item 7's completion rule covers restoring what the receipt shows was lost", () => {
    expect(manager).toContain("or the `dropped` list of a supersede or merge in this request shows an unintended loss in the successor it created, `sams_update` that successor, in the same request, to carry, cite or restore it: that completes the supersession or merge and is not a new content change under the working-model rule.");
  });
});
