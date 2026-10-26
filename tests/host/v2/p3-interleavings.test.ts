import { expect, test, spyOn } from 'bun:test';
import { startWorld, text, deferred, MODEL } from './p3-start-fixtures.js';
import { requestMessages } from '../../../src/host/v2/work.js';
import { tool } from './p3-fixtures.js';

test('R5 bridges the event-first writer that remains in flight after native admission', async () => {
  const f = await startWorld(), writing = deferred(), answer = deferred();
  const original = f.host.session.synthetic.bind(f.host.session);
  let first = true;
  f.host.session.synthetic = async input => {
    const receipt = await original(input);
    if (first) { first = false; writing.resolve(); await answer.promise; }
    return receipt;
  };
  try {
    await f.admit(); await f.prepare(); f.compact();
    const event = f.events.handle(f.event('session.compaction.ended')); await writing.promise;
    const request = await f.prepare('ses_root', false);
    expect(text(request.tail!)).toContain('Your session ID: ses_root');
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    answer.resolve(); await event;
    const next = await f.prepare();
    expect(next.tail).toEqual([]);
    expect(text(next.messages).match(/Your session ID:/g)).toHaveLength(1);
  } finally { answer.resolve(); await f.close(); }
});

test('late committed revert reuses the already-selected post-commit pending key, never a second key', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare();
    f.host.messageRows.set('ses_root', [{ seq: 1, message: { id: 'msg_after_commit', type: 'user',
      text: 'New committed user task', time: { created: Date.now() } } }]);
    const first = await f.prepare('ses_root', false);
    expect(text(first.tail!)).toContain('Your session ID: ses_root');
    const pending = f.manager.getSession('ses_root')!.pendingStart!.key;
    await f.events.handle(f.event('session.revert.committed'));
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    expect(f.manager.getSession('ses_root')!.pendingStart!.key).toBe(pending);
    f.host.promoteSynthetics('ses_root');
    expect(f.starts()).toHaveLength(1);
    expect((await f.prepare()).tail).toEqual([]);
  } finally { await f.close(); }
});

test('late session.created cannot clobber a selected manager, and an unknown create label can resolve durably', async () => {
  const f = await startWorld();
  try {
    f.add('ses_created', undefined);
    await f.events.handle({ ...f.event('session.created', 'ses_created'), data: { sessionID: 'ses_created',
      projectID: 'fixture', location: f.host.location, slug: 'created', version: '1' } });
    f.host.sessions.set('ses_created', { id: 'ses_created', agent: 'state-manager' });
    await f.admit('ses_created');
    expect(f.db.query<{ primary_agent: string }, [string]>('SELECT primary_agent FROM sessions WHERE id=?').get('ses_created')!.primary_agent).toBe('state-manager');
    await f.events.handle({ ...f.event('session.created', 'ses_created'), data: { sessionID: 'ses_created',
      projectID: 'fixture', location: f.host.location, slug: 'created', version: '1' } });
    expect(f.manager.getSession('ses_created')!.agent_name).toBe('state-manager');
  } finally { await f.close(); }
});

test('late event during a post-transition S9 read gets one bounded fresh entry and the start in this request', async () => {
  const f = await startWorld(), reading = deferred(), release = deferred();
  try {
    await f.admit(); await f.prepare(); f.compact();
    const original = f.host.session.messages.bind(f.host.session);
    let first = true;
    f.host.session.messages = async input => {
      const rows = await original(input);
      if (first) { first = false; reading.resolve(); await release.promise; }
      return rows;
    };
    const request = f.prepare('ses_root', false); await reading.promise;
    await f.events.handle(f.event('session.compaction.ended'));
    release.resolve();
    expect(text((await request).tail!)).toContain('Your session ID: ses_root');
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
  } finally { release.resolve(); await f.close(); }
});

test('a second invalidation exhausts the one-re-entry bound without storing, confirming or spinning', async () => {
  const f = await startWorld();
  const original = f.host.session.messages.bind(f.host.session);
  let reads = 0;
  f.host.session.messages = async input => { reads++; const rows = await original(input); f.work.history.markStale(input.sessionID); return rows; };
  try {
    const request = await f.prepare('ses_root', false);
    expect(reads).toBe(2);
    expect(request.tail).toEqual([]);
    expect(f.host.waiting.get('ses_root') ?? []).toEqual([]);
    expect(f.logs()).toEqual([]);
  } finally { await f.close(); }
});

test('a selected admission discarded by invalidation never publishes readiness, even after bounded retry', async () => {
  const f = await startWorld();
  const prototype = Object.getPrototypeOf(f.state.messageHandler!), original = prototype.forHistory;
  const binding = spyOn(prototype, 'forHistory').mockImplementation(function(this: any, deps: any) {
    const handler = original.call(this, deps), finish = (handler as any).finishStartup.bind(handler);
    (handler as any).finishStartup = async (session: any) => { f.work.history.markStale(session.session_id); await finish(session); };
    return handler;
  });
  try {
    expect((await f.admit('ses_root', false)).notices).toEqual([]);
    expect(f.activation.ready).toBe(false);
  } finally { binding.mockRestore(); await f.close(); }
});

