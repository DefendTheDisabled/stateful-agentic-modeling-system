import { expect, test } from 'bun:test';
import type { EncodedSessionMessage, SessionEvent, SessionCompaction } from '@sams/opencode-v2';
import { fakeHost } from './fake-host.js';

function fixture() {
  const host = fakeHost('/p3-pin');
  host.sessions.set('ses_one', { id: 'ses_one' });
  host.sessions.set('ses_two', { id: 'ses_two' });
  host.messageRows.set('ses_one', Array.from({ length: 205 }, (_, i) => ({ seq: i * 3 + 2,
    message: { id: `msg_${i}`, type: 'synthetic', text: `text ${i}`, time: { created: 1000 + i } } as EncodedSessionMessage })));
  return host;
}
const ids = (rows: ReadonlyArray<EncodedSessionMessage>) => rows.map(row => row.id);

test('P3-0 S9 is a bare encoded array, descending by private seq by default, with no implicit 200-row endpoint cap', async () => {
  const host = fixture(), rows = await host.session.messages({ sessionID: 'ses_one' });
  expect(rows).toHaveLength(205);
  expect(await host.session.messages({ sessionID: 'ses_one', limit: -1 })).toHaveLength(205);
  expect(ids(rows).slice(0, 3)).toEqual(['msg_204', 'msg_203', 'msg_202']);
  expect(rows[0]).toEqual({ id: 'msg_204', type: 'synthetic', text: 'text 204', time: { created: 1204 } });
  expect('data' in rows || 'seq' in rows[0]!).toBe(false);
  const ascending = await host.session.messages({ sessionID: 'ses_one', order: 'asc', limit: 2 });
  expect(ids(ascending)).toEqual(['msg_0', 'msg_1']);
  (ascending[0] as { text: string }).text = 'caller mutation';
  expect((await host.session.messages({ sessionID: 'ses_one', order: 'asc', limit: 1 }))[0]).toMatchObject({ text: 'text 0' });
});

test('P3-0 S9 cursor directions preserve requested order; filters apply before limit; absent/foreign anchors give empty', async () => {
  const host = fixture();
  const read = (order: 'asc' | 'desc', direction: 'previous' | 'next') => host.session.messages({
    sessionID: 'ses_one', order, limit: 2, cursor: { id: 'msg_3', direction } });
  expect(ids(await read('asc', 'next'))).toEqual(['msg_4', 'msg_5']);
  expect(ids(await read('asc', 'previous'))).toEqual(['msg_1', 'msg_2']);
  expect(ids(await read('desc', 'next'))).toEqual(['msg_2', 'msg_1']);
  expect(ids(await read('desc', 'previous'))).toEqual(['msg_5', 'msg_4']);
  expect(ids(await host.session.messages({ sessionID: 'ses_one', order: 'asc', afterSeq: 8, type: 'synthetic', limit: 2 })))
    .toEqual(['msg_3', 'msg_4']); // strictly >8, not >=8 or ordinal offset
  expect(await host.session.messages({ sessionID: 'ses_one', type: 'assistant', limit: 2 })).toEqual([]);
  expect(await host.session.messages({ sessionID: 'ses_one', cursor: { id: 'msg_absent', direction: 'next' } })).toEqual([]);
  host.messageRows.set('ses_two', [{ seq: 1, message: { id: 'msg_foreign', type: 'synthetic', text: 'foreign', time: { created: 5 } } }]);
  expect(await host.session.messages({ sessionID: 'ses_one', cursor: { id: 'msg_foreign', direction: 'next' } })).toEqual([]);
});

test('P3-0 S9 distinguishes an existing empty session from missing, failed and undecodable selected pages', async () => {
  const host = fixture();
  expect(await host.session.messages({ sessionID: 'ses_two' })).toEqual([]);
  await expect(host.session.messages({ sessionID: 'ses_missing' })).rejects.toMatchObject({ _tag: 'Session.NotFoundError', sessionID: 'ses_missing', message: '' });
  host.messageFailures.set('ses_two', new Error('retained store failure'));
  await expect(host.session.messages({ sessionID: 'ses_two' })).rejects.toThrow('retained store failure');
  host.messageRows.get('ses_one')!.push({ seq: 999, message: { id: 'msg_bad', type: 'synthetic', text: 'bad',
    time: { created: 'not encoded' } } as unknown as EncodedSessionMessage });
  await expect(host.session.messages({ sessionID: 'ses_one' })).rejects.toMatchObject({ _tag: 'Session.MessageDecodeError',
    sessionID: 'ses_one', messageID: 'msg_bad', message: 'Failed to decode message msg_bad in session ses_one' });
  expect(await host.session.messages({ sessionID: 'ses_one', type: 'assistant' })).toEqual([]);
});

