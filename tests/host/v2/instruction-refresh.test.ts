/** CP-stm-116 §7: floor projection, lifetime and the existing selection/bookkeeping paths. */
import { expect, test, spyOn } from 'bun:test';
import { startWorld, text, MODEL, deferred } from './p3-start-fixtures.js';
import { fakeHost } from './fake-host.js';
import { start, compact, user } from './p3-fixtures.js';
import { createHookHistory } from '../../../src/host/v2/history.js';
import { startView } from '../../../src/host/v2/start-view.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { MessageHandler } from '../../../src/plugin/message.js';

const LINE = '\n\nThis is the current SAMS snapshot; it supersedes any earlier SAMS snapshot in this conversation.';
type World = Awaited<ReturnType<typeof startWorld>>;
async function world(changes: boolean, run: (f: World, tick: () => number) => Promise<void>, status?: string) {
  let clock = Date.now(); const now = spyOn(Date, 'now').mockImplementation(() => clock);
  const f = await startWorld('allow', { changes, status });
  try { await run(f, () => clock += 10); } finally { await f.close(); now.mockRestore(); }
}
const body = (f: World, sid = 'ses_root') => (f.starts(sid).at(-1)!.message as { text: string }).text;
const key = (f: World) => (f.starts().at(-1)!.message.metadata!.stored_notice as { key: string }).key;
const view = async (f: World, sid = 'ses_root') => {
  const entry = await f.work.history.enter(sid, { served: MODEL });
  const read = entry.deps.readHistory!(sid, []);
  expect(read.status).toBe('available'); if (read.status !== 'available') throw new Error('Missing fixture history');
  return { entry, ...read.storedSnapshot };
};

test('CP116 projection epoch advances for a floor with the same Core revision and local generation', () => {
  const policy = { owns: () => true, generation: () => 'local-clock' };
  const notices = [{ id: 'old', kind: 'context', key: 'start:1000:old' }];
  const make = (floor?: number) => startView(notices, 'ses', () => true, 'compaction', policy, floor);
  const original = make(), first = make(2000), later = make(3000);
  expect(first.epoch('same-revision')).not.toBe(original.epoch('same-revision'));
  expect(later.epoch('same-revision')).not.toBe(first.epoch('same-revision'));
  expect(first.query().presence).toEqual({ present: false, boundMs: 1000, epochId: 'compaction' });
  expect(original.query().presence.present).toBe(true);
});

