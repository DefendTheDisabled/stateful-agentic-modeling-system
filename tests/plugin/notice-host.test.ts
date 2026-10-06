/**
 * CP-stm-078 — stored start state and stored notices on a notice host (§4, §8).
 *
 * A fake OpenCode keeps a real session store (`createOpenCodeTestDb`): admissions store SAMS's
 * H10 notices before the user message, `store` (H2) writes a notice record with its synthetic
 * part, compaction writes a compaction part plus a finished summary, undo deletes from a boundary
 * message on, and fork copies a prefix with new message IDs while keeping notice markers and
 * creation times. The real MessageHandler drives `chat.message`, the messages transform and the
 * fork hook against it; the older-host path is the control throughout.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { MessageHandler, readNoticeHostTransform } from '../../src/plugin/message.js';
import type {
  MessageHandlerDeps,
  OpenCodeMessage,
  NoticeStoreInput,
  NoticeStoreResult,
  TransformOutput,
} from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { logMode3Retrievals } from '../../src/plugin/tools.js';
import { readHistoryView } from '../../src/session/stored-history.js';
import { createOpenCodeTestDb } from '../session/session-test-helpers.js';

// ─── Fake OpenCode session store ────────────────────────────────

type Info = Record<string, unknown>;
type Part = Record<string, unknown>;

interface StoreCall extends NoticeStoreInput {
  sessionID: string;
  result: NoticeStoreResult | 'thrown';
}

class FakeOpenCode {
  readonly db: Database;
  private seq = 0;
  private partSeq = 0;
  private clock = 1_760_000_000_000;
  storeMode: 'store' | 'refuse' | 'throw-after-store' = 'store';
  readonly storeCalls: StoreCall[] = [];

  constructor() {
    this.db = createOpenCodeTestDb();
    this.db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('proj', '/test/project');
  }

  createSession(sid: string): void {
    this.db.prepare(
      'INSERT INTO session (id, project_id, parent_id, title, time_created, time_updated) VALUES (?, ?, NULL, ?, ?, ?)',
    ).run(sid, 'proj', sid, this.clock, this.clock);
  }

  nextId(): string {
    this.seq += 1;
    return `msg_${String(this.seq).padStart(6, '0')}`;
  }

  private writeMessage(sid: string, id: string, time: number, info: Info, parts: Part[]): void {
    const data = { ...info, id, sessionID: sid, time: { created: time } };
    this.db.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)',
    ).run(id, sid, time, time, JSON.stringify(data));
    for (const part of parts) {
      this.partSeq += 1;
      this.db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`prt_${String(this.partSeq).padStart(6, '0')}`, id, sid, time, time, JSON.stringify(part));
    }
  }

  insert(sid: string, info: Info, parts: Part[]): string {
    const id = typeof info.id === 'string' ? info.id : this.nextId();
    this.clock += 1000;
    this.writeMessage(sid, id, this.clock, { ...info, id }, parts);
    return id;
  }

  user(sid: string, text: string, agent = 'build'): string {
    return this.insert(sid, { role: 'user', agent }, [{ type: 'text', text }]);
  }

  assistant(sid: string, text: string, extra: Info = {}): string {
    return this.insert(sid, { role: 'assistant', agent: 'build', ...extra }, [{ type: 'text', text }]);
  }

  hasCompleteNotice(sid: string, producer: string, key: string): boolean {
    return this.db.query<{ n: number }, [string, string, string]>(`
      SELECT COUNT(*) AS n FROM message m
      WHERE m.session_id = ? AND json_extract(m.data, '$.notice.producer') = ?
        AND json_extract(m.data, '$.notice.key') = ?
        AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id)
    `).get(sid, producer, key)!.n > 0;
  }

  /** H2/H10 storage: record then its one synthetic part; a held key answers `"existing"`. */
  storeNotice(sid: string, n: NoticeStoreInput, agent = 'build'): 'stored' | 'existing' {
    if (this.hasCompleteNotice(sid, n.producer, n.key)) return 'existing';
    this.insert(
      sid,
      { role: 'user', agent, notice: { producer: n.producer, key: n.key, kind: n.kind ?? 'event' } },
      [{ type: 'text', text: `<notice producer="${n.producer}">\n${n.text}\n</notice>`, synthetic: true }],
    );
    return 'stored';
  }

  storeFor(sid: string): (input: NoticeStoreInput) => Promise<NoticeStoreResult> {
    return async (input: NoticeStoreInput) => {
      if (typeof input?.producer !== 'string' || !input.producer || typeof input.key !== 'string' || !input.key
          || typeof input.text !== 'string' || (input.kind !== undefined && input.kind !== 'event' && input.kind !== 'context')) {
        throw new TypeError('invalid notice');
      }
      if (this.storeMode === 'refuse') {
        this.storeCalls.push({ ...input, sessionID: sid, result: 'refused' });
        return 'refused';
      }
      const result = this.storeNotice(sid, input);
      if (this.storeMode === 'throw-after-store') {
        this.storeCalls.push({ ...input, sessionID: sid, result: 'thrown' });
        throw new Error('interrupted after storing');
      }
      this.storeCalls.push({ ...input, sessionID: sid, result });
      return result;
    };
  }

  view(sid: string): OpenCodeMessage[] {
    const rows = this.db.query<{ id: string; data: string }, [string]>(
      'SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id',
    ).all(sid);
    return rows.map(row => ({
      info: { ...(JSON.parse(row.data) as Info), id: row.id, sessionID: sid } as OpenCodeMessage['info'],
      parts: this.db.query<{ data: string }, [string]>('SELECT data FROM part WHERE message_id = ? ORDER BY id')
        .all(row.id)
        .map(p => JSON.parse(p.data)),
    }));
  }

  notices(sid: string, kind?: 'event' | 'context'): Array<{ id: string; key: string; kind: string; text: string }> {
    return this.view(sid)
      .filter(m => (m.info as Info).notice)
      .map(m => {
        const notice = (m.info as Info).notice as { key: string; kind: string };
        const text = String((m.parts[0] as { text?: string })?.text ?? '');
        return { id: m.info.id, key: notice.key, kind: notice.kind, text };
      })
      .filter(n => kind === undefined || n.kind === kind);
  }

  compact(sid: string, opts: { tailStartId?: string; failed?: boolean } = {}): { compactionId: string; summaryId: string } {
    const compactionId = this.insert(sid, { role: 'user', agent: 'build' }, [
      { type: 'compaction', auto: false, ...(opts.tailStartId ? { tail_start_id: opts.tailStartId } : {}) },
    ]);
    const summaryId = this.insert(sid, {
      role: 'assistant',
      agent: 'compaction',
      parentID: compactionId,
      summary: true,
      ...(opts.failed ? { error: { name: 'MessageAbortedError' } } : { finish: 'stop' }),
    }, [{ type: 'text', text: 'Summary of the work so far.' }]);
    return { compactionId, summaryId };
  }

  /** Undo cleanup: remove a boundary message and everything after it. */
  undoFrom(sid: string, messageId: string): void {
    const at = this.db.query<{ time_created: number }, [string]>('SELECT time_created FROM message WHERE id = ?').get(messageId)!;
    this.db.prepare(
      'DELETE FROM message WHERE session_id = ? AND (time_created > ? OR (time_created = ? AND id >= ?))',
    ).run(sid, at.time_created, at.time_created, messageId);
  }

  /** Fork: copy the prefix before `beforeMessageId` (or all), new IDs, markers and times kept. */
  fork(source: string, target: string, beforeMessageId?: string): Record<string, string> {
    this.createSession(target);
    const map: Record<string, string> = {};
    const rows = this.db.query<{ id: string; time_created: number; data: string }, [string]>(
      'SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id',
    ).all(source);
    for (const row of rows) {
      if (row.id === beforeMessageId) break;
      const id = this.nextId();
      map[row.id] = id;
      const info = JSON.parse(row.data) as Info;
      const parts = this.db.query<{ data: string }, [string]>('SELECT data FROM part WHERE message_id = ? ORDER BY id')
        .all(row.id).map(p => JSON.parse(p.data) as Part);
      this.writeMessage(target, id, row.time_created, { ...info, id, sessionID: target }, parts);
    }
    return map;
  }
}

