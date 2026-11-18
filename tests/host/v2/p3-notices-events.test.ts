import { expect, test, spyOn } from 'bun:test';
import { startWorld, text, deferred, MODEL } from './p3-start-fixtures.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { fakeHost } from './fake-host.js';
import { requestMessages } from '../../../src/host/v2/work.js';

test('K2 native policy is read for each context event; refusal stores without a tail and absent policy allows', async () => {
  const f = await startWorld(); // No fixture policy override: exercise the production event input.
  try {
    await f.admit(); await f.prepare(); f.edit('Changed for the refusing model.');
    const before = f.projected('ses_root');
    const refused = await f.prepare('ses_root', true, [], { requestOnly: 'refuse', source: 'user' });
    expect(refused.messages).toEqual(before); // No undeclared edit for Core's refusal barrier to undo.
    expect(refused.tail).toEqual([]);
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    expect(f.host.waiting.get('ses_root')![0].payload.metadata).toMatchObject({
      stored_notice: { producer: 'sams', kind: 'event' },
    });
    const delivered = await f.prepare('ses_root', true, [], { requestOnly: 'refuse', source: 'user' });
    expect(text(delivered.messages)).toContain('sams:activation');
    expect(delivered.tail).toEqual([]);
    expect(f.host.waiting.get('ses_root')).toEqual([]);

    f.edit('Changed for the allowing model.');
    const allowed = await f.prepare('ses_root', true, [], { requestOnly: 'allow', source: 'plugin' });
    expect(text(allowed.tail!)).toContain('sams:activation');
    expect(f.host.waiting.get('ses_root')).toEqual([]);

    f.edit('Changed for a stock host without the policy field.');
    const stock = await f.prepare();
    expect(stock).not.toHaveProperty('notices');
    expect(text(stock.tail!)).toContain('sams:activation');
    expect(f.host.waiting.get('ses_root')).toEqual([]);
    expect(f.host.wakes).toBe(0);
  } finally { await f.close(); }
});

for (const policy of ['allow', 'refuse'] as const) test(`P3-T4/T12 ${policy}: changes use their own carrier; idle notices never wake`, async () => {
  const f = await startWorld(policy);
  try {
    await f.admit(); await f.prepare(); f.edit();
    expect(f.host.waiting.get('ses_root') ?? []).toHaveLength(0); // no polling, no idle request
    const request = await f.prepare();
    if (policy === 'allow') {
      expect(request.tail).toHaveLength(1);
      expect(text(request.tail!)).toContain('sams:activation');
      expect(request.tail![0]).not.toHaveProperty('cache');
      expect(JSON.stringify(request.tail![0])).not.toContain('ephemeral');
      expect(f.host.waiting.get('ses_root') ?? []).toHaveLength(0);
      expect((await f.prepare()).tail).toEqual([]);
      expect(f.host.messageRows.get('ses_root')!.filter(row => row.message.type === 'synthetic')).toHaveLength(1);
    } else {
      expect(request.tail).toEqual([]);
      const waiting = f.host.waiting.get('ses_root')!;
      expect(waiting).toHaveLength(1);
      expect(waiting[0].payload.metadata).toMatchObject({ stored_notice: { producer: 'sams', kind: 'event' } });
      expect(waiting[0].payload).not.toHaveProperty('description');
      expect(f.logs().filter(row => row.notice_key === (waiting[0].payload.metadata!.stored_notice as { key: string }).key))
        .toEqual([expect.objectContaining({ still_in_context: 0, carrier_saved: 0 })]);
      const promoted = await f.prepare();
      expect(text(promoted.messages)).toContain('sams:activation');
      expect(promoted.tail).toEqual([]);
      expect(f.host.waiting.get('ses_root')).toEqual([]);
      expect((await f.prepare()).tail).toEqual([]);
    }
    expect(f.host.wakes).toBe(0);
  } finally { await f.close(); }
});

