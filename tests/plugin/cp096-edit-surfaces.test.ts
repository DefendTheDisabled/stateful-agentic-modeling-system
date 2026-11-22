/**
 * CP-stm-096 §8 T21–T23: the native tool surface for content_edits — unknown-parameter hints, CONTENT_EDIT
 * serialization (native) versus thrown errors (direct core), and the native schema. The MCP bridge's arms were retired
 * with src/plugin/mcp-bridge.ts (E1-B); the bridge handlers called core directly, so their thrown-error checks are kept
 * below against core, and the schema parity the bridge was held to is stated against the native schema.
 * [CHANGE] tests fail on d75a812; [PRESERVE] tests pass on both.
 * Author: Partner-Opus (ses_ea4f2702bffeA9mLKPz6r5Gh3r) 2026-10-20T16:35-05:00
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import * as nativeTools from '../../src/plugin/tools.js';
import { updateEntry, supersedeEntry } from '../../src/write/tools.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { fixture, seed, body, snapshot, tools, ctx } from '../fixtures/cp084.js';

const open: Database[] = [];
afterEach(() => { for (const db of open.splice(0)) { try { db.close(); } catch { /* closed */ } } });

const BASE = 'Alpha one. Beta two. Gamma three. Beta two.\n';
function project() {
  const { db } = fixture(); open.push(db);
  const id = seed(db, 1, { content: BASE });
  return { db, id };
}
async function thrown(p: Promise<unknown>): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a throw');
}