// ─── Fixtures ───────────────────────────────────────────────────

const OLD = '2026-01-01 00:00:00';

let db: Database;
let oc: FakeOpenCode;
let sessionManager: SessionManager;

function makeHandler(manager: SessionManager = sessionManager, overrides: Partial<MessageHandlerDeps> = {}): MessageHandler {
  return new MessageHandler({
    db,
    embeddingProvider: null,
    sessionManager: manager,
    projectPath: '/test/project',
    sessionDb: oc.db,
    resolvedConfig: CONFIG_DEFAULTS,
    ...overrides,
  });
}

function entryRowId(seq: number): number {
  return db.query<{ id: number }, [string]>('SELECT id FROM state_entries WHERE entry_id = ?').get(`test-project:${seq}`)!.id;
}

function addEntry(seq: number, opts: {
  title: string;
  content: string;
  priority?: 'ALWAYS_LOADED' | 'SEARCH_AVAILABLE' | 'ARCHIVE';
  foundational?: 0 | 1;
  type?: string;
  /** Stored modified_at; null = now. Default: well before any selection. */
  modifiedAt?: string | null;
  supersedesSeq?: number;
}): string {
  const entryId = `test-project:${seq}`;
  const at = opts.modifiedAt === undefined ? OLD : opts.modifiedAt;
  db.prepare(`
    INSERT INTO state_entries (
      entry_id, type, title, content, actor_type, injection_priority, foundational, confidence,
      storage_strength, created_at, modified_at, content_hash, supersedes_id
    ) VALUES (?, ?, ?, ?, 'agent', ?, ?, 0.8, 1.0, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')), ?, ?)
  `).run(
    entryId, opts.type ?? 'constraint', opts.title, opts.content, opts.priority ?? 'ALWAYS_LOADED',
    opts.foundational ?? 0, at, at, computeContentHash(opts.content),
    opts.supersedesSeq === undefined ? null : entryRowId(opts.supersedesSeq),
  );
  return entryId;
}

/** An agent edit: new text, new hash, version bumped (modified_at by trigger). */
function editEntry(seq: number, content: string): void {
  db.prepare('UPDATE state_entries SET content = ?, content_hash = ?, version = version + 1 WHERE entry_id = ?')
    .run(content, computeContentHash(content), `test-project:${seq}`);
}

async function admit(
  handler: MessageHandler,
  sid: string,
  text: string,
  opts: { save?: boolean; agent?: string; id?: string } = {},
): Promise<{ id: string; notices: NoticeStoreInput[] }> {
  const agent = opts.agent ?? 'build';
  const id = opts.id ?? oc.nextId();
  const output = {
    message: { id, sessionID: sid, role: 'user', agent },
    parts: [{ type: 'text', text }],
    notices: [] as NoticeStoreInput[],
  };
  await handler.handleChatMessage({ sessionID: sid, agent, messageID: id }, output);
  if (opts.save !== false) {
    for (const notice of output.notices) oc.storeNotice(sid, notice, agent);
    oc.insert(sid, { id, role: 'user', agent }, [{ type: 'text', text }]);
  }
  return { id, notices: output.notices };
}

async function prepare(
  handler: MessageHandler,
  sid: string,
  opts: { requestOnly?: 'allow' | 'refuse'; purpose?: 'prompt' | 'compaction' } = {},
): Promise<{ before: OpenCodeMessage[]; output: TransformOutput }> {
  const before = oc.view(sid);
  const output: TransformOutput = { messages: [...before] };
  const purpose = opts.purpose ?? 'prompt';
  await handler.handleTransform({
    sessionID: sid,
    responseID: 'resp',
    purpose,
    notices: {
      requestOnly: opts.requestOnly ?? 'refuse',
      ...(purpose === 'prompt' ? { store: oc.storeFor(sid) } : {}),
    },
  }, output);
  return { before, output };
}

/** Older host: transform input `{}`. */
async function prepareOlderHost(handler: MessageHandler, sid: string): Promise<{ before: OpenCodeMessage[]; output: TransformOutput }> {
  const before = oc.view(sid);
  const output: TransformOutput = { messages: [...before] };
  await handler.handleTransform({}, output);
  return { before, output };
}

function unchanged(before: OpenCodeMessage[], output: TransformOutput): boolean {
  return output.messages.length === before.length && output.messages.every((m, i) => m === before[i]);
}

interface LogRow {
  id: number;
  state_entry_id: number;
  injection_type: string;
  content_hash: string;
  still_in_context: number;
  notice_key: string | null;
  carrier_message_id: string | null;
  observed_revision: string | null;
  carrier_saved: number | null;
}

function logRows(sid: string): LogRow[] {
  return db.query<LogRow, [string]>(`
    SELECT id, state_entry_id, injection_type, content_hash, still_in_context, notice_key,
           carrier_message_id, observed_revision, carrier_saved
    FROM injection_log WHERE session_id = ? ORDER BY id
  `).all(sid);
}

function eventNotices(sid: string): string[] {
  return oc.notices(sid, 'event').map(n => n.text);
}

async function startedSession(sid: string, handler: MessageHandler = makeHandler()): Promise<{ handler: MessageHandler; startKey: string; admittedId: string }> {
  oc.createSession(sid);
  const admitted = await admit(handler, sid, 'Review the authentication design and its deadline');
  await prepare(handler, sid);
  oc.assistant(sid, 'Reviewing.');
  return { handler, startKey: admitted.notices[0].key, admittedId: admitted.id };
}

beforeEach(() => {
  ({ db } = createTestDb());
  seedProjectMeta(db, 'test-project');
  oc = new FakeOpenCode();
  sessionManager = new SessionManager();
  addEntry(1, { title: 'Auth constraint', content: 'Tokens expire after 15 minutes.' });
  addEntry(2, { title: 'Review deadline', content: 'Review deadline 2026-10-01 for the auth design.' });
});

afterEach(() => {
  cleanupDb(db);
  cleanupDb(oc.db);
});

// ─── Host detection ─────────────────────────────────────────────

describe('CP-stm-078 §4.1 — host detection', () => {
  test('purpose marks a notice host; {} is an older host', () => {
    expect(readNoticeHostTransform({})).toBeNull();
    expect(readNoticeHostTransform({ purpose: 'other' })).toBeNull();
    expect(readNoticeHostTransform({ purpose: 'prompt' })).toEqual({ purpose: 'prompt', requestOnly: 'allow', store: null });
    const host = readNoticeHostTransform({ purpose: 'prompt', notices: { requestOnly: 'refuse', store: async () => 'stored' } });
    expect(host?.requestOnly).toBe('refuse');
    expect(typeof host?.store).toBe('function');
    // store is absent on compaction requests; that does not make the host an older one.
    expect(readNoticeHostTransform({ purpose: 'compaction', notices: { requestOnly: 'refuse' } }))
      .toEqual({ purpose: 'compaction', requestOnly: 'refuse', store: null });
  });
});

// ─── Stored history reading ─────────────────────────────────────

