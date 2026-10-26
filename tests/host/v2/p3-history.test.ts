import { describe, expect, test, spyOn } from 'bun:test';
import { materializeHistory, S9Source, normalizeMessages, MessageHandler, fixture, user, start, assistant, tool, compact,
  served, incompatible, type Row } from './p3-fixtures.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';

const view = (rows: Row[], ids: string[], model = served) => materializeHistory(rows).readHistory(ids, { served: model });

describe('P3-T5 history', () => {
  test('resume separates existence, start obligation, and served membership', () => {
    const rows = [start(), user('msg_user'), assistant('msg_answer')];
    const fresh = materializeHistory(rows);
    const resumed = materializeHistory(structuredClone(rows));
    expect(resumed.viewGeneration).not.toBe(fresh.viewGeneration);
    expect(resumed.readHistory(['msg_answer'], { served }).carriers.get('msg_answer')).toEqual({ inView: true });
    const admission = resumed.readHistory(['msg_answer'], { storeOnly: true });
    expect(admission.presence).toEqual({ present: true, boundMs: 1000, epochId: 'none' });
    expect(admission.carriers.has('msg_answer')).toBe(true);
    expect(admission.carriers.get('msg_answer')!.inView).toBe(false); // no membership claim at admission
    expect(resumed.readHistory(['msg_missing'], { served }).carriers.has('msg_missing')).toBe(false);
  });

  for (const status of ['running', 'failed', 'completed'] as const) {
    test(`${status} compaction: only completion creates a boundary and a fresh-start obligation`, () => {
      const rows = [start(), assistant('msg_before'), compact('msg_compact', status), assistant('msg_after')];
      const result = view(rows, ['msg_before', 'msg_after']);
      expect(result.presence.present).toBe(status !== 'completed');
      expect(result.presence.epochId).toBe(status === 'completed' ? 'msg_compact' : 'none');
      expect(result.carriers.get('msg_before')!.inView).toBe(status !== 'completed');
      expect(result.carriers.get('msg_after')!.inView).toBe(true);
    });
  }

  test('kept text locates keepID; intact carriers are held, not merely the ordinal range', () => {
    const rows = [start(), user('msg_kept_user'), tool('msg_short_tool', 'Complete tool answer for the request'),
      compact('msg_compact', 'completed', { metadata: { keepID: 'msg_kept_user' } })];
    const result = view(rows, ['msg_short_tool']);
    expect(result.noticeKeys.get('start:1000:first')!.inView).toBe(false);
    expect(result.carriers.get('msg_short_tool')!.inView).toBe(true);
    expect(result.presence.present).toBe(false); // kept earlier start is NOT a post-compaction start
    const restored = view([...rows, start('msg_new_start', 'start:2000:next')], []);
    expect(restored.presence.present).toBe(true);
  });

  test('a kept tool whose distinctive content is beyond 1250 code points loses whole-entry held credit', () => {
    const text = 'x'.repeat(1250) + ' DISTINCTIVE-LATE-ENTRY-CONTENT';
    const rows = [user('msg_keep'), tool('msg_long', text), compact('msg_compact', 'completed', { metadata: { keepID: 'msg_keep' } })];
    const result = view(rows, ['msg_long']);
    expect(result.carriers.get('msg_long')).toEqual({ inView: false });
    expect(materializeHistory(rows).readHistory(['msg_long'], { storeOnly: true }).carriers.has('msg_long')).toBe(true);
    // The cutoff is in code points, not UTF-16 units; exactly 1250 astral characters survive intact.
    expect(view([user('msg_keep'), tool('msg_unicode', '😀'.repeat(1250)), rows[2]], ['msg_unicode']).carriers.get('msg_unicode')!.inView).toBe(true);
  });

  test('provider-native checkpoint is replayed only for a compatible SERVED model, not selected model', async () => {
    const rows = [start(), assistant('msg_before'), compact('msg_native', 'completed', { model: served,
      native: { messages: [{ role: 'user', content: [{ type: 'text', text: 'provider-owned replacement' }] }] } })];
    const { host, sid, adapter } = fixture(rows);
    expect((await host.session.get({ sessionID: sid })).model).toEqual(incompatible);
    const compatible = await adapter.enter(sid, { served });
    const result = compatible.deps.readHistory!(sid, ['msg_before']);
    expect(result.status).toBe('available');
    if (result.status !== 'available') throw new Error('fixture unavailable');
    expect(result.storedSnapshot.carriers.get('msg_before')!.inView).toBe(false);
    const expanded = await adapter.enter(sid, { served: incompatible });
    const other = expanded.deps.readHistory!(sid, ['msg_before']);
    if (other.status !== 'available') throw new Error('fixture unavailable');
    expect(other.storedSnapshot.carriers.get('msg_before')!.inView).toBe(true);
    expect(other.storedSnapshot.presence.present).toBe(false); // obligation is model-independent
  });

  test('unreadable native window re-expands rather than claiming a universal cutoff', () => {
    const rows = [assistant('msg_before'), compact('msg_bad', 'completed', { model: served, native: { messages: [{ role: 'assistant', content: 'not-parts' }] } })];
    expect(view(rows, ['msg_before']).carriers.get('msg_before')!.inView).toBe(true);
  });

  test('native echoed IDs need intact content, not ID-only carrier credit', () => {
    const original = assistant('msg_answer');
    const native = (text: string) => compact('msg_native', 'completed', { model: served,
      native: { messages: [{ id: 'msg_answer', role: 'assistant', content: [{ type: 'text', text }] }] } });
    expect(view([original, native('Complete assistant response')], ['msg_answer']).carriers.get('msg_answer')!.inView).toBe(true);
    expect(view([original, native('shortened')], ['msg_answer']).carriers.get('msg_answer')!.inView).toBe(false);
  });

  test('revert committed with its event WITHHELD: next hook full refresh excludes deleted rows', async () => {
    const { sid, host, adapter, setRows } = fixture([start(), assistant('msg_removed'), compact()]);
    const reads = spyOn(host.session, 'messages');
    const before = await adapter.enter(sid, { served });
    setRows([start()]); // actual store deletion, deliberately no adapter event
    const after = await adapter.enter(sid, { served });
    expect(after.deps.presenceEpoch!(sid)).not.toBe(before.deps.presenceEpoch!(sid));
    const result = after.deps.readHistory!(sid, ['msg_removed']);
    if (result.status !== 'available') throw new Error('fixture unavailable');
    expect(result.storedSnapshot.carriers.has('msg_removed')).toBe(false);
    expect(result.storedSnapshot.presence.present).toBe(true);
    expect(result.storedSnapshot.presence.epochId).toBe('none');
    expect(reads.mock.calls).toEqual([[{ sessionID: sid, order: 'asc' }], [{ sessionID: sid, order: 'asc' }]]);
    after.deps.readHistory!(sid, []); after.deps.readHistory!(sid, []);
    expect(reads.mock.calls).toHaveLength(2); // synchronous reads never re-enter S9
  });

  test('completion mutates an existing row ID; warm positive presence is invalidated without an event', async () => {
    const { db } = createTestDb(); seedProjectMeta(db);
    try {
      const rows = [start(), compact('msg_same_id', 'running')];
      const { sid, adapter, setRows } = fixture(rows);
      const initial = await adapter.enter(sid, { served });
      const deps = { db, embeddingProvider: null, sessionManager: new SessionManager(), projectPath: 'C:/synthetic-p3a',
        sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, ...initial.deps };
      const handler = new MessageHandler(deps);
      const context = deps.sessionManager.getOrCreateSession(db, sid, deps.projectPath).context;
      const read = (handler as any).readNoticeHistory.bind(handler);
      expect(read(context)).toMatchObject({ present: true }); // warm cache; also discriminates a null sessionDb veto
      rows[1] = compact('msg_same_id', 'completed'); setRows(rows);
      const completed = await adapter.enter(sid, { served });
      expect(completed.deps.presenceEpoch!(sid)).not.toBe(initial.deps.presenceEpoch!(sid));
      Object.assign(deps, completed.deps);
      expect(read(context)).toMatchObject({ present: false });
      expect(context.noticeHistory).toBeNull();
      // Same epoch, different served model still MUST recompute membership (not an epoch-only view cache).
      const nativeRows = [start(), assistant('msg_carrier'), compact('msg_native', 'completed', { model: served,
        native: { messages: [{ role: 'user', content: [{ type: 'text', text: 'replacement' }] }] } }), start('msg_after', 'start:2000:new')];
      setRows(nativeRows);
      const a = await adapter.enter(sid, { served });
      const token = a.deps.presenceEpoch!(sid);
      const av = a.deps.readHistory!(sid, ['msg_carrier']), bv = a.deps.readHistory!(sid, ['msg_carrier'], { served: incompatible });
      expect(a.deps.presenceEpoch!(sid)).toBe(token); // valid only within this exact snapshot
      if (av.status !== 'available' || bv.status !== 'available') throw new Error('fixture unavailable');
      expect(av.storedSnapshot.carriers.get('msg_carrier')!.inView).toBe(false);
      expect(bv.storedSnapshot.carriers.get('msg_carrier')!.inView).toBe(true);
    } finally { db.close(); }
  });

  test('only canonical sams stored notices count; other producers and refused text are excluded', () => {
    const rows: Row[] = [start('msg_isc', 'start:1:isc', 'isc'), start('msg_filter', 'start:2:cf', 'content-filter'),
      start('msg_other', 'start:3:other', 'other'),
      { ...start('msg_malformed'), metadata: { stored_notice: { producer: 'sams', key: 'start:3:bad' } } },
      { ...assistant('msg_refused'), finish: 'content-filter' } as Row,
      { ...assistant('msg_error'), finish: 'error', error: { type: 'provider.content-filter' } } as Row,
      assistant('msg_ok')];
    const result = view(rows, ['msg_refused', 'msg_error', 'msg_ok']);
    expect(result.notices).toEqual([]); expect(result.presence.present).toBe(false);
    expect(result.carriers.get('msg_refused')!.inView).toBe(false);
    expect(result.carriers.get('msg_error')!.inView).toBe(false);
    expect(normalizeMessages(rows).map(message => message.info.id)).toEqual(['msg_ok']);
  });

  test('warm positive presence cannot cross hook entries after a revert removes only the current start (event withheld)', async () => {
    const { db } = createTestDb(); seedProjectMeta(db);
    try {
      const rows = [start(), compact(), start('msg_current', 'start:2000:current')];
      const { sid, adapter, setRows } = fixture(rows);
      const first = await adapter.enter(sid, { served });
      const deps = { db, embeddingProvider: null, sessionManager: new SessionManager(), projectPath: 'C:/synthetic-p3a',
        sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, ...first.deps };
      const handler = new MessageHandler(deps);
      const context = deps.sessionManager.getOrCreateSession(db, sid, deps.projectPath).context;
      const read = (handler as any).readNoticeHistory.bind(handler);
      expect(read(context)).toMatchObject({ present: true });
      setRows(rows.slice(0, -1)); // same completed boundary, only the current start is gone
      Object.assign(deps, (await adapter.enter(sid, { served })).deps);
      expect(read(context)).toMatchObject({ present: false, epochId: 'msg_compact' });
      expect(context.noticeHistory).toBeNull();
    } finally { db.close(); }
  });
});

