import { describe, expect, test, spyOn } from 'bun:test';
import { startWorld, text, deferred } from './p3-start-fixtures.js';
import { setPending, setStartFit } from './p2-instructions-fixtures.js';
import { noticeWriter } from '../../../src/host/v2/notices.js';
import { fixture as diskFixture } from './p1-fixtures.js';
import { setup } from '../../fixtures/native-setup.js';
import { fakeHost } from './fake-host.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import type { SessionPrompt, SessionContext, SessionInfo } from '@sams/opencode-v2';

describe('P3-T1 admission attachment and CP-060 semantics', () => {
  test('root and non-excluded child each get one start BEFORE their first prompt; fork is not a child', async () => {
    const f = await startWorld();
    try {
      f.add('ses_child', 'state-manager', 'ses_root');
      f.add('ses_fork', 'ordinary-agent');
      f.host.sessions.set('ses_fork', { id: 'ses_fork', agent: 'ordinary-agent', fork: { sessionID: 'ses_root', boundary: { type: 'through', messageID: 'msg_old' } } });
      for (const sid of ['ses_root', 'ses_child', 'ses_fork']) {
        const event = await f.admit(sid);
        expect(event.notices).toHaveLength(1);
        expect(event.notices[0].stored_notice).toMatchObject({ producer: 'sams', kind: 'context' });
        expect(f.host.waiting.get(sid) ?? []).toHaveLength(0); // admission never uses synthetic independently
        const rows = f.host.messageRows.get(sid)!;
        expect(rows.map(row => row.message.type)).toEqual(['synthetic', 'user']);
        expect(rows[1].message.id).toBe(event.messageID);
        const request = await f.prepare(sid);
        expect(text(request.messages).match(/Your session ID:/g)).toHaveLength(1);
        expect(request.tail).toEqual([]);
      }
      expect(f.manager.getSessionTree().get('ses_child')?.parentSessionId).toBe('ses_root');
      expect(f.manager.getSessionTree().get('ses_fork')?.parentSessionId ?? null).toBeNull();
      expect(f.host.wakes).toBe(0);
    } finally { await f.close(); }
  });

  test('queued and cancelled prompts keep their own attachment, and undo re-admits a fresh key', async () => {
    const f = await startWorld();
    try {
      const cancelled = await f.admit('ses_root', false, 'queue');
      f.host.cancelPrompt(cancelled.messageID);
      expect(f.starts()).toHaveLength(0);
      const queued = await f.admit('ses_root', false, 'queue');
      expect(queued.notices[0].stored_notice.key).toBe(cancelled.notices[0].stored_notice.key);
      expect(f.starts()).toHaveLength(0);
      f.host.promotePrompt(queued.messageID);
      expect(f.starts()).toHaveLength(1);
      const boundary = f.host.messageRows.get('ses_root')![0].message.id;
      f.host.sessions.set('ses_root', { id: 'ses_root', agent: 'ordinary-agent', revert: { messageID: boundary } });
      const after = await f.admit();
      expect(after.notices).toHaveLength(1);
      expect(after.notices[0].stored_notice.key).not.toBe(queued.notices[0].stored_notice.key);
      expect(f.host.messageRows.get('ses_root')!.map(row => row.message.type)).toEqual(['synthetic', 'user']);
      expect(f.host.messageRows.get('ses_root')![1].message.id).toBe(after.messageID);
      await f.events.handle(f.event('session.revert.committed'));
      f.host.promoteSynthetics('ses_root');
      expect(f.starts()).toHaveLength(1);
    } finally { await f.close(); }
  });

  for (const admissionFirst of [true, false]) test(`racing admission/writer: ${admissionFirst ? 'admission' : 'writer'} stores first`, async () => {
    const f = await startWorld(), entered = deferred(), release = deferred();
    const original = f.host.session.synthetic.bind(f.host.session);
    f.host.session.synthetic = async input => { entered.resolve(); await release.promise; return original(input); };
    try {
      const preparing = f.prepare(); await entered.promise;
      const admission = await f.admit('ses_root', admissionFirst);
      const key = admission.notices[0].stored_notice.key;
      expect(f.manager.getSession('ses_root')!.startWrite?.key).toBe(key);
      release.resolve(); await preparing;
      if (!admissionFirst) { f.host.promoteSynthetics('ses_root'); f.host.promotePrompt(admission.messageID); }
      else f.host.promoteSynthetics('ses_root');
      await f.prepare();
      expect(f.starts()).toHaveLength(1);
      expect(f.logs().every(row => row.notice_key === key && row.carrier_saved === 1)).toBe(true);
    } finally { release.resolve(); await f.close(); }
  });

  test('native dedupe scopes the same key to its session, not a global key', async () => {
    const f = await startWorld(); f.add('ses_other', 'ordinary-agent');
    try {
      for (const sid of ['ses_root', 'ses_other']) {
        const entry = await f.work.history.enter(sid, { storeOnly: true });
        const writer = noticeWriter(f.host, sid, entry.deps, f.activation);
        const notice = { producer: 'sams', key: 'same-key', kind: 'context' as const, text: 'same state' };
        expect(await writer.store(notice)).toBe('pending');
        expect(await writer.store(notice)).toBe('pending');
        expect(f.host.waiting.get(sid)).toHaveLength(1);
        f.host.promoteSynthetics(sid);
        expect(f.starts(sid)).toHaveLength(1);
      }
    } finally { await f.close(); }
  });
});