describe('CP-stm-096 T21 unknown-parameter hint', () => {
  test('[CHANGE T21] edits on either tool is UNKNOWN_PARAMETER with the content_edits hint, before dispatch', async () => {
    const { db, id } = project();
    const before = snapshot(db);
    const t = tools(db);
    const up = JSON.parse(await t.sams_update.execute({ entry_id: id, version: 1, edits: [{ op: 'append', text: 'x' }] }, ctx));
    expect(up.code).toBe('UNKNOWN_PARAMETER');
    expect(up.hints).toEqual({ edits: 'content_edits' });
    const sup = JSON.parse(await t.sams_supersede.execute({ entry_id: id, edits: [], content: 'x', reason: 'r' }, ctx));
    expect(sup.code).toBe('UNKNOWN_PARAMETER');
    expect(sup.hints).toEqual({ edits: 'content_edits', content: 'new_content' });
    expect(snapshot(db)).toBe(before);
  });
  test('[CHANGE T21 negative] content_edits is accepted on both tools; edits on another tool gets no hint', async () => {
    const { db, id } = project();
    const t = tools(db);
    const up = JSON.parse(await t.sams_update.execute({ entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Note.' }] }, ctx));
    expect(up.code).toBeUndefined();
    expect(up.version).toBe(2);
    const sup = JSON.parse(await t.sams_supersede.execute({ entry_id: id, version: 2, content_edits: [{ op: 'append', text: 'More.' }], reason: 'r' }, ctx));
    expect(sup.new_entry_id).toBeTruthy();
    const write = JSON.parse(await t.sams_write.execute({ type: 'observation', content: 'x', edits: [] }, ctx));
    expect(write.code).toBe('UNKNOWN_PARAMETER');
    expect(write.hints).toEqual({});
  });
});

describe('CP-stm-096 T22 CONTENT_EDIT serialization and propagation', () => {
  const problems: Array<[string, unknown, Record<string, unknown>]> = [
    ['not_found', [{ op: 'replace', old_text: 'Alpha  one.', new_text: 'x' }], { problem: 'not_found', edit: 1, near_match: 'Alpha one.', failed_edits: [1] }],
    ['ambiguous', [{ op: 'replace', old_text: 'Beta two.', new_text: 'x' }], {
      problem: 'ambiguous', edit: 1, matches: 2, failed_edits: [1],
      occurrences: [{ before: 'Alpha one. ', after: ' Gamma three. Beta two.\n' }, { before: 'Alpha one. Beta two. Gamma three. ', after: '\n' }],
    }],
    ['overlap', [{ op: 'replace', old_text: 'Alpha one.', new_text: 'x' }, { op: 'insert_before', anchor: 'Alpha', text: 'y' }], { problem: 'overlap', edit: 1, other_edit: 2 }],
    ['invalid', [{ op: 'bogus' }], { problem: 'invalid', edit: 1 }],
    ['empty_result', [{ op: 'replace', old_text: BASE, new_text: '' }], { problem: 'empty_result', edit: null }],
  ];
  test('[CHANGE T22] every problem through native execute returns CONTENT_EDIT JSON with exactly its fields', async () => {
    const { db, id } = project();
    const before = snapshot(db);
    const t = tools(db);
    for (const [label, edits, fields] of problems) {
      for (const [name, args] of [
        ['sams_update', { entry_id: id, version: 1, content_edits: edits }],
        ['sams_supersede', { entry_id: id, version: 1, content_edits: edits, reason: 'r' }],
      ] as const) {
        const out = JSON.parse(await (t as any)[name].execute(args, ctx));
        const { error, code, ...rest } = out;
        expect({ label, name, code, rest }).toEqual({ label, name, code: 'CONTENT_EDIT', rest: fields });
        expect(String(error).startsWith('CONTENT_EDIT: ')).toBe(true);
      }
    }
    expect(snapshot(db)).toBe(before);
  });
  test('[CHANGE T22 negative] through core directly, a ContentEditError is thrown', async () => {
    const { db, id } = project();
    const { ContentEditError } = await import('../../src/errors.js');
    // The two arguments the bridge handlers were called with, now given to the writers they called.
    const viaCoreAmbiguous = await thrown(updateEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'replace', old_text: 'Beta two.', new_text: 'x' }] } as any, null));
    expect(viaCoreAmbiguous).toBeInstanceOf(ContentEditError);
    expect(viaCoreAmbiguous.problem).toBe('ambiguous');
    const viaCoreBogus = await thrown(supersedeEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'bogus' }], reason: 'r' } as any, null));
    expect(viaCoreBogus).toBeInstanceOf(ContentEditError);
    const viaCore = await thrown(updateEntry(db, { entry_id: id, version: 1, content_edits: [] } as any, null));
    expect(viaCore).toBeInstanceOf(ContentEditError);
    expect(viaCore.message).toBe('CONTENT_EDIT: content_edits must be a non-empty list of edits.');
    const viaCoreSup = await thrown(supersedeEntry(db, { entry_id: id, version: 1, content_edits: [{ op: 'replace', old_text: 'Missing.', new_text: 'x' }], reason: 'r' } as any, null));
    expect(viaCoreSup).toBeInstanceOf(ContentEditError);
    expect(viaCoreSup.problem).toBe('not_found');
    expect(body(db, id).version).toBe(1);
    expect(body(db, id).invalid_at).toBeNull();
  });
  test('[CHANGE T22 negative] a non-business throw during an edited write still propagates natively', async () => {
    const { db, id } = project();
    const failing: EmbeddingProvider = {
      dimensions: 768, modelId: 'cp096-throwing',
      async embedDocument() { throw new Error('provider exploded'); },
      async embedQuery() { throw new Error('provider exploded'); },
    };
    const t = tools(db, { embeddingProvider: failing });
    await expect(t.sams_update.execute({ entry_id: id, version: 1, content_edits: [{ op: 'append', text: 'Note.' }] }, ctx)).rejects.toThrow('provider exploded');
    expect(body(db, id).version).toBe(1);
  });
});