describe('P3-T6 explicit source status', () => {
  test('available empty session differs from absent, unknown, failed and decode-error sources', async () => {
    const { host, sid, adapter } = fixture();
    expect(adapter.status.read(sid).s9).toEqual({ status: 'not read yet' });
    const empty = await adapter.enter(sid, { storeOnly: true });
    expect(empty.deps.historyAvailable!(sid)).toBe(true);
    expect(adapter.status.read(sid)).toEqual({ s9: { status: 'available' }, indexing: { status: 'not yet available (P7)' } });
    const unknown = await adapter.enter('ses_missing', { storeOnly: true });
    expect(unknown.deps.readHistory!('ses_missing', []).status).toBe('unavailable');
    expect(adapter.status.read('ses_missing').s9.status).toBe('failed');
    for (const error of [new Error('synthetic failure'), Object.assign(new Error('bad selected row'), { _tag: 'Session.MessageDecodeError' })]) {
      host.messageFailures.set(sid, error);
      const failed = await adapter.enter(sid, { storeOnly: true });
      expect(failed.deps.historyAvailable!(sid)).toBe(false);
      expect(failed.deps.readHistory!(sid, []).status).toBe('unavailable');
      expect(adapter.status.read(sid).s9).toEqual({ status: 'failed', reason: expect.stringContaining(error.message) });
    }
    const { createHistoryAdapter } = await import('../../../src/host/v2/history.js');
    const absent = createHistoryAdapter(new S9Source({}));
    const absentEntry = await absent.enter(sid, { storeOnly: true });
    expect(absentEntry.snapshotMessages).toBeNull();
    expect(absentEntry.deps.readHistory!(sid, []).status).toBe('unavailable');
    expect(absent.status.read(sid).s9.status).toBe('absent');
  });

  test('one malformed selected row fails the whole S9 page, never returns a prefix', async () => {
    const { sid, adapter } = fixture([start(), { ...user('invalid-id'), time: { created: 1 } }]);
    const entry = await adapter.enter(sid, { served });
    expect(entry.snapshotMessages).toBeNull();
    expect(entry.deps.readHistory!(sid, []).status).toBe('unavailable');
    expect(adapter.status.read(sid).s9).toEqual({ status: 'failed', reason: expect.stringContaining('MessageDecodeError') });
  });
});

