import { describe, expect, spyOn, test } from 'bun:test';
import { MessageHandler } from '../../../src/plugin/message.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { registerDelegation } from '../../../src/host/v2/delegation.js';
import { noticeWriter } from '../../../src/host/v2/notices.js';
import { pendingStartKey, pendingStartStore } from '../../../src/host/v2/pending-start.js';
import type { PendingStart } from '../../../src/host/v2/pending-start.js';
import { startWorld, deferred, text } from './p3-start-fixtures.js';

type World = Awaited<ReturnType<typeof startWorld>>;
const durable = (f: World, sid = 'ses_root') => {
  const row = f.db.query<{ value: string }, [string]>('SELECT value FROM project_meta WHERE key = ?').get(pendingStartKey(sid));
  return row ? JSON.parse(row.value) as PendingStart : null;
};
const currentStarts = (f: World) => {
  const rows = f.host.messageRows.get('ses_root') ?? [];
  const at = rows.findLastIndex(row => row.message.type === 'compaction' && row.message.status === 'completed');
  return rows.slice(at + 1).filter(row => row.message.type === 'synthetic'
    && (row.message.metadata?.stored_notice as { producer?: string; kind?: string })?.producer === 'sams'
    && (row.message.metadata?.stored_notice as { kind?: string })?.kind === 'context');
};

/** A real activation replacement: new manager, instructions, handler and owned registrations, same host + DB. */
async function successor(f: World, prime = true) {
  const activation = new Activation('p3e-successor'), manager = new SessionManager();
  const config = f.state.resolvedConfig;
  const state = { ...f.state, sessionManager: manager,
    systemInstructionHandler: new SystemInstructionHandler(f.db, config),
    messageHandler: new MessageHandler({ db: f.db, projectPath: f.host.location.directory, sessionManager: manager,
      embeddingProvider: null, resolvedConfig: config }) };
  const work = await registerWork(f.host, activation, state);
  const delegation = await registerDelegation(f.host, activation, state);
  const events = registerEvents(f.host, activation, { ...work, manager, created: delegation.created });
  if (prime) manager.getOrCreateSession(f.db, 'ses_root', f.host.location.directory).context.samsSessionStartupCompleted = true;
  return { activation, manager, events, work };
}

