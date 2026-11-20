/** Author: Partner-GPT 2026-11-05T04:32:11-06:00 — real Core handover; no history change, server, provider or production home. */
/** Edited by: Partner-GPT 2026-11-09T15:43:00-06:00 — retain S1 and cover Core011c's non-model note using the S14 membership-only facade, on S9/S14 and refuse. */
import { expect, test as bunTest } from 'bun:test';
import { realCore, served, CORE_PIN, skipWithoutCore } from './p3-replica-core-fixtures.js';
const test = bunTest.skipIf(skipWithoutCore(import.meta.path));
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { MessageHandler } from '../../../src/plugin/message.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { parseStartSelectionMs } from '../../../src/session/stored-history.js';
import { readProjection } from '../../../src/host/v2/session-tools.js';

const SNAPSHOT_LINE = 'This is the current SAMS snapshot; it supersedes any earlier SAMS snapshot in this conversation.';
for (const changes of [true, false]) for (const refreshed of [false, true])
test(`packet-g S1 real Core ${changes ? 'S14' : 'S9'} ${refreshed ? 'refresh then ' : ''}note/handover/forks under refuse`, () => realCore((m, host, ctx) => {
  const E = m.effect.Effect;
  return E.gen(function* () {
    const bus = yield* m.Bus.Service, sessions = yield* m.Session.Service;
    const coreDB = (yield* m.Database.Service).db, hooks = yield* m.PluginHooks.Service;
    const { db } = createTestDb(); seedProjectMeta(db);
    db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash)
      VALUES ('test-project:1','constraint','Native handover rule','Original handover state','agent','ALWAYS_LOADED',?)`)
      .run(computeContentHash('Original handover state'));
    const activation = new Activation('packet-f-handover'), manager = new SessionManager();
    const config = { ...CONFIG_DEFAULTS, backup_enabled: false };
    const state = { db, projectPath: ctx.location.directory, resolvedConfig: config, sessionManager: manager,
      messageHandler: new MessageHandler({ db, projectPath: ctx.location.directory, resolvedConfig: config, sessionManager: manager, embeddingProvider: null }),
      systemInstructionHandler: new SystemInstructionHandler(db, config) } as SAMSPluginState;
    const writes: any[] = [], deltas: Array<{ reset: boolean }> = [];
    const observed = { ...ctx, session: { ...ctx.session, ...(!changes ? { changes: undefined } : { changes: async (input: any) => {
      const result = await ctx.session.changes(input); deltas.push({ reset: result.reset }); return result;
    } }), synthetic: async (input: any) => {
      writes.push(structuredClone(input)); return ctx.session.synthetic(input);
    } } };
    try {
      const work = yield* E.promise(() => registerWork(observed, activation, state));
      const session = yield* host.session.create({ agent: 'build', model: served }), sid = session.id;
      manager.getOrCreateSession(db, sid, ctx.location.directory).context.samsSessionStartupCompleted = true;
      const latestText = 'Latest authored handover task: preserve my request exactly.';
      yield* host.session.prompt({ sessionID: sid, text: latestText, resume: false });
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      const rows = (sessionID = sid) => ctx.session.messages({ sessionID, order: 'asc' });
      const starts = (raw: any[]) => raw.filter(row => row.metadata?.stored_notice?.producer === 'sams'
        && row.metadata.stored_notice.kind === 'context');
      const prepare = (sessionID = sid) => E.gen(function* () {
        const messages = m.toLLMMessages(yield* m.SessionHistory.load(coreDB, sessionID, served), served);
        const event = { sessionID, agent: 'build', model: served, messages, system: [], tools: {}, options: {}, tail: [],
          notices: { requestOnly: 'refuse' } };
        const before = JSON.stringify(messages);
        yield* hooks.trigger('session', 'context', event);
        expect(JSON.stringify(messages)).toBe(before);
        return event;
      });
      yield* prepare();
      expect(starts(yield* E.promise(() => rows()))).toHaveLength(1);
      db.query('UPDATE state_entries SET content=?,content_hash=?,version=version+1 WHERE entry_id=?')
        .run('Changed handover state', computeContentHash('Changed handover state'), 'test-project:1');
      yield* prepare();
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      yield* prepare(); // Reconcile a genuine, already-shown change notice before copying it.
      if (refreshed) {
        const old = starts(yield* E.promise(() => rows())).at(-1)!;
        const floor = parseStartSelectionMs(old.metadata.stored_notice.key)! + 1;
        expect(Date.now()).toBeGreaterThanOrEqual(floor);
        work.history.noteRefresh(sid, floor); work.history.markStale(sid);
        yield* E.promise(() => work.refresh(sid));
        yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer'); yield* prepare();
        const fresh = starts(yield* E.promise(() => rows())).at(-1)!;
        expect(fresh.metadata.stored_notice.key).not.toBe(old.metadata.stored_notice.key);
        expect(fresh.text).toContain(SNAPSHOT_LINE);
      }
      // 011c's note is a real stored synthetic, but Core deliberately keeps it out of model requests.
      // Opposite witnesses: the real authored row must count; this later, user-like body must not.
      const beforeNote = yield* E.promise(() => work.history.enter(sid, { served }));
      const previousView = beforeNote.deps.readHistory!(sid, []);
      if (previousView.status !== 'available') throw new Error('Pre-note history unavailable');
      const epoch = previousView.storedSnapshot.presence.epochId;
      const nativeBeforeNote = yield* E.promise(() => rows());
      const authored = nativeBeforeNote.find((row: any) => row.type === 'user' && row.text === latestText)!;
      expect(beforeNote.authoredUserIDs.has(authored.id)).toBe(true);
      // S14 deliberately exposes membership only, not the retained Set or an iterable replica.
      const authoredMembership = nativeBeforeNote.map((row: any) => [row.id, beforeNote.authoredUserIDs.has(row.id)]);
      const noteWriteBoundary = writes.length, deltaBoundary = deltas.length;
      const selectedBefore = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n;
      const noteText = 'PACKET_G_USER_ONLY_NOTE: later text is not a new authored task.';
      const note = yield* sessions.note({ sessionID: sid, title: 'Owned non-model note', body: noteText });
      const nativeNote = (yield* E.promise(() => rows())).find((row: any) => row.id === note.id)!;
      expect(nativeNote).toMatchObject({ type: 'synthetic', text: noteText, metadata: { acf: { userOnly: true } } });
      const eventAfterNote = yield* prepare();
      expect(JSON.stringify(eventAfterNote.messages)).not.toContain(noteText);
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer'); yield* prepare();
      const afterNote = yield* E.promise(() => work.history.enter(sid, { served }));
      const noteView = afterNote.deps.readHistory!(sid, []);
      if (noteView.status !== 'available') throw new Error('Post-note history unavailable');
      expect(authoredMembership.map(([id]: any[]) => [id, afterNote.authoredUserIDs.has(id)])).toEqual(authoredMembership);
      expect(afterNote.authoredUserIDs.has(note.id)).toBe(false);
      expect(afterNote.latestAuthoredPrompt?.parts).toEqual([{ type: 'text', text: latestText }]);
      expect(noteView.storedSnapshot.presence.present).toBe(true);
      expect(noteView.storedSnapshot.presence.epochId).toBe(epoch);
      expect(writes.slice(noteWriteBoundary)).toEqual([]);
      expect(db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM injection_log').get()!.n).toBe(selectedBefore);
      if (changes) {
        expect(deltas.slice(deltaBoundary).length).toBeGreaterThan(0);
        expect(deltas.slice(deltaBoundary).every(delta => delta.reset === false)).toBe(true);
      }
      const publicRows = readProjection(yield* E.promise(() => rows()), { session_id: sid, exclude_synthetic: true });
      expect(publicRows.find(row => row.message_id === note.id)).toMatchObject({ role: 'user', content: '', has_synthetic: true });
      expect(publicRows.find(row => row.message_id === authored.id)?.content).toBe(latestText);
      const before = yield* E.promise(() => rows()), firstKey = starts(before).at(-1)!.metadata.stored_notice.key;
      const originalStartCount = starts(before).length;
      const changeNotices = before.filter((row: any) => row.metadata?.stored_notice?.producer === 'sams'
        && row.metadata.stored_notice.kind === 'event' && row.text.includes('test-project:1'));
      expect(changeNotices).toHaveLength(1); // Non-vacuous: this fixture genuinely emitted a state change.
      const checkForkFacts = (parentID: string, inheritedCopyOf: boolean) => E.gen(function* () {
        const child = yield* sessions.fork({ sessionID: parentID });
        manager.getOrCreateSession(db, child.id, ctx.location.directory).context.samsSessionStartupCompleted = true;
        const copiedStart = starts(yield* E.promise(() => rows(child.id))).at(-1)!;
        // Core projector.ts copies metadata verbatim: ordinary forks add no copyOf; forks after handover retain it.
        expect(typeof copiedStart.metadata?.acf?.copyOf === 'string').toBe(inheritedCopyOf);
        // An equality floor is CP116's supported same-millisecond case; the inherited full start remains current.
        work.history.noteRefresh(child.id, parseStartSelectionMs(copiedStart.metadata.stored_notice.key)!);
        work.history.markStale(child.id);
        const boundary = writes.length;
        yield* prepare(child.id); yield* m.SessionInbox.promote(coreDB, bus, child.id, 'steer'); yield* prepare(child.id);
        const facts = writes.slice(boundary).filter(input => input.sessionID === child.id
          && input.metadata?.stored_notice?.key === `start-facts:${child.id}`);
        expect(facts).toHaveLength(1);
        expect(facts[0].text).toContain(`Your session ID: ${child.id}`);
        expect(facts[0].text).not.toContain(SNAPSHOT_LINE);
        expect(writes.slice(boundary).filter(input => input.metadata?.stored_notice?.kind === 'context')).toEqual([]);
      });
      yield* checkForkFacts(sid, false);
      const writeBoundary = writes.length;
      // Same real writer/call pattern as Core's handover-native.test.ts, not a synthesized copy array.
      yield* bus.publish(m.AcfContextEvent.Enrolled, { sessionID: sid, owner: 'packet-f-fixture', api: 1, template: null });
      const shown = yield* m.SessionHistory.loadPresentedEntries(coreDB, sid, 'local');
      expect(yield* m.ContextHandover.handover(sid, { owner: 'packet-f-fixture', revision: shown.presentation.revision,
        newestSeq: shown.presentation.watermark, check: E.succeed(true) })).toBe('handed-over');
      const copied = (yield* E.promise(() => rows())).filter((row: any) => typeof row.metadata?.acf?.copyOf === 'string');
      expect(copied.some((row: any) => row.metadata.acf.copyOf === note.id)).toBe(false);
      const copiedStart = starts(copied);
      expect(copiedStart).toHaveLength(originalStartCount);
      expect(copiedStart.at(-1)!.metadata.stored_notice.key).toBe(firstKey);
      expect(copied.some((row: any) => row.metadata?.stored_notice?.key === changeNotices[0].metadata.stored_notice.key)).toBe(true);
      const copiedUser = copied.find((row: any) => row.type === 'user' && row.text === latestText);
      expect(copiedUser).toBeDefined();
      const entry = yield* E.promise(() => work.history.enter(sid, { served }));
      const view = entry.deps.readHistory!(sid, []);
      expect(view.status).toBe('available');
      if (view.status !== 'available') throw new Error('Handover history unavailable');
      expect(view.storedSnapshot.presence.present).toBe(true);
      expect(view.storedSnapshot.noticeKeys.get(firstKey)).toMatchObject({ inView: true });
      expect(view.storedSnapshot.noticeKeys.get(changeNotices[0].metadata.stored_notice.key)).toMatchObject({ inView: true });
      expect(entry.authoredUserIDs.has(copiedUser.id)).toBe(true);
      expect(entry.latestAuthoredPrompt?.parts).toEqual([{ type: 'text', text: latestText }]);
      yield* prepare();
      yield* m.SessionInbox.promote(coreDB, bus, sid, 'steer');
      yield* prepare();
      const after = yield* E.promise(() => rows());
      expect(starts(after).filter((row: any) => typeof row.metadata?.acf?.copyOf !== 'string')).toHaveLength(originalStartCount);
      expect(new Set(starts(after).map((row: any) => row.metadata.stored_notice.key)))
        .toEqual(new Set(starts(before).map((row: any) => row.metadata.stored_notice.key)));
      expect(writes.slice(writeBoundary).filter(input => input.metadata?.stored_notice?.kind === 'context')).toEqual([]);
      expect(writes.slice(writeBoundary).filter(input => input.text.includes('test-project:1'))).toEqual([]);
      expect(writes.slice(writeBoundary).filter(input => input.metadata?.stored_notice?.key === `start-facts:${sid}`)).toEqual([]);
      expect(writes.slice(writeBoundary).filter(input => input.metadata?.stored_notice?.kind !== 'context')
        .some(input => input.text.includes(SNAPSHOT_LINE))).toBe(false);
      const final = yield* E.promise(() => work.history.enter(sid, { served }));
      expect(final.latestAuthoredPrompt?.parts).toEqual([{ type: 'text', text: latestText }]);
      yield* checkForkFacts(sid, true);
      console.info(JSON.stringify({ lane: 'packet-g real Core handover', core: CORE_PIN, source: changes ? 'S14' : 'S9', refreshed,
        requestOnly: 'refuse', result: ['no second SAMS start', 'no re-sent change notice', 'latest authored prompt preserved',
          'real user-only note is not authored/model-shown/copied and keeps presence/selection log',
          'no same-session facts', 'ordinary and post-handover forks retain base corrective facts without snapshot line'],
        sourceStart: firstKey, copiedRows: copied.length, additionalNonChangeWrites: writes.slice(writeBoundary)
          .filter(input => input.sessionID === sid).map(input => input.metadata?.stored_notice?.key),
        limits: ['in-process Core writers/Promise/hooks; no HTTP/provider or assembled ICM plugin'] }));
    } finally { yield* E.promise(() => activation.cleanup()); db.close(); }
  });
}, { localInstance: true }), 60_000);
