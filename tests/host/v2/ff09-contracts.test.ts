/** Author: Partner-GPT 2026-10-31T23:54:11-05:00 — actual ff09 DB/parts/media, using Core's own fixture patterns. */
import { expect, test as bunTest } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Context } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { createHistoryAdapter, createHookHistory, S9Source } from '../../../src/host/v2/history.js';
import { BULK_COLUMNS, sessionDatabase } from '../../../src/host/v2/session-db.js';
import { listSessions, sessionOperations } from '../../../src/host/v2/session-tools.js';
import { ancestry, observationHost } from '../../../src/host/v2/observations.js';
import { getCurrentIsolationRoot } from '../../isolation/harness.js';
import { realCore, served, tokens, CORE_PIN, skipWithoutCore } from './p3-replica-core-fixtures.js';
const test = bunTest.skipIf(skipWithoutCore(import.meta.path));

test('packet-e ff09: part-backed media hydrates through real Promise S9/S14 baseline, delta and reset', () => realCore((m, host, ctx) => {
  const E = m.effect.Effect;
  return E.gen(function* () {
    const { db } = yield* m.Database.Service, bus = yield* m.Bus.Service;
    const session = yield* host.session.create({ title: 'packet-e parts/media', agent: 'build', model: served });
    const sid = session.id, aid = m.SessionMessage.ID.create();
    yield* bus.publish(m.SessionEvent.Step.Started, { sessionID: sid, assistantMessageID: aid, agent: 'build', model: served, started: 0 });
    const bytes = Buffer.from('packet-e synthetic media'), hash = m.SessionBlob.hashBytes(bytes);
    yield* db.insert(m.SqlTables.BlobTable).values({ hash, mime: 'image/png', bytes: bytes.length, data: bytes }).run();
    // Same compatibility fixture as Core session-store/session-changes tests: this release
    // writes ordinary new assistants inline, but reads/updates already part-backed rows.
    yield* db.insert(m.SqlTables.SessionPartTable).values([
      { message_id: aid, session_id: sid, ordinal: 0, type: 'tool', call_id: 'shot', time_created: 0, time_updated: 0,
        data: { type: 'tool', id: 'shot', name: 'screenshot', executed: true,
          state: { status: 'completed', input: {}, content: [{ type: 'file', uri: m.SessionStored.ref(hash), mime: 'image/png' }] },
          time: { created: 0, ran: 0, completed: 0 } } },
      { message_id: aid, session_id: sid, ordinal: 1, type: 'text', call_id: null, time_created: 0, time_updated: 0,
        data: { type: 'text', text: 'Actual part-backed assistant prose.' } },
    ]).run();
    const trace: Array<{ reset: boolean; entries: number }> = [];
    const candidate = createHookHistory({ ...ctx.session, changes: async (input: any) => {
      const result = await ctx.session.changes(input); trace.push({ reset: result.reset, entries: result.entries.length }); return result;
    } }, undefined, undefined, () => [aid]);
    const reference = createHistoryAdapter(new S9Source(ctx.session));
    const check = async (label: string, reset: boolean, uri: string) => {
      const full = await ctx.session.messages({ sessionID: sid, order: 'asc' });
      const row = full.find((row: any) => row.id === aid);
      expect(row.content[0].state.content[0].uri, label).toBe(uri);
      const a = await candidate.enter(sid, { served }), b = await reference.enter(sid, { served });
      expect(trace.at(-1)!.reset, label).toBe(reset);
      expect(a.deps.readHistory!(sid, [aid], { served }), label).toEqual(b.deps.readHistory!(sid, [aid], { served }));
      return row;
    };
    const baseline = yield* E.promise(() => check('baseline', true, `data:image/png;base64,${bytes.toString('base64')}`));
    yield* bus.publish(m.SessionEvent.Synthetic, { sessionID: sid, text: 'A later row before the old part changes.' });
    const changed = 'data:image/png;base64,bmV3IHBhcnQgbWVkaWE=';
    yield* bus.publish(m.SessionEvent.MessageContentUpdated, { sessionID: sid, messageID: aid,
      content: baseline.content.map((part: any, index: number) => index ? part : { ...part,
        state: { ...part.state, content: [{ type: 'file', uri: changed, mime: 'image/png' }] } }) });
    yield* E.promise(() => check('older part-backed delta', false, changed));
    candidate.forget(sid);
    yield* E.promise(() => check('fresh baseline after forget', true, changed));
    const parts = yield* db.select().from(m.SqlTables.SessionPartTable).all();
    expect(parts).toHaveLength(2);
    console.info(JSON.stringify({ lane: 'packet-e parts/media', core: CORE_PIN, trace, partRows: parts.length,
      fixture: 'Core-compatible part/blob seeding; production Core MessageContentUpdated writer, hydrators and Promise encoding; no SAMS raw-part reader' }));
  });
}), 60_000);