describe('CP-stm-078 §4.2/§4.5/§4.7 — reading stored history', () => {
  test('a record left without its part is not a start; a complete one is', () => {
    oc.createSession('ses_h');
    oc.user('ses_h', 'hello');
    // Partless record (process killed between record and part).
    oc.insert('ses_h', { role: 'user', agent: 'build', notice: { producer: 'sams', key: 'start:1000:a', kind: 'context' } }, []);
    let view = readHistoryView(oc.db, 'ses_h');
    expect(view.presence.present).toBe(false);
    expect(view.presence.anyStart).toBe(false);
    expect(view.noticeKeys.has('start:1000:a')).toBe(false);

    oc.storeNotice('ses_h', { producer: 'sams', key: 'start:2000:b', text: 'block', kind: 'context' });
    view = readHistoryView(oc.db, 'ses_h');
    expect(view.presence.present).toBe(true);
    expect(view.presence.boundMs).toBe(2000);
    expect(view.presence.epochId).toBe('none');
  });

  test('another producer\'s context notice is not a SAMS start', () => {
    oc.createSession('ses_h');
    oc.storeNotice('ses_h', { producer: 'icm', key: 'start:1000:x', text: 'x', kind: 'context' });
    expect(readHistoryView(oc.db, 'ses_h').presence.present).toBe(false);
  });

  test('a completed compaction makes an earlier start absent; a stopped one does not', () => {
    oc.createSession('ses_h');
    oc.storeNotice('ses_h', { producer: 'sams', key: 'start:1000:a', text: 'block', kind: 'context' });
    oc.user('ses_h', 'work');
    oc.compact('ses_h', { failed: true });
    expect(readHistoryView(oc.db, 'ses_h').presence.present).toBe(true);

    const { compactionId } = oc.compact('ses_h');
    const view = readHistoryView(oc.db, 'ses_h');
    expect(view.presence.present).toBe(false);
    expect(view.presence.anyStart).toBe(true);
    expect(view.presence.epochId).toBe(compactionId);
    // The earlier start is saved but out of view.
    expect(view.noticeKeys.get('start:1000:a')).toEqual({ inView: false });
    // Bound stays the earliest start's selection time.
    expect(view.presence.boundMs).toBe(1000);

    oc.storeNotice('ses_h', { producer: 'sams', key: 'start:5000:c', text: 'fresh', kind: 'context' });
    const after = readHistoryView(oc.db, 'ses_h');
    expect(after.presence.present).toBe(true);
    expect(after.presence.boundMs).toBe(1000);
  });

  test('the retained tail stays in view; messages before it do not', () => {
    oc.createSession('ses_h');
    const early = oc.assistant('ses_h', 'early');
    const tail = oc.user('ses_h', 'tail start');
    const kept = oc.assistant('ses_h', 'kept');
    oc.compact('ses_h', { tailStartId: tail });
    const view = readHistoryView(oc.db, 'ses_h', [early, tail, kept, 'msg_gone']);
    expect(view.carriers.get(early)).toEqual({ inView: false });
    expect(view.carriers.get(tail)).toEqual({ inView: true });
    expect(view.carriers.get(kept)).toEqual({ inView: true });
    expect(view.carriers.has('msg_gone')).toBe(false);
  });
});

// ─── §8.1 new and pre-existing sessions ─────────────────────────

describe('CP-stm-078 §8.1 — new and pre-existing sessions', () => {
  test('new session: start supplied at admission, stored before the user message, nothing in the request', async () => {
    oc.createSession('ses_new');
    const handler = makeHandler();
    const admitted = await admit(handler, 'ses_new', 'Review the authentication design');
    expect(admitted.notices).toHaveLength(1);
    const start = admitted.notices[0];
    expect(start.producer).toBe('sams');
    expect(start.kind).toBe('context');
    expect(start.key).toMatch(/^start:\d{13}:[0-9a-f-]{36}$/);
    expect(start.text.startsWith('<sams:state project="Test Project"')).toBe(true);
    expect(start.text).toContain('Tokens expire after 15 minutes.');

    // Logged with the key and revision, not held until confirmed from stored history.
    const pending = logRows('ses_new');
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.every(r => r.notice_key === start.key && r.still_in_context === 0 && r.carrier_saved === 0)).toBe(true);
    expect(pending.every(r => typeof r.observed_revision === 'string' && r.observed_revision.length === 64)).toBe(true);

    const view = oc.view('ses_new');
    expect((view[0].info as Info).notice).toEqual({ producer: 'sams', key: start.key, kind: 'context' });
    expect(view[1].info.id).toBe(admitted.id);

    for (const requestOnly of ['refuse', 'allow'] as const) {
      const { before, output } = await prepare(handler, 'ses_new', { requestOnly });
      expect(unchanged(before, output)).toBe(true);
    }
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_new').every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);
  });

  test('older host control: the request-only block is unshifted as today', async () => {
    oc.createSession('ses_old');
    const handler = makeHandler();
    // chat.message without a notices array (older host) supplies nothing.
    const output = { message: { id: 'msg_x', sessionID: 'ses_old', role: 'user', agent: 'build' }, parts: [{ type: 'text', text: 'Hello there, review' }] };
    await handler.handleChatMessage({ sessionID: 'ses_old', agent: 'build' }, output);
    expect('notices' in output).toBe(false);
    oc.user('ses_old', 'Hello there, review');
    const { output: transformed } = await prepareOlderHost(handler, 'ses_old');
    expect(transformed.messages[0].info.agent).toBe('sams');
    expect(String((transformed.messages[0].parts[0] as { text: string }).text)).toContain('<sams:state');
  });

  test('pre-existing session: block appended at the next admission, rendered in full, request-only rows cleared', async () => {
    oc.createSession('ses_pre');
    addEntry(7, { title: 'Search entry', content: 'Searchable guidance about tokens.', priority: 'SEARCH_AVAILABLE', type: 'guide' });
    oc.user('ses_pre', 'Earlier question about tokens');
    oc.assistant('ses_pre', 'Earlier answer');
    const u2 = oc.user('ses_pre', 'Second question');
    oc.assistant('ses_pre', 'Second answer');
    // Pre-change request-only rows (held, unkeyed) and a pre-change retrieval row.
    const insert = db.prepare(`INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, still_in_context) VALUES (?, ?, ?, ?, 1)`);
    insert.run('ses_pre', entryRowId(1), 'initial', computeContentHash('Tokens expire after 15 minutes.'));
    insert.run('ses_pre', entryRowId(7), 'initial', computeContentHash('Searchable guidance about tokens.'));
    insert.run('ses_pre', entryRowId(2), 'mode3_retrieval', computeContentHash('Review deadline 2026-10-01 for the auth design.'));

    const handler = makeHandler();
    const admitted = await admit(handler, 'ses_pre', 'Third question about tokens');
    expect(admitted.notices).toHaveLength(1);
    const text = admitted.notices[0].text;
    expect(text).not.toContain('Previously injected');
    expect(text).toContain('Tokens expire after 15 minutes.');
    expect(text).toContain('Searchable guidance about tokens.');

    const rows = logRows('ses_pre');
    const unkeyed = rows.filter(r => r.notice_key === null);
    expect(unkeyed.find(r => r.injection_type === 'initial' && r.state_entry_id === entryRowId(1))!.still_in_context).toBe(0);
    expect(unkeyed.find(r => r.injection_type === 'mode3_retrieval')!.still_in_context).toBe(1);
    // A tier-2 entry the session was given before keeps its category: reintroduction.
    const keyed7 = rows.find(r => r.notice_key !== null && r.state_entry_id === entryRowId(7))!;
    expect(keyed7.injection_type).toBe('reintroduction');

    // The block lies at the end of history, after everything the session already did.
    const view = oc.view('ses_pre');
    expect((view[view.length - 2].info as Info).notice).toBeDefined();
    expect(view[view.length - 1].info.id).toBe(admitted.id);

    // Undo to before the later start makes it due again.
    oc.undoFrom('ses_pre', u2);
    sessionManager.markHistoryRemoval('ses_pre');
    const again = await admit(handler, 'ses_pre', 'Replacement question');
    expect(again.notices).toHaveLength(1);
    expect(again.notices[0].key).not.toBe(admitted.notices[0].key);
  });

  test('pre-existing session resumed into a tool loop: start stored through the writer', async () => {
    oc.createSession('ses_loop');
    oc.user('ses_loop', 'Run the long job');
    oc.assistant('ses_loop', 'Running a tool');
    const handler = makeHandler();
    const { before, output } = await prepare(handler, 'ses_loop');
    expect(unchanged(before, output)).toBe(true);
    expect(oc.storeCalls).toHaveLength(1);
    expect(oc.storeCalls[0].kind).toBe('context');
    expect(oc.storeCalls[0].result).toBe('stored');
    const key = oc.storeCalls[0].key;
    expect(logRows('ses_loop').filter(r => r.notice_key === key).every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);

    // Next preparation: present, nothing more.
    await prepare(handler, 'ses_loop');
    expect(oc.storeCalls).toHaveLength(1);
  });
});

