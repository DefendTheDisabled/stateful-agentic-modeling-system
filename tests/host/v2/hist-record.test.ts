/** Compact-record boundaries that the former whole-row replica did not have. */
import { expect, test } from 'bun:test';
import { createHookHistory } from '../../../src/host/v2/history.js';
import { pendingStartStore } from '../../../src/host/v2/pending-start.js';
import { fakeHost } from './fake-host.js';
import { user, tool, served } from './p3-fixtures.js';
import { startWorld } from './p3-start-fixtures.js';

test('hist: a newly recorded older carrier re-derives once, without retaining unrelated payloads', async () => {
  const host = fakeHost('/hist'), sid = 'ses_hist'; host.enableChanges(); host.sessions.set(sid, { id: sid });
  host.messageRows.set(sid, [{ seq: 1, message: user('msg_user') }, { seq: 2, message: tool('msg_tool', 'Never retained') }]);
  let carriers: string[] = [];
  const afters: Array<string | undefined> = [], changes = host.session.changes!;
  host.session.changes = async input => { afters.push(input.after); return changes(input); };
  const history = createHookHistory(host.session, undefined, undefined, () => carriers);
  const old = await history.enter(sid, { served }); carriers = ['msg_tool'];
  const entry = await history.enter(sid, { served });
  expect(afters).toEqual([undefined, expect.any(String), undefined]);
  expect(entry.lookup('msg_tool')).toBeNull();
  expect(entry.deps.readHistory!(sid, carriers)).toMatchObject({ storedSnapshot: { carriers: new Map([['msg_tool', { inView: true }]]) } });
  expect(old.deps.readHistory!(sid, carriers)).toMatchObject({ storedSnapshot: { carriers: new Map() } });
  await history.enter(sid, { served }); expect(afters.at(-1)).toBeString();
});

test('hist: clearing the latest written prompt re-derives the preceding non-empty text', async () => {
  const host = fakeHost('/hist'), sid = 'ses_hist'; host.enableChanges(); host.sessions.set(sid, { id: sid });
  const rows = [{ seq: 1, message: user('msg_old', 'Prior task') }, { seq: 2, message: user('msg_new', 'New task') }];
  host.messageRows.set(sid, rows);
  const history = createHookHistory(host.session);
  expect((await history.enter(sid, { served })).latestAuthoredPrompt?.info.id).toBe('msg_new');
  rows[1] = { seq: 2, message: user('msg_new', '') };
  host.messageRows.set(sid, rows);
  expect((await history.enter(sid, { served })).latestAuthoredPrompt?.parts[0]).toMatchObject({ text: 'Prior task' });
});

test('hist: an owned committed revert forces a complete re-derivation rather than cursor reuse', async () => {
  const f = await startWorld('allow', { changes: true });
  try {
    await f.admit(); await f.prepare();
    const afters: Array<string | undefined> = [], changes = f.host.session.changes!;
    f.host.session.changes = async input => { afters.push(input.after); return changes(input); };
    await f.events.handle(f.event('session.revert.committed'));
    expect(afters.length).toBeGreaterThan(0);
    expect(afters[0]).toBeUndefined();
  } finally { await f.close(); }
});

test('hist: a pending start retires when its key is stored anywhere, including before compaction', async () => {
  const f = await startWorld('allow', { changes: true });
  try {
    await f.admit(); await f.prepare();
    const notice = f.starts()[0].message.metadata!.stored_notice as { key: string };
    const pending = pendingStartStore(f.db, () => {});
    pending.save({ sessionID: 'ses_root', key: notice.key, text: 'Old pending selection', selectionMs: 1, epochId: 'none' });
    await f.prepare('ses_root', false);
    expect(pending.read('ses_root')).toBeUndefined(); // No new start can overwrite and disguise failed retirement.
    pending.save({ sessionID: 'ses_root', key: notice.key, text: 'Old pending selection', selectionMs: 1, epochId: 'none' });
    f.compact();
    await f.prepare('ses_root', false);
    expect(pending.read('ses_root')?.key).not.toBe(notice.key); // A new post-compaction start may already be pending.
  } finally { await f.close(); }
});
