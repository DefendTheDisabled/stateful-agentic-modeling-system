/** P3-T5/T15/T16: contract fixture, cross-checked separately against real Core writers. */
import { expect, test } from 'bun:test';
import type { ChangesResult, EncodedSessionMessage as Row } from '@sams/opencode-v2';
import { createHookHistory, createHistoryAdapter, S9Source } from '../../../src/host/v2/history.js';
import { fakeHost } from './fake-host.js';
import { user, start, tool, compact, served, incompatible, assistant, narrowReference, MessageHandler } from './p3-fixtures.js';
import { deferred } from './p1-fixtures.js';

function world(rows: Row[] = [start(), user('msg_user')]) {
  const host = fakeHost('/replica'), sid = 'ses_replica';
  host.sessions.set(sid, { id: sid }); host.enableChanges();
  const set = (rows: Row[]) => host.messageRows.set(sid, rows.map((message, i) => ({ seq: i * 7 + 1, message })));
  set(rows);
  return { host, sid, set, adapter: createHookHistory(host.session), reference: createHistoryAdapter(new S9Source(host.session)) };
}

test('P3-T16 reset, update, late carriers, served model and preview queries equal full S9', async () => {
  const f = world([start(), user('msg_user'), tool('msg_carrier', 'complete answer')]);
  const check = async (preview?: { beforeID: string }) => {
    const entry = await f.adapter.enter(f.sid, { served }, preview);
    const full = await f.reference.enter(f.sid, { served }, preview);
    for (const view of [{ storeOnly: true } as const, { served }, { served: incompatible }]) {
      expect(entry.deps.readHistory!(f.sid, ['msg_carrier', 'msg_missing', 'msg_user'], view))
        .toEqual(full.deps.readHistory!(f.sid, ['msg_carrier', 'msg_missing', 'msg_user'], view));
    }
    for (const row of f.host.messageRows.get(f.sid)!) {
      expect(entry.lookup(row.message.id)).toEqual(full.snapshotMessages?.find(message => message.info.id === row.message.id) ?? null);
      expect(entry.authoredUserIDs.has(row.message.id)).toBe(full.authoredUserIDs.has(row.message.id));
    }
    const expected = narrowReference(full.snapshotMessages ?? []);
    expect(entry.latestAuthoredPrompt).toEqual(expected.prompt);
    expect(entry.recentMessages).toEqual(expected.messages);
    expect(entry.minimalStartPresent).toBe(full.minimalStartPresent);
    return entry;
  };
  const old = await check();
  f.set([start(), user('msg_user'), tool('msg_carrier', 'replacement answer'), compact()]);
  const changed = await check();
  expect(old.lookup('msg_carrier')).not.toEqual(changed.lookup('msg_carrier'));
  expect(old.deps.readHistory!(f.sid, []).status).toBe('available');
  const again = await check();
  expect(again.deps.presenceEpoch!(f.sid)).toBe(changed.deps.presenceEpoch!(f.sid));
  await check({ beforeID: 'msg_carrier' });
  expect((await f.adapter.enter(f.sid, { storeOnly: true }, { beforeID: 'msg_missing' })).deps.readHistory!(f.sid, []).status).toBe('unavailable');
  f.set([start(), user('msg_user')]); // event withheld: reset must remove old carrier and compaction
  await check();
  f.host.sessions.delete(f.sid); f.host.sessions.set(f.sid, { id: f.sid });
  f.set([start('msg_reimported'), user('msg_new')]);
  await check();
});

test('P3-T16 every delta uses exactly the last successfully applied opaque cursor', async () => {
  const f = world(), original = f.host.session.changes!, afters: Array<string | undefined> = [], revisions: string[] = [];
  f.host.session.changes = async input => { afters.push(input.after); const result = await original(input); revisions.push(result.revision); return result; };
  await f.adapter.enter(f.sid, { served });
  f.set([start(), user('msg_user', 'first update')]); await f.adapter.enter(f.sid, { served });
  f.set([start(), user('msg_user', 'second update')]); await f.adapter.enter(f.sid, { served });
  expect(afters).toEqual([undefined, revisions[0], revisions[1]]);
  expect(new Set(revisions).size).toBe(3);
});