test('normalize projection keeps synthetic flags, public text only and read-whitelist stimulus', () => {
  const rows = [user('msg_user'), start(), tool('msg_read', 'Distinctive full read result beyond ten characters'),
    tool('msg_write', 'Secret-ish tool payload never in recent turns', 'write'),
    assistant('msg_reasoning', [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'Public assistant prose' }]),
    { id: 'msg_idle', type: 'idle', outcome: 'succeeded', time: { created: 1 } } as Row,
    { id: 'msg_system', type: 'system', text: 'administrative', time: { created: 1 } } as Row];
  const normalized = normalizeMessages(rows, 'ses_projection');
  expect(normalized.find(row => row.info.id === 'msg_start')!.parts[0]).toMatchObject({ synthetic: true });
  expect(normalized.some(row => row.info.id === 'msg_idle' || row.info.id === 'msg_system')).toBe(false);
  const { db } = createTestDb(); seedProjectMeta(db);
  try {
    const handler = new MessageHandler({ db, sessionManager: new SessionManager(), embeddingProvider: null,
      projectPath: 'C:/synthetic-p3a', resolvedConfig: CONFIG_DEFAULTS });
    const turns = handler.getRecentTurns(normalized);
    expect(turns).toHaveLength(1);
    expect(turns[0].readToolOutputs).toEqual(['Distinctive full read result beyond ten characters']);
    expect(JSON.stringify(turns)).not.toContain('private reasoning');
    expect(JSON.stringify(turns)).not.toContain('Secret-ish');
  } finally { db.close(); }
});