test('P3-0 synthetic returns an encoded inbox item; stored notices steer, deduplicate per session and never wake', async () => {
  const host = fixture(), input = { sessionID: 'ses_two', text: 'state', delivery: 'queue' as const,
    metadata: { stored_notice: { producer: 'sams', key: 'start' } } };
  const first = await host.session.synthetic(input);
  expect(first).toMatchObject({ sessionID: 'ses_two', type: 'synthetic', delivery: 'steer',
    payload: { text: 'state', metadata: { stored_notice: { producer: 'sams', key: 'start', kind: 'event' } } } });
  expect(typeof first.time.created).toBe('number');
  expect('data' in first).toBe(false);
  expect(await host.session.messages({ sessionID: 'ses_two' })).toEqual([]); // accepted but waiting
  expect(await host.session.synthetic({ ...input, text: 'not a replacement' })).toEqual(first);
  host.promoteSynthetics('ses_two');
  expect(await host.session.messages({ sessionID: 'ses_two' })).toMatchObject([{ id: first.id, type: 'synthetic', text: 'state' }]);
  expect((await host.session.synthetic(input)).id).toBe(first.id);
  const returned = await host.session.synthetic(input);
  expect('description' in returned.payload).toBe(false);
  (returned.payload.metadata!.stored_notice as { key: string }).key = 'caller mutation';
  expect((await host.session.synthetic(input)).id).toBe(first.id);
  expect((await host.session.synthetic({ ...input, sessionID: 'ses_one' })).id).not.toBe(first.id);
  expect(host.wakes).toBe(0);
  await expect(host.session.synthetic({ sessionID: 'ses_two', text: 'bad', metadata: { stored_notice: { producer: '', key: 'start' } } }))
    .rejects.toMatchObject({ _tag: 'Session.SyntheticConflictError' });
  await expect(host.session.synthetic({ sessionID: 'ses_two', text: 'bad kind', metadata: { stored_notice: { producer: 'sams', key: 'other', kind: null } } }))
    .rejects.toMatchObject({ _tag: 'Session.SyntheticConflictError' });
  await expect(host.session.synthetic({ ...input, id: first.id, metadata: { stored_notice: { producer: 'sams', key: 'different' } } }))
    .rejects.toMatchObject({ _tag: 'Session.SyntheticConflictError', inputID: first.id });
  await host.session.synthetic({ sessionID: 'ses_two', text: 'ordinary input' });
  expect(host.wakes).toBe(1);
  host.sessions.set('ses_two', { id: 'ses_two', revert: { messageID: first.id } });
  await host.session.synthetic({ sessionID: 'ses_two', text: 'while staged revert' });
  expect(host.wakes).toBe(1);
  expect(await host.session.get({ sessionID: 'ses_two' })).toMatchObject({ location: { directory: '/p3-pin' } });
});

test('P3-0 fake hooks preserve S4 zero/false, S10 identities, K1 policy and awaited S11 row map', async () => {
  const host = fixture(), seen: unknown[] = [];
  await host.session.hook('context', event => { seen.push(event.compaction, event.assistantMessageID, event.apiModelID); });
  const context = await host.request('context', { sessionID: 'ses_one', agent: 'build', system: [], tools: {},
    compaction: { auto: false, buffer: 0 }, assistantMessageID: 'msg_prepared', apiModelID: 'resolved-api' });
  expect(seen).toEqual([{ auto: false, buffer: 0 }, 'msg_prepared', 'resolved-api']);
  expect('primary' in context).toBe(false);
  const compaction: SessionCompaction = { sessionID: 'ses_one', agent: 'build', model: { providerID: 'fixture', id: 'fake' },
    system: [], messages: [], options: {}, tools: {}, summary: { kind: 'update', instruction: 'default', accept: { lines: ['DEFAULT'] }, nudge: 'correct' } };
  await host.session.hook('compaction', event => { if (event.summary) { event.summary.instruction = 'selected'; event.summary.accept = 'text'; delete event.summary.nudge; } });
  expect((await host.dispatch('compaction', compaction)).summary).toEqual({ kind: 'update', instruction: 'selected', accept: 'text' });
  let completed = false;
  await host.session.hook('fork', async event => { await Promise.resolve(); seen.push(event.rows); completed = true; });
  await host.dispatch('fork', { parentID: 'ses_one', sessionID: 'ses_two', rows: [['msg_parent', 'msg_child']] });
  expect(completed).toBe(true);
  expect(seen.at(-1)).toEqual([['msg_parent', 'msg_child']]);
  await host.session.hook('text.completed', event => { event.text = event.text.replace('tag', ''); });
  expect((await host.dispatch('text.completed', { sessionID: 'ses_one', agent: 'build', model: { providerID: 'fixture', id: 'fake' },
    assistantMessageID: 'msg_response', ordinal: 1, text: 'taganswer' })).text).toBe('answer');
  expect(host.hooks.has('history' as never)).toBe(false); // S8 was not shipped
});

test('P3-0 lifecycle events use data and durable envelopes; subscription cancellation releases its owner', async () => {
  const host = fixture(), controller = new AbortController();
  const iterator = host.event.subscribe({ signal: controller.signal })[Symbol.asyncIterator]();
  for (const [i, [type, data]] of [
    ['session.created', { sessionID: 'ses_one', projectID: 'project', location: { directory: '/p3-pin' }, slug: 'test', version: 'test' }],
    ['session.compaction.ended', { sessionID: 'ses_one', reason: 'manual', text: 'summary' }],
    ['session.revert.committed', { sessionID: 'ses_one', to: 'msg_boundary' }],
    ['session.forked', { sessionID: 'ses_two', parentID: 'ses_one', boundary: { type: 'through', messageID: 'msg_boundary' } }],
  ].entries()) {
    const next = iterator.next(), event = { id: `evt_${i}`, created: 1000 + i, type, data,
      location: { directory: '/p3-pin', workspaceID: 'workspace' }, durable: { aggregateID: 'ses_one', seq: i, version: type === 'session.forked' ? 2 : 1 } } as SessionEvent;
    host.event.emit(event);
    expect((await next).value).toEqual(event);
  }
  const final = iterator.next(); controller.abort();
  expect((await final).done).toBe(true);
  expect(host.subscriptions).toBe(0);
});