test('P3-T16 native proofs are per part, recomputed for old updated carriers and late-supplied IDs', async () => {
  const read = tool('msg_carrier', 'intact answer'), u = user('msg_user');
  const native = compact('msg_native', 'completed', { model: served, native: { messages: [
    { id: u.id, role: 'user', content: [{ type: 'text', text: (u as { text: string }).text }] },
    { id: read.id, role: 'assistant', content: [{ type: 'tool-call', id: 'call_msg_carrier', name: 'read', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', id: 'call_msg_carrier', name: 'read', result: { type: 'content', value: [{ type: 'text', text: 'intact answer' }] } }] },
  ] } });
  const f = world([u, read, native]);
  const initial = await f.adapter.enter(f.sid, { served });
  expect(initial.deps.readHistory!(f.sid, []).status).toBe('available');
  // Carrier arrives AFTER materialization; native checkpoint has no message-row ID on its tool result.
  expect(initial.deps.readHistory!(f.sid, [read.id])).toMatchObject({ storedSnapshot: { carriers: new Map([[read.id, { inView: true }]]) } });
  f.set([u, tool(read.id, 'changed answer'), native]);
  const changed = await f.adapter.enter(f.sid, { served });
  expect(changed.deps.readHistory!(f.sid, [read.id])).toEqual((await f.reference.enter(f.sid, { served })).deps.readHistory!(f.sid, [read.id]));
  expect(changed.deps.readHistory!(f.sid, [read.id])).toMatchObject({ storedSnapshot: { carriers: new Map([[read.id, { inView: false }]]) } });
  expect(initial.deps.readHistory!(f.sid, [read.id])).toMatchObject({ storedSnapshot: { carriers: new Map([[read.id, { inView: true }]]) } });
});

test('P3-T15 invalidation while changes awaits, overlapping enters and original seq update order', async () => {
  const f = world(), entered = deferred(), release = deferred(), original = f.host.session.changes!;
  let calls = 0, active = 0, peak = 0;
  f.host.session.changes = async input => {
    active++; peak = Math.max(peak, active); calls++;
    try {
      const result = await original(input);
      if (calls === 1) { entered.resolve(); await release.promise; }
      return result;
    } finally { active--; }
  };
  const first = f.adapter.enter(f.sid, { served }); await entered.promise;
  f.adapter.markStale(f.sid);
  f.set([start(), user('msg_user'), assistant('msg_callback')]);
  const second = f.adapter.enter(f.sid, { served });
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  expect(a.deps.readHistory!(f.sid, []).status).toBe('stale');
  expect(b.deps.readHistory!(f.sid, []).status).toBe('available');
  expect(peak).toBe(1); expect(calls).toBe(2);
  expect(a.lookup('msg_callback')).toBeNull(); expect(b.lookup('msg_callback')).not.toBeNull();
});

test('P3-T16 a failed apply publishes neither partial rows nor its cursor; reset precedes equality reuse', async () => {
  const f = world(), original = f.host.session.changes!;
  const entry = await f.adapter.enter(f.sid, { served }), token = entry.deps.presenceEpoch!(f.sid);
  let after: string | undefined;
  f.host.session.changes = async input => {
    after = input.after;
    return { revision: 'unapplied', reset: false, entries: [
      { seq: 15, message: user('msg_valid') }, { seq: 15, message: user('msg_invalid-duplicate-position') },
    ] };
  };
  expect((await f.adapter.enter(f.sid, { served })).deps.readHistory!(f.sid, []).status).toBe('unavailable');
  const expectedCursor = after;
  f.host.session.changes = async input => { expect(input.after).toBe(expectedCursor); return original(input); };
  const recovered = await f.adapter.enter(f.sid, { served });
  expect(recovered.lookup('msg_valid')).toBeNull(); expect(recovered.deps.presenceEpoch!(f.sid)).toBe(token);
  f.host.session.changes = async () => ({ revision: expectedCursor!, reset: true, entries: [{ seq: 1, message: start('msg_rebuilt') }] });
  const reset = await f.adapter.enter(f.sid, { storeOnly: true });
  expect(reset.lookup('msg_user')).toBeNull(); expect(reset.lookup('msg_rebuilt')).not.toBeNull();
});

test('P3-T16 absence uses unchanged S9 reference and errors never become empty success', async () => {
  const host = fakeHost('/fallback'), sid = 'ses_fallback'; host.sessions.set(sid, { id: sid });
  const adapter = createHookHistory(host.session);
  expect((await adapter.enter(sid, { storeOnly: true })).deps.readHistory!(sid, [])).toMatchObject({ status: 'available' });
  host.messageFailures.set(sid, new Error('decode failed'));
  expect((await adapter.enter(sid, { storeOnly: true })).deps.readHistory!(sid, [])).toMatchObject({ status: 'unavailable', reason: 'decode failed' });
  host.enableChanges();
  expect((await createHookHistory(host.session).enter(sid, { storeOnly: true })).deps.readHistory!(sid, []).status).toBe('unavailable');
});

for (const kind of ['known-position', 'low-new-position'] as const) test(`P3-T16 ${kind} requests one full rebaseline before reuse`, async () => {
  const f = world(), original = f.host.session.changes!;
  await f.adapter.enter(f.sid, { served });
  const afters: Array<string | undefined> = [];
  f.host.session.changes = async input => {
    afters.push(input.after);
    return input.after === undefined ? original(input) : { revision: 'bad-position', reset: false,
      entries: [{ seq: kind === 'known-position' ? 999 : 0, message: user(kind === 'known-position' ? 'msg_user' : 'msg_low') }] };
  };
  const entry = await f.adapter.enter(f.sid, { served }), full = await f.reference.enter(f.sid, { served });
  expect(afters).toHaveLength(2); expect(afters[0]).toBeString(); expect(afters[1]).toBeUndefined();
  expect(entry.deps.readHistory!(f.sid, ['msg_user', 'msg_low'])).toEqual(full.deps.readHistory!(f.sid, ['msg_user', 'msg_low']));
});

test('P3-T16 first delta without baseline retries once; a refused full baseline fails closed', async () => {
  for (const refused of [false, true]) {
    const f = world(), original = f.host.session.changes!; let calls = 0;
    f.host.session.changes = async input => { calls++; expect(input.after).toBeUndefined();
      return calls === 1 || refused ? { revision: 'no-baseline', reset: false, entries: [] } : original(input); };
    const entry = await f.adapter.enter(f.sid, { served }); expect(calls).toBe(2);
    expect(entry.deps.historyAvailable!(f.sid)).toBe(!refused);
    if (refused) expect(entry.deps.readHistory!(f.sid, [])).toMatchObject({ status: 'unavailable', reason: 'S14 refused the required full baseline' });
  }
});

test('P3-T15 eviction bounds whole-row retention to eight sessions; forget cannot resurrect an in-flight replica', async () => {
  const f = world(), original = f.host.session.changes!, afters: Array<{ id: string; after?: string }> = [];
  f.host.session.changes = async input => { afters.push({ id: input.sessionID, after: input.after }); return original(input); };
  const old = await f.adapter.enter(f.sid, { served });
  for (let n = 0; n < 8; n++) {
    const sid = `ses_lru_${n}`; f.host.sessions.set(sid, { id: sid });
    f.host.messageRows.set(sid, [{ seq: 1, message: user(`msg_lru_${n}`) }]);
    await f.adapter.enter(sid, { served });
  }
  await f.adapter.enter(f.sid, { served }); expect(afters.at(-1)!.after).toBeUndefined();
  expect(old.lookup('msg_user')).not.toBeNull(); // eviction does not revoke an invocation's immutable root
  const entered = deferred(), release = deferred();
  f.host.session.changes = async input => { afters.push({ id: input.sessionID, after: input.after }); const result = await original(input); entered.resolve(); await release.promise; return result; };
  const pending = f.adapter.enter(f.sid, { served }); await entered.promise;
  f.adapter.forget(f.sid); release.resolve();
  expect((await pending).deps.readHistory!(f.sid, []).status).toBe('stale');
  f.host.session.changes = async input => { afters.push({ id: input.sessionID, after: input.after }); return original(input); };
  await f.adapter.enter(f.sid, { served }); expect(afters.at(-1)!.after).toBeUndefined();
});

test('P3-T16 empty prompts and unmarked Task returns preserve the selection prompt and recent turn content', async () => {
  const written = user('msg_written', 'The real earlier instruction'), rows = [written,
    ...Array.from({ length: 7 }, (_, n) => user(`msg_empty_${n}`, '')),
    ...Array.from({ length: 7 }, (_, n) => ({ id: `msg_task_${n}`, type: 'synthetic', text: `Task result ${n}`, time: { created: n } } as Row))];
  const f = world(rows), entry = await f.adapter.enter(f.sid, { served }), full = await f.reference.enter(f.sid, { served });
  expect(entry.latestAuthoredPrompt?.info.id).toBe(written.id);
  expect(entry.recentMessages.length).toBeLessThan(rows.length);
  const reader = MessageHandler.prototype; // these pure text-query methods do not use constructor dependencies
  expect(reader.extractLatestUserPrompt(entry.recentMessages)).toBe(reader.extractLatestUserPrompt(full.snapshotMessages!));
  // turnIndex is relative to the supplied window and has no consumers (source footprint); contents/order are preserved.
  const contents = (messages: typeof entry.recentMessages) => reader.getRecentTurns(messages).map(({ turnIndex: _index, ...turn }) => turn);
  expect(contents(entry.recentMessages)).toEqual(contents(full.snapshotMessages!));
});

test('P3-T16 output DTO mutation and a missing preview cannot corrupt or misreport the reused replica', async () => {
  const f = world([start(), user('msg_user'), tool('msg_tool', 'read result')]);
  const entry = await f.adapter.enter(f.sid, { served }), read = entry.deps.readHistory!(f.sid, []);
  if (read.status !== 'available') throw new Error('Expected available');
  read.storedSnapshot.presence.present = false;
  const dto = entry.lookup('msg_tool')!;
  expect(dto.parts[0].type).toBe('tool');
  const part = dto.parts[0] as unknown as { state: { input: { filePath: string } } };
  part.state.input.filePath = 'mutated by caller';
  const again = await f.adapter.enter(f.sid, { served });
  expect(again.deps.readHistory!(f.sid, [])).toMatchObject({ storedSnapshot: { presence: { present: true } } });
  expect(again.lookup('msg_tool')).not.toEqual(dto);
  await f.adapter.enter(f.sid, { served }, { beforeID: 'msg_missing' });
  expect(f.adapter.status.read(f.sid).s9.status).toBe('available');
});
