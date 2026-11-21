/** Core's actual writers and file schema, then P4's independent read-only connection; no provider or server. */
import { expect, test as bunTest } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { realCore, served, tokens, skipWithoutCore } from './p3-replica-core-fixtures.js';
const test = bunTest.skipIf(skipWithoutCore(import.meta.path));
import { getCurrentIsolationRoot } from '../../isolation/harness.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { sessionDatabase } from '../../../src/host/v2/session-db.js';
import { funnelReader, openConsoleSessionReader } from '../../../src/host/v2/console-funnel.js';
import { readFunnel } from '../../../src/console/funnel.js';

test('console funnel opens a Core-created v2 DB and reads actual child-final and state-manager-opening writes', async () => {
  const file = join(getCurrentIsolationRoot(), 'console-native.db');
  await realCore((m, host, ctx) => {
    const E = m.effect.Effect;
    return E.gen(function* () {
      const bus = yield* m.Bus.Service, sessions = yield* m.Session.Service;
      const parent = yield* host.session.create({ agent: 'build', model: served });
      const child = yield* sessions.create({ parentID: parent.id, agent: 'build', model: served });
      const manager = yield* sessions.create({ parentID: parent.id, agent: 'build', model: served });
      const line = 'stale: test-project:1 — says a; now b, per Core fixture';
      const assistantMessageID = m.SessionMessage.ID.create(), base = { sessionID: child.id, assistantMessageID };
      yield* bus.publish(m.SessionEvent.Step.Started, { ...base, agent: 'build', model: served, started: Date.now() });
      yield* bus.publish(m.SessionEvent.Text.Started, { ...base, ordinal: 0 });
      yield* bus.publish(m.SessionEvent.Text.Ended, { ...base, ordinal: 0, text: `Done.\nSAMS check:\n- ${line}` });
      yield* bus.publish(m.SessionEvent.Step.Ended, { ...base, finish: 'stop', cost: 0, tokens });
      yield* bus.publish(m.SessionEvent.Synthetic, { sessionID: manager.id, text: 'Not the authored request.' });
      const inboxID = m.SessionMessage.ID.create();
      yield* bus.publish(m.SessionEvent.InboxEnqueued, { sessionID: manager.id, inboxID,
        item: { type: 'user', payload: { text: `SAMS check reports:\n- ${line}` }, delivery: 'steer' } });
      yield* bus.publish(m.SessionEvent.InboxDelivered, { sessionID: manager.id, inboxID });
      // Own fixture placement representing a rollback from a part-writing Core. The pinned Core's actual
      // updater then rewrites those parts, and its native S9 reader must agree with the console's SQL view.
      const placement = new Database(file);
      try {
        placement.query(`INSERT INTO session_part(message_id,session_id,ordinal,type,time_created,time_updated,data)
          SELECT id,session_id,0,'text',time_created,time_updated,json_extract(data,'$.content[0]') FROM session_message WHERE id=?`).run(assistantMessageID);
        placement.query("UPDATE session_message SET data=json_set(data,'$.content',json('[]')) WHERE id=?").run(assistantMessageID);
      } finally { placement.close(); }
      yield* bus.publish(m.SessionEvent.Text.Ended, { ...base, ordinal: 0, text: `Done.\nSAMS check:\n- ${line}` });
      const stored = yield* E.promise(() => ctx.session.messages({ sessionID: child.id, order: 'asc' }));
      expect(stored.find((row: any) => row.id === assistantMessageID)?.content).toEqual([{ type: 'text', text: `Done.\nSAMS check:\n- ${line}` }]);
      const { db } = createTestDb(); seedProjectMeta(db);
      const source = sessionDatabase('dev', { OPENCODE_DB: file });
      try {
        for (const [id, agent] of [[child.id, 'partner-gpt'], [manager.id, 'state-manager']])
          db.query("INSERT INTO sessions(id,started_at,primary_agent,parent_session_id) VALUES (?,datetime('now'),?,?)").run(id, agent, parent.id);
        const native = source.get();
        expect(native.query('PRAGMA query_only').get()).toMatchObject({ query_only: 1 });
        expect(() => native.exec('DELETE FROM session_message')).toThrow();
        const result = readFunnel({ db, hostDb: null, funnelHost: () => funnelReader(native), sinceMs: Date.now() - 86400000, ownEntry: () => true });
        expect(result).toMatchObject({ state: 'complete', written: 1, forwarded: 1, forwarded_share_within_7_days: 1,
          examples: { written: [line], not_forwarded: [] } });
        const offline = openConsoleSessionReader(file);
        try {
          expect(offline.sessions([child.id])).toEqual([{ id: child.id, parent_id: parent.id, agent: 'build', time_created: expect.any(Number) }]);
          expect(offline.messageText(child.id, 'last-assistant', Date.now())).toMatchObject({ text: `Done.\nSAMS check:\n- ${line}`, clipped: false });
          expect(offline.messageText(manager.id, 'first-user', Date.now())).toMatchObject({ text: `SAMS check reports:\n- ${line}`, clipped: false });
        } finally { offline.close(); }
        yield* bus.publish(m.SessionEvent.Compaction.Started, { sessionID: child.id, reason: 'manual' });
        yield* bus.publish(m.SessionEvent.Compaction.Ended, { sessionID: child.id, reason: 'manual', model: served,
          text: 'A real Core completed compaction summary, without a report block.' });
        expect(readFunnel({ db, hostDb: null, funnelHost: () => funnelReader(native), sinceMs: Date.now() - 86400000, ownEntry: () => true }))
          .toMatchObject({ state: 'complete', written: 0, forwarded: 1 });
        expect(native.inTransaction).toBe(false);
      } finally { source.close(); db.close(); }
    });
  }, { localInstance: true, databasePath: file });
}, 60_000);
