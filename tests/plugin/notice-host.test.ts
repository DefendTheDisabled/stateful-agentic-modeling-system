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

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { samsDebug } from '../../src/core/debug.js';
import { MessageHandler, readNoticeHostTransform } from '../../src/plugin/message.js';
import type {
  MessageHandlerDeps,
  OpenCodeMessage,
  NoticeStoreInput,
  NoticeStoreResult,
  TransformOutput,
} from '../../src/plugin/message.js';
import { SessionManager } from '../../src/plugin/session.js';
import { resolveSystemInstructions, type SAMSPluginState } from '../../src/plugin/index.js';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { createTestDb, seedProjectMeta, cleanupDb } from '../fixtures/test-helpers.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { ConfiguredRoster } from '../../src/types.js';
import { computeContentHash } from '../../src/injection/anti-feedback.js';
import { computeObservedRevision } from '../../src/injection/revision.js';
import { logMode3Retrievals } from '../../src/plugin/tools.js';
import { readHistoryView, parseStartSelectionMs } from '../../src/session/stored-history.js';
import { toStoredUtcSecond } from '../../src/activation/change-monitor.js';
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
  /** Placement clock (ms); each insert advances it by 1 s. Tests may move it. */
  clock = 1_760_000_000_000;
  storeMode: 'store' | 'refuse' | 'throw-after-store' = 'store';
  /** When set, every H2 store waits for it first (a writer still running). */
  storeGate: Promise<void> | null = null;
  /** Stores currently waiting at the gate. */
  storesWaiting = 0;
  /** When set, a store that has written its notice waits for it before answering (R1). */
  settleGate: Promise<void> | null = null;
  /** Stores that have written and are waiting to answer. */
  storesSettling = 0;
  /** Every valid store request, recorded when it arrives (before any gate). */
  readonly storeRequests: Array<NoticeStoreInput & { sessionID: string }> = [];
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
      this.storeRequests.push({ ...input, sessionID: sid });
      if (this.storeGate) {
        this.storesWaiting += 1;
        try {
          await this.storeGate;
        } finally {
          this.storesWaiting -= 1;
        }
      }
      if (this.storeMode === 'refuse') {
        this.storeCalls.push({ ...input, sessionID: sid, result: 'refused' });
        return 'refused';
      }
      const result = this.storeNotice(sid, input);
      if (this.settleGate) {
        this.storesSettling += 1;
        try {
          await this.settleGate;
        } finally {
          this.storesSettling -= 1;
        }
      }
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

  /**
   * What OpenCode gives the model: a port of `filterCompacted` (OC `session/message-v2.ts`) over
   * the newest-first stream, including its reordering of a retained tail.
   */
  modelView(sid: string): OpenCodeMessage[] {
    const result: OpenCodeMessage[] = [];
    const completed = new Set<string>();
    let retain: string | undefined;
    for (const msg of [...this.view(sid)].reverse()) {
      result.push(msg);
      const info = msg.info as Info;
      if (retain) {
        if (info.id === retain) break;
        continue;
      }
      if (info.role === 'user' && completed.has(String(info.id))) {
        const part = msg.parts.find(p => (p as Part).type === 'compaction') as Part | undefined;
        if (!part) continue;
        if (!part.tail_start_id) break;
        retain = String(part.tail_start_id);
        if (info.id === retain) break;
        continue;
      }
      if (info.role === 'assistant' && info.summary && info.finish && !info.error) completed.add(String(info.parentID));
    }
    result.reverse();
    const compactionIndex = result.findLastIndex(m => (m.info as Info).role === 'user'
      && m.parts.some(p => (p as Part).type === 'compaction' && (p as Part).tail_start_id !== undefined));
    const compaction = result[compactionIndex];
    const tailStart = compaction?.parts.find(p => (p as Part).type === 'compaction' && (p as Part).tail_start_id !== undefined) as Part | undefined;
    const summaryIndex = compaction
      ? result.findIndex((m, i) => i > compactionIndex && (m.info as Info).role === 'assistant'
        && (m.info as Info).summary && (m.info as Info).parentID === compaction.info.id)
      : -1;
    const tailIndex = tailStart?.tail_start_id ? result.findIndex(m => m.info.id === tailStart.tail_start_id) : -1;
    if (tailIndex >= 0 && tailIndex < compactionIndex && summaryIndex > compactionIndex) {
      return [
        ...result.slice(compactionIndex, summaryIndex + 1),
        ...result.slice(tailIndex, compactionIndex),
        ...result.slice(summaryIndex + 1),
      ];
    }
    return result;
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

  /**
   * Fork, as OC `session/session.ts` does: copy the prefix before `beforeMessageId` (or all) with
   * new IDs, keeping markers and creation times, and remap an assistant's `parentID` and a
   * compaction part's `tail_start_id` through the message map.
   */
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
      const parentID = info.role === 'assistant' && typeof info.parentID === 'string' ? map[info.parentID] : undefined;
      const parts = this.db.query<{ data: string }, [string]>('SELECT data FROM part WHERE message_id = ? ORDER BY id')
        .all(row.id).map(p => {
          const part = JSON.parse(p.data) as Part;
          if (part.type === 'compaction' && typeof part.tail_start_id === 'string') part.tail_start_id = map[part.tail_start_id];
          return part;
        });
      this.writeMessage(target, id, row.time_created, { ...info, id, sessionID: target, ...(parentID ? { parentID } : {}) }, parts);
    }
    return map;
  }
}

// ─── Fixtures ───────────────────────────────────────────────────

const OLD = '2026-01-01 00:00:00';
/** The status and validity a real `sams_search`/`sams_get_state` result carries with its content (M2). */
const DELIVERED = { epistemic_status: 'asserted', invalid_at: null } as const;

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

/** Ordinary edit fixture: real before/after content journal, hash and version (modified_at by trigger). */
function editEntry(seq: number, content: string): void {
  db.transaction(() => {
    const before = db.query<{ id: number; content: string }, [string]>(
      'SELECT id,content FROM state_entries WHERE entry_id=?',
    ).get(`test-project:${seq}`)!;
    const next = db.query<{ n: number }, [number]>(
      'SELECT COALESCE(MAX(sequence_number),0)+1 AS n FROM state_history WHERE state_entry_id=?',
    ).get(before.id)!.n;
    db.prepare(`INSERT INTO state_history(state_entry_id,sequence_number,field_changed,old_value,new_value,actor_type,change_reason)
      VALUES (?,?,'content',?,?,'agent','ordinary content-edit fixture')`).run(before.id, next, before.content, content);
    db.prepare('UPDATE state_entries SET content = ?, content_hash = ?, version = version + 1 WHERE entry_id = ?')
      .run(content, computeContentHash(content), `test-project:${seq}`);
  })();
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

/** Deep pre-image of each request, taken before SAMS sees it (S1: identity alone misses in-place edits). */
const preImages = new WeakMap<TransformOutput, string>();

async function prepare(
  handler: MessageHandler,
  sid: string,
  opts: { requestOnly?: 'allow' | 'refuse'; purpose?: 'prompt' | 'compaction' } = {},
): Promise<{ before: OpenCodeMessage[]; output: TransformOutput }> {
  // The transform receives what OpenCode gives the model (filterCompacted), not all history.
  const before = oc.modelView(sid);
  const output: TransformOutput = { messages: [...before] };
  preImages.set(output, JSON.stringify(before));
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
  const before = oc.modelView(sid);
  const output: TransformOutput = { messages: [...before] };
  preImages.set(output, JSON.stringify(before));
  await handler.handleTransform({}, output);
  return { before, output };
}

/** Same messages, same order, and no message or part edited in place. */
function unchanged(before: OpenCodeMessage[], output: TransformOutput): boolean {
  const preImage = preImages.get(output);
  if (preImage === undefined) throw new Error('unchanged(): no pre-image recorded for this request');
  return output.messages.length === before.length
    && output.messages.every((m, i) => m === before[i])
    && JSON.stringify(output.messages) === preImage;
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

/** Hold every H2 store at a gate until the returned function is called. */
function holdStores(): () => void {
  let release!: () => void;
  oc.storeGate = new Promise<void>(resolve => {
    release = () => {
      oc.storeGate = null;
      resolve();
    };
  });
  return release;
}

/** Wait until a store is waiting at the gate. */
async function untilStoreWaiting(): Promise<void> {
  for (let i = 0; i < 500 && oc.storesWaiting === 0; i++) await Bun.sleep(1);
  if (oc.storesWaiting === 0) throw new Error('no store reached the gate');
}

/** Hold every store's answer, after its notice is written, until the returned function is called. */
function holdSettlement(): () => void {
  let release!: () => void;
  oc.settleGate = new Promise<void>(resolve => {
    release = () => {
      oc.settleGate = null;
      resolve();
    };
  });
  return release;
}

async function untilStoreSettling(): Promise<void> {
  for (let i = 0; i < 500 && oc.storesSettling === 0; i++) await Bun.sleep(1);
  if (oc.storesSettling === 0) throw new Error('no store wrote and waited to answer');
}

/**
 * An embedding provider whose query embedding can be held, so a start selection (which embeds the
 * prompt, `pipeline.ts`) is still running while the test changes stored history. Returns no vector.
 */
function gatedEmbedding(): {
  provider: NonNullable<MessageHandlerDeps['embeddingProvider']>;
  hold: () => () => void;
  waiting: () => number;
} {
  // B4 only embeds when a further entry exists. The25 recent lines represent25 of
  // these old nonpinned rows; at least one remains in the real index pool to gate.
  for (let n = 0; n < 26; n++) addEntry(10000 + n, {
    title: `Further index candidate ${n}`, content: `Further candidate body ${n}`,
    type: 'observation', priority: 'SEARCH_AVAILABLE',
  });
  let gate: Promise<void> | null = null;
  let waiting = 0;
  const held = async () => {
    if (gate) {
      waiting += 1;
      try { await gate; } finally { waiting -= 1; }
    }
  };
  // CP-stm-106 G1 (§2.4.4, embedding/query.ts): question vectors are requested only through
  // embedQueryAttributed, never the unattributed embedQuery, so the hold sits on that call.
  const provider = {
    dimensions: 768,
    modelId: 'gated-test',
    embedDocument: async () => null,
    embedQuery: async () => { await held(); return null; },
    embedQueryAttributed: async () => { await held(); return { vector: null, binding: null, attribution: null }; },
  } as unknown as NonNullable<MessageHandlerDeps['embeddingProvider']>;
  return {
    provider,
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>(resolve => { release = () => { gate = null; resolve(); }; });
      return release;
    },
    waiting: () => waiting,
  };
}

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !predicate(); i++) await Bun.sleep(1);
  if (!predicate()) throw new Error(`timed out waiting: ${what}`);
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