test('P3-T4 real fake-host in-step notice promotion sees a new stored notice before the next preparation', async () => {
  const f = await startWorld('refuse');
  try {
    await f.admit(); await f.prepare(); f.edit();
    const step1 = await f.prepare();
    expect(text(step1.messages)).not.toContain('sams:activation');
    // CP-060 promotes notices again inside the same step, not only for the next user turn.
    f.host.promoteSynthetics('ses_root');
    const step2 = await f.prepare('ses_root', false);
    expect(text(step2.messages)).toContain('sams:activation');
    expect(step2.tail).toEqual([]);
  } finally { await f.close(); }
});

test('P3-T4 pending host control defers without loss; no-tail capability failure does not acknowledge or persist allow text', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare(); f.edit();
    f.host.sessions.set('ses_root', { id: 'ses_root', agent: 'ordinary-agent', revert: { messageID: 'msg_target' } });
    expect((await f.prepare()).tail).toEqual([]);
    expect(f.host.waiting.get('ses_root')).toEqual([]);
    f.host.sessions.set('ses_root', { id: 'ses_root', agent: 'ordinary-agent' });
    const missing = await f.prepare('ses_root', true, null);
    expect(missing.tail).toBeNull();
    expect(f.host.waiting.get('ses_root')).toEqual([]);
    expect(text((await f.prepare()).tail!)).toContain('sams:activation');
  } finally { await f.close(); }
});

test('P3-T4 a native control ahead of a waiting notice defers promotion without acknowledging or losing that key', async () => {
  const f = await startWorld('refuse');
  try {
    await f.admit(); await f.prepare(); f.edit();
    f.host.controlAhead.add('ses_root');
    await f.prepare();
    const waiting = f.host.waiting.get('ses_root')![0];
    const key = (waiting.payload.metadata!.stored_notice as { key: string }).key;
    const blocked = await f.prepare();
    expect(text(blocked.messages)).not.toContain('sams:activation');
    expect(blocked.tail).toEqual([]);
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    expect(f.host.waiting.get('ses_root')![0].id).toBe(waiting.id);
    expect(f.logs().filter(row => row.notice_key === key).every(row => row.still_in_context === 0 && row.carrier_saved === 0)).toBe(true);
    f.host.controlAhead.delete('ses_root');
    expect(text((await f.prepare()).messages)).toContain('sams:activation');
    expect(f.host.waiting.get('ses_root')).toEqual([]);
    expect(f.logs().some(row => row.notice_key === key && row.carrier_saved === 1)).toBe(true);
    expect(f.host.wakes).toBe(0);
  } finally { await f.close(); }
});

test('P3-T7 exact v2 envelopes: only completed compaction and committed revert invalidate; delayed subscription is not correctness', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare();
    const before = await f.work.history.enter('ses_root', { served: MODEL });
    for (const type of ['session.compaction.started', 'session.compaction.failed', 'session.compaction.cancelled', 'session.revert.staged', 'session.compacted']) {
      await f.events.handle({ ...f.event('session.compaction.ended'), type });
      expect(before.deps.readHistory!('ses_root', []).status).toBe('available');
    }
    f.edit();
    f.compact(); // completion exists in S9 before its subscriber runs
    const request = await f.prepare();
    expect(text(request.tail!)).toContain('Your session ID: ses_root');
    expect(text(request.tail!)).toContain('Changed authentication rule.');
    await f.events.handle(f.event('session.compaction.ended'));
    expect(before.deps.readHistory!('ses_root', []).status).toBe('stale');
    const after = await f.work.history.enter('ses_root', { storeOnly: true });
    await f.events.handle(f.event('session.revert.committed'));
    expect(after.deps.readHistory!('ses_root', []).status).toBe('stale');
  } finally { await f.close(); }
});