test('staged undo previews the retained prefix, uses the admitted prompt, and survives a delayed committed event', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare();
    const boundary = f.starts()[0].message.id;
    f.host.sessions.set('ses_root', { id: 'ses_root', agent: 'ordinary-agent', revert: { messageID: boundary } });
    const preparing = spyOn(f.host.session, 'get');
    const admission = await f.admit('ses_root', false, 'queue');
    expect(admission.notices).toHaveLength(1);
    expect((await preparing.mock.results[0].value as SessionInfo).revert).toMatchObject({ messageID: boundary });
    // Core has committed, but queued user+attachment have not been promoted yet.
    expect(f.starts()).toHaveLength(0);
    await f.events.handle(f.event('session.revert.committed'));
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    expect((f.host.waiting.get('ses_root')![0].payload.metadata!.stored_notice as { key: string }).key)
      .toBe(admission.notices[0].stored_notice.key);
    f.host.promotePrompt(admission.messageID); f.host.promoteSynthetics('ses_root');
    expect(f.host.messageRows.get('ses_root')!.map(row => row.message.type)).toEqual(['synthetic', 'user']);
    expect(text((await f.prepare()).messages).match(/Your session ID:/g)).toHaveLength(1);
    preparing.mockRestore();
  } finally { await f.close(); }
});

test('P3-T2 waiting success keeps the pending key and unconfirmed rows until S9 contains it', async () => {
  const f = await startWorld();
  try {
    const first = await f.prepare();
    const pending = f.manager.getSession('ses_root')!.pendingStart!;
    expect(pending).toBeDefined();
    expect(pending).not.toBeNull();
    expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    expect(f.starts()).toHaveLength(0);
    expect(text(first.tail!)).toBe(pending.text);
    expect(f.logs().every(row => row.carrier_saved === 0 && row.still_in_context === 0)).toBe(true);
    const second = await f.prepare();
    expect(f.manager.getSession('ses_root')!.pendingStart).toBeNull();
    expect(f.starts()).toHaveLength(1);
    expect(second.tail).toEqual([]);
    expect(f.logs().every(row => row.carrier_saved === 1 && row.still_in_context === 1)).toBe(true);
  } finally { await f.close(); }
});