// ─── §8.2 resume, ICM compression, native compaction ───────────

describe('CP-stm-078 §8.2 — resume, ICM compression and native compaction', () => {
  test('resume in a new process: no selection, no reset, no notice', async () => {
    const { startKey } = await startedSession('ses_r');
    const rowsBefore = logRows('ses_r');
    const resumed = makeHandler(new SessionManager());
    const { before, output } = await prepare(resumed, 'ses_r');
    expect(unchanged(before, output)).toBe(true);
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_r')).toEqual(rowsBefore);
    expect(rowsBefore.filter(r => r.notice_key === startKey).every(r => r.still_in_context === 1)).toBe(true);
  });

  test('ICM compression of the request (start included) causes no selection and no notice', async () => {
    const { handler } = await startedSession('ses_icm');
    const rowsBefore = logRows('ses_icm');
    const full = oc.view('ses_icm');
    const compressed: TransformOutput = { messages: full.slice(2) }; // start and admitted message compressed away
    compressed.messages.unshift(full[2]);
    await handler.handleTransform({ sessionID: 'ses_icm', purpose: 'prompt', notices: { requestOnly: 'refuse', store: oc.storeFor('ses_icm') } }, compressed);
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_icm')).toEqual(rowsBefore);
  });

  test('completed /compact: nothing in the summarizing request; one stored start at the next preparation', async () => {
    const { handler, startKey } = await startedSession('ses_c');
    oc.user('ses_c', 'More work');
    oc.assistant('ses_c', 'Done');
    // Pre-change unkeyed row: cleared after compaction.
    db.prepare(`INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, still_in_context) VALUES ('ses_c', ?, 'activation', 'h', 1)`).run(entryRowId(2));

    const rowsBefore = logRows('ses_c');
    const summarizing = await prepare(handler, 'ses_c', { purpose: 'compaction' });
    expect(unchanged(summarizing.before, summarizing.output)).toBe(true);
    expect(logRows('ses_c')).toEqual(rowsBefore);

    oc.compact('ses_c');
    sessionManager.markCompactionCompleted('ses_c');
    const { before, output } = await prepare(handler, 'ses_c');
    expect(unchanged(before, output)).toBe(true);
    const starts = oc.storeCalls.filter(c => c.kind === 'context');
    expect(starts).toHaveLength(1);
    const freshKey = starts[0].key;
    expect(freshKey).not.toBe(startKey);

    const rows = logRows('ses_c');
    expect(rows.filter(r => r.notice_key === startKey).every(r => r.still_in_context === 0 && r.carrier_saved === 1)).toBe(true);
    expect(rows.filter(r => r.notice_key === freshKey).every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);
    expect(rows.find(r => r.injection_type === 'activation')!.still_in_context).toBe(0);
    expect(oc.storeCalls.filter(c => c.kind === 'event')).toHaveLength(0);

    await prepare(handler, 'ses_c');
    expect(oc.storeCalls.filter(c => c.kind === 'context')).toHaveLength(1);
  });

  test('a stopped summary changes nothing; a cold resume after an unseen completion still makes the start due', async () => {
    const { handler } = await startedSession('ses_s');
    oc.compact('ses_s', { failed: true });
    await prepare(handler, 'ses_s');
    expect(oc.storeCalls).toHaveLength(0);

    oc.compact('ses_s'); // completed while this process was not watching
    const resumed = makeHandler(new SessionManager());
    await prepare(resumed, 'ses_s');
    expect(oc.storeCalls.filter(c => c.kind === 'context')).toHaveLength(1);
  });

  test('retained tail: a retrieval in the kept tail stays held and its change is reported; outside it, not held', async () => {
    for (const withTail of [true, false]) {
      const sid = withTail ? 'ses_tail' : 'ses_notail';
      const { handler } = await startedSession(sid);
      addEntry(withTail ? 8 : 9, { title: 'Archived note', content: 'Archived detail v1', priority: 'ARCHIVE', type: 'observation' });
      const seq = withTail ? 8 : 9;
      const u1 = oc.user(sid, 'Look up the archived note');
      const a1 = oc.assistant(sid, 'Retrieving');
      logMode3Retrievals(db, [{ entry_id: `test-project:${seq}`, content: 'Archived detail v1' }], sid, null, undefined, a1);
      oc.user(sid, 'Continue');
      oc.assistant(sid, 'Continuing');
      oc.compact(sid, withTail ? { tailStartId: u1 } : {});
      sessionManager.markCompactionCompleted(sid);
      await prepare(handler, sid); // stores the fresh start

      const carrierRow = logRows(sid).find(r => r.carrier_message_id === a1)!;
      expect(carrierRow.still_in_context).toBe(withTail ? 1 : 0);
      expect(carrierRow.carrier_saved).toBe(1);

      editEntry(seq, 'Archived detail v2');
      await prepare(handler, sid);
      const events = eventNotices(sid);
      if (withTail) {
        expect(events).toHaveLength(1);
        expect(events[0]).toContain(`test-project:${seq}: Archived note — updated.`);
      } else {
        expect(events).toHaveLength(0);
      }
    }
  });

  test('a critical revision told before compaction is not repeated after it; undo of the telling notice reports it again', async () => {
    const { handler, startKey } = await startedSession('ses_t');
    const u1 = oc.user('ses_t', 'Next step');
    // Critical (foundational) but never selected into a block (ARCHIVE).
    addEntry(10, { title: 'Foundational rule', content: 'Rule text v1', priority: 'ARCHIVE', foundational: 1, modifiedAt: null });
    await prepare(handler, 'ses_t');
    expect(eventNotices('ses_t')).toHaveLength(1);
    expect(eventNotices('ses_t')[0]).toContain('test-project:10: Foundational rule — new or changed critical entry (constraint, confidence: 0.80).');
    oc.assistant('ses_t', 'Noted');

    oc.compact('ses_t');
    sessionManager.markCompactionCompleted('ses_t');
    await prepare(handler, 'ses_t'); // fresh start (omits the entry)
    await prepare(handler, 'ses_t');
    expect(eventNotices('ses_t')).toHaveLength(1);

    // A second compaction: still not repeated.
    oc.user('ses_t', 'Further work');
    oc.compact('ses_t');
    sessionManager.markCompactionCompleted('ses_t');
    await prepare(handler, 'ses_t');
    await prepare(handler, 'ses_t');
    expect(eventNotices('ses_t')).toHaveLength(1);

    // Undo across both compactions and the telling notice: the earlier start is in view again
    // and the still-true revision is reported again.
    oc.undoFrom('ses_t', u1);
    sessionManager.markHistoryRemoval('ses_t');
    await prepare(handler, 'ses_t');
    expect(oc.storeCalls.filter(c => c.kind === 'context')).toHaveLength(2); // no start for the restored epoch
    expect(logRows('ses_t').filter(r => r.notice_key === startKey).every(r => r.still_in_context === 1)).toBe(true);
    const events = eventNotices('ses_t');
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('test-project:10: Foundational rule — new or changed critical entry');
  });

  test('a pre-change critical row without a revision is unknown: reported once, then silent', async () => {
    const { handler } = await startedSession('ses_u');
    addEntry(11, { title: 'Legacy critical', content: 'Due 2026-11-01', priority: 'ARCHIVE', foundational: 1 });
    db.prepare(`INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, still_in_context) VALUES ('ses_u', ?, 'critical_monitor', ?, 1)`)
      .run(entryRowId(11), computeContentHash('Due 2026-11-01'));
    // Date-only edit after the start: the content hash cannot see it.
    db.prepare(`UPDATE state_entries SET content = 'Due 2026-11-15' WHERE entry_id = 'test-project:11'`).run();
    await prepare(handler, 'ses_u');
    expect(eventNotices('ses_u')).toHaveLength(1);
    await prepare(handler, 'ses_u');
    expect(eventNotices('ses_u')).toHaveLength(1);
  });
});

