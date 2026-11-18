import { expect, test } from 'bun:test';
import type { SessionEvent } from '@sams/opencode-v2';
import { startWorld } from './p3-start-fixtures.js';
import { start, user } from './p3-fixtures.js';
import { createHookHistory } from '../../../src/host/v2/history.js';
import { startOwnership, CROSS_SESSION_START } from '../../../src/host/v2/start-ownership.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { MessageHandler } from '../../../src/plugin/message.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';

for (const adopted of [true, false]) test(`P34 S14 moved ${adopted ? 'adopted' : 'minimal'} + restart recognizes only destination ownership`, async () => {
  const source = await startWorld('allow', { directory: 'C:/p34-source', changes: true, ...(!adopted ? { status: 'not_started' } : {}) });
  const dest = await startWorld('allow', { directory: 'C:/p34-dest', changes: true, ...(!adopted ? { status: 'not_started' } : {}) });
  let cold: Activation | undefined;
  try {
    await source.admit(); await source.prepare();
    const foreign = source.starts()[0].message, key = (foreign.metadata!.stored_notice as { key: string }).key;
    dest.edit(); dest.host.messageRows.set('ses_root', structuredClone(source.host.messageRows.get('ses_root')!));
    for (const host of [source.host, dest.host]) host.sessions.set('ses_root', { id: 'ses_root', agent: 'ordinary-agent', location: { directory: 'C:/p34-dest' } });
    const before = await dest.work.history.enter('ses_root', { storeOnly: true });
    const read = before.deps.readHistory!('ses_root', [foreign.id], { storeOnly: true });
    expect(read.status).toBe('available');
    if (read.status !== 'available') throw new Error('missing moved history');
    expect(read.storedSnapshot.noticeKeys.has(key)).toBe(false);
    expect(read.storedSnapshot.carriers.has(foreign.id)).toBe(true); // raw existence is NOT ownership
    const event = { ...source.event('session.moved'), data: { sessionID: 'ses_root', location: { directory: 'C:/p34-dest' }, projectID: 'dest' } } as SessionEvent;
    await source.events.handle(event); await dest.events.handle(event); // envelope intentionally still source
    expect(source.host.waiting.get('ses_root') ?? []).toHaveLength(0);
    expect(dest.host.waiting.get('ses_root') ?? []).toHaveLength(1);
    const own = (dest.host.waiting.get('ses_root')![0].payload.metadata!.stored_notice as { key: string }).key;
    expect(own).not.toBe(key);
    await dest.prepare(); await dest.activation.cleanup();
    const manager = new SessionManager();
    manager.getOrCreateSession(dest.db, 'ses_root', dest.state.projectPath).context.samsSessionStartupCompleted = true;
    cold = new Activation('p34-cold');
    const state = { ...dest.state, sessionManager: manager,
      systemInstructionHandler: new SystemInstructionHandler(dest.db, dest.state.resolvedConfig),
      messageHandler: new MessageHandler({ db: dest.db, sessionManager: manager, embeddingProvider: null,
        projectPath: dest.state.projectPath, resolvedConfig: dest.state.resolvedConfig }) };
    const work = await registerWork(dest.host, cold, state);
    await dest.prepare(); await dest.prepare();
    const current = await work.history.enter('ses_root', { storeOnly: true });
    const view = current.deps.readHistory!('ses_root', [], { storeOnly: true });
    expect(view.status).toBe('available');
    if (view.status !== 'available') throw new Error('cold history unavailable');
    expect(view.storedSnapshot.noticeKeys.has(own)).toBe(true);
    expect(view.storedSnapshot.noticeKeys.has(key)).toBe(false);
    expect(adopted ? view.storedSnapshot.presence.present : current.minimalStartPresent).toBe(true);
    expect(dest.starts()).toHaveLength(2); // raw source row retained, exactly one local start
  } finally { await cold?.cleanup(); await source.close(); await dest.close(); }
});

test('P34 S14 inherited start survives parent deletion with only the retained project-key record', async () => {
  const f = await startWorld('allow', { changes: true });
  try {
    await f.admit(); await f.prepare();
    const key = (f.starts()[0].message.metadata!.stored_notice as { key: string }).key;
    f.add('ses_child', 'ordinary-agent');
    const inherited = f.host.messageRows.get('ses_root')!;
    const boundary = inherited.at(-1)!.message.id;
    f.host.sessions.set('ses_child', { id: 'ses_child', agent: 'ordinary-agent', fork: { sessionID: 'ses_root', boundary: { type: 'through', messageID: boundary } } });
    // Native fork shape: distinct copy IDs, preserved original positions and keys;
    // fork ancestry is not a delegated parentID. The real-Core P3 lane separately exercises that writer.
    f.host.messageRows.set('ses_child', inherited.map(({ seq, message }) => ({ seq, message: { ...structuredClone(message), id: `msg_p34_fork_${seq}` } })));
    await f.host.dispatch('fork', { parentID: 'ses_root', sessionID: 'ses_child', rows: inherited.map(({ seq, message }) => [message.id, `msg_p34_fork_${seq}`] as const) });
    f.db.exec('DELETE FROM injection_log'); // empty/minimal and cold forks may have no injection row
    expect(f.db.query('SELECT value FROM project_meta WHERE key=?').get('v2.start_owner:' + key)).not.toBeNull();
    f.host.sessions.delete('ses_root'); f.host.messageRows.delete('ses_root');
    await f.events.handle(f.event('session.deleted', 'ses_root', null));
    const cold = createHookHistory(f.host.session, undefined, startOwnership(f.db, f.state.projectPath));
    const entry = await cold.enter('ses_child', { storeOnly: true });
    const view = entry.deps.readHistory!('ses_child', [], { storeOnly: true });
    expect(view.status).toBe('available');
    if (view.status !== 'available') throw new Error('missing child history');
    expect(view.storedSnapshot.presence.present).toBe(true);
    expect(view.storedSnapshot.noticeKeys.has(key)).toBe(true);
    expect(f.db.query('SELECT value FROM project_meta WHERE key=?').get('v2.start_owner:' + key)).not.toBeNull();
  } finally { await f.close(); }
});

