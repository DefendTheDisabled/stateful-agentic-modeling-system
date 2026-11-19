/** P3-T15: the real shared state machine, synchronous over fake-host S9 snapshots. */
import { describe, expect, test } from 'bun:test';
import { fixture, user, start, assistant, compact, served, MessageHandler, type Row } from './p3-fixtures.js';
import type { MessageHandlerDeps, NoticeStoreInput, NoticeStoreResult, ChatMessageOutput, TransformOutput } from '../../../src/plugin/message.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function raceFixture(rows: Row[] = [user('msg_initial')]) {
  const { db } = createTestDb(); seedProjectMeta(db);
  db.prepare(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash,created_at,modified_at)
    VALUES ('test-project:1','constraint','Auth rule','Original authentication rule.','agent','ALWAYS_LOADED',?,'2026-01-01','2026-01-01')`)
    .run(computeContentHash('Original authentication rule.'));
  const f = fixture(rows), manager = new SessionManager();
  const context = manager.getOrCreateSession(db, f.sid, 'C:/synthetic-p3a').context;
  context.samsSessionStartupCompleted = true;
  const requests: NoticeStoreInput[] = [];
  let beforeStore: (() => Promise<void>) | undefined, afterStore: (() => Promise<void>) | undefined;
  let roster: MessageHandlerDeps['acquireConfiguredRoster'];
  const store = async (notice: NoticeStoreInput): Promise<NoticeStoreResult> => {
    requests.push(notice);
    await beforeStore?.();
    const existing = (f.host.messageRows.get(f.sid) ?? []).some(row => row.message.metadata?.stored_notice
      && (row.message.metadata.stored_notice as { key: string }).key === notice.key);
    await f.host.session.synthetic({ sessionID: f.sid, text: notice.text, metadata: { stored_notice: { ...notice } } });
    f.host.promoteSynthetics(f.sid);
    await afterStore?.();
    return existing ? 'existing' : 'stored';
  };
  const handler = (deps: Partial<MessageHandlerDeps>) => new MessageHandler({ db, sessionManager: manager,
    embeddingProvider: null, sessionDb: null, projectPath: 'C:/synthetic-p3a', resolvedConfig: CONFIG_DEFAULTS,
    acquireConfiguredRoster: roster, ...deps });
  const prepare = async () => {
    const entry = await f.adapter.enter(f.sid, { served });
    const output: TransformOutput = { messages: entry.snapshotMessages ?? [] };
    await handler(entry.deps).handleTransform({ sessionID: f.sid, purpose: 'prompt', notices: { requestOnly: 'refuse', store } }, output);
    return output;
  };
  const admit = async (save = true) => {
    const entry = await f.adapter.enter(f.sid, { storeOnly: true });
    const output: ChatMessageOutput = { message: { sessionID: f.sid, role: 'user', agent: 'build' },
      parts: [{ type: 'text', text: 'Continue the real authored authentication review' }], notices: [] };
    await handler(entry.deps).handleChatMessage({ sessionID: f.sid, agent: 'build' }, output);
    const notices = output.notices as NoticeStoreInput[];
    if (save) for (const notice of notices) {
      await f.host.session.synthetic({ sessionID: f.sid, text: notice.text, metadata: { stored_notice: { ...notice } } });
      f.host.promoteSynthetics(f.sid);
    }
    return notices;
  };
  const logs = () => db.query<{ notice_key: string; still_in_context: number; carrier_saved: number }, []>(
    'SELECT notice_key,still_in_context,carrier_saved FROM injection_log').all();
  return { ...f, db, manager, context, requests, store, prepare, admit, logs,
    async readBoundStoreOnly() {
      const entry = await f.adapter.enter(f.sid, { storeOnly: true });
      return (handler(entry.deps) as any).readNoticeHistory(context); // no explicit requested override
    },
    gateStore(before?: () => Promise<void>, after?: () => Promise<void>) { beforeStore = before; afterStore = after; },
    gateRoster(value: NonNullable<typeof roster>) { roster = value; },
    edit() { db.prepare('UPDATE state_entries SET content=?, content_hash=?, version=version+1 WHERE entry_id=?')
      .run('Changed authentication rule.', computeContentHash('Changed authentication rule.'), 'test-project:1'); },
  };
}

describe('P3-T15 removal across awaits', () => {
  for (const event of ['session.revert.committed', 'session.compaction.ended'] as const) {
    test(`${event} marks the hook-entry view stale during selection; handler defers`, async () => {
      const f = raceFixture([start(), compact()]);
      const waiting = deferred(), release = deferred();
      f.gateRoster(async () => { waiting.release(); await release.promise; return { status: 'unknown' }; });
      try {
        const work = f.prepare(); await waiting.promise;
        if (event === 'session.revert.committed') f.setRows([start()]);
        else f.setRows([start(), compact(), compact('msg_new_compact')]);
        // P3-b performs ownership filtering. This is its accepted-event staleness hook only.
        f.adapter.markStale(f.sid);
        release.release(); await work;
        expect(f.requests).toHaveLength(0);
        expect(f.logs().length).toBeGreaterThan(0);
        expect(f.logs().every(row => row.still_in_context === 0 && row.carrier_saved === 0)).toBe(true);
        f.gateRoster(async () => ({ status: 'unknown' }));
        await f.prepare();
        // A legitimate change notice can follow the earlier start: distinguish it from reselection.
        expect(f.requests.filter(row => row.kind === 'context')).toHaveLength(event === 'session.revert.committed' ? 0 : 1);
      } finally { release.release(); f.db.close(); }
    });
  }

  test('writer answers after revert removed its start: no stale confirmation', async () => {
    const f = raceFixture([start(), compact()]), written = deferred(), answer = deferred();
    f.gateStore(undefined, async () => { written.release(); await answer.promise; });
    try {
      const work = f.prepare(); await written.promise;
      const key = f.requests[0].key;
      f.setRows([start()]); f.adapter.markStale(f.sid);
      answer.release(); await work;
      const obsolete = f.logs().filter(row => row.notice_key === key);
      expect(obsolete.length).toBeGreaterThan(0);
      expect(obsolete.every(row => row.still_in_context === 0 && row.carrier_saved === 0)).toBe(true);
      f.gateStore(); await f.prepare();
      expect(f.requests.filter(row => row.kind === 'context')).toHaveLength(1);
      expect(f.logs().filter(row => row.notice_key === key).every(row => row.carrier_saved === 0)).toBe(true);
    } finally { answer.release(); f.db.close(); }
  });

  test('removed change notice is not acknowledged and is reported at the next fresh boundary', async () => {
    const f = raceFixture();
    try {
      await f.admit(); await f.prepare(); f.edit();
      const prior = structuredClone(f.host.messageRows.get(f.sid)!);
      const written = deferred(), answer = deferred();
      f.gateStore(undefined, async () => { written.release(); await answer.promise; });
      const work = f.prepare(); await written.promise;
      const notice = f.requests.find(row => row.kind === 'event')!;
      expect(notice).toBeDefined();
      f.host.messageRows.set(f.sid, prior); f.adapter.markStale(f.sid);
      answer.release(); await work;
      expect(f.logs().filter(row => row.notice_key === notice.key)).toHaveLength(0);
      f.gateStore(); await f.prepare();
      expect(f.requests.filter(row => row.kind === 'event')).toHaveLength(2);
      expect(f.requests.filter(row => row.kind === 'event')[1].key).toBe(notice.key);
      expect(f.logs().filter(row => row.notice_key === notice.key).every(row => row.still_in_context === 1)).toBe(true);
    } finally { f.db.close(); }
  });

  test('event while S9 itself awaits invalidates that read, but not the next entry', async () => {
    const f = fixture([start()]), reading = deferred(), release = deferred();
    const original = f.host.session.messages.bind(f.host.session);
    f.host.session.messages = async input => { const rows = await original(input); reading.release(); await release.promise; return rows; };
    const work = f.adapter.enter(f.sid, { served }); await reading.promise;
    f.adapter.markStale(f.sid); release.release();
    const stale = await work;
    expect(stale.deps.readHistory!(f.sid, []).status).toBe('stale');
    expect(stale.deps.historyAvailable!(f.sid)).toBe(false);
    expect((await f.adapter.enter(f.sid, { served })).deps.historyAvailable!(f.sid)).toBe(true);
  });
});

describe('P3-T15 overlapping writer and admission retain per-invocation snapshots and one key', () => {
  test('a bound storeOnly view, with no requested override, never rewrites held flags as negative membership', async () => {
    const f = raceFixture();
    try {
      await f.admit(); await f.prepare();
      const before = f.logs();
      expect(before.length).toBeGreaterThan(0);
      expect(before.every(row => row.still_in_context === 1)).toBe(true);
      expect(await f.readBoundStoreOnly()).toMatchObject({ present: true });
      expect(f.logs()).toEqual(before);
    } finally { f.db.close(); }
  });
  for (const admissionFirst of [true, false]) {
    test(`${admissionFirst ? 'admission saved first' : 'writer saved first'}: native per-key dedupe keeps one stored copy`, async () => {
      const f = raceFixture(), waiting = deferred(), release = deferred();
      f.gateStore(async () => { waiting.release(); await release.promise; });
      try {
        const work = f.prepare(); await waiting.promise;
        const admitted = await f.admit(admissionFirst);
        expect(admitted.map(row => row.key)).toEqual([f.requests[0].key]);
        release.release(); await work;
        if (!admissionFirst) for (const notice of admitted) {
          await f.host.session.synthetic({ sessionID: f.sid, text: notice.text, metadata: { stored_notice: { ...notice } } });
          f.host.promoteSynthetics(f.sid);
        }
        f.gateStore(); await f.prepare();
        const stored = f.host.messageRows.get(f.sid)!.filter(row => row.message.type === 'synthetic');
        expect(stored).toHaveLength(1); expect(f.requests).toHaveLength(1);
        expect(new Set(f.logs().map(row => row.notice_key))).toEqual(new Set([admitted[0].key]));
        expect(f.logs().every(row => row.still_in_context === 1 && row.carrier_saved === 1)).toBe(true);
      } finally { release.release(); f.db.close(); }
    });
  }
});