// ─── §8.3 / §8.4 change vs non-change, critical ─────────────────

describe('CP-stm-078 §8.3/§8.4 — what is and is not a change', () => {
  test('text, date-only and status changes are "updated"; confidence-only is not reported', async () => {
    const { handler } = await startedSession('ses_ch');
    db.prepare(`UPDATE state_entries SET confidence = 0.95 WHERE entry_id = 'test-project:1'`).run();
    await prepare(handler, 'ses_ch');
    expect(eventNotices('ses_ch')).toHaveLength(0);

    db.prepare(`UPDATE state_entries SET content = 'Review deadline 2026-10-15 for the auth design.' WHERE entry_id = 'test-project:2'`).run();
    expect(computeContentHash('Review deadline 2026-10-15 for the auth design.'))
      .toBe(computeContentHash('Review deadline 2026-10-01 for the auth design.'));
    await prepare(handler, 'ses_ch');
    expect(eventNotices('ses_ch')).toHaveLength(1);
    expect(eventNotices('ses_ch')[0]).toContain('test-project:2: Review deadline — updated.');

    db.prepare(`UPDATE state_entries SET epistemic_status = 'verified' WHERE entry_id = 'test-project:1'`).run();
    await prepare(handler, 'ses_ch');
    expect(eventNotices('ses_ch')).toHaveLength(2);
    expect(eventNotices('ses_ch')[1]).toContain('test-project:1: Auth constraint — updated.');
    expect(eventNotices('ses_ch')[1]).not.toContain('test-project:2');

    // Reads and decay do not change revisions.
    db.prepare(`UPDATE state_entries SET access_count = access_count + 5, retrieval_strength = 0.4`).run();
    await prepare(handler, 'ses_ch');
    expect(eventNotices('ses_ch')).toHaveLength(2);
  });

  test('superseded by the latest successor; a later supersession of that successor is reported too', async () => {
    const { handler } = await startedSession('ses_sup');
    addEntry(3, { title: 'Auth constraint v2', content: 'Tokens expire after 10 minutes.', modifiedAt: null, supersedesSeq: 1 });
    db.prepare(`UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = 'test-project:1'`).run();
    await prepare(handler, 'ses_sup');
    let events = eventNotices('ses_sup');
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('test-project:1: Auth constraint — superseded by test-project:3.');
    expect(events[0]).not.toContain('test-project:3:'); // the named successor is not listed separately
    expect(events[0]).toContain('entries="1"');

    addEntry(4, { title: 'Auth constraint v3', content: 'Tokens expire after 5 minutes.', modifiedAt: null, supersedesSeq: 3 });
    db.prepare(`UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = 'test-project:3'`).run();
    await prepare(handler, 'ses_sup');
    events = eventNotices('ses_sup');
    expect(events).toHaveLength(2);
    expect(events[1]).toContain('test-project:3: Auth constraint v2 — superseded by test-project:4.');
    expect(events[1]).not.toContain('test-project:1:');
  });

  test('invalidated once', async () => {
    const { handler } = await startedSession('ses_inv');
    db.prepare(`UPDATE state_entries SET invalid_at = datetime('now') WHERE entry_id = 'test-project:2'`).run();
    await prepare(handler, 'ses_inv');
    await prepare(handler, 'ses_inv');
    const events = eventNotices('ses_inv');
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('test-project:2: Review deadline — invalidated; no longer current.');
  });

  test('new critical entry: one line with preview; an unheld critical entry modified before selection: none', async () => {
    addEntry(12, { title: 'Old foundational', content: 'Old foundational text', priority: 'ARCHIVE', foundational: 1 });
    const { handler } = await startedSession('ses_crit');
    await prepare(handler, 'ses_crit');
    expect(eventNotices('ses_crit')).toHaveLength(0);

    addEntry(13, { title: 'New rule', content: 'Always run the focused suite first.', modifiedAt: null });
    await prepare(handler, 'ses_crit');
    const events = eventNotices('ses_crit');
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('test-project:13: New rule — new or changed critical entry (constraint, confidence: 0.80).');
    expect(events[0]).toContain('Preview: "Always run the focused suite first."');
  });

  test('a critical entry changed after selection but before placement is reported', async () => {
    oc.createSession('ses_place');
    const handler = makeHandler();
    const admitted = await admit(handler, 'ses_place', 'Review the authentication design', { save: false });
    // The entry changes between SAMS's selection and OpenCode's placement of the start.
    addEntry(14, { title: 'Late rule', content: 'Late rule text', priority: 'ARCHIVE', foundational: 1, modifiedAt: null });
    for (const notice of admitted.notices) oc.storeNotice('ses_place', notice);
    oc.insert('ses_place', { id: admitted.id, role: 'user', agent: 'build' }, [{ type: 'text', text: 'Review the authentication design' }]);
    await prepare(handler, 'ses_place');
    expect(eventNotices('ses_place')).toHaveLength(1);
    expect(eventNotices('ses_place')[0]).toContain('test-project:14: Late rule');
  });
});

// ─── §8.5 closed and backlog ─────────────────────────────────────

describe('CP-stm-078 §8.5 — closed sessions and backlog', () => {
  test('a change made while the session was closed is reported after resume', async () => {
    await startedSession('ses_closed');
    editEntry(1, 'Tokens expire after 20 minutes.');
    const resumed = makeHandler(new SessionManager());
    await prepare(resumed, 'ses_closed');
    expect(eventNotices('ses_closed')).toHaveLength(1);
    expect(eventNotices('ses_closed')[0]).toContain('test-project:1: Auth constraint — updated.');
  });

  test('seven changes drain as five then two, with a restart between', async () => {
    const { handler } = await startedSession('ses_b');
    for (let i = 0; i < 7; i++) {
      addEntry(20 + i, { title: `Rule ${i}`, content: `Rule ${i} text`, modifiedAt: null });
    }
    await prepare(handler, 'ses_b');
    let events = eventNotices('ses_b');
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('entries="5"');
    expect(events[0]).toContain('(2 more changes follow in a later notice.)');
    for (let i = 0; i < 5; i++) expect(events[0]).toContain(`test-project:${20 + i}: Rule ${i}`);

    const resumed = makeHandler(new SessionManager());
    await prepare(resumed, 'ses_b');
    events = eventNotices('ses_b');
    expect(events).toHaveLength(2);
    expect(events[1]).toContain('entries="2"');
    expect(events[1]).toContain('test-project:25: Rule 5');
    expect(events[1]).toContain('test-project:26: Rule 6');
    expect(events[1]).not.toContain('more changes follow');

    await prepare(resumed, 'ses_b');
    expect(eventNotices('ses_b')).toHaveLength(2);
  });
});

// ─── §8.6 refuse vs allow ───────────────────────────────────────