for (const changes of [true, false]) test(`P34 ${changes ? 'S14' : 'S9'} same Core revision re-queries local ownership and its reuse key`, async () => {
  const f = await startWorld('allow', { changes });
  try {
    const key = 'start:1000:local-record', row = start('msg_record', key);
    f.host.messageRows.set('ses_root', [{ seq: 1, message: user('msg_user') }, { seq: 2, message: row }]);
    const ownership = startOwnership(f.db, f.state.projectPath);
    const history = createHookHistory(f.host.session, undefined, ownership);
    const first = await history.enter('ses_root', { storeOnly: true });
    const read = (entry: typeof first) => {
      const result = entry.deps.readHistory!('ses_root', [row.id], { storeOnly: true });
      if (result.status !== 'available') throw new Error(result.reason);
      return result.storedSnapshot;
    };
    expect(read(first).presence.present).toBe(false);
    expect(first.lookup(row.id)).toBeNull();
    const before = first.deps.presenceEpoch!('ses_root');
    const cursor = changes ? (await f.host.session.changes!({ sessionID: 'ses_root' })).revision : null;
    ownership.record(key); // NO Core writer: same stored rows, revision, positions and IDs
    const second = await history.enter('ses_root', { storeOnly: true });
    if (changes) expect((await f.host.session.changes!({ sessionID: 'ses_root' })).revision).toBe(cursor!);
    expect(read(second).presence.present).toBe(true);
    expect(read(first).presence.present).toBe(true); // recognition is query-time, even on an older immutable raw view
    expect(second.lookup(row.id)).not.toBeNull();
    expect(read(second).noticeKeys.has(key)).toBe(true); // Recognition does not require retaining the notice body.
    expect(second.deps.presenceEpoch!('ses_root')).not.toBe(before);
    f.db.query('DELETE FROM project_meta WHERE key=?').run('v2.start_owner:' + key);
    expect(read(second).presence.present).toBe(false);
    expect(second.lookup(row.id)).toBeNull();
    expect(read(second).carriers.has(row.id)).toBe(true);
    const rolledBack = new Error('rollback ownership fixture');
    expect(() => f.db.transaction(() => {
      ownership.record(key);
      expect(read(second).presence.present).toBe(true);
      throw rolledBack;
    })()).toThrow(rolledBack.message);
    f.db.transaction(() => expect(read(second).presence.present).toBe(false))(); // T2 must not reuse T1's rolled-back projection
    expect(read(second).presence.present).toBe(false);
    f.db.exec('DROP TABLE project_meta');
    expect(second.deps.readHistory!('ses_root', [], { storeOnly: true }).status).toBe('unavailable');
  } finally { await f.close(); }
});

test('P34 imported local and cross-session ownership use indexed seeks, never a whole log-row scan', async () => {
  const f = await startWorld();
  try {
    const insert = f.db.query(`INSERT INTO injection_log(session_id,state_entry_id,content_hash,injection_type,notice_key)
      VALUES (?,1,'fixture','initial',?)`);
    f.db.transaction(() => { for (let s = 0; s < 1000; s++) for (let k = 0; k < 20; k++) insert.run(`ses_log_${s}`, `start:${s * 20 + k}:imported`); })();
    const ownership = startOwnership(f.db, f.state.projectPath);
    expect(ownership.owns('ses_log_999', 'start:19999:imported')).toBe(true);
    expect(ownership.owns('ses_cold_fork', 'start:19999:imported')).toBe(true);
    expect(ownership.owns('ses_moved', 'start:30000:foreign')).toBe(false);
    const plan = (sql: string) => f.db.query<{ detail: string }, [string]>('EXPLAIN QUERY PLAN ' + sql).all('start:30000:foreign').map(row => row.detail).join('\n');
    const scansRows = (text: string) => /\bSCAN (?:i|injection_log)\b/.test(text);
    expect(scansRows(plan('SELECT 1 FROM injection_log WHERE notice_key = ? LIMIT 1'))).toBe(true); // confusable negative
    expect(scansRows(plan(CROSS_SESSION_START))).toBe(false);
    expect(plan(CROSS_SESSION_START)).toContain('SEARCH');
    f.db.query('UPDATE injection_log SET notice_key=? WHERE session_id=? AND notice_key=?').run('start:30000:foreign', 'ses_log_999', 'start:19999:imported');
    expect(ownership.owns('ses_cold_fork', 'start:19999:imported')).toBe(true); // durable selected-key evidence survives log edits
    expect(ownership.owns('ses_moved', 'start:30000:foreign')).toBe(false); // negative verdict, until local admission records it
    ownership.record('start:30000:foreign');
    expect(ownership.owns('ses_moved', 'start:30000:foreign')).toBe(true);
  } finally { await f.close(); }
});