for (const changes of [false, true]) {
  const lane = changes ? 'S14' : 'S9';
  test(`CP116 ${lane}: old start fails, equality passes, minimal never satisfies the floor`, async () => {
    const host = fakeHost('/cp116-projection'), sid = 'ses_projection';
    host.sessions.set(sid, { id: sid }); if (changes) host.enableChanges();
    const rows = [start('msg_earliest', 'start:1000:first'), compact(), start('msg_old', 'start:1999:old'), start('msg_minimal', 'minimal:project:none')];
    host.messageRows.set(sid, rows.map((message, seq) => ({ seq, message })));
    let floor: number | undefined;
    const history = createHookHistory(host.session, undefined, undefined, undefined, () => floor);
    const read = async () => {
      const entry = await history.enter(sid, { served: MODEL });
      const result = entry.deps.readHistory!(sid, []);
      if (result.status !== 'available') throw new Error('Missing history');
      return { ...result.storedSnapshot.presence, minimal: entry.minimalStartPresent };
    };
    expect(await read()).toEqual({ present: true, boundMs: 1000, epochId: 'msg_compact', minimal: true });
    floor = 2000;
    expect(await read()).toEqual({ present: false, boundMs: 1000, epochId: 'msg_compact', minimal: true });
    host.messageRows.get(sid)!.push({ seq: 4, message: start('msg_equal', 'start:2000:equal') });
    expect((await read()).present).toBe(true);
    floor = 2001; expect((await read()).present).toBe(false);
  });

  test(`CP116 ${lane}: floor survives forget/stale, keeps the maximum, and ends only on removal`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare();
    const floor = tick(); f.work.history.noteRefresh('ses_root', floor);
    const first = await view(f); expect(first.presence.present).toBe(false);
    f.work.history.noteRefresh('ses_root', floor - 20); // Below the old start: an overwrite would incorrectly restore presence.
    expect((await view(f)).presence.present).toBe(false);
    f.work.history.forget('ses_root'); expect((await view(f)).presence.present).toBe(false);
    f.work.history.markStale('ses_root'); expect((await view(f)).presence.present).toBe(false);
    expect((await view(f)).entry.deps.startFacts!('ses_root', 'ordinary-agent')).toEndWith(LINE);
    f.work.removed('ses_root');
    expect((await view(f)).presence.present).toBe(true);
    expect((await view(f)).entry.deps.startFacts!('ses_root', 'ordinary-agent')).not.toContain(LINE);
  }));

  test(`CP116 ${lane}: event-first selects changed state with the latest authored prompt and exact footer`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); expect(body(f)).not.toContain(LINE);
    const rows = f.host.messageRows.get('ses_root')!;
    rows.push({ seq: Math.max(...rows.map(r => r.seq)) + 1, message: user('msg_latest', 'Latest authored CP116 selection task') });
    f.edit(); tick();
    const extract = spyOn(MessageHandler.prototype as any, 'extractLatestUserPrompt');
    try {
      await f.events.handle(f.event('session.instructions.refreshed'));
      expect(extract.mock.results.some(r => r.value === 'Latest authored CP116 selection task')).toBe(true);
    } finally { extract.mockRestore(); }
    await f.prepare();
    expect(f.starts()).toHaveLength(2);
    expect(body(f)).toContain('Changed authentication rule.');
    expect(body(f)).toEndWith(f.instructions.getSessionStartFacts('ordinary-agent', 'ses_root')! + LINE);
  }));

  for (const recovery of ['prompt', 'context'] as const) test(`CP116 ${lane}: recorded floor recovers failed event work at ${recovery}`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); f.edit(); tick();
    f.host.messageFailures.set('ses_root', new Error('deliberate selection-entry failure'));
    await f.events.handle(f.event('session.instructions.refreshed'));
    expect(f.starts()).toHaveLength(1); f.host.messageFailures.clear();
    if (recovery === 'prompt') expect((await f.admit()).notices[0].text).toContain('Changed authentication rule.');
    else expect(text((await f.prepare()).tail!)).toContain('Changed authentication rule.');
    await f.prepare(); expect(f.starts()).toHaveLength(2); expect(body(f)).toEndWith(LINE);
  }));

  test(`CP116 ${lane}: known-floor context awaits the already-running selection and shares its key`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); tick();
    const entered = deferred(), release = deferred(), joining = deferred();
    f.roster(async () => { entered.resolve(); await release.promise; return { status: 'unknown' }; });
    const event = f.events.handle(f.event('session.instructions.refreshed')); await entered.promise;
    const selection = f.manager.getSession('ses_root')!.startSelection;
    const prototype = MessageHandler.prototype as any, original = prototype.selectStartBlock;
    const select = spyOn(prototype, 'selectStartBlock').mockImplementation(function(this: unknown, ...args: unknown[]) {
      const result = original.apply(this, args); expect(result).toBe(selection); joining.resolve(); return result;
    });
    try {
      const request = f.prepare('ses_root', false); await joining.promise; release.resolve();
      await Promise.all([event, request]); await f.prepare();
      expect(f.starts()).toHaveLength(2); expect(key(f)).toBe((await selection)!.key);
    } finally { release.resolve(); select.mockRestore(); }
  }));

  test(`CP116 ${lane}: stale in-flight selection recovers through the existing same-key context bridge`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); tick();
    const entered = deferred(), release = deferred();
    f.roster(async () => { entered.resolve(); await release.promise; return { status: 'unknown' }; });
    const event = f.events.handle(f.event('session.instructions.refreshed')); await entered.promise;
    f.work.history.markStale('ses_root'); release.resolve(); await event;
    f.roster(async () => ({ status: 'unknown' }));
    expect(text((await f.prepare()).tail!)).toContain(LINE.trim());
    await f.prepare(); expect(f.starts()).toHaveLength(2);
  }));

  test(`CP116 ${lane}: refresh then revert keeps older start in view but selects anew; later compaction keeps footer`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); const old = structuredClone(f.host.messageRows.get('ses_root')!);
    tick(); await f.events.handle(f.event('session.instructions.refreshed')); await f.prepare(); const refreshed = key(f);
    f.host.messageRows.set('ses_root', old); tick(); await f.events.handle(f.event('session.revert.committed')); await f.prepare();
    expect(f.starts()).toHaveLength(2); expect(key(f)).not.toBe(refreshed); expect(body(f)).toEndWith(LINE);
    f.compact(); tick(); await f.events.handle(f.event('session.compaction.ended')); await f.prepare();
    expect(f.starts()).toHaveLength(3); expect(body(f)).toEndWith(LINE);
  }));

  test(`CP116 ${lane}: repeated input is one new key; a later genuine refresh selects another`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); tick(); const event = f.event('session.instructions.refreshed');
    await f.events.handle(event); await f.events.handle(event); await f.prepare();
    expect(f.starts()).toHaveLength(2); const first = key(f);
    f.edit(); tick(); await f.events.handle(f.event('session.instructions.refreshed')); await f.prepare();
    expect(f.starts()).toHaveLength(3); expect(key(f)).not.toBe(first);
    await f.prepare(); expect(f.starts()).toHaveLength(3);
  }));

  for (const full of [false, true]) test(`CP116 ${lane}: D3 ${full ? 'full-inclusion control' : 'accepted request-only change repeats once'}`, () => world(changes, async (f, tick) => {
    await f.admit(); await f.prepare(); f.edit();
    expect(text((await f.prepare()).tail!)).toContain('sams:activation');
    expect((await f.prepare()).tail).toEqual([]);
    if (!full) f.db.query("UPDATE state_entries SET type='observation',injection_priority='SEARCH_AVAILABLE' WHERE entry_id='test-project:1'").run();
    const counter = () => f.db.query<{ value: string }, []>("SELECT value FROM project_meta WHERE key='session_counter'").get()?.value;
    const before = counter(), context = f.manager.getSession('ses_root')!, transforms = context.message_count;
    expect(before).toBeDefined(); expect(Number(before)).toBeGreaterThan(0);
    const startup = spyOn(MessageHandler.prototype as any, 'runStartupMaintenance');
    try {
      tick(); await f.events.handle(f.event('session.instructions.refreshed'));
      expect(startup).not.toHaveBeenCalled(); expect(counter()).toBe(before); expect(context.samsSessionStartupCompleted).toBe(true);
      expect(context.message_count).toBe(transforms + 1);
    } finally { startup.mockRestore(); }
    const next = await f.prepare();
    expect(body(f).includes('Changed authentication rule.')).toBe(full);
    expect(text(next.tail!).includes('sams:activation')).toBe(!full);
    expect((await f.prepare()).tail).toEqual([]);
  }));
}