describe('CP-stm-078 §8.6 — refuse and allow', () => {
  test('refuse: stored, absent from the current request, present in the next', async () => {
    const { handler } = await startedSession('ses_ref');
    editEntry(1, 'Tokens expire after 30 minutes.');
    const first = await prepare(handler, 'ses_ref', { requestOnly: 'refuse' });
    expect(unchanged(first.before, first.output)).toBe(true);
    const events = oc.storeCalls.filter(c => c.kind === 'event');
    expect(events).toHaveLength(1);
    expect(events[0].key).toMatch(/^changes:none:[0-9a-f]{32}$/);
    const next = await prepare(handler, 'ses_ref', { requestOnly: 'refuse' });
    expect(next.before.some(m => (m.info as Info).notice && ((m.info as Info).notice as { key: string }).key === events[0].key)).toBe(true);
    expect(oc.storeCalls.filter(c => c.kind === 'event')).toHaveLength(1);

    const ack = logRows('ses_ref').filter(r => r.notice_key === events[0].key);
    expect(ack).toHaveLength(1);
    expect(ack[0].injection_type).toBe('refresh');
    expect(ack[0].still_in_context).toBe(1);
    expect(ack[0].carrier_saved).toBe(1);
    expect(ack[0].observed_revision).toBe(computeObservedRevision('Tokens expire after 30 minutes.', 'asserted', null));
  });

  test('allow: added to the request as today, acknowledged without a key, not repeated', async () => {
    const { handler } = await startedSession('ses_allow');
    editEntry(1, 'Tokens expire after 40 minutes.');
    const { before, output } = await prepare(handler, 'ses_allow', { requestOnly: 'allow' });
    expect(output.messages).toHaveLength(before.length + 1);
    const pushed = output.messages[output.messages.length - 1];
    expect(pushed.info.agent).toBe('sams');
    expect(String((pushed.parts[0] as { text: string }).text)).toContain('<sams:activation kind="changes" entries="1">');
    expect(oc.storeCalls).toHaveLength(0);
    const ack = logRows('ses_allow').filter(r => r.injection_type === 'refresh');
    expect(ack).toHaveLength(1);
    expect(ack[0].notice_key).toBeNull();
    expect(ack[0].carrier_saved).toBeNull();

    const again = await prepare(handler, 'ses_allow', { requestOnly: 'allow' });
    expect(unchanged(again.before, again.output)).toBe(true);
  });

  test('"refused" writes no rows; the change stays pending', async () => {
    const { handler } = await startedSession('ses_refused');
    editEntry(1, 'Tokens expire after 45 minutes.');
    oc.storeMode = 'refuse';
    await prepare(handler, 'ses_refused');
    expect(oc.storeCalls.filter(c => c.kind === 'event')).toHaveLength(1);
    expect(logRows('ses_refused').filter(r => r.injection_type === 'refresh')).toHaveLength(0);
    oc.storeMode = 'store';
    await prepare(handler, 'ses_refused');
    expect(eventNotices('ses_refused')).toHaveLength(1);
    expect(logRows('ses_refused').filter(r => r.injection_type === 'refresh')).toHaveLength(1);
  });

  test('interrupted acknowledgement: "existing" on recomputation writes the rows, no duplicate', async () => {
    const { handler } = await startedSession('ses_int');
    editEntry(1, 'Tokens expire after 50 minutes.');
    oc.storeMode = 'throw-after-store';
    await prepare(handler, 'ses_int');
    expect(eventNotices('ses_int')).toHaveLength(1);
    expect(logRows('ses_int').filter(r => r.injection_type === 'refresh')).toHaveLength(0);
    oc.storeMode = 'store';
    await prepare(handler, 'ses_int');
    const last = oc.storeCalls[oc.storeCalls.length - 1];
    expect(last.result).toBe('existing');
    expect(eventNotices('ses_int')).toHaveLength(1);
    expect(logRows('ses_int').filter(r => r.injection_type === 'refresh')).toHaveLength(1);
    await prepare(handler, 'ses_int');
    expect(oc.storeCalls).toHaveLength(2);
  });

  test('text changed and changed back: a new notice each time', async () => {
    const { handler } = await startedSession('ses_back');
    editEntry(1, 'Tokens expire after 60 minutes.');
    await prepare(handler, 'ses_back');
    editEntry(1, 'Tokens expire after 15 minutes.');
    await prepare(handler, 'ses_back');
    const events = oc.notices('ses_back', 'event');
    expect(events).toHaveLength(2);
    expect(events[0].key).not.toBe(events[1].key);
  });
});

// ─── §4.4 opt-in semantic activation ────────────────────────────

describe('CP-stm-078 §4.4 — opt-in semantic activation shares the one notice', () => {
  const TRIGGER = { activationMode: 'trigger' as const, resolvedConfig: { ...CONFIG_DEFAULTS, activation_mode: 'trigger' as const } };

  /** Added after the start, so the block cannot carry them; not critical, so list 2 ignores them. */
  function addTriggerEntries(): string {
    for (let i = 0; i < 5; i++) {
      addEntry(20 + i, {
        title: `Background ${i}`, content: `Unrelated budgeting scheduling research material ${i}.`,
        priority: 'SEARCH_AVAILABLE', type: 'observation',
      });
    }
    const id = addEntry(30, {
      title: 'Deposition preparation guide', content: 'Comprehensive deposition preparation steps for the hearing.',
      priority: 'SEARCH_AVAILABLE', type: 'observation',
    });
    db.prepare('UPDATE state_entries SET triggers = ? WHERE entry_id = ?').run('["deposition preparation"]', id);
    return id;
  }

  test('a change line and a semantic candidate go out in one stored notice; both acknowledged; not repeated', async () => {
    const { handler } = await startedSession('ses_sem', makeHandler(sessionManager, TRIGGER));
    const triggerId = addTriggerEntries();
    editEntry(1, 'Tokens expire after 20 minutes.');
    await admit(handler, 'ses_sem', 'We need deposition preparation for the upcoming hearing');
    expect(oc.notices('ses_sem', 'context')).toHaveLength(1); // no reselection at a later admission

    await prepare(handler, 'ses_sem');
    const events = oc.storeCalls.filter(c => c.kind === 'event');
    expect(events).toHaveLength(1);
    expect(events[0].text).toContain('<sams:activation kind="changes" entries="1">');
    expect(events[0].text).toContain('<sams:activation topic=');
    expect(events[0].text).toContain(triggerId);

    const rows = logRows('ses_sem').filter(r => r.notice_key === events[0].key);
    expect(rows.map(r => r.injection_type).sort()).toEqual(['activation', 'refresh']);
    const activation = rows.find(r => r.injection_type === 'activation')!;
    expect(activation.state_entry_id).toBe(entryRowId(30));
    expect(activation.carrier_saved).toBe(1);
    expect(activation.observed_revision).toBe(
      computeObservedRevision('Comprehensive deposition preparation steps for the hearing.', 'asserted', null),
    );

    // The candidate is now held at its hash: the same user text activates nothing more.
    await prepare(handler, 'ses_sem');
    expect(oc.storeCalls.filter(c => c.kind === 'event')).toHaveLength(1);
  });

  test('a semantic candidate edited while its notice is being stored is acknowledged at the read revision and reported later', async () => {
    const { handler } = await startedSession('ses_sem_race', makeHandler(sessionManager, TRIGGER));
    addTriggerEntries();
    await admit(handler, 'ses_sem_race', 'We need deposition preparation for the upcoming hearing');

    const store = oc.storeFor('ses_sem_race');
    const racingStore = async (input: NoticeStoreInput): Promise<NoticeStoreResult> => {
      const result = await store(input);
      if (input.kind === 'event') editEntry(30, 'Revised deposition preparation steps.');
      return result;
    };
    const output: TransformOutput = { messages: [...oc.view('ses_sem_race')] };
    await handler.handleTransform({
      sessionID: 'ses_sem_race', responseID: 'resp', purpose: 'prompt',
      notices: { requestOnly: 'refuse', store: racingStore },
    }, output);

    const first = oc.storeCalls.filter(c => c.kind === 'event');
    expect(first).toHaveLength(1);
    expect(first[0].text).toContain('Comprehensive deposition preparation');
    const ack = logRows('ses_sem_race').find(r => r.notice_key === first[0].key && r.injection_type === 'activation')!;
    expect(ack.observed_revision).toBe(
      computeObservedRevision('Comprehensive deposition preparation steps for the hearing.', 'asserted', null),
    );

    await prepare(handler, 'ses_sem_race');
    const events = oc.storeCalls.filter(c => c.kind === 'event');
    expect(events).toHaveLength(2);
    expect(events[1].text).toContain('Deposition preparation guide — updated.');
  });

  test('control: with semantic activation off (the default), the same text adds nothing', async () => {
    const { handler } = await startedSession('ses_sem_off');
    addTriggerEntries();
    await admit(handler, 'ses_sem_off', 'We need deposition preparation for the upcoming hearing');
    await prepare(handler, 'ses_sem_off');
    expect(oc.storeCalls.filter(c => c.kind === 'event')).toHaveLength(0);
    expect(logRows('ses_sem_off').filter(r => r.injection_type === 'activation')).toHaveLength(0);
  });
});

