/** Native Core writers, Promise API, hook registry and persistent SAMS records; no model/server. */
import { expect, test as bunTest } from 'bun:test';
import { join } from 'node:path';
import { realCore, served, CORE_PIN, skipWithoutCore } from './p3-replica-core-fixtures.js';
const test = bunTest.skipIf(skipWithoutCore(import.meta.path));
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { MessageHandler } from '../../../src/plugin/message.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { pendingStartStore } from '../../../src/host/v2/pending-start.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';

test('hist native: starts, S11 fork, compaction, pending reload, revert and moved ownership', () => realCore((m, host, ctx) => {
  const E = m.effect.Effect;
  return E.gen(function* () {
    const bus = yield* m.Bus.Service, sessions = yield* m.Session.Service;
    const coreDB = (yield* m.Database.Service).db, hooks = yield* m.PluginHooks.Service;
    const { db } = createTestDb(); seedProjectMeta(db);
    db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash)
      VALUES ('test-project:1','constraint','Native hist rule','Native hist state payload','agent','ALWAYS_LOADED','fixture')`).run();
    const config = { ...CONFIG_DEFAULTS, backup_enabled: false };
    const activations: Activation[] = [];
    const attach = async (directory: string, localDB = db) => {
      const activation = new Activation('hist-native'); activations.push(activation);
      const manager = new SessionManager();
      const state = { db: localDB, projectPath: directory, resolvedConfig: config, sessionManager: manager,
        messageHandler: new MessageHandler({ db: localDB, projectPath: directory, resolvedConfig: config, sessionManager: manager, embeddingProvider: null }),
        systemInstructionHandler: new SystemInstructionHandler(localDB, config) } as SAMSPluginState;
      return { activation, manager, work: await registerWork({ ...ctx, location: { ...ctx.location, directory } }, activation, state) };
    };
    let destDB: ReturnType<typeof createTestDb>['db'] | undefined;
    try {
      let a = yield* E.promise(() => attach(ctx.location.directory));
      const parent = yield* host.session.create({ agent: 'build', model: served });
      const sid = parent.id;
      a.manager.getOrCreateSession(db, sid, ctx.location.directory).context.samsSessionStartupCompleted = true;
      // Actual Core admission triggers the registered SAMS prompt hook before InboxDelivered.
      yield* host.session.prompt({ sessionID: sid, text: 'Native authored task', resume: false });
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      const rows = () => ctx.session.messages({ sessionID: sid, order: 'asc' });
      const starts = (raw: any[]) => raw.filter(row => row.metadata?.stored_notice?.producer === 'sams'
        && row.metadata.stored_notice.kind === 'context');
      const initial = yield* E.promise(rows);
      expect(starts(initial)).toHaveLength(1);
      expect(starts(initial)[0].text).toContain('Native hist state payload');
      const firstKey = starts(initial)[0].metadata.stored_notice.key;
      // Genuine native context hook, with Core's own prepared messages and no model request.
      const messages = m.toLLMMessages(yield* m.SessionHistory.load(coreDB, sid, served), served);
      yield* hooks.trigger('session', 'context', { sessionID: sid, agent: 'build', model: served, messages, system: [], tools: {}, options: {}, tail: [] });
      const child = yield* sessions.fork({ sessionID: sid });
      expect(db.query('SELECT COUNT(*) AS n FROM injection_log WHERE session_id=?').get(child.id)).toMatchObject({ n: 1 });
      yield* bus.publish(m.SessionEvent.Compaction.Started, { sessionID: sid, reason: 'manual' });
      yield* bus.publish(m.SessionEvent.Compaction.Ended, { sessionID: sid, reason: 'manual', model: served, text: 'Native summary' });
      yield* E.promise(() => a.work.refresh(sid));
      const pending = pendingStartStore(db, () => {}), waiting = pending.read(sid);
      expect(waiting).toBeDefined(); expect(waiting!.key).not.toBe(firstKey);
      yield* E.promise(() => a.activation.cleanup());
      a = yield* E.promise(() => attach(ctx.location.directory));
      yield* E.promise(() => a.work.refresh(sid));
      expect(pending.read(sid)?.key).toBe(waiting!.key);
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      yield* E.promise(() => a.work.refresh(sid));
      expect(pending.read(sid)).toBeUndefined();
      const after = yield* E.promise(rows), current = starts(after).at(-1)!;
      expect(starts(after)).toHaveLength(2);
      // Real committed revert resets the S14 incarnation, even without its event consumer.
      yield* bus.publish(m.SessionEvent.RevertEvent.Committed, { sessionID: sid, to: current.id });
      const reverted = yield* E.promise(() => a.work.history.enter(sid, { storeOnly: true }));
      expect(reverted.deps.readHistory!(sid, [])).toMatchObject({ storedSnapshot: { presence: { present: false } } });
      // Move the native projection; a fresh destination DB may not adopt the source's start key.
      const destination = join(ctx.location.directory, 'hist-destination');
      yield* bus.publish(m.SessionEvent.Moved, { sessionID: child.id, location: { directory: destination }, projectID: child.projectID });
      destDB = createTestDb().db; seedProjectMeta(destDB);
      const b = yield* E.promise(() => attach(destination, destDB));
      yield* E.promise(() => b.work.moved(child.id));
      const foreign = yield* E.promise(() => b.work.history.enter(child.id, { storeOnly: true }));
      const view = foreign.deps.readHistory!(child.id, []);
      expect(view.status === 'available' && view.storedSnapshot.noticeKeys.has(firstKey)).toBe(false);
      expect(destDB.query('SELECT value FROM project_meta WHERE key=?').get('v2.start_foreign:' + firstKey)).not.toBeNull();
      console.info(JSON.stringify({ lane: 'hist native walk', core: CORE_PIN,
        passed: ['native admission/context', 'awaited S11', 'completed compaction', 'pending activation reload', 'committed revert', 'moved foreign ownership'],
        limits: ['in-process, no HTTP/provider', 'execution noop; compaction summary supplied through actual Core event writer'] }));
    } finally {
      for (const activation of activations) yield* E.promise(() => activation.cleanup());
      db.close(); destDB?.close();
    }
  });
}, { localInstance: true }), 60_000);