describe('P3-T3 event-first versus R5 fallback', () => {
  for (const type of ['session.compaction.ended', 'session.revert.committed'] as const) {
    test(`${type}: event delivered before boundary, one promotion, no fallback/store duplication`, async () => {
      const f = await startWorld();
      try {
        await f.admit(); await f.prepare();
        if (type === 'session.compaction.ended') f.compact(); else f.host.messageRows.set('ses_root', []);
        const store = spyOn(f.host.session, 'synthetic');
        await f.events.handle(f.event(type));
        expect(store).toHaveBeenCalledTimes(1);
        expect(store.mock.calls[0][0]).not.toHaveProperty('description');
        const request = await f.prepare();
        expect(request.tail).toEqual([]);
        expect(text(request.messages).match(/Your session ID:/g)).toHaveLength(1);
        expect(store).toHaveBeenCalledTimes(1);
        store.mockRestore();
      } finally { await f.close(); }
    });
  }
  for (const existing of [false, true]) test(`missed event / pre-existing session (${existing}) bridges once`, async () => {
    const f = await startWorld();
    try {
      if (existing) { await f.admit(); await f.prepare(); f.compact(); }
      const first = await f.prepare();
      expect(text(first.messages)).not.toContain('Your session ID: ses_root');
      expect(text(first.tail!)).toContain('Your session ID: ses_root');
      const second = await f.prepare();
      expect(second.tail).toEqual([]);
      expect(text(second.messages).match(/Your session ID:/g)).toHaveLength(1);
    } finally { await f.close(); }
  });

  test('event wrote after the boundary: waiting key is reused, fallback sent once, then reconciled', async () => {
    const f = await startWorld();
    try {
      await f.admit(); await f.prepare(); f.compact();
      await f.events.handle(f.event('session.compaction.ended'));
      const key = f.host.waiting.get('ses_root')![0].payload.metadata!.stored_notice as { key: string };
      const request = await f.prepare('ses_root', false);
      expect(text(request.tail!)).toContain('Your session ID: ses_root');
      expect(f.host.waiting.get('ses_root')).toHaveLength(1);
      expect(f.manager.getSession('ses_root')!.pendingStart!.key).toBe(key.key);
      const next = await f.prepare();
      expect(next.tail).toEqual([]);
      expect(text(next.messages).match(/Your session ID:/g)).toHaveLength(1);
    } finally { await f.close(); }
  });

  test('R5 does not invent tail capability when absent or malformed', async () => {
    const f = await startWorld();
    try {
      const request = await f.prepare('ses_root', false, null);
      expect(request.tail).toBeNull();
      expect(f.host.waiting.get('ses_root')).toHaveLength(1);
    } finally { await f.close(); }
  });
});

test('P3-T9 non-build default, excluded children, queued input default change and cold resume', async () => {
  const f = await startWorld();
  try {
    f.host.agents = [{ id: 'principal-not-build' }];
    const queued = await f.admit('ses_root', false, 'queue');
    expect(f.manager.getSession('ses_root')!.agent_name).toBe('principal-not-build');
    f.host.agents = [{ id: 'associate-fresh' }]; // intentional default change after admission
    f.host.promotePrompt(queued.messageID);
    const next = await f.admit('ses_root', false);
    expect(next.notices).toEqual([]);
    f.add('ses_child', 'state-manager', 'ses_root');
    f.add('ses_fresh', 'associate-fresh', 'ses_root');
    expect((await f.admit('ses_child')).notices).toHaveLength(1);
    expect((await f.admit('ses_fresh')).notices).toEqual([]);
    f.host.sessions.set('ses_root', { id: 'ses_root', agent: 'principal-not-build' });
    f.reboot();
    expect((await f.admit()).notices).toEqual([]);
    expect(f.starts()).toHaveLength(1);
  } finally { await f.close(); }
});

test('P3-T10 every served start has its ID, minimal non-adopted starts do not suppress later full starts', async () => {
  const f = await startWorld('allow', { status: 'not_started' });
  try {
    const minimal = await f.admit();
    expect(minimal.notices).toHaveLength(1);
    expect(minimal.notices[0].text).toBe('\n\nYour session ID: ses_root');
    expect(f.logs()).toHaveLength(0);
    expect((await f.prepare()).tail).toEqual([]);
    f.db.query("UPDATE project_meta SET value='adopted' WHERE key='migration_status'").run();
    const full = await f.admit();
    expect(full.notices[0].text).toContain('Original authentication rule.');
    expect(full.notices[0].text).toContain('Your session ID: ses_root');
  } finally { await f.close(); }
});