test('a non-adopted minimal start stored before compaction does not strand its reused pending key', async () => {
  const f = await startWorld('allow', { status: 'not_started' });
  try {
    await f.admit(); // deliberately no context reconciliation before compaction
    f.compact();
    await f.events.handle(f.event('session.compaction.ended'));
    const request = await f.prepare();
    expect(text(request.messages).match(/Your session ID:/g)).toHaveLength(1);
    expect(request.tail).toEqual([]);
  } finally { await f.close(); }
});

test('excluded and non-adopted ordinary hooks retain session identity and live activity without cognitive work', async () => {
  const f = await startWorld('allow', { status: 'not_started' });
  try {
    f.host.sessions.set('ses_excluded_new', { id: 'ses_excluded_new', agent: 'associate-fresh', parentID: 'ses_root' });
    expect((await f.admit('ses_excluded_new')).notices).toEqual([]);
    expect(f.db.query<{ primary_agent: string }, [string]>('SELECT primary_agent FROM sessions WHERE id=?').get('ses_excluded_new')!.primary_agent).toBe('associate-fresh');
    const excluded = f.manager.getSession('ses_excluded_new')!;
    excluded.last_activity_at = '2000-01-01';
    await f.prepare('ses_excluded_new');
    expect(excluded.last_activity_at).not.toBe('2000-01-01');
    const ordinary = f.manager.getSession('ses_root')!;
    ordinary.last_activity_at = '2000-01-01';
    await f.prepare();
    expect(ordinary.last_activity_at).not.toBe('2000-01-01');
    expect(f.logs('ses_excluded_new')).toEqual([]);
  } finally { await f.close(); }
});

test('an acknowledged allow notice is still forwarded when invalidation lands in the shared finally await', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare(); f.edit();
    const prototype = Object.getPrototypeOf(f.state.messageHandler!);
    const original = prototype.forHistory;
    const binding = spyOn(prototype, 'forHistory').mockImplementation(function(this: any, deps: any) {
      const handler = original.call(this, deps);
      const finish = (handler as any).finishStartup.bind(handler);
      (handler as any).finishStartup = async (session: any) => {
        // deliverChangeNotice has already acknowledged before this finally await.
        f.work.history.markStale(session.session_id);
        await finish(session);
      };
      return handler;
    });
    try {
      const request = await f.prepare();
      expect(text(request.tail!)).toContain('sams:activation');
    } finally { binding.mockRestore(); }
    expect((await f.prepare()).tail).toEqual([]);
  } finally { await f.close(); }
});

test('only native user rows drive authored stimulus, not skills, shells or ID-less recovered narration', async () => {
  const f = await startWorld();
  try {
    await f.admit();
    const rows = f.host.messageRows.get('ses_root')!;
    rows.push({ seq: 100, message: { id: 'msg_skill', type: 'skill', skill: 'fake', name: 'fake', text: 'Skill body', time: { created: 3 } } },
      { seq: 101, message: { id: 'msg_shell', type: 'shell', command: 'echo fake', shellID: 'shell_fake', status: 'completed', time: { created: 4 } } });
    const entry = await f.work.history.enter('ses_root', { served: MODEL });
    const actual = [...f.projected('ses_root'), { id: 'msg_skill', role: 'user', content: [{ type: 'text', text: 'Skill body' }] },
      { id: 'msg_shell', role: 'user', content: [{ type: 'text', text: 'Shell command and output' }] },
      { role: 'user', content: [{ type: 'text', text: 'Recovered snapshot narration' }] }];
    const stimulus = requestMessages(actual, 'ses_root', 'ordinary-agent', entry.snapshotMessages!, entry.authoredUserIDs);
    expect(f.state.messageHandler!.getRecentUserMessages(stimulus)).toEqual(['Review the authentication rule carefully']);
  } finally { await f.close(); }
});

test('a delegated child after summary compaction keeps identity, R5 and critical change notices without a new user prompt', async () => {
  const f = await startWorld();
  try {
    f.add('ses_child', 'ordinary-agent', 'ses_root');
    await f.admit('ses_child'); await f.prepare('ses_child');
    f.compact('ses_child');
    const rows = f.host.messageRows.get('ses_child')!;
    rows.push({ seq: Math.max(...rows.map(row => row.seq)) + 1, message: tool('msg_child_read', 'Read the authentication rule') });
    const first = await f.prepare('ses_child');
    expect(text(first.tail!)).toContain('Your session ID: ses_child');
    await f.prepare('ses_child'); // reconcile the now-promoted fresh start
    f.edit();
    expect(text((await f.prepare('ses_child')).tail!)).toContain('sams:activation');
  } finally { await f.close(); }
});

for (const removeLaterIDs of [false, true]) test(`co-tenant rewriting a stored start never replays the full block (later IDs removed: ${removeLaterIDs})`, async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare();
    const startID = f.starts()[0].message.id;
    f.host.hooks.get('context')!.unshift(event => {
      const index = event.messages!.findIndex(value => (value as { id?: string }).id === startID);
      if (removeLaterIDs) event.messages!.splice(Math.max(0, index));
      else if (index >= 0) (event.messages![index] as { content: unknown[] }).content = [{ type: 'text', text: 'Co-tenant summary of held state' }];
    });
    for (let request = 0; request < 2; request++) {
      const prepared = await f.prepare();
      expect(prepared.tail).toEqual([]);
      expect(text(prepared.messages)).not.toContain('Original authentication rule.');
    }
    expect(f.starts()).toHaveLength(1);
    expect(f.host.waiting.get('ses_root')).toEqual([]);
  } finally { await f.close(); }
});
