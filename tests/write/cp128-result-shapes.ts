/**
 * CP-stm-128 A4: the write results of calls that give no links, as key-order shapes. The golden file
 * (tests/fixtures/cp128/result-shapes-golden.json) was generated from sams-3.x c4dd84d1, before any CP-128 change,
 * by tests/fixtures/cp128/make-result-golden.ts; cp128-result-golden.test.ts compares every later build with it.
 * A shape keeps each object's keys in order and replaces every leaf with its type, so it pins the key order and the
 * keys present, not the values. Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import type { Database } from 'bun:sqlite';
import { WriterProvider, writerDb } from '../fixtures/cp106-writer-fixture.js';
import { writeEntry, updateEntry, supersedeEntry, mergeEntries } from '../../src/write/tools.js';
import { computeSHA256 } from '../../src/write/pipeline.js';
import { normalizeForHashing } from '../../src/injection/anti-feedback.js';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';

export type Shape = string | Shape[] | { [key: string]: Shape };

export function shapeOf(value: unknown): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length ? [shapeOf(value[0])] : [];
  if (typeof value === 'object') {
    const out: { [key: string]: Shape } = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) out[key] = shapeOf(inner);
    return out;
  }
  return typeof value;
}

/** As the tool handlers deliver it: JSON text, so undefined members are gone. */
const delivered = (result: unknown) => JSON.parse(JSON.stringify(result));

const EDITS = [{ op: 'replace', old_text: 'first', new_text: 'second' }];
const noVector = () => { const p = new WriterProvider(); p.vector = null; return p; };

async function created(db: Database, content: string, provider = new WriterProvider()): Promise<string> {
  const out = await writeEntry(db, { type: 'observation', content, skip_audn: true }, provider);
  if (out.action !== 'CREATE') throw new Error(`fixture write not created: ${out.action}`);
  return out.entry_id;
}

type Scenario = (db: Database) => Promise<unknown>;

