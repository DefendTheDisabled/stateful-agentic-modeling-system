/** CP-081/084 composition: preserve both audited walks and the native/scaffold boundaries. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { findReplacement } from '../../src/core/replacement.js';
import { findLatestSearchSuccessor, mergeReplacementIds } from '../../src/read/search-successor.js';
import { mergeEntries } from '../../src/write/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { body, ctx, fixture, longContent, seed, snapshot, tools, UUID } from '../fixtures/cp084.js';

let db: Database;
beforeEach(() => { db = fixture().db; });
afterEach(() => db.close());

test('[COMPOSE K5] a real CP084 merge preserves exact stored-ID audit witnesses and both walks reach its target', async () => {
  const a = seed(db, 1), b = seed(db, 2);
  const merged = await mergeEntries(db, { source_entry_ids: [a, b], content: longContent }, null);
  const target = body(db, merged.new_entry_id);
  expect(merged.new_entry_id).toBe(`${UUID}:101`);
  for (const source of [a, b]) {
    const row = body(db, source);
    const audit = db.query<{ action: string; decision_reason: string }, [number]>(
      "SELECT action, decision_reason FROM write_audit_log WHERE target_state_entry_id = ? AND action = 'DELETE'",
    ).all(row.id);
    expect(audit).toEqual([{ action: 'DELETE', decision_reason: `Merged into ${merged.new_entry_id}` }]);
    expect(mergeReplacementIds(db, row.id)).toEqual([target.id]);
    expect(findLatestSearchSuccessor(db, row.id)).toBe(merged.new_entry_id);
    expect(findReplacement(db, row.id)).toEqual({
      immediate: { id: target.id, entry_id: merged.new_entry_id, via: 'merge' },
      current: merged.new_entry_id,
    });
  }
  const before = snapshot(db);
  findLatestSearchSuccessor(db, body(db, a).id);
  findReplacement(db, body(db, a).id);
  expect(snapshot(db)).toBe(before);
});

test('[COMPOSE K5] a confusable audit suffix is not an exact search merge witness; the metadata walk stays independent', async () => {
  const a = seed(db, 1), b = seed(db, 2);
  const merged = await mergeEntries(db, { source_entry_ids: [a, b], content: longContent }, null);
  const row = body(db, a);
  expect(findLatestSearchSuccessor(db, row.id)).toBe(merged.new_entry_id);
  db.run("UPDATE write_audit_log SET decision_reason = ? WHERE action = 'DELETE' AND target_state_entry_id = ?",
    [`Merged into ${merged.new_entry_id} (confusable suffix)`, row.id]);
  expect(mergeReplacementIds(db, row.id)).toEqual([]);
  expect(findLatestSearchSuccessor(db, row.id)).toBeNull();
  expect(findReplacement(db, row.id).current).toBe(merged.new_entry_id);
  expect(findLatestSearchSuccessor(db, body(db, b).id)).toBe(merged.new_entry_id);
});

test('[COMPOSE C8/B1] native ID search keeps counts-first row JSON and strict args while the MCP scaffold keeps objects', async () => {
  const id = seed(db, 1, { epistemic_status: 'verified' });
  const registered = tools(db);
  const text = await registered.sams_search.execute({ query: 'own-name:1', max_results: 1 }, ctx);
  const parsed = JSON.parse(text);
  expect(parsed).toMatchObject({ total_matches: 1, results: [{ entry_id: id, epistemic_status: 'verified' }] });
  const lines = text.split('\n');
  expect(lines[0]).toContain('"total_matches":1');
  expect(lines[0]).not.toContain('"results"');
  expect(lines[1]).toBe('"results": [');
  expect(JSON.parse(lines[2])).toEqual(parsed.results[0]);
  expect(lines.slice(3)).toEqual([']', '}']);

  const beforeUnknown = snapshot(db);
  const refused = JSON.parse(await registered.sams_search.execute({ query: 'own-name:1', undeclared: true }, ctx));
  expect(refused).toMatchObject({ code: 'UNKNOWN_PARAMETER', error: expect.stringContaining('undeclared') });
  expect(snapshot(db)).toBe(beforeUnknown);

  const scaffold = createMCPTools({ db, readDb: db, embeddingProvider: null,
    sessionContext: { session_id: ctx.sessionID, session_index: 25, project_uuid: UUID } as any });
  const output: any = await scaffold.find(tool => tool.name === 'sams_search')!.handler({ query: 'own-name:1', max_results: 1 });
  expect(typeof output).toBe('object');
  expect(output.total_matches).toBe(1);
  expect(output.results).toEqual(parsed.results);
  const bridgeLogs = db.query<{ carrier_message_id: string | null; observed_revision: number | null }, [string]>(
    "SELECT carrier_message_id, observed_revision FROM injection_log WHERE session_id = ? AND injection_type = 'mode3_retrieval' ORDER BY id",
  ).all(ctx.sessionID);
  expect(bridgeLogs).toHaveLength(2);
  expect(bridgeLogs[0].carrier_message_id).toBe(ctx.messageID);
  expect(bridgeLogs[0].observed_revision).not.toBeNull();
  expect(bridgeLogs[1]).toEqual({ carrier_message_id: null, observed_revision: null });
});