describe('P3-T11b waiting starts across activation replacement', () => {
  for (const eventFirst of [true, false]) for (const drop of [false, true]) {
    test(`${eventFirst ? 'event-first at idle' : 'R5 final step'}: restart, durable record ${drop ? 'dropped control -> 2' : 'retained -> 1'}`, async () => {
      const f = await startWorld();
      let next: Awaited<ReturnType<typeof successor>> | undefined;
      try {
        if (eventFirst) {
          await f.admit(); await f.prepare(); f.compact();
          await f.events.handle(f.event('session.compaction.ended'));
        } else expect((await f.prepare()).tail).toHaveLength(1);
        expect(f.host.waiting.get('ses_root')).toHaveLength(1);
        const saved = durable(f)!;
        expect(saved).toMatchObject({ sessionID: 'ses_root', key: f.manager.getSession('ses_root')!.pendingStart!.key,
          text: f.manager.getSession('ses_root')!.pendingStart!.text, selectionMs: f.manager.getSession('ses_root')!.pendingStart!.selectionMs });
        const logBefore = f.logs();
        await f.activation.cleanup();
        if (drop) f.db.query('DELETE FROM project_meta WHERE key = ?').run(pendingStartKey('ses_root'));
        next = await successor(f);
        // If recovery selected again, the changed state would make that second snapshot differ.
        f.edit();
        const admission = await f.admit('ses_root', false);
        expect(admission.notices).toHaveLength(1);
        if (!drop) {
          expect(admission.notices[0].stored_notice.key).toBe(saved.key);
          expect(admission.notices[0].text).toBe(saved.text);
          expect(next.manager.getSession('ses_root')!.pendingStart!.selectionMs).toBe(saved.selectionMs);
          expect(f.logs()).toEqual(logBefore); // no second selection's injection_log rows
        }
        f.host.promoteSynthetics('ses_root');
        for (const [id] of f.host.queuedPrompts) f.host.promotePrompt(id);
        expect(currentStarts(f)).toHaveLength(drop ? 2 : 1);
        const request = await f.prepare();
        expect(text(request.messages).match(/Your session ID: ses_root/g)).toHaveLength(drop ? 2 : 1);
        expect(durable(f)).toBeNull();
      } finally { await next?.activation.cleanup(); await f.close(); }
    });
  }

  test('Cleanup while a predecessor selects refuses its writer; successor admission owns the only start', async () => {
    const f = await startWorld(), entered = deferred(), release = deferred();
    let next: Awaited<ReturnType<typeof successor>> | undefined;
    const store = spyOn(f.host.session, 'synthetic');
    f.roster(async () => { entered.resolve(); await release.promise; return { status: 'unknown' }; });
    const preparing = f.prepare();
    try {
      await entered.promise;
      const cleaning = f.activation.cleanup(); // synchronous admitting=false and abort, before the join
      next = await successor(f);
      await f.admit();
      release.resolve(); await preparing; await cleaning;
      expect(store).not.toHaveBeenCalled();
      expect(currentStarts(f)).toHaveLength(1);
      expect(f.host.waiting.get('ses_root') ?? []).toHaveLength(0);
      expect(durable(f)).toBeNull();
    } finally { release.resolve(); await preparing; store.mockRestore(); await next?.activation.cleanup(); await f.close(); }
  });

  for (const guard of ['admitting', 'abort'] as const) test(`writer independently refuses ${guard}`, async () => {
    const f = await startWorld();
    const store = spyOn(f.host.session, 'synthetic');
    try {
      const entry = await f.work.history.enter('ses_root', { storeOnly: true });
      if (guard === 'admitting') f.activation.admitting = false;
      else f.activation.abort.abort();
      const writer = noticeWriter(f.host, 'ses_root', entry.deps, f.activation);
      expect(await writer.store({ producer: 'sams', key: 'blocked-start', kind: 'context', text: 'must not write' })).toBe('refused');
      expect(store).not.toHaveBeenCalled();
      expect(writer.accepted).toEqual([]);
    } finally { store.mockRestore(); await f.close(); }
  });

  test('minimal starts use the same per-epoch key even without a durable record after reload', async () => {
    const f = await startWorld('allow', { status: 'not_started' });
    let next: Awaited<ReturnType<typeof successor>> | undefined;
    try {
      await f.prepare();
      const saved = durable(f)!;
      expect(saved.key).toMatch(/^minimal:none:[0-9a-f]{64}$/);
      expect(saved.text).toBe('\n\nYour session ID: ses_root');
      await f.activation.cleanup();
      f.db.query('DELETE FROM project_meta WHERE key = ?').run(pendingStartKey('ses_root'));
      next = await successor(f);
      const admitted = await f.admit('ses_root', false);
      expect(admitted.notices[0].stored_notice.key).toBe(saved.key);
      f.host.promoteSynthetics('ses_root');
      for (const [id] of f.host.queuedPrompts) f.host.promotePrompt(id);
      expect(currentStarts(f)).toHaveLength(1);
      f.compact();
      const fresh = await f.admit();
      expect(fresh.notices[0].stored_notice.key).toMatch(/^minimal:msg_compact_/);
      expect(fresh.notices[0].stored_notice.key).not.toBe(saved.key);
    } finally { await next?.activation.cleanup(); await f.close(); }
  });

  for (const restart of [false, true]) test(`epoch change retires a record whose key is already stored, then selects afresh; restart=${restart}`, async () => {
    const f = await startWorld();
    let next: Awaited<ReturnType<typeof successor>> | undefined;
    try {
      await f.prepare();
      const saved = durable(f)!;
      f.host.promoteSynthetics('ses_root'); // unlike a waiting key, this one really precedes compaction
      f.compact();
      if (restart) { await f.activation.cleanup(); next = await successor(f); }
      const fresh = await f.admit('ses_root', false);
      expect(fresh.notices[0].stored_notice.key).not.toBe(saved.key);
      expect(durable(f)).toBeNull(); // only a pending writer, not a new admission, persists
      for (const [id] of f.host.queuedPrompts) f.host.promotePrompt(id);
      expect(currentStarts(f)).toHaveLength(1);
    } finally { await next?.activation.cleanup(); await f.close(); }
  });

  for (const eventFirst of [false, true]) for (const restart of [false, true]) {
    test(`waiting start survives another manual compaction: origin=${eventFirst ? 'event' : 'R5'}, restart=${restart}`, async () => {
      const f = await startWorld();
      let next: Awaited<ReturnType<typeof successor>> | undefined;
      try {
        if (eventFirst) { await f.admit(); await f.prepare(); f.compact(); await f.events.handle(f.event('session.compaction.ended')); }
        else await f.prepare();
        const saved = durable(f)!, before = f.logs();
        f.compact(); // Core previews but does NOT promote pending notices for this control
        if (restart) { await f.activation.cleanup(); next = await successor(f); }
        else await f.events.handle(f.event('session.compaction.ended'));
        const admitted = await f.admit('ses_root', false);
        expect(admitted.notices[0].stored_notice.key).toBe(saved.key);
        expect(admitted.notices[0].text).toBe(saved.text);
        expect(f.logs()).toEqual(before);
        f.host.promoteSynthetics('ses_root');
        for (const [id] of f.host.queuedPrompts) f.host.promotePrompt(id);
        expect(currentStarts(f)).toHaveLength(1);
        expect(text((await f.prepare()).messages).match(/Your session ID: ses_root/g)).toHaveLength(1);
        expect(durable(f)).toBeNull();
      } finally { await next?.activation.cleanup(); await f.close(); }
    });
  }

  for (const restart of [false, true]) test(`waiting minimal start keeps its old key through manual compaction; restart=${restart}`, async () => {
    const f = await startWorld('allow', { status: 'not_started' });
    let next: Awaited<ReturnType<typeof successor>> | undefined;
    try {
      await f.prepare(); const saved = durable(f)!; f.compact();
      if (restart) { await f.activation.cleanup(); next = await successor(f); }
      else await f.events.handle(f.event('session.compaction.ended'));
      const admitted = await f.admit('ses_root', false);
      expect(admitted.notices[0].stored_notice.key).toBe(saved.key);
      f.host.promoteSynthetics('ses_root');
      for (const [id] of f.host.queuedPrompts) f.host.promotePrompt(id);
      expect(currentStarts(f)).toHaveLength(1);
      expect(text((await f.prepare()).messages).match(/Your session ID: ses_root/g)).toHaveLength(1);
      expect(durable(f)).toBeNull();
    } finally { await next?.activation.cleanup(); await f.close(); }
  });

  test('revert to an already-present start retires the discarded waiting selection before a later epoch', async () => {
    const f = await startWorld();
    try {
      await f.admit(); await f.prepare();
      const retained = structuredClone(f.host.messageRows.get('ses_root')!);
      f.compact(); await f.events.handle(f.event('session.compaction.ended'));
      const abandoned = durable(f)!;
      // Core's explicit commit removes the compaction and its later inbox entries, retaining K0.
      f.host.messageRows.set('ses_root', retained); f.host.waiting.set('ses_root', []);
      await f.events.handle(f.event('session.revert.committed'));
      expect(durable(f)).toBeNull();
      f.compact(); await f.events.handle(f.event('session.compaction.ended'));
      expect(durable(f)!.key).not.toBe(abandoned.key);
      f.host.promoteSynthetics('ses_root');
      expect(currentStarts(f)).toHaveLength(1);
    } finally { await f.close(); }
  });

  test('owned session deletion clears the record and invalidates an entry; foreign deletion cannot clear it', async () => {
    const f = await startWorld('allow', { workspaceID: 'own' });
    try {
      await f.prepare();
      const entry = await f.work.history.enter('ses_root', { storeOnly: true });
      await f.events.handle(f.event('session.deleted', 'ses_root', { directory: f.host.location.directory, workspaceID: 'foreign' }));
      expect(durable(f)).not.toBeNull();
      f.host.sessions.delete('ses_root'); // Core deletes the session before asynchronous subscribers finish
      const get = spyOn(f.host.session, 'get');
      await f.events.handle(f.event('session.deleted', 'ses_root', null)); // native HTTP deletion has no envelope location
      expect(get).not.toHaveBeenCalled(); get.mockRestore();
      expect(durable(f)).toBeNull();
      expect(f.manager.getSession('ses_root')!.pendingStart).toBeNull();
      expect(entry.deps.historyAvailable!('ses_root')).toBe(false);
    } finally { await f.close(); }
  });

  test('cold deletion uses the durable ownership proof; unknown and explicitly foreign deletions stay refused', async () => {
    const f = await startWorld();
    let next: Awaited<ReturnType<typeof successor>> | undefined;
    try {
      await f.prepare(); await f.activation.cleanup(); next = await successor(f, false);
      expect(next.manager.getSession('ses_root')).toBeUndefined();
      f.host.sessions.delete('ses_root');
      await next.events.handle(f.event('session.deleted', 'ses_root', { directory: 'C:/foreign' }));
      expect(durable(f)).not.toBeNull();
      f.host.sessions.set('ses_unknown', { id: 'ses_unknown' });
      const unknownEntry = await next.work.history.enter('ses_unknown', { storeOnly: true });
      f.host.sessions.delete('ses_unknown');
      await next.events.handle(f.event('session.deleted', 'ses_unknown', null));
      expect(next.manager.historyGeneration('ses_unknown')).toBe(0);
      expect(unknownEntry.deps.historyAvailable!('ses_unknown')).toBe(true);
      await next.events.handle(f.event('session.deleted', 'ses_root', null));
      expect(durable(f)).toBeNull();
      expect(next.manager.historyGeneration('ses_root')).toBe(1);
    } finally { await next?.activation.cleanup(); await f.close(); }
  });

  test('staged revert cannot restore the pre-commit waiting selection from project_meta', async () => {
    const f = await startWorld();
    try {
      await f.host.session.synthetic({ sessionID: 'ses_root', text: 'Pre-existing unmarked history' });
      f.host.promoteSynthetics('ses_root');
      await f.prepare();
      const saved = durable(f)!;
      expect(saved.epochId).toBe('none'); // the preview has the SAME epoch; its explicit clear is necessary
      const boundary = f.host.messageRows.get('ses_root')![0].message.id;
      f.host.sessions.set('ses_root', { id: 'ses_root', revert: { messageID: boundary } });
      const admission = await f.admit('ses_root', false);
      expect(admission.notices[0].stored_notice.key).not.toBe(saved.key);
      expect(durable(f)).toBeNull();
    } finally { await f.close(); }
  });

  test('durable selections are scoped to the session, even though both views have epoch none', async () => {
    const f = await startWorld(); f.add('ses_other', 'ordinary-agent');
    try {
      await f.prepare(); await f.prepare('ses_other');
      const root = durable(f)!, other = durable(f, 'ses_other')!;
      expect(root).toMatchObject({ sessionID: 'ses_root', epochId: 'none' });
      expect(other).toMatchObject({ sessionID: 'ses_other', epochId: 'none' });
      expect(root.text).toContain('Your session ID: ses_root');
      expect(other.text).toContain('Your session ID: ses_other');
      expect(root.key).not.toBe(other.key);
    } finally { await f.close(); }
  });

  test('pending-start write failures are logged, not hook failures; existing volatile behaviour remains', async () => {
    const f = await startWorld(), records: Array<[string, unknown]> = [];
    Object.defineProperty(f.activation, 'record', { value: (event: string, detail: unknown) => records.push([event, detail]) });
    try {
      f.db.exec(`CREATE TRIGGER reject_pending_start BEFORE INSERT ON project_meta
        WHEN NEW.key LIKE 'v2.pending_start:%' BEGIN SELECT RAISE(ABORT, 'fixture disk refusal'); END`);
      const request = await f.prepare();
      expect(request.tail).toHaveLength(1);
      expect(f.host.waiting.get('ses_root')).toHaveLength(1);
      expect(durable(f)).toBeNull();
      expect(records.some(([event, detail]) => event === 'work-failed' && String((detail as { kind: string }).kind) === 'pending-start:save')).toBe(true);
      const admitted = await f.admit('ses_root', false);
      expect(admitted.notices[0].stored_notice.key).toBe(f.manager.getSession('ses_root')!.pendingStart!.key);
    } finally { await f.close(); }
  });

  test('malformed records and failed deletion stay best-effort, without exposing saved text in diagnostics', async () => {
    const f = await startWorld(), reports: Array<[string, string]> = [];
    const store = pendingStartStore(f.db, (kind, error) => reports.push([kind, String(error)]));
    try {
      f.db.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run(pendingStartKey('ses_root'), 'fixture-text-not-for-diagnostics');
      expect(store.has('ses_root')).toBe(true);
      expect(reports).toHaveLength(0); // the ownership check is existence-only, never parsing or cleaning
      expect(store.read('ses_root')).toBeUndefined();
      expect(reports[0][0]).toBe('pending-start:invalid');
      expect(reports[0][1]).toBe('Invalid pending start record');
      expect(durable(f)).toBeNull();
      expect(store.read('ses_root')).toBeUndefined();
      expect(reports).toHaveLength(1);
      f.db.query('INSERT INTO project_meta(key,value) VALUES (?,?)').run(pendingStartKey('ses_root'), '{}');
      f.db.exec(`CREATE TRIGGER reject_pending_delete BEFORE DELETE ON project_meta
        WHEN OLD.key LIKE 'v2.pending_start:%' BEGIN SELECT RAISE(ABORT, 'fixture delete refusal'); END`);
      expect(() => store.remove('ses_root')).not.toThrow();
      expect(reports[1][0]).toBe('pending-start:remove');
    } finally { await f.close(); }
  });

  test('full-start selection time falls back to the exact key, not the later receipt clock', async () => {
    const f = await startWorld(); let clock = Date.now();
    const now = spyOn(Date, 'now').mockImplementation(() => clock), original = f.host.session.synthetic.bind(f.host.session);
    f.host.session.synthetic = async input => {
      const result = await original(input);
      f.manager.getSession('ses_root')!.pendingStart = null; // another read can clear memory while the write awaits
      clock += 1000;
      return result;
    };
    try {
      await f.prepare(); const saved = durable(f)!;
      expect(saved.selectionMs).toBe(Number(saved.key.split(':')[1]));
      expect(saved.selectionMs).not.toBe(clock);
    } finally { now.mockRestore(); await f.close(); }
  });
});