test('P3-T7 ownership fails closed for foreign/missing location and same-directory other-workspace', async () => {
  const f = await startWorld('allow', { workspaceID: 'ws-local' });
  try {
    const baseline = f.db.query<{ n: number }, []>('SELECT count(*) n FROM sessions').get()!.n;
    for (const type of ['session.created', 'session.compaction.ended', 'session.revert.committed', 'session.forked'] as const) {
      await f.events.handle(f.event(type, 'ses_foreign', null));
      expect(f.db.query<{ n: number }, []>('SELECT count(*) n FROM sessions').get()!.n).toBe(baseline);
      await f.events.handle(f.event(type, 'ses_foreign', { directory: f.host.location.directory, workspaceID: 'ws-foreign' }));
      expect(f.db.query<{ n: number }, []>('SELECT count(*) n FROM sessions').get()!.n).toBe(baseline);
    }
    expect(f.db.query<{ n: number }, []>('SELECT count(*) n FROM sessions').get()!.n).toBe(baseline);
    expect(f.manager.getSession('ses_foreign')).toBeUndefined();
    expect(f.host.waiting.get('ses_foreign')).toBeUndefined();
    const entry = await f.work.history.enter('ses_root', { storeOnly: true });
    await f.events.handle(f.event('session.compaction.ended', 'ses_root', { directory: f.host.location.directory, workspaceID: 'ws-other' }));
    expect(entry.deps.readHistory!('ses_root', []).status).toBe('available');
    await f.events.handle(f.event('session.compaction.ended'));
    expect(entry.deps.readHistory!('ses_root', []).status).toBe('stale');
  } finally { await f.close(); }
});

test('P3-T7 location-less ownership can be established by unwrapped session.get; foreign lookup cannot establish it', async () => {
  const f = await startWorld();
  try {
    const read = await f.work.history.enter('ses_root', { storeOnly: true });
    await f.events.handle(f.event('session.revert.committed', 'ses_root', null));
    expect(read.deps.readHistory!('ses_root', []).status).toBe('stale');
    f.host.sessions.set('ses_other', { id: 'ses_other', agent: 'ordinary-agent', location: { directory: 'C:/foreign' } });
    await f.events.handle(f.event('session.created', 'ses_other', null));
    expect(f.manager.getSession('ses_other')).toBeUndefined();
  } finally { await f.close(); }
});

test('P3-T15 stale entry is rejected; re-entry does not replay a surviving stored start', async () => {
  const f = await startWorld(), reading = deferred(), release = deferred();
  const original = f.host.session.messages.bind(f.host.session);
  let blocked = true;
  f.host.session.messages = async input => { const rows = await original(input); if (blocked) { blocked = false; reading.resolve(); await release.promise; } return rows; };
  try {
    const boundary = f.work.history.enter('ses_root', { storeOnly: true }); await reading.promise;
    await f.events.handle(f.event('session.revert.committed'));
    release.resolve();
    expect((await boundary).deps.readHistory!('ses_root', []).status).toBe('stale');
    // Drain the event-first pending start, then make a new due selection await the roster.
    await f.prepare(); f.compact();
    const selecting = deferred(), selected = deferred();
    f.roster(async () => { selecting.resolve(); await selected.promise; return { status: 'unknown' }; });
    const request = f.prepare(); await selecting.promise;
    const old = f.starts()[0];
    f.host.messageRows.set('ses_root', [old]); // undo restores the earlier start
    const transition = f.events.handle(f.event('session.revert.committed'));
    selected.resolve(); await transition;
    expect((await request).tail).toEqual([]);
    expect(f.host.waiting.get('ses_root')).toEqual([]);
    f.roster(async () => ({ status: 'unknown' }));
    expect((await f.prepare()).tail).toEqual([]);
  } finally { release.resolve(); await f.close(); }
});

test('activation-owned subscription does not serialize invalidations behind a waiting refresh, and cancels on Cleanup', async () => {
  const host = fakeHost('C:/event-owner'); host.sessions.set('ses_local', { id: 'ses_local' });
  const activation = new Activation('owner'), manager = new SessionManager();
  const refreshing = deferred(), finish = deferred(), second = deferred();
  const seen: string[] = [];
  const events = registerEvents(host, activation, { manager,
    history: { noteRefresh() {}, markStale(id) { seen.push(id); if (seen.length === 2) second.resolve(); } }, created() {},
    async refresh() { refreshing.resolve(); await finish.promise; } });
  const event = (type: string) => ({ id: 'evt_local', type, data: { sessionID: 'ses_local' }, created: Date.now(),
    location: host.location, durable: { aggregateID: 'ses_local', seq: 1, version: 1 } });
  const runs = spyOn(activation, 'run');
  try {
    host.event.emit(event('session.message.delta') as any);
    host.event.emit(event('session.compaction.ended') as any); await refreshing.promise;
    host.event.emit(event('session.revert.committed') as any); await second.promise;
    expect(seen).toEqual(['ses_local', 'ses_local']);
    expect(runs.mock.calls.filter(call => call[0] === 'event')).toHaveLength(2);
  } finally { runs.mockRestore(); finish.resolve(); await activation.cleanup(); await events.done; }
  expect(host.subscriptions).toBe(0);
});