// ─── §8.7 undo ──────────────────────────────────────────────────

describe('CP-stm-078 §8.7 — undo', () => {
  test('undo of a turn with no SAMS notice or retrieval changes nothing', async () => {
    const { handler } = await startedSession('ses_un0');
    const u = oc.user('ses_un0', 'A plain turn');
    oc.assistant('ses_un0', 'A plain answer');
    const rowsBefore = logRows('ses_un0');
    oc.undoFrom('ses_un0', u);
    sessionManager.markHistoryRemoval('ses_un0');
    await prepare(handler, 'ses_un0');
    expect(logRows('ses_un0')).toEqual(rowsBefore);
    expect(oc.storeCalls).toHaveLength(0);
  });

  test('undo of a turn whose only SAMS activity retrieved a changed entry reports the change', async () => {
    const { handler } = await startedSession('ses_un1');
    const u = oc.user('ses_un1', 'Check the deadline');
    const a = oc.assistant('ses_un1', 'Retrieving the deadline');
    editEntry(2, 'Review deadline moved to Friday.');
    logMode3Retrievals(db, [{ entry_id: 'test-project:2', content: 'Review deadline moved to Friday.' }], 'ses_un1', null, undefined, a);
    await prepare(handler, 'ses_un1');
    expect(eventNotices('ses_un1')).toHaveLength(0); // the model holds the new revision

    oc.undoFrom('ses_un1', u);
    sessionManager.markHistoryRemoval('ses_un1');
    await prepare(handler, 'ses_un1');
    const carrier = logRows('ses_un1').find(r => r.carrier_message_id === a)!;
    expect(carrier.still_in_context).toBe(0);
    expect(carrier.carrier_saved).toBe(0);
    expect(eventNotices('ses_un1')).toHaveLength(1);
    expect(eventNotices('ses_un1')[0]).toContain('test-project:2: Review deadline — updated.');
  });

  test('undo past a change notice reports its still-true changes again', async () => {
    const { handler } = await startedSession('ses_un2');
    const u = oc.user('ses_un2', 'Next request');
    editEntry(1, 'Tokens expire after 25 minutes.');
    await prepare(handler, 'ses_un2');
    expect(eventNotices('ses_un2')).toHaveLength(1);
    oc.assistant('ses_un2', 'Answer');
    oc.undoFrom('ses_un2', u);
    expect(eventNotices('ses_un2')).toHaveLength(0);
    sessionManager.markHistoryRemoval('ses_un2');
    await prepare(handler, 'ses_un2');
    expect(eventNotices('ses_un2')).toHaveLength(1);
    expect(eventNotices('ses_un2')[0]).toContain('test-project:1: Auth constraint — updated.');
  });
});

// ─── §8.8 fork ──────────────────────────────────────────────────

describe('CP-stm-078 §8.8 — fork', () => {
  test('fork copies what its history carries, receives no new start, and reports changes the source learned later', async () => {
    const { handler, startKey } = await startedSession('ses_src');
    addEntry(15, { title: 'Archived fact', content: 'Archived fact v1', priority: 'ARCHIVE', type: 'observation' });
    oc.user('ses_src', 'Fetch the archived fact');
    const a1 = oc.assistant('ses_src', 'Retrieving');
    logMode3Retrievals(db, [{ entry_id: 'test-project:15', content: 'Archived fact v1' }], 'ses_src', null, undefined, a1);
    const accessBefore = db.query<{ access_count: number }, []>(`SELECT access_count FROM state_entries WHERE entry_id = 'test-project:15'`).get()!.access_count;

    const map = oc.fork('ses_src', 'ses_fork');
    await handler.handleSessionForked({ sourceSessionID: 'ses_src', targetSessionID: 'ses_fork', forkPoint: undefined, messageIDMap: map, partIDMap: {}, copiedCallIDs: [] });

    const sourceKeyed = logRows('ses_src').filter(r => r.notice_key === startKey);
    const forkRows = logRows('ses_fork');
    expect(forkRows.filter(r => r.notice_key === startKey)).toHaveLength(sourceKeyed.length);
    const copiedCarrier = forkRows.find(r => r.carrier_message_id !== null)!;
    expect(copiedCarrier.carrier_message_id).toBe(map[a1]);
    expect(copiedCarrier.still_in_context).toBe(1);
    expect(db.query<{ access_count: number }, []>(`SELECT access_count FROM state_entries WHERE entry_id = 'test-project:15'`).get()!.access_count).toBe(accessBefore);

    // Calling the hook again copies nothing more.
    await handler.handleSessionForked({ sourceSessionID: 'ses_src', targetSessionID: 'ses_fork', messageIDMap: map });
    expect(logRows('ses_fork')).toHaveLength(forkRows.length);

    await prepare(handler, 'ses_fork');
    expect(oc.storeCalls.filter(c => c.sessionID === 'ses_fork')).toHaveLength(0);

    // The source learns a change after the fork point; the fork still reports it.
    editEntry(1, 'Tokens expire after 35 minutes.');
    await prepare(handler, 'ses_src');
    expect(eventNotices('ses_src')).toHaveLength(1);
    await prepare(handler, 'ses_fork');
    expect(eventNotices('ses_fork')).toHaveLength(1);
    expect(eventNotices('ses_fork')[0]).toContain('test-project:1: Auth constraint — updated.');
  });

  test('a partial fork before a change notice does not copy that notice\'s rows', async () => {
    const { handler } = await startedSession('ses_src2');
    const u = oc.user('ses_src2', 'Next');
    editEntry(1, 'Tokens expire after 55 minutes.');
    await prepare(handler, 'ses_src2');
    const noticeKey = oc.notices('ses_src2', 'event')[0].key;
    const map = oc.fork('ses_src2', 'ses_fork2', u);
    await handler.handleSessionForked({ sourceSessionID: 'ses_src2', targetSessionID: 'ses_fork2', messageIDMap: map });
    expect(logRows('ses_fork2').some(r => r.notice_key === noticeKey)).toBe(false);
    await prepare(handler, 'ses_fork2');
    expect(eventNotices('ses_fork2')).toHaveLength(1);
  });
});

// ─── §8.9 admission refusal ─────────────────────────────────────