describe('CP085 B5 — actual handler due-selection/replay boundaries (fake host, not T-H1)', () => {
  // CP-stm-126: per agent:model pair profiles (subject `<agent>:<provider>/<model>`) and structured roster keys.
  const knownRoster: ConfiguredRoster = { status: 'known', agents: [
    { name: 'worker', models: ['fast: p/m1', 'deep: p/m2 (high)'], keys: [{ model: 'p/m1', alias: 'fast' }, { model: 'p/m2', alias: 'deep', variant: 'high' }] },
  ] };
  function profiles(subjects: readonly [string, string] = ['worker:p/m1', 'disabled-worker:p/m1']): void {
    for (const [seq, subject] of [[3, subjects[0]], [4, subjects[1]]] as const) {
      const name = subject.slice(0, subject.indexOf(':'));
      addEntry(seq, { title: `${name} profile`, content: `${name} evidence body`, type: 'agent_state' });
      db.prepare("UPDATE state_entries SET section='Performance Patterns',subject_id=? WHERE id=?").run(subject, entryRowId(seq));
    }
  }

  test('admission pending/saved/warm/cold/older replay reuses one roster acquisition and the captured block', async () => {
    profiles(); let requests = 0;
    const capability = async () => { requests++; return knownRoster; };
    const handler = makeHandler(sessionManager, { acquireConfiguredRoster: capability });
    oc.createSession('b5-admit');
    const first = await admit(handler, 'b5-admit', 'Review the collaborators', { save: false });
    const pending = await admit(handler, 'b5-admit', 'A different prompt must not refresh it', { save: false });
    expect(requests).toBe(1); expect(pending.notices).toEqual(first.notices);
    expect(first.notices[0].text).toContain('worker evidence body');
    expect(first.notices[0].text).toContain('Agent: worker · fast = m1 (p) · not yet assessed here');
    expect(first.notices[0].text).not.toContain('disabled-worker');
    oc.storeNotice('b5-admit', first.notices[0]); oc.user('b5-admit', 'Review the collaborators');
    await prepare(handler, 'b5-admit'); await prepare(handler, 'b5-admit');
    await prepare(makeHandler(new SessionManager(), { acquireConfiguredRoster: capability }), 'b5-admit');
    await prepareOlderHost(makeHandler(new SessionManager(), { acquireConfiguredRoster: capability }), 'b5-admit');
    expect(requests).toBe(1); expect(oc.notices('b5-admit', 'context')).toHaveLength(1);
    expect(oc.notices('b5-admit', 'context')[0].text).toContain(first.notices[0].text);
  });

  test('two admissions while the roster is pending share the one selection and one roster request', async () => {
    let requests = 0; let release!: (value: ConfiguredRoster) => void;
    const roster = new Promise<ConfiguredRoster>(resolve => { release = resolve; });
    const handler = makeHandler(sessionManager, { acquireConfiguredRoster: async () => { requests++; return roster; } });
    oc.createSession('b5-shared');
    const first = admit(handler, 'b5-shared', 'First authored prompt', { save: false });
    try {
      await until(() => requests === 1, 'roster acquisition');
      const second = admit(handler, 'b5-shared', 'Second authored prompt', { save: false });
      release(knownRoster);
      const [a, b] = await Promise.all([first, second]);
      expect(requests).toBe(1); expect(a.notices).toHaveLength(1); expect(b.notices).toEqual(a.notices);
    } finally { release(knownRoster); }
  });

  test('writer fallback selects once; stopped/summarizing requests do not, completed native compaction selects once more', async () => {
    let requests = 0;
    const handler = makeHandler(sessionManager, { acquireConfiguredRoster: async () => { requests++; return knownRoster; } });
    oc.createSession('b5-writer'); oc.user('b5-writer', 'Existing work without an admission hook');
    await prepare(handler, 'b5-writer'); expect(requests).toBe(1);
    await prepare(handler, 'b5-writer', { purpose: 'compaction' }); expect(requests).toBe(1);
    oc.compact('b5-writer', { failed: true }); await prepare(handler, 'b5-writer'); expect(requests).toBe(1);
    oc.user('b5-writer', 'Continue'); oc.assistant('b5-writer', 'Continuing');
    oc.compact('b5-writer'); sessionManager.markCompactionCompleted('b5-writer');
    await prepare(handler, 'b5-writer'); expect(requests).toBe(2);
    await prepare(handler, 'b5-writer'); expect(requests).toBe(2);
    expect(oc.notices('b5-writer', 'context')).toHaveLength(2);
  });

  test('older first/null-cache resume/completed compaction select; cached ordinary replay does not', async () => {
    let requests = 0;
    const capability = async () => { requests++; return knownRoster; };
    const handler = makeHandler(sessionManager, { acquireConfiguredRoster: capability });
    oc.createSession('b5-older'); oc.user('b5-older', 'Older-host authored prompt');
    expect((await prepareOlderHost(handler, 'b5-older')).output.messages[0].info.agent).toBe('sams');
    await prepareOlderHost(handler, 'b5-older'); expect(requests).toBe(1);
    const manager = new SessionManager();
    const resumed = makeHandler(manager, { acquireConfiguredRoster: capability });
    await prepareOlderHost(resumed, 'b5-older'); expect(requests).toBe(2);
    oc.compact('b5-older'); manager.markCompactionCompleted('b5-older');
    await prepareOlderHost(resumed, 'b5-older'); expect(requests).toBe(3);
    await prepareOlderHost(resumed, 'b5-older'); expect(requests).toBe(3);
  });

  test('absent or throwing capability produces the explicit unknown-roster view (CP-stm-126 7.5), never an empty known roster', async () => {
    profiles(['associate:p/m1', 'partner:p/m1']);
    for (const [sid, capability] of [['b5-absent', undefined], ['b5-failed', async () => { throw new Error('adapter failed'); }]] as const) {
      const handler = makeHandler(new SessionManager(), { acquireConfiguredRoster: capability });
      oc.createSession(sid);
      const start = await admit(handler, sid, 'Review the collaborators');
      expect(start.notices).toHaveLength(1);
      expect(start.notices[0].text).toContain('Configured agent membership is unknown');
      expect(start.notices[0].text).toMatch(/- associate: no rated attributed assessments · per-model profiles \S+ \(m1\)/);
      expect(start.notices[0].text).toMatch(/- partner: no rated attributed assessments · per-model profiles \S+ \(m1\)/);
      expect(start.notices[0].text).not.toContain('evidence body');
    }
  });

  test('hook/exclusion/adoption/unreadable-store/latch gates do not request a roster', async () => {
    let requests = 0;
    const capability = async () => { requests++; return knownRoster; };
    for (const [sid, options, agent] of [
      ['b5-hook-off', { hookEnabled: false }, 'build'],
      ['b5-excluded', {}, 'associate-fresh'],
      ['b5-no-store', { sessionDb: null }, 'build'],
      ['b5-latch', { sessionPipeline: { status: 'v2-suspected' } as MessageHandlerDeps['sessionPipeline'] }, 'build'],
    ] as const) {
      oc.createSession(sid);
      const handler = makeHandler(new SessionManager(), { ...options, acquireConfiguredRoster: capability });
      expect((await admit(handler, sid, 'A sufficiently long authored prompt', { agent })).notices).toEqual([]);
    }
    db.exec("UPDATE project_meta SET value='not-adopted' WHERE key='migration_status'");
    oc.createSession('b5-not-adopted');
    expect((await admit(makeHandler(new SessionManager(), { acquireConfiguredRoster: capability }), 'b5-not-adopted', 'Authored task')).notices).toEqual([]);
    expect(requests).toBe(0);
  });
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
    expect(view.notices).toHaveLength(0);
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
    expect(view.notices.filter(n => n.kind === 'context')).toHaveLength(1);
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

  test('pre-existing session: curated bodies are full, searchable state is navigation, and request-only rows clear', async () => {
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
    expect(text).toContain('Review deadline 2026-10-01 for the auth design.');
    expect(text).toContain('test-project:7 Search entry (guide)');
    expect(text).not.toContain('Searchable guidance about tokens.');
    expect(text.match(/^<entry id="/gm)).toHaveLength(2); // CP-stm-088 C7: two full bodies, no count attribute
    expect(text.split('\n')[0]).not.toContain('entries=');

    const rows = logRows('ses_pre');
    const unkeyed = rows.filter(r => r.notice_key === null);
    expect(unkeyed.find(r => r.injection_type === 'initial' && r.state_entry_id === entryRowId(1))!.still_in_context).toBe(0);
    expect(unkeyed.find(r => r.injection_type === 'mode3_retrieval')!.still_in_context).toBe(1);
    // Stage 2 has no private reintroduction lane. A formerly delivered searchable body is
    // now navigation and gets no new delivery row; the two current full pins are initial.
    expect(unkeyed.find(r => r.injection_type === 'initial' && r.state_entry_id === entryRowId(7))!.still_in_context).toBe(0);
    expect(rows.some(r => r.notice_key !== null && r.state_entry_id === entryRowId(7))).toBe(false);
    const keyed = rows.filter(r => r.notice_key !== null);
    expect(keyed).toHaveLength(2);
    expect(keyed.every(r => r.injection_type === 'initial')).toBe(true);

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
      logMode3Retrievals(db, [{ entry_id: `test-project:${seq}`, content: 'Archived detail v1', ...DELIVERED }], sid, null, undefined, a1);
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

  test('a critical entry changed after selection but before placement is reported (selection < change < placement)', async () => {
    oc.createSession('ses_place');
    const handler = makeHandler();
    const admitted = await admit(handler, 'ses_place', 'Review the authentication design', { save: false });
    const selectionMs = parseStartSelectionMs(admitted.notices[0].key)!;
    // The change is 3 s after SAMS's selection; OpenCode places the start 10 s after it. A bound
    // taken from the placed creation time would miss the change (S1a).
    addEntry(14, { title: 'Late rule', content: 'Late rule text', priority: 'ARCHIVE', foundational: 1, modifiedAt: toStoredUtcSecond(selectionMs + 3000) });
    // Control: a change 3 s before the selection is not reported.
    addEntry(19, { title: 'Early rule', content: 'Early rule text', priority: 'ARCHIVE', foundational: 1, modifiedAt: toStoredUtcSecond(selectionMs - 3000) });
    oc.clock = selectionMs + 9000;
    for (const notice of admitted.notices) oc.storeNotice('ses_place', notice);
    oc.insert('ses_place', { id: admitted.id, role: 'user', agent: 'build' }, [{ type: 'text', text: 'Review the authentication design' }]);
    const placed = oc.db.query<{ t: number }, [string]>(
      `SELECT time_created AS t FROM message WHERE session_id = ? AND json_extract(data, '$.notice.kind') = 'context'`,
    ).get('ses_place')!.t;
    expect(placed).toBe(selectionMs + 10000);
    await prepare(handler, 'ses_place');
    expect(eventNotices('ses_place')).toHaveLength(1);
    expect(eventNotices('ses_place')[0]).toContain('test-project:14: Late rule');
    expect(eventNotices('ses_place')[0]).not.toContain('test-project:19');
  });

  test('a tags-only change is not reported, although the edit moves the version', async () => {
    const { handler } = await startedSession('ses_tags');
    // An ordinary update bumps the version; the revision must not be the version.
    db.prepare(`UPDATE state_entries SET tags = '["auth","renamed"]', version = version + 1 WHERE entry_id = 'test-project:1'`).run();
    await prepare(handler, 'ses_tags');
    expect(eventNotices('ses_tags')).toHaveLength(0);
  });

  test('a critical entry changed A → B → A, held after its first notice, is reported each time', async () => {
    const { handler } = await startedSession('ses_aba');
    addEntry(33, { title: 'Flip rule', content: 'Rule A', priority: 'ARCHIVE', foundational: 1, modifiedAt: null });
    await prepare(handler, 'ses_aba');
    editEntry(33, 'Rule B');
    await prepare(handler, 'ses_aba');
    editEntry(33, 'Rule A');
    await prepare(handler, 'ses_aba');
    const events = eventNotices('ses_aba');
    expect(events).toHaveLength(3);
    expect(events.every(e => e.includes('test-project:33: Flip rule'))).toBe(true);
    expect(new Set(oc.notices('ses_aba', 'event').map(n => n.key)).size).toBe(3);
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
    logMode3Retrievals(db, [{ entry_id: 'test-project:2', content: 'Review deadline moved to Friday.', ...DELIVERED }], 'ses_un1', null, undefined, a);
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
    logMode3Retrievals(db, [{ entry_id: 'test-project:15', content: 'Archived fact v1', ...DELIVERED }], 'ses_src', null, undefined, a1);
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
    // CP-stm-079 T-B5e: pair the real system builder AFTER messages.transform,
    // as the host does. The snapshot is text only; the message gate stays live.
    const systemState = { db, sessionDb: oc.db, sessionManager, resolvedConfig: CONFIG_DEFAULTS,
      systemInstructionHandler: new SystemInstructionHandler(db, CONFIG_DEFAULTS),
      projectPath: '/test/project' } as unknown as SAMSPluginState;
    const firstSystem = resolveSystemInstructions(systemState, 'ses_ad');
    expect(firstSystem).toContain('Stateful Agentic');
    db.prepare(`UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'`).run();
    editEntry(1, 'Tokens expire after 12 minutes.');
    const { before, output } = await prepare(handler, 'ses_ad');
    expect(resolveSystemInstructions(systemState, 'ses_ad')).toBe(firstSystem);
    expect(systemState.systemInstructionHandler!.getMigrationStatus()).toBe('not_started');
    expect(unchanged(before, output)).toBe(true);
    expect(oc.storeCalls).toHaveLength(0);
    expect(logRows('ses_ad').filter(r => r.notice_key === startKey).every(r => r.still_in_context === 1)).toBe(true);
    const noStart = await admit(handler, 'ses_ad', 'A message while not adopted');
    expect(noStart.notices).toHaveLength(0);

    db.prepare(`UPDATE project_meta SET value = 'adopted' WHERE key = 'migration_status'`).run();
    await prepare(handler, 'ses_ad');
    expect(resolveSystemInstructions(systemState, 'ses_ad')).toBe(firstSystem);
    expect(systemState.systemInstructionHandler!.getMigrationStatus()).toBe('adopted');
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
    expect(admitted.notices[0].text).toMatch(/^<sams:state project="Test Project" selected="\d{4}-\d{2}-\d{2}T[^\"]*Z">\n/);
    expect(admitted.notices[0].text).not.toContain('<entry id=');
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

  test('V1/V2 latch tripped: no start and no notice; an availability error is logged', async () => {
    const latched = makeHandler(sessionManager, { sessionPipeline: { status: 'v2-suspected' } as MessageHandlerDeps['sessionPipeline'] });
    const warn = spyOn(samsDebug, 'warn');
    try {
      oc.createSession('ses_latch');
      const admitted = await admit(latched, 'ses_latch', 'Review the authentication design');
      expect(admitted.notices).toHaveLength(0);
      expect(logRows('ses_latch')).toHaveLength(0);

      await startedSession('ses_latch2');
      editEntry(1, 'Tokens expire after 8 minutes.');
      await prepare(latched, 'ses_latch2');
      expect(eventNotices('ses_latch2')).toHaveLength(0);
      expect(warn.mock.calls.filter(call => String(call[1]).includes('OpenCode session store unavailable')).length)
        .toBeGreaterThanOrEqual(2);
    } finally {
      warn.mockRestore();
    }
  });
});

// ─── Implementation review (GPT-6.1 M1/M4/M6/M7/S3/C1/S1; §8 contrasts) ─────

type Internals = Record<string, (...args: unknown[]) => Promise<unknown>>;

function startKeysOf(sid: string): string[] {
  return oc.storeRequests.filter(r => r.sessionID === sid && r.kind === 'context').map(r => r.key);
}

describe('CP-stm-078 review M1 — one start when a writer and an admission overlap', () => {
  function preExisting(sid: string): void {
    oc.createSession(sid);
    oc.user(sid, 'Earlier work before SAMS stored starts');
    oc.assistant(sid, 'Earlier answer.');
  }

  test('writer start still being stored, admission saved first: one key, one block, the writer gets "existing"', async () => {
    preExisting('ses_m1a');
    const handler = makeHandler();
    const release = holdStores();
    const preparation = prepare(handler, 'ses_m1a');
    await untilStoreWaiting();
    const admitted = await admit(handler, 'ses_m1a', 'Continue the review');
    release();
    await preparation;
    expect(admitted.notices.map(n => n.key)).toEqual(startKeysOf('ses_m1a'));
    expect(oc.storeCalls.filter(c => c.kind === 'context').map(c => c.result)).toEqual(['existing']);
    expect(oc.notices('ses_m1a', 'context')).toHaveLength(1);
    const keyed = new Set(logRows('ses_m1a').filter(r => r.notice_key?.startsWith('start:')).map(r => r.notice_key));
    expect([...keyed]).toEqual(startKeysOf('ses_m1a'));
  });

  test('writer finishes first, admission saved after: its copy of the key is skipped; one block', async () => {
    preExisting('ses_m1b');
    const handler = makeHandler();
    const release = holdStores();
    const preparation = prepare(handler, 'ses_m1b');
    await untilStoreWaiting();
    const admitted = await admit(handler, 'ses_m1b', 'Continue the review', { save: false });
    release();
    await preparation;
    expect(oc.storeCalls.filter(c => c.kind === 'context').map(c => c.result)).toEqual(['stored']);
    expect(admitted.notices.map(n => n.key)).toEqual(startKeysOf('ses_m1b'));
    // OpenCode now saves the admission; the key is held, so its notice is skipped.
    expect(oc.storeNotice('ses_m1b', admitted.notices[0])).toBe('existing');
    oc.insert('ses_m1b', { id: admitted.id, role: 'user', agent: 'build' }, [{ type: 'text', text: 'Continue the review' }]);
    expect(oc.notices('ses_m1b', 'context')).toHaveLength(1);
  });

  test('an admission arriving while a writer selection runs shares that selection', async () => {
    preExisting('ses_m1c');
    const handler = makeHandler();
    const internals = handler as unknown as Internals;
    const original = internals.runStartSelection.bind(handler);
    let selections = 0;
    let releaseSelection!: () => void;
    const gate = new Promise<void>(resolve => { releaseSelection = resolve; });
    internals.runStartSelection = async (...args: unknown[]) => {
      selections += 1;
      await gate;
      return original(...args);
    };
    const preparation = prepare(handler, 'ses_m1c');
    for (let i = 0; i < 500 && selections === 0; i++) await Bun.sleep(1);
    const admission = admit(handler, 'ses_m1c', 'Continue the review', { save: false });
    await Bun.sleep(5);
    releaseSelection();
    const [admitted] = await Promise.all([admission, preparation]);
    expect(selections).toBe(1);
    expect(admitted.notices.map(n => n.key)).toEqual(startKeysOf('ses_m1c'));
  });
});

describe('CP-stm-078 review M4 — a cold first start after an unseen native compaction', () => {
  for (const route of ['H10 admission', 'H2 writer'] as const) {
    for (const compacted of [true, false]) {
      test(`${route}, ${compacted ? 'completed compaction, no stored start: a legacy retrieval row is cleared' : 'no compaction (control): it stays held'}`, async () => {
        const sid = 'ses_m4';
        oc.createSession(sid);
        oc.user(sid, 'Earlier work');
        oc.assistant(sid, 'Earlier answer');
        addEntry(41, { title: 'Legacy fetched', content: 'Legacy fetched text', priority: 'ARCHIVE', type: 'observation' });
        // Written before this change: no carrier, no revision.
        logMode3Retrievals(db, [{ entry_id: 'test-project:41', content: 'Legacy fetched text' }], sid, null);
        if (compacted) oc.compact(sid);
        const handler = makeHandler(new SessionManager()); // the compaction signal was never seen
        if (route === 'H10 admission') await admit(handler, sid, 'Continue the review');
        else await prepare(handler, sid);
        expect(oc.notices(sid, 'context')).toHaveLength(1);
        const legacy = logRows(sid).find(r => r.injection_type === 'mode3_retrieval')!;
        expect(legacy.still_in_context).toBe(compacted ? 0 : 1);
      });
    }
  }
});

describe('CP-stm-078 review M6/S3 — successors', () => {
  test('a lineage longer than 64 steps names its terminal entry', async () => {
    const { handler } = await startedSession('ses_m6');
    let previous = 1;
    for (let seq = 100; seq < 170; seq++) {
      addEntry(seq, { title: `Auth constraint r${seq}`, content: `Revision ${seq}`, priority: 'ARCHIVE', supersedesSeq: previous });
      previous = seq;
    }
    db.prepare(`UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = 'test-project:1'`).run();
    await prepare(handler, 'ses_m6');
    expect(eventNotices('ses_m6')[0]).toContain('test-project:1: Auth constraint — superseded by test-project:169.');
  });

  test('a supersession cycle names no successor: the entry is reported invalidated', async () => {
    const { handler } = await startedSession('ses_m6c');
    addEntry(110, { title: 'Cycle a', content: 'Cycle a', priority: 'ARCHIVE', supersedesSeq: 1 });
    addEntry(111, { title: 'Cycle b', content: 'Cycle b', priority: 'ARCHIVE', supersedesSeq: 110 });
    db.prepare(`UPDATE state_entries SET supersedes_id = ?, invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = 'test-project:1'`)
      .run(entryRowId(111));
    await prepare(handler, 'ses_m6c');
    const text = eventNotices('ses_m6c')[0];
    expect(text).toContain('test-project:1: Auth constraint — invalidated; no longer current.');
    expect(text).not.toContain('superseded by');
  });

  test('two held predecessors naming the same successor: one acknowledgement row for it', async () => {
    const { handler } = await startedSession('ses_s3');
    addEntry(42, { title: 'Auth constraint v2', content: 'Tokens expire after 10 minutes.', priority: 'ARCHIVE', supersedesSeq: 1 });
    oc.user('ses_s3', 'Fetch v2');
    const a = oc.assistant('ses_s3', 'Retrieving');
    logMode3Retrievals(db, [{ entry_id: 'test-project:42', content: 'Tokens expire after 10 minutes.', ...DELIVERED }], 'ses_s3', null, undefined, a);
    db.prepare(`UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = 'test-project:1'`).run();
    addEntry(43, { title: 'Auth constraint v3', content: 'Tokens expire after 5 minutes.', priority: 'ARCHIVE', supersedesSeq: 42 });
    db.prepare(`UPDATE state_entries SET invalid_at = datetime('now'), epistemic_status = 'superseded' WHERE entry_id = 'test-project:42'`).run();
    await prepare(handler, 'ses_s3');
    const notice = oc.notices('ses_s3', 'event')[0];
    expect(notice.text).toContain('test-project:1: Auth constraint — superseded by test-project:43.');
    expect(notice.text).toContain('test-project:42: Auth constraint v2 — superseded by test-project:43.');
    const forKey = logRows('ses_s3').filter(r => r.notice_key === notice.key);
    expect(forKey.filter(r => r.state_entry_id === entryRowId(43))).toHaveLength(1);
    expect(forKey.map(r => r.state_entry_id).sort((x, y) => x - y))
      .toEqual([entryRowId(1), entryRowId(42), entryRowId(43)].sort((x, y) => x - y));
  });
});

describe('CP-stm-078 review M7 — session-once work and the first selection', () => {
  test('a second hook waits for maintenance; one selection; the backup follows it, once', async () => {
    oc.createSession('ses_m7');
    oc.user('ses_m7', 'Earlier work');
    const handler = makeHandler();
    const internals = handler as unknown as Internals;
    const events: string[] = [];
    const keyedRows = () => logRows('ses_m7').filter(r => r.notice_key !== null).length;
    let releaseMaintenance!: () => void;
    const maintenanceGate = new Promise<void>(resolve => { releaseMaintenance = resolve; });
    internals.runStartupMaintenance = async () => {
      events.push(`maintenance-start:${keyedRows()}`);
      await maintenanceGate;
      events.push(`maintenance-end:${keyedRows()}`);
    };
    let backups = 0;
    internals.runStartupBackup = async () => {
      backups += 1;
      events.push(`backup:${keyedRows() > 0 ? 'after-selection' : 'before-selection'}`);
    };

    const admission = admit(handler, 'ses_m7', 'Review the authentication design', { save: false });
    for (let i = 0; i < 500 && events.length === 0; i++) await Bun.sleep(1);
    const preparation = prepare(handler, 'ses_m7');
    await Bun.sleep(5);
    expect(keyedRows()).toBe(0); // nothing selected while maintenance runs
    releaseMaintenance();
    const [admitted] = await Promise.all([admission, preparation]);

    expect(events).toEqual(['maintenance-start:0', 'maintenance-end:0', 'backup:after-selection']);
    expect(admitted.notices.map(n => n.key)).toEqual(startKeysOf('ses_m7'));
    await prepare(handler, 'ses_m7');
    expect(backups).toBe(1);
  });
});

describe('CP-stm-078 review C1/S1c — compaction order and real fork remapping', () => {
  test('a summary placed before its parent is not a completed compaction, as in OpenCode\'s filter', () => {
    oc.createSession('ses_c1');
    oc.storeNotice('ses_c1', { producer: 'sams', key: 'start:1000:a', text: 'block', kind: 'context' });
    oc.user('ses_c1', 'work');
    const compactionId = 'msg_c1_compaction';
    oc.insert('ses_c1', { role: 'assistant', agent: 'compaction', parentID: compactionId, summary: true, finish: 'stop' }, [{ type: 'text', text: 'Summary' }]);
    oc.insert('ses_c1', { id: compactionId, role: 'user', agent: 'build' }, [{ type: 'compaction', auto: false }]);
    const view = readHistoryView(oc.db, 'ses_c1');
    expect(view.presence.epochId).toBe('none');
    expect(view.presence.present).toBe(true);
    expect(oc.modelView('ses_c1')).toHaveLength(oc.view('ses_c1').length);
  });

  test('a fork taken before a source compaction holds the copied start; the source gets a fresh one', async () => {
    const { handler, startKey } = await startedSession('ses_fs');
    oc.user('ses_fs', 'More work');
    oc.assistant('ses_fs', 'Done');
    const { compactionId } = oc.compact('ses_fs');
    sessionManager.markCompactionCompleted('ses_fs');
    const map = oc.fork('ses_fs', 'ses_fs_fork', compactionId);
    await handler.handleSessionForked({ sourceSessionID: 'ses_fs', targetSessionID: 'ses_fs_fork', messageIDMap: map });
    const forkStart = logRows('ses_fs_fork').filter(r => r.notice_key === startKey);
    expect(forkStart.length).toBeGreaterThan(0);
    expect(forkStart.every(r => r.still_in_context === 1)).toBe(true);
    await prepare(handler, 'ses_fs_fork');
    expect(oc.storeCalls.filter(c => c.sessionID === 'ses_fs_fork' && c.kind === 'context')).toHaveLength(0);

    await prepare(handler, 'ses_fs');
    expect(logRows('ses_fs').filter(r => r.notice_key === startKey).every(r => r.still_in_context === 0 && r.carrier_saved === 1)).toBe(true);
    expect(oc.storeCalls.filter(c => c.sessionID === 'ses_fs' && c.kind === 'context')).toHaveLength(1);
  });

  test('a whole fork of a compacted session keeps its retained tail in view (remapped tail and parent)', async () => {
    const { handler } = await startedSession('ses_ft');
    addEntry(44, { title: 'Before tail', content: 'Before tail v1', priority: 'ARCHIVE', type: 'observation' });
    addEntry(45, { title: 'In tail', content: 'In tail v1', priority: 'ARCHIVE', type: 'observation' });
    oc.user('ses_ft', 'Fetch the first');
    const a1 = oc.assistant('ses_ft', 'Retrieving');
    logMode3Retrievals(db, [{ entry_id: 'test-project:44', content: 'Before tail v1', ...DELIVERED }], 'ses_ft', null, undefined, a1);
    const u2 = oc.user('ses_ft', 'Fetch the second');
    const a2 = oc.assistant('ses_ft', 'Retrieving');
    logMode3Retrievals(db, [{ entry_id: 'test-project:45', content: 'In tail v1', ...DELIVERED }], 'ses_ft', null, undefined, a2);
    oc.compact('ses_ft', { tailStartId: u2 });
    const map = oc.fork('ses_ft', 'ses_ft_fork');
    await handler.handleSessionForked({ sourceSessionID: 'ses_ft', targetSessionID: 'ses_ft_fork', messageIDMap: map });
    const forkRows = logRows('ses_ft_fork');
    expect(forkRows.find(r => r.carrier_message_id === map[a1])!.still_in_context).toBe(0);
    expect(forkRows.find(r => r.carrier_message_id === map[a2])!.still_in_context).toBe(1);
    expect(oc.modelView('ses_ft_fork').map(m => m.info.id)).toContain(map[a2]);
    expect(oc.modelView('ses_ft_fork').map(m => m.info.id)).not.toContain(map[a1]);
  });

  test('two revisions of one entry keep their order in the fork; nothing is re-reported', async () => {
    const { handler, startKey } = await startedSession('ses_rev');
    oc.user('ses_rev', 'Next');
    editEntry(1, 'Tokens expire after 18 minutes.');
    await prepare(handler, 'ses_rev');
    expect(eventNotices('ses_rev')).toHaveLength(1);
    const map = oc.fork('ses_rev', 'ses_rev_fork');
    await handler.handleSessionForked({ sourceSessionID: 'ses_rev', targetSessionID: 'ses_rev_fork', messageIDMap: map });
    const entry1 = logRows('ses_rev_fork').filter(r => r.state_entry_id === entryRowId(1));
    expect(entry1.map(r => (r.notice_key === startKey ? 'start' : 'notice'))).toEqual(['start', 'notice']);
    await prepare(handler, 'ses_rev_fork');
    expect(eventNotices('ses_rev_fork')).toHaveLength(1); // the copied notice only
  });
});

describe('CP-stm-078 §8.5/§8.11 — further contrasts', () => {
  for (const heldOlder of [true, false]) {
    test(`one list, oldest change first across held and critical entries (${heldOlder ? 'held change older' : 'critical change older'})`, async () => {
      const { handler } = await startedSession('ses_ord');
      const now = Date.now();
      const [heldAt, criticalAt] = heldOlder ? [now + 2000, now + 6000] : [now + 6000, now + 2000];
      db.prepare('UPDATE state_entries SET content = ?, content_hash = ?, version = version + 1, modified_at = ? WHERE entry_id = ?')
        .run('Tokens expire after 45 minutes.', computeContentHash('Tokens expire after 45 minutes.'), toStoredUtcSecond(heldAt), 'test-project:1');
      addEntry(47, { title: 'Ordering rule', content: 'Ordering rule text', priority: 'ARCHIVE', foundational: 1, modifiedAt: toStoredUtcSecond(criticalAt) });
      await prepare(handler, 'ses_ord');
      const text = eventNotices('ses_ord')[0];
      const held = text.indexOf('test-project:1: Auth constraint');
      const critical = text.indexOf('test-project:47: Ordering rule');
      expect(held).toBeGreaterThan(-1);
      expect(critical).toBeGreaterThan(-1);
      expect(held < critical).toBe(heldOlder);
    });
  }

  test('an over-long first line is still sent; the rest wait for the next preparation', async () => {
    const handler = makeHandler(sessionManager, { resolvedConfig: { ...CONFIG_DEFAULTS, activation_notification_budget: 100 } });
    await startedSession('ses_long', handler);
    addEntry(48, { title: 'L'.repeat(800), content: 'Long rule', priority: 'ARCHIVE', foundational: 1, modifiedAt: null });
    addEntry(49, { title: 'Short rule', content: 'Short', priority: 'ARCHIVE', foundational: 1, modifiedAt: null });
    await prepare(handler, 'ses_long');
    const first = eventNotices('ses_long')[0];
    expect(first).toContain('entries="1"');
    expect(first).toContain('test-project:48:');
    expect(first).toContain('(1 more changes follow in a later notice.)');
    await prepare(handler, 'ses_long');
    expect(eventNotices('ses_long')[1]).toContain('test-project:49: Short rule');
  });

  for (const editedDuringStore of [true, false]) {
    test(`a held entry edited while its change notice is being stored is reported next time (${editedDuringStore ? 'edited' : 'control'})`, async () => {
      const { handler } = await startedSession('ses_win');
      editEntry(1, 'Tokens expire after 16 minutes.');
      const release = holdStores();
      const preparation = prepare(handler, 'ses_win');
      await untilStoreWaiting();
      if (editedDuringStore) editEntry(1, 'Tokens expire after 17 minutes.');
      release();
      await preparation;
      expect(eventNotices('ses_win')).toHaveLength(1);
      await prepare(handler, 'ses_win');
      expect(eventNotices('ses_win')).toHaveLength(editedDuringStore ? 2 : 1);
    });
  }

  test('hook switch off: no start, no notice, no fork copy', async () => {
    const { handler, startKey } = await startedSession('ses_off_src');
    const off = makeHandler(sessionManager, { hookEnabled: false });
    oc.createSession('ses_off');
    const admitted = await admit(off, 'ses_off', 'Review the authentication design');
    expect(admitted.notices).toHaveLength(0);
    editEntry(1, 'Tokens expire after 19 minutes.');
    await prepare(off, 'ses_off_src');
    expect(eventNotices('ses_off_src')).toHaveLength(0);
    const map = oc.fork('ses_off_src', 'ses_off_fork');
    await off.handleSessionForked({ sourceSessionID: 'ses_off_src', targetSessionID: 'ses_off_fork', messageIDMap: map });
    expect(logRows('ses_off_fork')).toHaveLength(0);
    // Control: the enabled handler copies the start's rows.
    await handler.handleSessionForked({ sourceSessionID: 'ses_off_src', targetSessionID: 'ses_off_fork', messageIDMap: map });
    expect(logRows('ses_off_fork').some(r => r.notice_key === startKey)).toBe(true);
  });

  test('a fork while the project is not adopted copies nothing', async () => {
    const { handler } = await startedSession('ses_na_src');
    db.prepare(`UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'`).run();
    const map = oc.fork('ses_na_src', 'ses_na_fork');
    await handler.handleSessionForked({ sourceSessionID: 'ses_na_src', targetSessionID: 'ses_na_fork', messageIDMap: map });
    expect(logRows('ses_na_fork')).toHaveLength(0);
  });

  test('an unidentified subagent admission fails closed: no start', async () => {
    oc.createSession('ses_sub');
    db.prepare(`INSERT INTO sessions (id, started_at, last_activity_at, session_index, parent_session_id)
                VALUES ('ses_sub', datetime('now'), datetime('now'), 26, 'ses_parent')`).run();
    const handler = makeHandler();
    const unidentified = await admit(handler, 'ses_sub', 'Delegated task text', { agent: '' });
    expect(unidentified.notices).toHaveLength(0);
    expect(logRows('ses_sub')).toHaveLength(0);
    // Control: the same subagent with its identity gets a start.
    const identified = await admit(handler, 'ses_sub', 'Delegated task text', { agent: 'associate-opus' });
    expect(identified.notices).toHaveLength(1);
  });
});

// ─── GPT-6.1 closure check: R1 (history changes while SAMS awaits), R3, necessary contrasts ───

describe('CP-stm-078 review R1 — a removal while SAMS awaits a selection or a store', () => {
  /** A started session, then a completed native compaction and a user message after it. */
  async function compactedSession(sid: string, handler: MessageHandler): Promise<string> {
    await startedSession(sid, handler);
    oc.user(sid, 'More work');
    oc.assistant(sid, 'Done');
    const { compactionId } = oc.compact(sid);
    sessionManager.markCompactionCompleted(sid);
    oc.user(sid, 'Continue after compaction');
    return compactionId;
  }

  for (const removal of [true, false]) {
    test(`selection overtaken by undo of the compaction: nothing stored and no stale epoch (${removal ? 'removal' : 'control'})`, async () => {
      const sid = removal ? 'ses_r1a' : 'ses_r1a_ctl';
      const gated = gatedEmbedding();
      const handler = makeHandler(sessionManager, { embeddingProvider: gated.provider });
      const compactionId = await compactedSession(sid, handler);
      const release = gated.hold();
      const preparation = prepare(handler, sid); // a start is due: H2 selection waits on the embedding
      await until(() => gated.waiting() === 1, 'H2 selection embedding');
      if (removal) {
        oc.undoFrom(sid, compactionId); // the earlier start is current again
        sessionManager.markHistoryRemoval(sid);
        const admitted = await admit(handler, sid, 'A new message after the undo');
        expect(admitted.notices).toHaveLength(0);
      }
      release();
      await preparation;
      expect(startKeysOf(sid)).toHaveLength(removal ? 0 : 1);
      expect(oc.notices(sid, 'context')).toHaveLength(removal ? 1 : 2);
      if (removal) {
        // The obsolete selection's rows never count, and no epoch of the removed compaction is cached.
        const obsolete = logRows(sid).filter(r => r.notice_key?.startsWith('start:') && !oc.notices(sid, 'context').some(n => n.key === r.notice_key));
        expect(obsolete.length).toBeGreaterThan(0);
        expect(obsolete.every(r => r.still_in_context === 0 && r.carrier_saved === 0)).toBe(true);
        editEntry(1, 'Tokens expire after 21 minutes.');
        await prepare(handler, sid);
        expect(oc.notices(sid, 'event').map(n => n.key.split(':').slice(0, 2).join(':'))).toEqual(['changes:none']);
      }
    });
  }

  for (const removal of [true, false]) {
    test(`writer answers after undo removed its start: flags left to reconciliation (${removal ? 'removal' : 'control'})`, async () => {
      const sid = removal ? 'ses_r1b' : 'ses_r1b_ctl';
      const handler = makeHandler();
      const compactionId = await compactedSession(sid, handler);
      const release = holdSettlement();
      const preparation = prepare(handler, sid);
      await untilStoreSettling(); // the start is written; its "stored" answer is held
      const key = startKeysOf(sid)[0];
      if (removal) {
        oc.undoFrom(sid, compactionId); // removes the compaction and the start just written
        sessionManager.markHistoryRemoval(sid);
        expect((await admit(handler, sid, 'A new message after the undo')).notices).toHaveLength(0);
      }
      release();
      await preparation;
      const flags = () => logRows(sid).filter(r => r.notice_key === key).map(r => [r.still_in_context, r.carrier_saved]);
      expect(flags().length).toBeGreaterThan(0);
      const expected = removal ? [0, 0] : [1, 1];
      expect(flags().every(([s, c]) => s === expected[0] && c === expected[1])).toBe(true);
      await prepare(handler, sid);
      expect(flags().every(([s, c]) => s === expected[0] && c === expected[1])).toBe(true);
      expect(startKeysOf(sid)).toEqual([key]);
    });
  }

  for (const removal of [true, false]) {
    test(`a change notice removed before its answer is not acknowledged; it is reported again (${removal ? 'removal' : 'control'})`, async () => {
      const sid = removal ? 'ses_r1c' : 'ses_r1c_ctl';
      const { handler } = await startedSession(sid);
      const next = oc.user(sid, 'Next');
      editEntry(1, 'Tokens expire after 22 minutes.');
      const release = holdSettlement();
      const preparation = prepare(handler, sid);
      await untilStoreSettling();
      const key = oc.storeRequests.filter(r => r.sessionID === sid && r.kind === 'event')[0].key;
      if (removal) {
        oc.undoFrom(sid, next); // removes the turn and the notice stored after it
        sessionManager.markHistoryRemoval(sid);
      }
      release();
      await preparation;
      expect(logRows(sid).filter(r => r.notice_key === key)).toHaveLength(removal ? 0 : 1);
      await prepare(handler, sid);
      expect(eventNotices(sid)).toHaveLength(1);
      expect(eventNotices(sid)[0]).toContain('test-project:1: Auth constraint — updated.');
      expect(logRows(sid).filter(r => r.notice_key === key && r.still_in_context === 1 && r.carrier_saved === 1)).toHaveLength(1);
    });
  }

  test('a selection overtaken by undo is not shared: a start still due is selected afresh', async () => {
    const sid = 'ses_r1d';
    oc.createSession(sid);
    oc.user(sid, 'Earlier work before SAMS stored starts');
    const answer = oc.assistant(sid, 'Earlier answer.');
    const gated = gatedEmbedding();
    const handler = makeHandler(sessionManager, { embeddingProvider: gated.provider });
    const release = gated.hold();
    const preparation = prepare(handler, sid);
    await until(() => gated.waiting() === 1, 'H2 selection embedding');
    oc.undoFrom(sid, answer);
    sessionManager.markHistoryRemoval(sid);
    const admission = admit(handler, sid, 'Continue the review');
    await until(() => gated.waiting() === 2, 'admission selection embedding');
    release();
    const [admitted] = await Promise.all([admission, preparation]);
    expect(startKeysOf(sid)).toEqual([]); // the overtaken selection is never stored
    expect(admitted.notices).toHaveLength(1);
    const keys = [...new Set(logRows(sid).map(r => r.notice_key).filter((k): k is string => k !== null))];
    expect(keys).toHaveLength(2);
    await prepare(handler, sid);
    for (const key of keys) {
      const fresh = key === admitted.notices[0].key;
      expect(logRows(sid).filter(r => r.notice_key === key).every(r => r.still_in_context === (fresh ? 1 : 0))).toBe(true);
    }
    expect(oc.notices(sid, 'context')).toHaveLength(1);
  });
});

describe('CP-stm-078 review R4 — a start write in flight when a removal is recorded', () => {
  // H2 has selected start A and requested its write; before the write lands, cleanup removes an
  // unrelated answer (no SAMS start removed) and an admission arrives. The admission must supply
  // A's key again, not select a second start: a requested write cannot be withdrawn.
  for (const removal of [true, false]) {
    for (const order of ['writer lands first', 'admission saved first'] as const) {
      test(`${order} (${removal ? 'removal' : 'control'}): one start, one selection`, async () => {
        const sid = `ses_r4_${removal ? 'rm' : 'ctl'}_${order === 'writer lands first' ? 'w' : 'a'}`;
        oc.createSession(sid);
        oc.user(sid, 'Earlier work before SAMS stored starts');
        const answer = oc.assistant(sid, 'Earlier answer.');
        const handler = makeHandler();
        const release = holdStores();
        const preparation = prepare(handler, sid); // H2: start A due, its write held before it lands
        await untilStoreWaiting();
        const [writeKey] = startKeysOf(sid);
        if (removal) {
          oc.undoFrom(sid, answer);
          sessionManager.markHistoryRemoval(sid);
        }
        const admitted = await admit(handler, sid, 'Continue the review', { save: order === 'admission saved first' });
        expect(admitted.notices.map(n => n.key)).toEqual([writeKey]);
        release();
        await preparation;
        if (order === 'writer lands first') {
          // OpenCode now saves the admission; its copy of the key is skipped.
          expect(oc.storeNotice(sid, admitted.notices[0])).toBe('existing');
          oc.insert(sid, { id: admitted.id, role: 'user', agent: 'build' }, [{ type: 'text', text: 'Continue the review' }]);
        }
        expect(oc.storeCalls.filter(c => c.kind === 'context').map(c => c.result))
          .toEqual([order === 'writer lands first' ? 'stored' : 'existing']);
        expect(oc.notices(sid, 'context').map(n => n.key)).toEqual([writeKey]);
        // No second selection: every keyed row belongs to A.
        const keys = new Set(logRows(sid).map(r => r.notice_key).filter((k): k is string => k !== null));
        expect([...keys]).toEqual([writeKey]);
        // The next preparation finds A, holds its rows and stores nothing more.
        await prepare(handler, sid);
        expect(oc.storeCalls.filter(c => c.kind === 'context')).toHaveLength(1);
        expect(logRows(sid).filter(r => r.notice_key === writeKey).every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);
      });
    }
  }

  // Closure check of b0aeafb: an admission saves the in-flight key first; another admission sees
  // that copy; undo then removes it before the queued H2 request has run. Seeing the key did not
  // mean the request had run, so it must still hold back a different start.
  for (const removal of [true, false]) {
    test(`admission copy seen, then undone before the queued write runs (${removal ? 'removal' : 'control'}): one start`, async () => {
      const sid = `ses_r4b_${removal ? 'rm' : 'ctl'}`;
      oc.createSession(sid);
      const earlier = oc.user(sid, 'Earlier work before SAMS stored starts');
      oc.assistant(sid, 'Earlier answer.');
      const handler = makeHandler();
      const release = holdStores();
      const preparation = prepare(handler, sid); // H2 requests start A; its write waits
      await untilStoreWaiting();
      const [writeKey] = startKeysOf(sid);
      const first = await admit(handler, sid, 'Continue the review'); // saves A's key and text
      expect(first.notices.map(n => n.key)).toEqual([writeKey]);
      const second = await admit(handler, sid, 'And the deadline'); // reads stored history: A present
      expect(second.notices).toHaveLength(0);
      if (removal) {
        oc.undoFrom(sid, earlier); // cleanup from an earlier user message removes A
        sessionManager.markHistoryRemoval(sid);
      }
      const third = await admit(handler, sid, 'Start again');
      expect(third.notices.map(n => n.key)).toEqual(removal ? [writeKey] : []);
      release();
      await preparation;
      expect(oc.storeCalls.filter(c => c.kind === 'context').map(c => c.result)).toEqual(['existing']);
      expect(oc.notices(sid, 'context').map(n => n.key)).toEqual([writeKey]);
      const keys = new Set(logRows(sid).map(r => r.notice_key).filter((k): k is string => k !== null));
      expect([...keys]).toEqual([writeKey]);
      await prepare(handler, sid);
      expect(oc.notices(sid, 'context').map(n => n.key)).toEqual([writeKey]);
      expect(logRows(sid).filter(r => r.notice_key === writeKey).every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);
    });
  }

  test('a refused write leaves its start pending: the next admission supplies the same key', async () => {
    const sid = 'ses_r4_refused';
    oc.createSession(sid);
    oc.user(sid, 'Earlier work before SAMS stored starts');
    oc.assistant(sid, 'Earlier answer.');
    const handler = makeHandler();
    oc.storeMode = 'refuse';
    await prepare(handler, sid);
    oc.storeMode = 'store';
    const [writeKey] = startKeysOf(sid);
    const admitted = await admit(handler, sid, 'Continue the review');
    expect(admitted.notices.map(n => n.key)).toEqual([writeKey]);
    expect(oc.notices(sid, 'context').map(n => n.key)).toEqual([writeKey]);
  });
});

describe('CP-stm-078 review R3 — retry policy with a changed membership (same caller message ID)', () => {
  test('a hot retry re-supplies the pending start (first membership); a restarted process selects anew', async () => {
    oc.createSession('ses_hot');
    oc.createSession('ses_cold');
    const hotHandler = makeHandler();
    const hotFirst = await admit(hotHandler, 'ses_hot', 'Review the authentication design', { save: false, id: 'msg_fixed_hot' });
    const coldFirst = await admit(makeHandler(new SessionManager()), 'ses_cold', 'Review the authentication design', { save: false, id: 'msg_fixed_cold' });
    // Membership changes before the retries: entry 2 leaves the selection, entry 66 joins it.
    db.prepare(`UPDATE state_entries SET injection_priority = 'ARCHIVE' WHERE entry_id = 'test-project:2'`).run();
    addEntry(66, { title: 'Membership B rule', content: 'Membership B content.' });

    const hot = await admit(hotHandler, 'ses_hot', 'A different prompt about deadlines', { id: 'msg_fixed_hot' });
    const coldHandler = makeHandler(new SessionManager());
    const cold = await admit(coldHandler, 'ses_cold', 'A different prompt about deadlines', { id: 'msg_fixed_cold' });

    expect(hot.notices.map(n => n.key)).toEqual([hotFirst.notices[0].key]);
    expect(hot.notices[0].text).toContain('Review deadline 2026-10-01');
    expect(hot.notices[0].text).not.toContain('Membership B content');
    expect(cold.notices[0].key).not.toBe(coldFirst.notices[0].key);
    expect(cold.notices[0].text).toContain('Membership B content');
    expect(cold.notices[0].text).not.toContain('Review deadline 2026-10-01');

    await prepare(hotHandler, 'ses_hot');
    await prepare(coldHandler, 'ses_cold');
    const flags = (sid: string, key: string) => logRows(sid).filter(r => r.notice_key === key).map(r => `${r.still_in_context}/${r.carrier_saved}`);
    expect(new Set(flags('ses_hot', hotFirst.notices[0].key))).toEqual(new Set(['1/1']));
    expect(new Set(flags('ses_cold', coldFirst.notices[0].key))).toEqual(new Set(['0/0']));
    expect(new Set(flags('ses_cold', cold.notices[0].key))).toEqual(new Set(['1/1']));
  });
});

describe('CP-stm-078 — contrasts named necessary by the closure check', () => {
  for (const carried of [true, false]) {
    test(`§8.2 a critical change while closed after a compaction: the fresh block ${carried ? 'carries it → no notice' : 'omits it → reported once'}`, async () => {
      const sid = carried ? 'ses_cc_carry' : 'ses_cc_omit';
      if (!carried) addEntry(62, { title: 'Closed rule', content: 'Closed rule v1', priority: 'ARCHIVE', foundational: 1 });
      await startedSession(sid);
      oc.user(sid, 'More work');
      oc.compact(sid); // completed while no process watched
      if (carried) editEntry(1, 'Tokens expire after 23 minutes.');
      else editEntry(62, 'Closed rule v2');
      const resumed = makeHandler(new SessionManager());
      await prepare(resumed, sid); // stores the fresh start
      expect(startKeysOf(sid)).toHaveLength(1);
      await prepare(resumed, sid);
      await prepare(resumed, sid);
      const events = eventNotices(sid);
      expect(events).toHaveLength(carried ? 0 : 1);
      if (!carried) expect(events[0]).toContain('test-project:62: Closed rule — new or changed critical entry');
    });
  }

  for (const inTail of [true, false]) {
    test(`§8.2 a retrieval of A ${inTail ? 'in' : 'outside'} the retained tail while a hidden, still-saved notice told B`, async () => {
      const sid = inTail ? 'ses_ab_tail' : 'ses_ab_out';
      const { handler } = await startedSession(sid);
      addEntry(63, { title: 'Tail note', content: 'Tail note A', priority: 'ARCHIVE', type: 'observation' });
      oc.user(sid, 'Earlier turn');
      const told = 'changes:none:constructed-b';
      oc.storeNotice(sid, { producer: 'sams', key: told, text: 'test-project:63 updated', kind: 'event' });
      const u1 = oc.user(sid, 'Fetch the tail note');
      const a1 = oc.assistant(sid, 'Retrieving');
      // Constructed ledger: the retrieval row (A) precedes, by row ID, the row of the notice that told B.
      logMode3Retrievals(db, [{ entry_id: 'test-project:63', content: 'Tail note A', ...DELIVERED }], sid, null, undefined, a1);
      editEntry(63, 'Tail note B');
      db.prepare(`INSERT INTO injection_log (session_id, state_entry_id, injection_type, content_hash, still_in_context,
                    notice_key, observed_revision, carrier_saved) VALUES (?, ?, 'refresh', ?, 1, ?, ?, 1)`)
        .run(sid, entryRowId(63), computeContentHash('Tail note B'), told, computeObservedRevision('Tail note B', 'asserted', null));
      oc.compact(sid, inTail ? { tailStartId: u1 } : {});
      sessionManager.markCompactionCompleted(sid);
      await prepare(handler, sid); // fresh start; the telling notice is hidden but saved
      const toldRow = logRows(sid).find(r => r.notice_key === told)!;
      expect([toldRow.still_in_context, toldRow.carrier_saved]).toEqual([0, 1]);
      await prepare(handler, sid);
      const events = eventNotices(sid).filter(t => t.includes('Tail note —'));
      expect(events).toHaveLength(inTail ? 1 : 0); // told does not silence what the model still holds
      if (inTail) expect(events[0]).toContain('test-project:63: Tail note — updated.');
    });
  }

  test('§8.4 a critical entry changed A → B → A while unheld after each notice: each change is reported', async () => {
    const { handler } = await startedSession('ses_aba_unheld');
    addEntry(65, { title: 'Hidden flip', content: 'Rule A', priority: 'ARCHIVE', foundational: 1, modifiedAt: null });
    const flips = () => eventNotices('ses_aba_unheld').filter(t => t.includes('test-project:65: Hidden flip'));
    const compactAway = async () => {
      oc.user('ses_aba_unheld', 'Keep going');
      oc.compact('ses_aba_unheld');
      sessionManager.markCompactionCompleted('ses_aba_unheld');
      await prepare(handler, 'ses_aba_unheld'); // fresh start; the notice is hidden but still saved
      await prepare(handler, 'ses_aba_unheld');
    };
    await prepare(handler, 'ses_aba_unheld');
    expect(flips()).toHaveLength(1);
    await compactAway();
    expect(flips()).toHaveLength(1);
    editEntry(65, 'Rule B');
    await prepare(handler, 'ses_aba_unheld');
    expect(flips()).toHaveLength(2);
    await compactAway();
    expect(flips()).toHaveLength(2);
    // Every row of the entry is now unheld; the latest told revision is B, an earlier one A.
    expect(logRows('ses_aba_unheld').filter(r => r.state_entry_id === entryRowId(65)).every(r => r.still_in_context === 0)).toBe(true);
    editEntry(65, 'Rule A');
    await prepare(handler, 'ses_aba_unheld');
    expect(flips()).toHaveLength(3);
  });

  test('§8.12 candidates exist but none fit the budget: a complete block with no entries is still stored', async () => {
    db.exec('DELETE FROM state_entries');
    addEntry(64, { title: 'Large note', content: 'Large note body. '.repeat(40), priority: 'SEARCH_AVAILABLE', type: 'observation' });
    const handler = makeHandler(sessionManager, { resolvedConfig: { ...CONFIG_DEFAULTS, injection_max_tokens: 1 } });
    oc.createSession('ses_nofit');
    const admitted = await admit(handler, 'ses_nofit', 'Review the large note');
    expect(admitted.notices).toHaveLength(1);
    expect(admitted.notices[0].text).toMatch(/^<sams:state project="Test Project" selected="\d{4}-\d{2}-\d{2}T[^\"]*Z">\n/);
    expect(admitted.notices[0].text).not.toContain('<entry id=');
    expect(admitted.notices[0].text).toContain('</sams:state>');
    await prepare(handler, 'ses_nofit');
    expect((await admit(handler, 'ses_nofit', 'Another message')).notices).toHaveLength(0);
    expect(oc.notices('ses_nofit', 'context')).toHaveLength(1);
  });
});

describe('CP-ocp-048 F1 — a native compaction whose kept tail starts at a stored notice', () => {
  // F1 (host agent/cp048-chronology): a turn begins at the stored notices immediately before its
  // user message, so `tail_start_id` can name SAMS's own admission start. The control is the
  // pre-F1 shape, a tail starting at that turn's user message.
  for (const atNotice of [true, false]) {
    test(`tail starting at ${atNotice ? "the turn's admission start (F1)" : 'its user message (control)'}: the old start's rows are ${atNotice ? 'held' : 'not held'}; one fresh start; helpers unaffected`, async () => {
      const sid = atNotice ? 'ses_f1_notice' : 'ses_f1_user';
      const { handler, startKey, admittedId } = await startedSession(sid);
      const firstStart = oc.notices(sid, 'context')[0];
      expect(firstStart.key).toBe(startKey);
      expect((await admit(handler, sid, 'Second question about the deadline')).notices).toHaveLength(0);
      await prepare(handler, sid);
      oc.assistant(sid, 'Answered.');

      oc.compact(sid, { tailStartId: atNotice ? firstStart.id : admittedId });
      sessionManager.markCompactionCompleted(sid);
      const { before, output } = await prepare(handler, sid);
      // What OpenCode sends: compaction, summary, then the kept tail from its first record.
      expect(before[2].info.id).toBe(atNotice ? firstStart.id : admittedId);
      expect(unchanged(before, output)).toBe(true);

      const starts = oc.notices(sid, 'context');
      expect(starts).toHaveLength(2); // one fresh start: a start in the kept tail does not cancel it
      expect(oc.storeCalls.filter(c => c.kind === 'context' && c.sessionID === sid)).toHaveLength(1);
      const oldRows = logRows(sid).filter(r => r.notice_key === startKey);
      expect(oldRows.length).toBeGreaterThan(0);
      expect(oldRows.every(r => r.still_in_context === (atNotice ? 1 : 0) && r.carrier_saved === 1)).toBe(true);
      const freshRows = logRows(sid).filter(r => r.notice_key === starts[1].key);
      expect(freshRows.length).toBeGreaterThan(0);
      expect(freshRows.every(r => r.still_in_context === 1 && r.carrier_saved === 1)).toBe(true);

      // Nothing further: no reselection, no notice, and the leading notice is not a user turn.
      await prepare(handler, sid);
      expect((await admit(handler, sid, 'Third question about tokens')).notices).toHaveLength(0);
      await prepare(handler, sid);
      expect(oc.notices(sid)).toHaveLength(2);
    });
  }
});

describe("CP-stm-089 §8 test 12 - an old build's saved cue line survives replay; a new selection renders C4", () => {
  test('a start saved with an old "source changed" line keeps it on replay and resume; a new selection does not', async () => {
    // A standing limit whose source was revised in place after the check (the old content cue) and, in the second
    // round, disputed after it (the C4 status cue).
    addEntry(40, { title: 'Cited source', content: 'The source claim.', type: 'decision', priority: 'SEARCH_AVAILABLE' });
    addEntry(3, { title: 'A standing limit', content: '[test-project:40 · checked 2026-01-02T00:00Z]\nThe limit rule.' });
    db.prepare(`UPDATE state_entries SET section = 'standing-decisions' WHERE entry_id = 'test-project:3'`).run();
    editEntry(40, 'The source claim, reworded in place.');

    const { handler } = await startedSession('ses_old');
    const [start] = oc.notices('ses_old', 'context');
    expect(start.text).toContain('The limit rule.');
    expect(start.text).not.toContain('source changed after its check time');
    expect(start.text).not.toMatch(/Source check: [^\n]*40 /);
    // Stand in for a start an old build saved: the same record carrying the old cue line.
    const oldLine = 'Source check: test-project:40 — source changed after its check time';
    const oldText = start.text.replace('<entry id="test-project:3">', `${oldLine}\n<entry id="test-project:3">`);
    expect(oldText).not.toBe(start.text);
    oc.db.prepare(`UPDATE part SET data = json_set(data, '$.text', ?) WHERE message_id = ?`).run(oldText, start.id);

    // Ordinary replay in the same process, then resume in a new one: the saved text is reused, never reselected.
    for (const replayer of [handler, makeHandler(new SessionManager())]) {
      const callsBefore = oc.storeCalls.length;
      const { before, output } = await prepare(replayer, 'ses_old');
      expect(unchanged(before, output)).toBe(true);
      expect(oc.storeCalls).toHaveLength(callsBefore);
      expect(JSON.stringify(output.messages)).toContain(oldLine);
    }
    expect(oc.notices('ses_old', 'context')).toHaveLength(1);

    // A new selection on this build: no content cue; a later status change renders the C4 form.
    await startedSession('ses_new_a');
    expect(oc.notices('ses_new_a', 'context')[0].text).not.toContain('source changed after its check time');
    const source = entryRowId(40);
    db.prepare(`UPDATE state_entries SET epistemic_status = 'disputed' WHERE id = ?`).run(source);
    db.prepare(`INSERT INTO state_history(state_entry_id,sequence_number,field_changed,old_value,new_value,actor_type,change_reason)
      VALUES (?,99,'epistemic_status','asserted','disputed','agent','status fixture')`).run(source);
    await startedSession('ses_new_b');
    const fresh = oc.notices('ses_new_b', 'context')[0].text;
    expect(fresh).toMatch(/Source check: [^\n]*40 — source became disputed after its check time/);
    expect(fresh).not.toContain('source changed after its check time');
  });
});

describe('CP-stm-094 A8 - federation fault event: once per instance, adopted ordinary primary only', () => {
  const FAULT_TEXT = [
    'SAMS federation connection is unavailable in this window.',
    'Workspace: C:/old/workspace',
    'Selected by: environment variable SAMS_WORKSPACE_ROOT',
    'Reason: Workspace directory does not exist',
    'Local project state remains available. No other federation was selected.',
    'Correct the setting or restore/mount an accessible workspace directory, then restart this window.',
  ].join('\n');
  const current = (fault: { text: string | null }, calls?: { n: number }) => () => {
    if (calls) calls.n += 1;
    return fault.text ? { key: 'federation:test-instance:root', text: fault.text } : null;
  };
  const faultEvents = (sid: string) => eventNotices(sid).filter(t => t.includes('federation connection is unavailable'));

  test('notice host: stored once as an event notice with the recovery line; later preparations add nothing', async () => {
    const handler = makeHandler(sessionManager, { federationFault: current({ text: FAULT_TEXT }) });
    await startedSession('ses_fed_once', handler);
    expect(faultEvents('ses_fed_once')).toHaveLength(1);
    expect(faultEvents('ses_fed_once')[0]).toContain('Correct the setting or restore/mount');
    await prepare(handler, 'ses_fed_once');
    await startedSession('ses_fed_second', handler);
    expect(faultEvents('ses_fed_once')).toHaveLength(1);
    expect(faultEvents('ses_fed_second')).toHaveLength(0);
    // A new initialized instance reports again.
    await startedSession('ses_fed_new_instance', makeHandler(new SessionManager(), { federationFault: current({ text: FAULT_TEXT }) }));
    expect(faultEvents('ses_fed_new_instance')).toHaveLength(1);
  });

  test('a refused store is not reported and stays pending for the next opportunity', async () => {
    const handler = makeHandler(sessionManager, { federationFault: current({ text: FAULT_TEXT }) });
    oc.createSession('ses_fed_refused');
    await admit(handler, 'ses_fed_refused', 'Review the authentication design and its deadline');
    oc.storeMode = 'refuse';
    await prepare(handler, 'ses_fed_refused');
    expect(faultEvents('ses_fed_refused')).toHaveLength(0);
    oc.storeMode = 'store';
    await prepare(handler, 'ses_fed_refused');
    await prepare(handler, 'ses_fed_refused');
    expect(faultEvents('ses_fed_refused')).toHaveLength(1);
  });

  test('a condition that recovered before delivery is never reported; a later current one is', async () => {
    const fault = { text: null as string | null };
    const handler = makeHandler(sessionManager, { federationFault: current(fault) });
    await startedSession('ses_fed_recovered', handler);
    expect(faultEvents('ses_fed_recovered')).toHaveLength(0);
    fault.text = FAULT_TEXT;
    await prepare(handler, 'ses_fed_recovered');
    expect(faultEvents('ses_fed_recovered')).toHaveLength(1);
  });

  test('subagent, excluded agent, non-adopted lifecycle and compaction preparations deliver nothing', async () => {
    const calls = { n: 0 };
    const handler = makeHandler(sessionManager, { federationFault: current({ text: FAULT_TEXT }, calls) });
    // Subagent: a child session of a primary.
    sessionManager.addToSessionTree('ses_fed_parent', 'ses_fed_child', 'worker', 'p/m');
    await startedSession('ses_fed_child', handler);
    expect(faultEvents('ses_fed_child')).toHaveLength(0);
    // Excluded agent.
    oc.createSession('ses_fed_excluded');
    await admit(handler, 'ses_fed_excluded', 'Fresh review please', { agent: 'associate-fresh' });
    await prepare(handler, 'ses_fed_excluded');
    expect(faultEvents('ses_fed_excluded')).toHaveLength(0);
    // Compaction-purpose preparation after a stored start.
    oc.createSession('ses_fed_compact');
    await admit(handler, 'ses_fed_compact', 'Review the authentication design and its deadline');
    await prepare(handler, 'ses_fed_compact', { purpose: 'compaction' });
    expect(faultEvents('ses_fed_compact')).toHaveLength(0);
    // Non-adopted lifecycle: status/tool only; the fault is not even computed.
    db.prepare("UPDATE project_meta SET value = 'not_started' WHERE key = 'migration_status'").run();
    const before = calls.n;
    oc.createSession('ses_fed_nonadopted');
    oc.user('ses_fed_nonadopted', 'hello');
    await prepare(handler, 'ses_fed_nonadopted');
    await prepareOlderHost(handler, 'ses_fed_nonadopted');
    expect(faultEvents('ses_fed_nonadopted')).toHaveLength(0);
    expect(calls.n).toBe(before);
  });

  test('older host: added to the request once (first call), never again from the same instance', async () => {
    const handler = makeHandler(sessionManager, { federationFault: current({ text: FAULT_TEXT }) });
    oc.createSession('ses_fed_older');
    oc.user('ses_fed_older', 'Review the authentication design');
    const first = await prepareOlderHost(handler, 'ses_fed_older');
    const texts = (output: TransformOutput) => output.messages.flatMap(m => m.parts).map(p => String((p as { text?: string }).text ?? ''));
    expect(texts(first.output).filter(t => t.includes('federation connection is unavailable'))).toHaveLength(1);
    oc.assistant('ses_fed_older', 'Working.');
    oc.user('ses_fed_older', 'Continue');
    const second = await prepareOlderHost(handler, 'ses_fed_older');
    expect(texts(second.output).some(t => t.includes('federation connection is unavailable'))).toBe(false);
  });
});