/** Every write function and every outcome a write can report, each with the optional keys it can carry. */
export const SCENARIOS: Record<string, Scenario> = {
  'create': async db => writeEntry(db, { type: 'observation', content: 'A plain new observation about the golden fixture.' }, new WriterProvider()),
  'create, skip_audn': async db => writeEntry(db, { type: 'observation', content: 'A skipped duplicate check entry.', skip_audn: true }, new WriterProvider()),
  'create, no vector (embedding, duplicate_check, meaning_skipped)': async db => {
    const p = noVector(); p.miss = 'service_starting';
    return writeEntry(db, { type: 'observation', content: 'A cold start observation for the golden fixture.' }, p);
  },
  'create, summary warning': async db => writeEntry(db, { type: 'observation',
    content: 'A long enough body that the summary rules apply to it. '.repeat(8), compact_summary: 'x' }, new WriterProvider()),
  'reinforce, hash before embedding': async db => {
    await created(db, 'The same words twice in the golden fixture.');
    return writeEntry(db, { type: 'observation', content: 'The same words twice in the golden fixture.' }, new WriterProvider());
  },
  'reinforce, AUDN hash after embedding': async db => {
    const content = 'Words written during the embedding call of another write.';
    const p = new WriterProvider();
    p.beforeReturn = async () => {
      p.beforeReturn = undefined;
      const hash = await computeSHA256(normalizeForHashing(content));
      const id = await created(db, 'placeholder text for the concurrent row', new WriterProvider());
      db.query('UPDATE state_entries SET content = ?, content_hash = ? WHERE entry_id = ?').run(content, hash, id);
    };
    return writeEntry(db, { type: 'observation', content }, p);
  },
  'merge suggested': async db => {
    await created(db, 'zebras gallop silently across the plain');
    return writeEntry(db, { type: 'observation', content: 'entirely different words here', section: 'observations' }, new WriterProvider());
  },
  'merge suggested, words only (duplicate_check)': async db => {
    await created(db, 'zebras gallop silently across the plain');
    const p = new WriterProvider(); p.attribution = null;
    return writeEntry(db, { type: 'observation', content: 'zebras gallop silently across the plain today', section: 'observations' }, p);
  },
  'update, no change': async db => {
    const id = await created(db, 'An entry that is not changed.');
    return updateEntry(db, { entry_id: id, version: 1, title: undefined }, new WriterProvider());
  },
  'update, metadata only': async db => {
    const id = await created(db, 'An entry whose tags change.');
    return updateEntry(db, { entry_id: id, version: 1, tags: ['golden'], reason: 'tags' }, new WriterProvider());
  },
  'update, status to disputed': async db => {
    const id = await created(db, 'An entry that becomes disputed.');
    return updateEntry(db, { entry_id: id, version: 1, epistemic_status: 'disputed', reason: 'status' }, new WriterProvider());
  },
  'update, text change': async db => {
    const id = await created(db, 'An entry whose text changes: first.');
    return updateEntry(db, { entry_id: id, version: 1, content: 'An entry whose text changes: second.', reason: 'text' }, new WriterProvider());
  },
  'update, content_edits with no vector (embedding, content_edits)': async db => {
    const id = await created(db, 'An entry edited in place: first.');
    return updateEntry(db, { entry_id: id, version: 1, content_edits: EDITS, reason: 'edits' } as never, noVector());
  },
  'update, content_edits leaving the text unchanged (warnings)': async db => {
    const id = await created(db, 'An entry edited in place: first.');
    return updateEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'replace', old_text: 'first', new_text: 'first' }], reason: 'edits' } as never, new WriterProvider());
  },
  'update, rejected summary only (second guard)': async db => {
    const id = await created(db, 'A long enough body that the summary rules apply to it. '.repeat(8));
    return updateEntry(db, { entry_id: id, version: 1, compact_summary: 'x' }, new WriterProvider());
  },
  'supersede': async db => {
    const id = await created(db, 'An entry replaced by a successor: first.');
    return supersedeEntry(db, { entry_id: id, new_content: 'The successor of the replaced entry.', reason: 'replaced' }, new WriterProvider());
  },
  'supersede, different_subject': async db => {
    const id = await created(db, 'An entry replaced by another subject: first.');
    return supersedeEntry(db, { entry_id: id, new_content: 'A successor on another subject.', reason: 'replaced', different_subject: true }, new WriterProvider());
  },
  'supersede, content_edits with no vector (embedding, content_edits)': async db => {
    const id = await created(db, 'An entry superseded by edits: first.');
    return supersedeEntry(db, { entry_id: id, version: 1, content_edits: EDITS, reason: 'edits' } as never, noVector());
  },
  'merge': async db => {
    const a = await created(db, 'First source of a merge.');
    const b = await created(db, 'Second source of a merge.');
    return mergeEntries(db, { source_entry_ids: [a, b], content: 'The merged account of both sources.' }, new WriterProvider());
  },
  'merge, different_subject, no vector': async db => {
    const a = await created(db, 'First source of a merge.');
    const b = await created(db, 'Second source of a merge.');
    return mergeEntries(db, { source_entry_ids: [a, b], content: 'A merged entry on another subject.', different_subject: true }, noVector());
  },
  'merge, low coherence (warning)': async db => {
    const p = new WriterProvider();
    p.vectors = text => { const v = new Float32Array(p.dimensions); v[text.startsWith('First') ? 0 : 1] = 1; return v; };
    const a = await created(db, 'First source, on one axis.', p);
    const b = await created(db, 'Second source, on another axis.', p);
    return mergeEntries(db, { source_entry_ids: [a, b], content: 'A merge of two incoherent sources.' }, p);
  },
};

/** Runs every scenario on its own fresh database and returns its delivered shape, in scenario order. */
export async function resultShapes(): Promise<Record<string, Shape>> {
  const shapes: Record<string, Shape> = {};
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    const db = writerDb();
    try { shapes[name] = shapeOf(delivered(await scenario(db))); }
    finally { db.close(); resetEmbeddingHealthForTests(); }
  }
  return shapes;
}