test('packet-e ff09: Core-created schema59 admits readonly list/ancestry; column drift refuses honestly', async () => {
  const file = join(getCurrentIsolationRoot(), 'packet-e-ff09-probe.db'), drift = file + '.drift';
  let rootID = '', childID = '';
  await realCore((m, host) => m.effect.Effect.gen(function* () {
    const bus = yield* m.Bus.Service;
    const root = yield* host.session.create({ title: 'packet-e SQL root', agent: 'build', model: served }); rootID = root.id;
    const child = yield* host.session.create({ title: 'packet-e SQL child', parentID: root.id, agent: 'build', model: served }); childID = child.id;
    for (const sid of [rootID, childID]) {
      const inboxID = m.SessionMessage.ID.create();
      yield* bus.publish(m.SessionEvent.InboxEnqueued, { sessionID: sid, inboxID,
        item: { type: 'user', payload: { text: 'Synthetic DB probe input.' }, delivery: 'steer' } });
      yield* bus.publish(m.SessionEvent.InboxDelivered, { sessionID: sid, inboxID });
    }
    const aid = m.SessionMessage.ID.create();
    yield* bus.publish(m.SessionEvent.Step.Started, { sessionID: rootID, assistantMessageID: aid, agent: 'build', model: served, started: 0 });
    yield* bus.publish(m.SessionEvent.Text.Started, { sessionID: rootID, assistantMessageID: aid, ordinal: 0 });
    yield* bus.publish(m.SessionEvent.Text.Ended, { sessionID: rootID, assistantMessageID: aid, ordinal: 0, text: 'Synthetic SQL probe output.' });
    yield* bus.publish(m.SessionEvent.Step.Ended, { sessionID: rootID, assistantMessageID: aid, finish: 'stop', cost: 0, tokens });
  }), { databasePath: file });
  const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  const before = digest(file), reader = sessionDatabase('local', { OPENCODE_DB: file });
  let report: unknown;
  try {
    const db = reader.get(), columns = Object.fromEntries(Object.keys(BULK_COLUMNS).map(table => [table,
      db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name)]));
    const migrations = db.query<{ id: string }, []>('SELECT id FROM migration ORDER BY id').all();
    expect(migrations).toHaveLength(59);
    expect(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_part','blob','blob_ref') ORDER BY name").all().map(row => row.name))
      .toEqual(['blob', 'blob_ref', 'session_part']);
    expect(db.query<{ query_only: number }, []>('PRAGMA query_only').get()!.query_only).toBe(1);
    // This probe checks the host schema, not the tools' target scope (SAMS-02), so every row is a candidate.
    const list = listSessions(db, { limit: 10 }, { admits: () => true }, new Map());
    expect(list.find(row => row.session_id === rootID)).toMatchObject({ message_count: 2, origin: 'direct', agents: ['build'] });
    expect(list.find(row => row.session_id === childID)).toMatchObject({ message_count: 1, origin: 'delegated', parent_id: rootID });
    expect(ancestry(db, childID)).toMatchObject({ root: rootID, evidence: { status: 'root', chain: [childID, rootID], hops: 1 } });
    expect(() => db.exec('DELETE FROM session_message')).toThrow();
    report = { columns, migrationCount: migrations.length, lastNineMigrations: migrations.slice(-9), list,
      ancestry: ancestry(db, childID), queryOnly: true };
    // Include committed WAL pages: a main-file-only copy can omit the schema on Bun1.3.14.
    writeFileSync(drift, db.serialize());
  } finally { reader.close(); }
  expect(digest(file)).toBe(before);
  const broken = new Database(drift); broken.exec('ALTER TABLE session_message RENAME COLUMN seq TO confusable_seq'); broken.close();
  const brokenBefore = digest(drift), bad = sessionDatabase('local', { OPENCODE_DB: drift });
  try {
    expect(() => bad.get()).toThrow('session_message missing seq');
    const result = await sessionOperations({} as Context, {} as SAMSPluginState, bad.get).list({});
    expect(result).toMatchObject({ unavailable: true, error: 'session store unavailable', reason: expect.stringContaining('session_message missing seq') });
    expect(observationHost(bad.get).ancestry!(childID)).toMatchObject({ status: 'unknown', reason: expect.stringContaining('session_message missing seq') });
    expect(digest(drift)).toBe(brokenBefore);
    console.info(JSON.stringify({ lane: 'packet-e actual-Core DB probe', core: CORE_PIN, report,
      originalBytesUnchanged: digest(file) === before, driftRefused: result, driftBytesUnchanged: digest(drift) === brokenBefore,
      scope: 'Fresh generated-schema bootstrap at59, not a populated 50-to59 upgrade/rollback rehearsal' }));
  } finally { bad.close(); }
}, 60_000);
