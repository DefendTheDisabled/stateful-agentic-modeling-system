/** Author: Partner-GPT 2026-11-05T04:32:11-06:00 — real Core handover; no history change, server, provider or production home. */
import { expect, test } from 'bun:test';
import { realCore, served, CORE_PIN } from './p3-replica-core-fixtures.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { MessageHandler } from '../../../src/plugin/message.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';

test('packet-f real Core handover keeps copied start/change presence and latest authored prompt', () => realCore((m, host, ctx) => {
  const E = m.effect.Effect;
  return E.gen(function* () {
    const bus = yield* m.Bus.Service, coreDB = (yield* m.Database.Service).db, hooks = yield* m.PluginHooks.Service;
    const { db } = createTestDb(); seedProjectMeta(db);
    db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash)
      VALUES ('test-project:1','constraint','Native handover rule','Original handover state','agent','ALWAYS_LOADED',?)`)
      .run(computeContentHash('Original handover state'));
    const activation = new Activation('packet-f-handover'), manager = new SessionManager();
    const config = { ...CONFIG_DEFAULTS, backup_enabled: false };
    const state = { db, projectPath: ctx.location.directory, resolvedConfig: config, sessionManager: manager,
      messageHandler: new MessageHandler({ db, projectPath: ctx.location.directory, resolvedConfig: config, sessionManager: manager, embeddingProvider: null }),
      systemInstructionHandler: new SystemInstructionHandler(db, config) } as SAMSPluginState;
    const writes: any[] = [];
    const observed = { ...ctx, session: { ...ctx.session, synthetic: async (input: any) => {
      writes.push(structuredClone(input)); return ctx.session.synthetic(input);
    } } };
    try {
      const work = yield* E.promise(() => registerWork(observed, activation, state));
      const session = yield* host.session.create({ agent: 'build', model: served }), sid = session.id;
      manager.getOrCreateSession(db, sid, ctx.location.directory).context.samsSessionStartupCompleted = true;
      const latestText = 'Latest authored handover task: preserve my request exactly.';
      yield* host.session.prompt({ sessionID: sid, text: latestText, resume: false });
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      const rows = () => ctx.session.messages({ sessionID: sid, order: 'asc' });
      const starts = (raw: any[]) => raw.filter(row => row.metadata?.stored_notice?.producer === 'sams'
        && row.metadata.stored_notice.kind === 'context');
      const prepare = () => E.gen(function* () {
        const messages = m.toLLMMessages(yield* m.SessionHistory.load(coreDB, sid, served), served);
        const event = { sessionID: sid, agent: 'build', model: served, messages, system: [], tools: {}, options: {}, tail: [],
          notices: { requestOnly: 'refuse' } };
        const before = JSON.stringify(messages);
        yield* hooks.trigger('session', 'context', event);
        expect(JSON.stringify(messages)).toBe(before);
        return event;
      });
      yield* prepare();
      expect(starts(yield* E.promise(rows))).toHaveLength(1);
      db.query('UPDATE state_entries SET content=?,content_hash=?,version=version+1 WHERE entry_id=?')
        .run('Changed handover state', computeContentHash('Changed handover state'), 'test-project:1');
      yield* prepare();
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      yield* prepare(); // Reconcile a genuine, already-shown change notice before copying it.
      const before = yield* E.promise(rows), firstKey = starts(before)[0].metadata.stored_notice.key;
      const changes = before.filter((row: any) => row.metadata?.stored_notice?.producer === 'sams'
        && row.metadata.stored_notice.kind === 'event' && row.text.includes('test-project:1'));
      expect(changes).toHaveLength(1); // Non-vacuous: this fixture genuinely emitted a state change.
      const writeBoundary = writes.length;
      // Same real writer/call pattern as Core's handover-native.test.ts, not a synthesized copy array.
      yield* bus.publish(m.AcfContextEvent.Enrolled, { sessionID: sid, owner: 'packet-f-fixture', api: 1, template: null });
      const shown = yield* m.SessionHistory.loadPresentedEntries(coreDB, sid, 'local');
      expect(yield* m.ContextHandover.handover(sid, { owner: 'packet-f-fixture', revision: shown.presentation.revision,
        newestSeq: shown.presentation.watermark, check: E.succeed(true) })).toBe('handed-over');
      const copied = (yield* E.promise(rows)).filter((row: any) => typeof row.metadata?.acf?.copyOf === 'string');
      const copiedStart = starts(copied);
      expect(copiedStart).toHaveLength(1);
      expect(copiedStart[0].metadata.stored_notice.key).toBe(firstKey);
      expect(copied.some((row: any) => row.metadata?.stored_notice?.key === changes[0].metadata.stored_notice.key)).toBe(true);
      const copiedUser = copied.find((row: any) => row.type === 'user' && row.text === latestText);
      expect(copiedUser).toBeDefined();
      const entry = yield* E.promise(() => work.history.enter(sid, { served }));
      const view = entry.deps.readHistory!(sid, []);
      expect(view.status).toBe('available');
      if (view.status !== 'available') throw new Error('Handover history unavailable');
      expect(view.storedSnapshot.presence.present).toBe(true);
      expect(view.storedSnapshot.noticeKeys.get(firstKey)).toMatchObject({ inView: true });
      expect(view.storedSnapshot.noticeKeys.get(changes[0].metadata.stored_notice.key)).toMatchObject({ inView: true });
      expect(entry.authoredUserIDs.has(copiedUser.id)).toBe(true);
      expect(entry.latestAuthoredPrompt?.parts).toEqual([{ type: 'text', text: latestText }]);
      yield* prepare();
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      yield* prepare();
      const after = yield* E.promise(rows);
      expect(starts(after).filter((row: any) => typeof row.metadata?.acf?.copyOf !== 'string')).toHaveLength(1);
      expect(new Set(starts(after).map((row: any) => row.metadata.stored_notice.key))).toEqual(new Set([firstKey]));
      expect(writes.slice(writeBoundary).filter(input => input.metadata?.stored_notice?.kind === 'context')).toEqual([]);
      expect(writes.slice(writeBoundary).filter(input => input.text.includes('test-project:1'))).toEqual([]);
      const final = yield* E.promise(() => work.history.enter(sid, { served }));
      expect(final.latestAuthoredPrompt?.parts).toEqual([{ type: 'text', text: latestText }]);
      console.info(JSON.stringify({ lane: 'packet-f real Core handover', core: CORE_PIN,
        result: ['no second SAMS start', 'no re-sent change notice', 'latest authored prompt preserved'],
        sourceStart: firstKey, copiedRows: copied.length, additionalNonChangeWrites: writes.slice(writeBoundary).map(input => input.metadata?.stored_notice?.key),
        limits: ['in-process Core writers/Promise/hooks; no HTTP/provider or assembled ICM plugin'] }));
    } finally { yield* E.promise(() => activation.cleanup()); db.close(); }
  });
}, { localInstance: true }), 60_000);