test('CP116 owned event calls note, stale, refresh only; foreign and non-admitting events do nothing', async () => {
  const host = fakeHost('/cp116-events'); host.sessions.set('ses', { id: 'ses' });
  const activation = new Activation('cp116-events'), manager = new SessionManager(), seen: unknown[] = [];
  const compacted = spyOn(manager, 'markCompactionCompleted'), removed = spyOn(manager, 'markHistoryRemoval');
  const events = registerEvents(host, activation, { manager, history: {
    noteRefresh: (id, ms) => seen.push(['note', id, ms]), markStale: id => seen.push(['stale', id]), forget: () => seen.push('forget'),
  }, created() {}, refresh: async id => { seen.push(['refresh', id]); } });
  const event = { type: 'session.instructions.refreshed', created: 123, data: { sessionID: 'ses' }, location: host.location };
  try {
    await events.handle({ ...event, data: { sessionID: 'ses_foreign' }, location: { directory: '/elsewhere' } }); expect(seen).toEqual([]);
    await events.handle({ ...event, location: { ...host.location, workspaceID: 'foreign' } }); expect(seen).toEqual([]);
    await events.handle(event); expect(seen).toEqual([['note', 'ses', 123], ['stale', 'ses'], ['refresh', 'ses']]);
    expect(compacted).not.toHaveBeenCalled(); expect(removed).not.toHaveBeenCalled();
    await activation.cleanup(); seen.length = 0; await events.handle(event); expect(seen).toEqual([]);
  } finally { compacted.mockRestore(); removed.mockRestore(); await activation.cleanup(); await events.done; }
});