describe('CP-stm-096 T23 native schema', () => {
  test('[CHANGE T23] the native schema publishes content_edits, supersede version and the relaxed required list, with the exact strings', () => {
    const { db } = project();
    const t = tools(db);
    const update = z.toJSONSchema(z.object(t.sams_update.args)) as any;
    const supersede = z.toJSONSchema(z.object(t.sams_supersede.args)) as any;
    expect(update.properties.content.description).toBe(nativeTools.CONTENT_DESCRIPTION);
    expect(update.properties.content_edits.description).toBe(nativeTools.UPDATE_CONTENT_EDITS_DESCRIPTION);
    expect(supersede.properties.new_content.description).toBe(nativeTools.NEW_CONTENT_DESCRIPTION);
    expect(supersede.properties.content_edits.description).toBe(nativeTools.SUPERSEDE_CONTENT_EDITS_DESCRIPTION);
    expect(supersede.properties.version).toEqual({ type: 'number', description: nativeTools.SUPERSEDE_VERSION_DESCRIPTION });
    expect(supersede.required).toEqual(['entry_id', 'reason']);
    expect(update.required).toEqual(['entry_id', 'version']);
    // The content-edit item as the host lowers the native Zod item: its five properties with types, enum and descriptions,
    // and the required op. Zod's own additionalProperties:false is the host lowering's. This literal is the item the retired
    // scaffold's copy was held equal to (the copy omitted that keyword; JSON Schema's default permits extra keys, which core names).
    for (const schema of [update.properties.content_edits, supersede.properties.content_edits]) {
      expect(schema.type).toBe('array');
      const { additionalProperties, ...item } = schema.items;
      expect(additionalProperties).toBe(false);
      expect(item).toEqual({ type: 'object', required: ['op'], properties: {
        op: { type: 'string', enum: ['replace', 'insert_after', 'insert_before', 'append'], description: nativeTools.EDIT_OP_DESCRIPTION },
        old_text: { type: 'string', description: nativeTools.EDIT_OLD_TEXT_DESCRIPTION },
        new_text: { type: 'string', description: nativeTools.EDIT_NEW_TEXT_DESCRIPTION },
        anchor: { type: 'string', description: nativeTools.EDIT_ANCHOR_DESCRIPTION },
        text: { type: 'string', description: nativeTools.EDIT_TEXT_DESCRIPTION },
      } });
    }
    expect((t.sams_supersede.args as any).version.description).toBe(nativeTools.SUPERSEDE_VERSION_DESCRIPTION);
    expect((t.sams_update.args as any).content.description).toBe(nativeTools.CONTENT_DESCRIPTION);
    expect((t.sams_supersede.args as any).new_content.description).toBe(nativeTools.NEW_CONTENT_DESCRIPTION);
    expect((t.sams_supersede.args as any).new_content.isOptional()).toBe(true);
  });
  test('[CHANGE T23] the exact §5.6 strings', () => {
    expect(nativeTools.CONTENT_DESCRIPTION).toBe("The entry's complete new text. To change only part of it, give content_edits instead.");
    expect(nativeTools.NEW_CONTENT_DESCRIPTION).toBe("The successor's complete text. Give this or content_edits.");
    expect(nativeTools.UPDATE_CONTENT_EDITS_DESCRIPTION).toBe("Changes to the entry's content at the version you name, instead of its complete text in content (give at most one of the two). " + nativeTools.CONTENT_EDIT_RULES);
    expect(nativeTools.SUPERSEDE_CONTENT_EDITS_DESCRIPTION).toBe("The successor's content, built by changing the old entry's content at the version you name (version is then required), instead of its complete text in new_content (give one of the two). " + nativeTools.CONTENT_EDIT_RULES);
    expect(nativeTools.CONTENT_EDIT_RULES).toBe("Quote text exactly as the entry stores it, whitespace and punctuation included; CRLF line ends match LF, and an entry stored with CRLF is saved with LF throughout. Every quote is matched against the text you read, not against another edit's result. Edits may not overlap, and an insertion may not touch a replaced span or share its point with another insertion; combine such edits into one. All edits apply or none does: if a quote is missing or occurs more than once, the entry is not written; the error names each failing edit and, for the first, shows the stored text around a repeated quote or may show text that differs from a missing quote only in whitespace. The result is stored as the same complete text would be: summary rules, keyword index, embedding and change history are unchanged.");
    expect(nativeTools.SUPERSEDE_VERSION_DESCRIPTION).toBe("The old entry's version as you read it (sams_get_state). Required with content_edits; recommended with new_content. When given, the supersede is refused with VERSION_CONFLICT if the entry's version has changed since.");
    expect(nativeTools.EDIT_OP_DESCRIPTION).toBe('replace, insert_after, insert_before or append');
    expect(nativeTools.EDIT_OLD_TEXT_DESCRIPTION).toBe('replace: the exact text to replace, occurring exactly once');
    expect(nativeTools.EDIT_NEW_TEXT_DESCRIPTION).toBe('replace: the text that takes its place; required, and empty deletes');
    expect(nativeTools.EDIT_ANCHOR_DESCRIPTION).toBe('insert_after, insert_before: exact text occurring exactly once; text goes immediately after or before it, and it stays');
    expect(nativeTools.EDIT_TEXT_DESCRIPTION).toBe('insert_after, insert_before: the text to add. append: the text to add at the end as a new paragraph; SAMS adds line breaks until a blank line separates it');
  });
  test('[PRESERVE T23] the native supersede still declares new_content and the native update still requires version', () => {
    const { db } = project();
    expect((tools(db).sams_supersede.args as any).new_content).toBeDefined();
    expect((tools(db).sams_update.args as any).version.isOptional()).toBe(false);
  });
});