describe('CP-stm-078 §8.9 — admission refusal', () => {
  test('refused before saving: no held rows; the next admission supplies the same pending start, stored once', async () => {
    oc.createSession('ses_rf');
    const handler = makeHandler();
    const first = await admit(handler, 'ses_rf', 'Review the authentication design', { save: false, id: 'msg_fixed_0001' });
    expect(first.notices).toHaveLength(1);
    const key = first.notices[0].key;
    expect(logRows('ses_rf').filter(r => r.notice_key === key).every(r => r.still_in_context === 0 && r.carrier_saved === 0)).toBe(true);
    const rowsBefore = logRows('ses_rf').length;

    const second = await admit(handler, 'ses_rf', 'Review the authentication design', { id: 'msg_fixed_0001' });
    expect(second.notices.map(n => n.key)).toEqual([key]); // re-supplied, not selected again
    expect(logRows('ses_rf')).toHaveLength(rowsBefore); // no second selection, no new rows
    await prepare(handler, 'ses_rf');
    expect(oc.notices('ses_rf', 'context')).toHaveLength(1);
    expect(logRows('ses_rf').filter(r => r.notice_key === key).every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);
  });

  test('refused before saving, then a restart: the new process selects again; only the saved attempt is held', async () => {
    oc.createSession('ses_rf2');
    const first = await admit(makeHandler(), 'ses_rf2', 'Review the authentication design', { save: false, id: 'msg_fixed_0002' });
    const restarted = makeHandler(new SessionManager());
    const second = await admit(restarted, 'ses_rf2', 'Review the authentication design', { id: 'msg_fixed_0002' });
    expect(second.notices).toHaveLength(1);
    expect(second.notices[0].key).not.toBe(first.notices[0].key);
    await prepare(restarted, 'ses_rf2');
    const rows = logRows('ses_rf2');
    expect(rows.filter(r => r.notice_key === first.notices[0].key).every(r => r.still_in_context === 0 && r.carrier_saved === 0)).toBe(true);
    expect(rows.filter(r => r.notice_key === second.notices[0].key).every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);
  });

  test('refused before saving while a loop runs: the next preparation stores the pending start (once)', async () => {
    oc.createSession('ses_rf3');
    oc.user('ses_rf3', 'Earlier work before SAMS stored starts');
    oc.assistant('ses_rf3', 'Earlier answer.');
    const handler = makeHandler();
    const refused = await admit(handler, 'ses_rf3', 'Continue with the authentication review', { save: false });
    const key = refused.notices[0].key;
    await prepare(handler, 'ses_rf3');
    await prepare(handler, 'ses_rf3');
    const starts = oc.storeCalls.filter(c => c.kind === 'context');
    expect(starts.map(c => c.key)).toEqual([key]);
    expect(starts[0].result).toBe('stored');
    expect(oc.notices('ses_rf3', 'context')).toHaveLength(1);
    // The next admission finds the start present and supplies nothing.
    const next = await admit(handler, 'ses_rf3', 'Next real message');
    expect(next.notices).toHaveLength(0);
  });

  test('two admissions before either is stored supply one key; OpenCode keeps one block', async () => {
    oc.createSession('ses_two');
    const handler = makeHandler();
    const a = await admit(handler, 'ses_two', 'Review the authentication design', { save: false });
    const b = await admit(handler, 'ses_two', 'And check the deadline', { save: false });
    expect(b.notices.map(n => n.key)).toEqual(a.notices.map(n => n.key));
    // OpenCode then saves both admissions; the second write of the key is skipped as held.
    expect(oc.storeNotice('ses_two', a.notices[0])).toBe('stored');
    oc.insert('ses_two', { id: a.id, role: 'user', agent: 'build' }, [{ type: 'text', text: 'Review the authentication design' }]);
    expect(oc.storeNotice('ses_two', b.notices[0])).toBe('existing');
    oc.insert('ses_two', { id: b.id, role: 'user', agent: 'build' }, [{ type: 'text', text: 'And check the deadline' }]);
    expect(oc.notices('ses_two', 'context')).toHaveLength(1);
  });

  test('refused after saving: the start is present; no reselection', async () => {
    const { handler } = await startedSession('ses_rs');
    const next = await admit(handler, 'ses_rs', 'Another real message');
    expect(next.notices).toHaveLength(0);
  });
});

// ─── §8.11 gates ────────────────────────────────────────────────

describe('CP-stm-078 §8.11 — gates', () => {
  test('excluded agent: no start, no notice; switching to a non-excluded agent appends a start', async () => {
    oc.createSession('ses_ex');
    const handler = makeHandler();
    const excluded = await admit(handler, 'ses_ex', 'Fresh review please', { agent: 'associate-fresh' });
    expect(excluded.notices).toHaveLength(0);
    await prepare(handler, 'ses_ex');
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_ex')).toHaveLength(0);

    const switched = await admit(handler, 'ses_ex', 'Now as build');
    expect(switched.notices).toHaveLength(1);
  });

  test('de-adoption: no new notices and no reset; re-adoption catches up', async () => {
    const { handler, startKey } = await startedSession('ses_ad');
    db.prepare(`UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'`).run();
    editEntry(1, 'Tokens expire after 12 minutes.');
    const { before, output } = await prepare(handler, 'ses_ad');
    expect(unchanged(before, output)).toBe(true);
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_ad').filter(r => r.notice_key === startKey).every(r => r.still_in_context === 1)).toBe(true);
    const noStart = await admit(handler, 'ses_ad', 'A message while not adopted');
    expect(noStart.notices).toHaveLength(0);

    db.prepare(`UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'`).run();
    await prepare(handler, 'ses_ad');
    expect(eventNotices('ses_ad')).toHaveLength(1);
    expect(oc.storeCalls.filter(c => c.kind === 'context')).toHaveLength(0);
  });
});

// ─── §8.12 empty selection ──────────────────────────────────────

describe('CP-stm-078 §8.12 — empty selection and a new project', () => {
  test('a block is stored with no entries; an entry created during the first tool loop is reported', async () => {
    db.exec('DELETE FROM state_entries');
    oc.createSession('ses_empty');
    const handler = makeHandler();
    const admitted = await admit(handler, 'ses_empty', 'Start a new project');
    expect(admitted.notices).toHaveLength(1);
    expect(admitted.notices[0].text).toMatch(/^<sams:state project="Test Project" session="[^"]*" entries="0">/);
    await prepare(handler, 'ses_empty');
    expect(eventNotices('ses_empty')).toHaveLength(0);

    addEntry(30, { title: 'First rule', content: 'First rule of the project.', modifiedAt: null });
    await prepare(handler, 'ses_empty');
    expect(eventNotices('ses_empty')).toHaveLength(1);
    expect(eventNotices('ses_empty')[0]).toContain('test-project:30: First rule');
  });
});

// ─── §8.13 older-host guard, §8.14 latch ───────────────────────

describe('CP-stm-078 §8.13/§8.14 — older-host guard and latch', () => {
  test('older host with a stored start: no request-only block, now or by replay, and no repeated first-call work', async () => {
    const { startKey } = await startedSession('ses_og');
    const rowsBefore = logRows('ses_og');
    const rolledBack = makeHandler(new SessionManager());
    for (let i = 0; i < 2; i++) {
      const { before, output } = await prepareOlderHost(rolledBack, 'ses_og');
      expect(unchanged(before, output)).toBe(true);
    }
    // No selection ran: no row was added. The older host's resume reset (today's behaviour,
    // unchanged by the guard) still clears the start's rows ...
    const rowsAfter = logRows('ses_og');
    expect(rowsAfter.map(r => r.id)).toEqual(rowsBefore.map(r => r.id));
    expect(rowsAfter.filter(r => r.notice_key === startKey).every(r => r.still_in_context === 0)).toBe(true);
    // ... and a notice host restores them from stored history, with no new start.
    const upgraded = makeHandler(new SessionManager());
    await prepare(upgraded, 'ses_og');
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_og').filter(r => r.notice_key === startKey).every(r => r.still_in_context === 1)).toBe(true);
  });

  test('older host without a stored start: today\'s request-only block (control)', async () => {
    oc.createSession('ses_og2');
    oc.user('ses_og2', 'Review the authentication design');
    const { output } = await prepareOlderHost(makeHandler(new SessionManager()), 'ses_og2');
    expect(output.messages[0].info.agent).toBe('sams');
  });

  test('V1/V2 latch tripped: no start and no notice', async () => {
    const latched = makeHandler(sessionManager, { sessionPipeline: { status: 'v2-suspected' } as MessageHandlerDeps['sessionPipeline'] });
    oc.createSession('ses_latch');
    const admitted = await admit(latched, 'ses_latch', 'Review the authentication design');
    expect(admitted.notices).toHaveLength(0);
    expect(logRows('ses_latch')).toHaveLength(0);

    await startedSession('ses_latch2');
    editEntry(1, 'Tokens expire after 8 minutes.');
    await prepare(latched, 'ses_latch2');
    expect(eventNotices('ses_latch2')).toHaveLength(0);
  });
});