test('CP116 wholly missed event is the intended negative, not a hook-recovery claim', () => world(true, async f => {
  await f.admit(); await f.prepare(); f.edit(); await f.prepare();
  expect(f.starts()).toHaveLength(1); expect(body(f)).toContain('Original authentication rule.'); expect(body(f)).not.toContain(LINE);
}));

test('CP116 non-finite event times set no floor and do no refresh work', async () => {
  const host = fakeHost('/cp116-event-time'); host.sessions.set('ses', { id: 'ses' });
  const activation = new Activation('cp116-event-time');
  let floor: number | undefined, selections = 0;
  const seen: string[] = [];
  const events = registerEvents(host, activation, { manager: new SessionManager(), history: {
    noteRefresh(_id, created) { floor = created; seen.push('note'); },
    markStale() { seen.push('stale'); },
  }, created() {}, async refresh() { selections++; } });
  const event = { type: 'session.instructions.refreshed', data: { sessionID: 'ses' }, location: host.location };
  try {
    for (const created of [NaN, Infinity, -Infinity, undefined, '123']) await events.handle({ ...event, created });
    expect(floor).toBeUndefined(); expect(selections).toBe(0); expect(seen).toEqual([]);
    await events.handle({ ...event, created: 123 }); // Same route, valid-time positive control.
    expect(floor).toBe(123); expect(selections).toBe(1); expect(seen).toEqual(['note', 'stale']);
  } finally { await activation.cleanup(); await events.done; }
});

test('CP116 parent refresh is local; child refresh works; fork inherits text but no floor', () => world(true, async (f, tick) => {
  f.add('ses_child', 'state-manager', 'ses_root');
  await f.admit(); await f.admit('ses_child'); await f.prepare(); await f.prepare('ses_child');
  tick(); await f.events.handle(f.event('session.instructions.refreshed')); await f.prepare(); await f.prepare('ses_child');
  expect(f.starts('ses_child')).toHaveLength(1); expect(body(f, 'ses_child')).not.toContain(LINE);
  tick(); await f.events.handle(f.event('session.instructions.refreshed', 'ses_child')); await f.prepare('ses_child');
  expect(f.starts('ses_child')).toHaveLength(2); expect(body(f, 'ses_child')).toEndWith(LINE);
  f.add('ses_fork', 'ordinary-agent'); f.host.messageRows.set('ses_fork', structuredClone(f.host.messageRows.get('ses_root')!));
  expect(body(f, 'ses_fork')).toEndWith(LINE); // Copied text is not rewritten.
  expect((await view(f, 'ses_fork')).entry.deps.startFacts!('ses_fork', 'ordinary-agent')).not.toContain(LINE);
  f.compact('ses_fork'); await f.prepare('ses_fork'); await f.prepare('ses_fork');
  expect(body(f, 'ses_fork')).not.toContain(LINE); // Newly selected without a local floor.
}));

test('CP116 non-adopted gets only minimal facts; excluded agent gets no refresh start', async () => {
  await world(true, async (f, tick) => {
    await f.admit(); tick(); await f.events.handle(f.event('session.instructions.refreshed')); await f.prepare();
    expect(f.starts()).toHaveLength(1); expect(body(f)).toBe('\n\nYour session ID: ses_root');
  }, 'not_started');
  await world(true, async (f, tick) => {
    f.add('ses_fresh', 'associate-fresh'); await f.admit('ses_fresh'); tick();
    await f.events.handle(f.event('session.instructions.refreshed', 'ses_fresh')); await f.prepare('ses_fresh');
    expect(f.starts('ses_fresh')).toHaveLength(0);
  });
});