test('D3: no work registration or S9 work on compaction/generate; hook exceptions are contained', async () => {
  const f = await startWorld();
  try {
    expect(f.host.hooks.get('compaction') ?? []).toEqual([]);
    expect(f.host.hooks.get('generate') ?? []).toEqual([]);
    const source = spyOn(f.host.session, 'messages');
    for (const kind of ['compaction', 'generate'] as const) await f.host.request(kind, { sessionID: 'ses_root', agent: 'ordinary-agent', system: [], tools: {} });
    expect(source).not.toHaveBeenCalled();
    source.mockRestore();
    f.host.session.get = async () => { throw new Error('host lookup failed'); };
    await expect(f.admit('ses_root', false)).resolves.toMatchObject({ notices: [] });
    await expect(f.prepare()).resolves.toMatchObject({ tail: [] });
  } finally { await f.close(); }
});

test('request stimulus comes from actual request text, preserves read results, and does not replay snapshot-only content', () => {
  const actual = [
    { id: 'msg_user', role: 'user', content: [{ type: 'text', text: 'actual changed by earlier plugin' }] },
    { id: 'msg_tool', role: 'assistant', content: [{ type: 'tool-call', id: 'call_read', name: 'read', input: { filePath: 'source' } }] },
    { role: 'tool', content: [{ type: 'tool-result', id: 'call_read', name: 'read', result: { type: 'text', value: 'Complete read result' } }] },
    { id: 'msg_foreign_notice', role: 'user', content: [{ type: 'text', text: 'foreign notice must not become a user instruction' }] },
  ];
  const result = requestMessages(actual, 'ses', 'ordinary-agent', [
    { info: { id: 'msg_user', sessionID: 'ses', role: 'user' }, parts: [{ type: 'text', text: 'stale snapshot' }] },
    { info: { id: 'msg_other', sessionID: 'ses', role: 'user' }, parts: [{ type: 'text', text: 'snapshot-only secret' }] },
  ], new Set(['msg_user']));
  expect(JSON.stringify(result)).toContain('actual changed by earlier plugin');
  expect(JSON.stringify(result)).toContain('Complete read result');
  expect(JSON.stringify(result)).not.toContain('stale snapshot');
  expect(JSON.stringify(result)).not.toContain('snapshot-only secret');
  expect(JSON.stringify(result)).not.toContain('foreign notice must not become a user instruction');
  expect(JSON.stringify(actual)).toContain('foreign notice must not become a user instruction');
});

test('foreign notice classification survives metadata-free Core request projection', async () => {
  const f = await startWorld();
  try {
    await f.admit();
    await f.host.session.synthetic({ sessionID: 'ses_root', text: 'Foreign operational notice, not an authored user task',
      metadata: { stored_notice: { producer: 'isc', key: 'foreign-key', kind: 'event' } } });
    f.host.promoteSynthetics('ses_root');
    const entry = await f.work.history.enter('ses_root', { served: MODEL });
    const actual = f.projected('ses_root');
    expect(text(actual)).toContain('Foreign operational notice');
    const stimulus = requestMessages(actual, 'ses_root', 'ordinary-agent', entry.lookup, entry.authoredUserIDs);
    expect(f.state.messageHandler!.getRecentUserMessages(stimulus)).toEqual(['Review the authentication rule carefully']);
    expect(f.state.messageHandler!.findLatestUserMessage(stimulus)?.info.id).toBe('msg_prompt_1');
  } finally { await f.close(); }
});