test('P3-T10 facts are primed with known ancestry before selection and concatenated unchanged', async () => {
  const f = await startWorld();
  try {
    f.add('ses_manager', 'state-manager', 'ses_root');
    setPending(f.db, true); setStartFit(f.db, true);
    const stable = spyOn(f.instructions, 'getStableInstructions');
    const facts = spyOn(f.instructions, 'getSessionStartFacts');
    const event = await f.admit('ses_manager');
    const suffix = f.instructions.getSessionStartFacts('state-manager', 'ses_manager')!;
    expect(stable.mock.calls[0]).toEqual(['state-manager', true, 'ses_manager']);
    expect(stable.mock.invocationCallOrder[0]).toBeLessThan(facts.mock.invocationCallOrder[0]);
    expect(event.notices[0].text.endsWith(suffix)).toBe(true);
    expect(event.notices[0].text).toContain('Pending compact_summary Generation');
    expect(event.notices[0].text).toContain('Start fit');
    stable.mockRestore(); facts.mockRestore();
  } finally { await f.close(); }
});

test('P3-T11 boot-recovery resume keeps exactly one durable start and one request copy', async () => {
  const disk = diskFixture('cp107-p3b-reboot');
  const host = fakeHost(disk.directory);
  host.agents = [{ id: 'ordinary-agent' }];
  host.sessions.set('ses_reboot', { id: 'ses_reboot', agent: 'ordinary-agent' });
  let state!: SAMSPluginState;
  let cleanup = await setup(host, { environment: disk.environment, embeddingProvider: null, observe(_a, value) { state = value; } });
  try {
    state.db!.query("UPDATE project_meta SET value='adopted' WHERE key='migration_status'").run();
    const prompt: SessionPrompt = { sessionID: 'ses_reboot', messageID: 'msg_reboot', delivery: 'steer',
      prompt: { text: 'Continue the recovered task' }, notices: [] };
    await host.dispatch('prompt', prompt); host.queuePrompt(prompt); host.promotePrompt(prompt.messageID);
    expect(prompt.notices).toHaveLength(1);
    const before = structuredClone(host.messageRows.get('ses_reboot'));
    const previousManager = state.sessionManager;
    await cleanup();
    expect(host.subscriptions).toBe(0);
    cleanup = await setup(host, { environment: disk.environment, embeddingProvider: null, observe(_a, value) { state = value; } });
    expect(state.sessionManager).not.toBe(previousManager);
    const request: SessionContext = { sessionID: 'ses_reboot', agent: 'ordinary-agent', model: { providerID: 'fixture', id: 'served' },
      messages: host.messageRows.get('ses_reboot')!.map(row => ({ id: row.message.id, role: 'user',
        content: [{ type: 'text', text: (row.message as { text: string }).text }] })), tail: [], system: [], tools: {}, options: {} };
    await host.dispatch('context', request);
    expect(host.messageRows.get('ses_reboot')).toEqual(before);
    expect(host.waiting.get('ses_reboot') ?? []).toEqual([]);
    expect(request.tail).toEqual([]);
    expect(text(request.messages).match(/Your session ID:/g)).toHaveLength(1);
  } finally { await cleanup(); }
});

test('readiness route 1 is activation-local and requires successful adopted admission', async () => {
  const f = await startWorld();
  try {
    expect(f.activation.ready).toBe(false);
    f.host.messageFailures.set('ses_root', new Error('S9 failed'));
    expect((await f.admit('ses_root', false)).notices).toEqual([]);
    expect(f.activation.ready).toBe(false);
    f.host.messageFailures.clear();
    await f.admit();
    expect(f.activation.ready).toBe(true);
    expect(f.activation.readinessRoute).toBe('admission');
  } finally { await f.close(); }
});
