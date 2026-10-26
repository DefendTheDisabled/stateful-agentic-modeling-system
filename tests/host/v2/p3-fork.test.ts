/**
 * CP-stm-107 P3c, P3-T8 (L-C22; v0.5.2 change 2 / V5-3). Fork inheritance of SAMS delivery records.
 * Author: Associate-Opus 2026-10-26 (P3c fork subtask under Partner-GPT ses_e884744faffeyATR83iIAHQ1K0).
 *
 * `forkSession` mirrors Core ede71dcb74 session/projector.ts:110-244 and session.ts:336-411: settled parent rows
 * at or before the boundary are copied verbatim (stored_notice metadata included) with ID `${fromEvent}_${seq}`
 * and the SAME seq; running assistant/shell/compaction rows stay behind; a compaction's keepID is remapped; the
 * child has `fork`, never `parentID`; S11 gets the ordered [parentRowID, childRowID] pairs. Later child rows take
 * higher seqs, as Bus.reserveSequence does. This is a fixture, not Core.
 */
import { expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { EncodedSessionMessage, SessionEvent, Context } from '@sams/opencode-v2';
import { startWorld, text, MODEL } from './p3-start-fixtures.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { forkCopy, holdsSeq, witnessCarriers } from '../../../src/host/v2/fork.js';

type World = Awaited<ReturnType<typeof startWorld>>;
type Row = { notice_key: string | null; carrier_message_id: string | null; still_in_context: number; carrier_saved: number };

let counter = 0;
const nativeID = () => `msg_${(++counter).toString(16).padStart(12, '0')}N${String(counter).padStart(13, '0')}`;
const deliveries = (db: Database, sid: string) => db.query<Row, [string]>(`SELECT notice_key, carrier_message_id, still_in_context,
  carrier_saved FROM injection_log WHERE session_id=? AND (notice_key IS NOT NULL OR carrier_message_id IS NOT NULL) ORDER BY id`).all(sid);
/** Core's aggregate sequence never goes back (Bus.reserveSequence takes the max): a revert does not free a seq. */
const high = new Map<string, number>();
const append = (f: World, sid: string, message: EncodedSessionMessage) => {
  const rows = f.host.messageRows.get(sid) ?? [];
  const seq = Math.max(high.get(sid) ?? 0, ...rows.map(row => row.seq)) + 1;
  high.set(sid, seq);
  rows.push({ seq, message });
  f.host.messageRows.set(sid, rows);
  return message;
};
/** A sams_search turn. `running` has no time.completed, so a fork leaves it on the parent. */
const assistant = (f: World, sid: string, options: { running?: boolean; created?: number; id?: string } = {}) => {
  const created = options.created ?? Date.now();
  return append(f, sid, { id: options.id ?? nativeID(), type: 'assistant', agent: 'ordinary-agent', model: MODEL,
    content: [{ type: 'tool', id: `call_${counter}`, name: 'sams_search', time: { created },
      state: options.running ? { status: 'running', input: {} } : { status: 'completed', input: {}, content: [{ type: 'text', text: 'Original authentication rule.' }] } }],
    time: options.running ? { created } : { created, completed: created + 1 } } as EncodedSessionMessage);
};
/** The carrier row tools.ts writeMode3Batch records for a retrieval (held and saved while its tool runs);
 * the entry's delivered hash/revision are those its start already recorded, so no change is implied. */
const carrier = (db: Database, sid: string, messageID: string) => db.query(`INSERT INTO injection_log (session_id, state_entry_id,
  injection_type, content_hash, still_in_context, injected_at, carrier_message_id, observed_revision, carrier_saved)
  SELECT session_id, state_entry_id, 'mode3_retrieval', content_hash, 1, datetime('now'), ?, observed_revision, 1
  FROM injection_log WHERE session_id = ? AND notice_key IS NOT NULL
    AND state_entry_id = (SELECT id FROM state_entries WHERE entry_id='test-project:1') ORDER BY id LIMIT 1`)
  .run(messageID, sid);

let forks = 0;
function forkSession(f: World, parentID: string, options: { before?: string; through?: string } = {}) {
  const n = ++forks;
  const base = `msg_${(0xf000 + n).toString(16).padStart(12, '0')}F${String(n).padStart(13, '0')}`;
  const all = [...(f.host.messageRows.get(parentID) ?? [])].sort((a, b) => a.seq - b.seq);
  const boundaryID = options.before ?? options.through ?? all.at(-1)!.message.id;
  const boundary = all.find(row => row.message.id === boundaryID)!.seq;
  const copyID = (seq: number) => `${base}_${seq}`;
  const settled = all.filter(({ seq }) => options.before ? seq < boundary : seq <= boundary).filter(({ message: m }) =>
    !(m.type === 'assistant' && m.time.completed === undefined) && !(m.type === 'shell' && m.status === 'running')
    && !(m.type === 'compaction' && m.status === 'running'));
  const child = `ses_fork_${n}`;
  f.add(child, 'ordinary-agent');
  const fork = { sessionID: parentID, boundary: { type: options.before ? 'before' as const : 'through' as const, messageID: boundaryID } };
  f.host.sessions.set(child, { id: child, agent: 'ordinary-agent', fork });
  f.host.messageRows.set(child, settled.map(({ seq, message }) => {
    const copy = structuredClone(message) as EncodedSessionMessage & { metadata?: Record<string, unknown> };
    Object.assign(copy, { id: copyID(seq) });
    const kept = copy.type === 'compaction' ? all.find(row => row.message.id === copy.metadata?.keepID) : undefined;
    if (kept) copy.metadata = { ...copy.metadata, keepID: copyID(kept.seq) };
    return { seq, message: copy };
  }));
  const rows = settled.map(({ seq, message }) => [message.id, copyID(seq)] as const);
  const event = { id: `evt_${base.slice(4)}`, type: 'session.forked', created: Date.now(), location: f.host.location,
    data: { sessionID: child, parentID, boundary: fork.boundary }, durable: { aggregateID: child, seq: 0, version: 1 } } as SessionEvent;
  return { child, rows, copyID, seqOf: (id: string) => all.find(row => row.message.id === id)!.seq,
    s11: () => f.host.dispatch('fork', { parentID, sessionID: child, rows }), event: () => f.events.handle(event) };
}

/** Parent: a stored start, then a completed sams_search carrier. */
async function seeded(policy: 'allow' | 'refuse' = 'allow') {
  const f = await startWorld(policy);
  await f.admit(); await f.prepare();
  const startKey = deliveries(f.db, 'ses_root')[0].notice_key!;
  const search = assistant(f, 'ses_root');
  carrier(f.db, 'ses_root', search.id);
  return { f, startKey, search };
}
const startsWith = (f: World, sid: string) => deliveries(f.db, sid).filter(row => row.notice_key?.startsWith('start:'));

test('P3-T8 eager S11: exact map copies keyed and carrier rows before the fork returns; fork is not delegation', async () => {
  const { f, startKey, search } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root');
    await fork.s11();
    const copied = deliveries(f.db, fork.child);
    // Inherited settlement: the parent's rows as they were, carrier rewritten to the child's copy.
    expect(copied.filter(row => row.notice_key === startKey)).toEqual(startsWith(f, 'ses_root'));
    expect(copied.filter(row => row.carrier_message_id !== null)).toEqual([
      { notice_key: null, carrier_message_id: fork.copyID(fork.seqOf(search.id)), still_in_context: 1, carrier_saved: 1 }]);
    // S11's parentID is the fork source, NOT delegated ancestry.
    expect(f.manager.getSessionTree().get(fork.child)?.parentSessionId ?? null).toBeNull();
    expect(f.manager.isSubagentSession(fork.child, f.db)).toBe(false);
    // The copied start is current in the child: admission selects none and the request carries it once.
    expect((await f.admit(fork.child)).notices).toEqual([]);
    const request = await f.prepare(fork.child);
    expect(text(request.messages).match(/sams:state/g)?.length ?? 0).toBeGreaterThan(0);
    expect(f.starts(fork.child)).toHaveLength(1);
    expect(request.tail).toEqual([]);
    expect(f.manager.getSessionTree().get(fork.child)?.parentSessionId ?? null).toBeNull();
    // Idempotent: a repeated S11, the late event and later boundaries copy nothing more.
    await fork.s11(); await fork.event(); await f.prepare(fork.child);
    expect(deliveries(f.db, fork.child)).toHaveLength(copied.length);
  } finally { await f.close(); }
});

test('P3-T8 delegated child (parentID, no fork) inherits nothing; fork child is classified as a root', async () => {
  const { f, startKey } = await seeded();
  try {
    f.add('ses_delegate', 'ordinary-agent', 'ses_root');
    await f.admit('ses_delegate'); await f.prepare('ses_delegate');
    expect(deliveries(f.db, 'ses_delegate').every(row => row.carrier_message_id === null && row.notice_key !== startKey)).toBe(true);
    expect(f.manager.getSessionTree().get('ses_delegate')?.parentSessionId).toBe('ses_root');
    const fork = forkSession(f, 'ses_root');
    await fork.event(); await f.admit(fork.child); await f.prepare(fork.child);
    expect(f.manager.getSessionTree().get(fork.child)?.parentSessionId ?? null).toBeNull();
    expect(f.manager.isSubagentSession(fork.child, f.db)).toBe(false);
  } finally { await f.close(); }
});

test('P3-T8 boundaries: before the start copies nothing; at the start copies it but not the later carrier', async () => {
  const { f, startKey } = await seeded();
  try {
    const startRow = f.starts('ses_root')[0].message.id;
    const before = forkSession(f, 'ses_root', { before: startRow });
    await before.s11();
    expect(deliveries(f.db, before.child)).toEqual([]);
    // Not inherited, so the child selects its own start before its first prompt.
    const admitted = await f.admit(before.child);
    expect(admitted.notices).toHaveLength(1);
    expect(admitted.notices[0].stored_notice.key).not.toBe(startKey);

    const at = forkSession(f, 'ses_root', { through: startRow });
    await at.s11();
    expect(deliveries(f.db, at.child).map(row => row.notice_key)).toEqual(startsWith(f, 'ses_root').map(row => row.notice_key));
    expect(deliveries(f.db, at.child).some(row => row.carrier_message_id !== null)).toBe(false);
  } finally { await f.close(); }
});

test('P3-T8 a stored change notice is inherited after, not before, its row (refuse fixture stores it)', async () => {
  const { f } = await seeded('refuse');
  try {
    f.edit(); await f.prepare(); f.host.promoteSynthetics('ses_root');
    const notice = f.host.messageRows.get('ses_root')!.find(row => row.message.type === 'synthetic'
      && (row.message.metadata?.stored_notice as { kind?: string })?.kind === 'event')!;
    const key = (notice.message.metadata!.stored_notice as { key: string }).key;
    await f.prepare(); // confirm the notice rows in the parent
    expect(deliveries(f.db, 'ses_root').some(row => row.notice_key === key)).toBe(true);
    const before = forkSession(f, 'ses_root', { before: notice.message.id });
    const after = forkSession(f, 'ses_root');
    await before.s11(); await after.s11();
    expect(deliveries(f.db, before.child).some(row => row.notice_key === key)).toBe(false);
    expect(deliveries(f.db, after.child).filter(row => row.notice_key === key))
      .toEqual(deliveries(f.db, 'ses_root').filter(row => row.notice_key === key));
  } finally { await f.close(); }
});

test('P3-T8 only settled evidence: a running carrier stays on the parent, eagerly and on recovery after it completes', async () => {
  const { f, search } = await seeded();
  try {
    const running = assistant(f, 'ses_root', { running: true });
    carrier(f.db, 'ses_root', running.id);
    const eager = forkSession(f, 'ses_root'), cold = forkSession(f, 'ses_root');
    expect(eager.rows.flat()).not.toContain(running.id);
    await eager.s11();
    // The parent's turn completes after the fork; recovery must still not invent a copy.
    const row = f.host.messageRows.get('ses_root')!.find(r => r.message.id === running.id)!;
    Object.assign(row.message, { time: { created: running.time.created, completed: running.time.created + 5 } });
    await cold.event();
    for (const fork of [eager, cold]) {
      expect(deliveries(f.db, fork.child).filter(r => r.carrier_message_id !== null).map(r => r.carrier_message_id))
        .toEqual([fork.copyID(fork.seqOf(search.id))]);
    }
  } finally { await f.close(); }
});

test('P3-T8 compaction boundary: provisional inherited flags are reconciled by the child\'s first served request', async () => {
  const { f, search } = await seeded();
  try {
    // The parent compacts after the search but has not been served since: its rows still say held.
    const compaction = f.compact('ses_root');
    const late = assistant(f, 'ses_root'); carrier(f.db, 'ses_root', late.id);
    const fork = forkSession(f, 'ses_root');
    await fork.s11();
    const copied = deliveries(f.db, fork.child);
    expect(copied.every(row => row.still_in_context === 1)).toBe(true); // inherited as-is under a store-only view
    expect(f.host.messageRows.get(fork.child)!.some(row => row.message.id === fork.copyID(fork.seqOf(compaction.id)))).toBe(true);
    // The copied compaction makes a start due; admission (store-only) still does not reconcile membership.
    expect((await f.admit(fork.child)).notices).toHaveLength(1);
    await f.prepare(fork.child);
    const reconciled = deliveries(f.db, fork.child);
    const at = (id: string) => reconciled.find(row => row.carrier_message_id === fork.copyID(fork.seqOf(id)))!;
    expect(at(search.id)).toMatchObject({ still_in_context: 0, carrier_saved: 1 });
    expect(at(late.id)).toMatchObject({ still_in_context: 1, carrier_saved: 1 });
    expect(reconciled.filter(row => row.notice_key === startsWith(f, 'ses_root')[0].notice_key)
      .every(row => row.still_in_context === 0 && row.carrier_saved === 1)).toBe(true);
  } finally { await f.close(); }
});

test('P3-T8 missed S11, delivered event: witness recovery equals the exact map', async () => {
  const { f, startKey, search } = await seeded();
  try {
    const exact = forkSession(f, 'ses_root'), recovered = forkSession(f, 'ses_root');
    await exact.s11(); await recovered.event();
    const shape = (fork: typeof exact) => deliveries(f.db, fork.child).map(row => ({ ...row,
      carrier_message_id: row.carrier_message_id && Object.fromEntries(fork.rows.map(([p, c]) => [c, p]))[row.carrier_message_id] }));
    expect(shape(recovered)).toEqual(shape(exact));
    expect(deliveries(f.db, recovered.child).some(row => row.notice_key === startKey)).toBe(true);
    expect(shape(recovered).some(row => row.carrier_message_id === search.id)).toBe(true);
  } finally { await f.close(); }
});

test('P3-T8 missed S11 and event: recovered at the first prompt, before admission writes into the child', async () => {
  const { f } = await seeded();
  try {
    // A copied compaction makes the child's first prompt select and log a NEW start; recovery must precede it.
    f.compact('ses_root');
    const late = assistant(f, 'ses_root'); carrier(f.db, 'ses_root', late.id);
    const fork = forkSession(f, 'ses_root');
    const admitted = await f.admit(fork.child);
    expect(admitted.notices).toHaveLength(1);
    await f.prepare(fork.child);
    expect(deliveries(f.db, fork.child).find(row => row.carrier_message_id === fork.copyID(fork.seqOf(late.id))))
      .toMatchObject({ still_in_context: 1, carrier_saved: 1 });
  } finally { await f.close(); }
});

test('P3-T8 failed S11 (S9 failing in the callback) is not settled and is recovered at the first request', async () => {
  const { f, search } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root');
    f.host.messageFailures.set(fork.child, new Error('transient S9 failure'));
    await fork.s11();
    expect(deliveries(f.db, fork.child)).toEqual([]);
    f.host.messageFailures.delete(fork.child);
    await f.prepare(fork.child);
    expect(deliveries(f.db, fork.child).some(row => row.carrier_message_id === fork.copyID(fork.seqOf(search.id)))).toBe(true);
  } finally { await f.close(); }
});

test('P3-T8 cold resume: a new activation recovers a fork that no earlier activation settled', async () => {
  const { f, startKey, search } = await seeded();
  const second = new Activation('p3c-cold');
  try {
    const fork = forkSession(f, 'ses_root');
    await f.activation.cleanup(); // the fork happened while no SAMS activation handled S11 or the event
    const work = await registerWork(f.host, second, f.state);
    registerEvents(f.host, second, { ...work, manager: f.manager });
    expect((await f.admit(fork.child)).notices).toEqual([]);
    const rows = deliveries(f.db, fork.child);
    expect(rows.some(row => row.notice_key === startKey)).toBe(true);
    expect(rows.some(row => row.carrier_message_id === fork.copyID(fork.seqOf(search.id)))).toBe(true);
    expect(f.manager.getSessionTree().get(fork.child)?.parentSessionId ?? null).toBeNull();
  } finally { await second.cleanup(); await f.close(); }
});

test('P3-T8 event waits for a complete witness; a later exact S11 still copies the carrier the witness could not prove', async () => {
  const { f, startKey, search } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root');
    // The parent reverts the search after the fork: the child holds its copy, but no witness can prove it.
    f.host.messageRows.set('ses_root', f.host.messageRows.get('ses_root')!.filter(row => row.message.id !== search.id));
    await fork.event();
    expect(deliveries(f.db, fork.child)).toEqual([]);
    await fork.s11();
    expect(deliveries(f.db, fork.child).some(row => row.carrier_message_id === fork.copyID(fork.seqOf(search.id)))).toBe(true);
    expect(deliveries(f.db, fork.child).some(row => row.notice_key === startKey)).toBe(true);
  } finally { await f.close(); }
});

test('P3-T8 boundary recovery with an unprovable carrier copies keyed rows and leaves the carrier unknown', async () => {
  const { f, startKey, search } = await seeded();
  const records: Array<[string, unknown]> = [];
  try {
    const fork = forkSession(f, 'ses_root');
    f.host.messageRows.set('ses_root', f.host.messageRows.get('ses_root')!.filter(row => row.message.id !== search.id));
    const record = f.activation.record;
    Object.defineProperty(f.activation, 'record', { value: (event: string, detail: unknown) => { records.push([event, detail]); record(event, detail as never); } });
    await f.prepare(fork.child);
    expect(deliveries(f.db, fork.child).some(row => row.notice_key === startKey)).toBe(true);
    expect(deliveries(f.db, fork.child).some(row => row.carrier_message_id !== null)).toBe(false);
    expect(records.find(([event]) => event === 'fork-settled')?.[1]).toMatchObject({ carriers: { proven: 0, unknown: 1 }, map: 'witness' });
  } finally { await f.close(); }
});

// ── Witness discrimination: confusable negatives through the same path as the positive ──

test('P3-T8 witness: an equal creation time on a different copied row is not a copy of the carrier', async () => {
  const f = await startWorld();
  try {
    f.add('ses_parent', 'ordinary-agent');
    const created = Date.now();
    const other = assistant(f, 'ses_parent', { created }); // copied
    const fork = forkSession(f, 'ses_parent');
    const search = assistant(f, 'ses_parent', { created }); // same millisecond, after the fork: NOT copied
    const witness = await witnessCarriers(f.host.session, 'ses_parent', fork.child, [search.id, other.id]);
    expect(witness.map).toEqual({ [other.id]: fork.copyID(fork.seqOf(other.id)) });
    expect(witness.unknown).toEqual([]);
  } finally { await f.close(); }
});

test('P3-T8 witness: a reverted source row is not replaced by a later carrier with the copy\'s time', async () => {
  const f = await startWorld();
  try {
    f.add('ses_parent', 'ordinary-agent');
    const created = Date.now();
    const gone = assistant(f, 'ses_parent', { created });
    const fork = forkSession(f, 'ses_parent');
    // Parent reverts the copied source row, then a new carrier lands with a coincident timestamp.
    f.host.messageRows.set('ses_parent', f.host.messageRows.get('ses_parent')!.filter(row => row.message.id !== gone.id));
    const later = assistant(f, 'ses_parent', { created });
    const witness = await witnessCarriers(f.host.session, 'ses_parent', fork.child, [later.id]);
    expect(witness.map).toEqual({});
    expect(witness.unknown).toEqual([]);
  } finally { await f.close(); }
});

test('P3-T8 witness: a carrier deleted between probe reads is unknown, never proven', async () => {
  const f = await startWorld();
  try {
    f.add('ses_parent', 'ordinary-agent');
    const created = Date.now();
    const first = assistant(f, 'ses_parent', { created: created - 10 });
    const fork = forkSession(f, 'ses_parent');
    f.host.messageRows.set('ses_parent', f.host.messageRows.get('ses_parent')!.filter(row => row.message.id !== first.id));
    const search = assistant(f, 'ses_parent', { created: created - 10 });
    assistant(f, 'ses_parent');
    let reads = 0;
    const session: Pick<Context['session'], 'messages'> = { messages: async input => {
      const rows = await f.host.session.messages(input);
      // After the first probe read, the parent reverts the carrier.
      if (input.afterSeq !== undefined && ++reads === 1) {
        f.host.messageRows.set('ses_parent', f.host.messageRows.get('ses_parent')!.filter(row => row.message.id !== search.id));
      }
      return rows;
    } };
    const seq = fork.seqOf(first.id);
    expect(await holdsSeq(session.messages!, 'ses_parent', search.id, seq)).toBe('unknown');
  } finally { await f.close(); }
});

test('P3-T8 witness: exact-seq probe positives and negatives; copy IDs parse only in Core\'s fork shape', async () => {
  const f = await startWorld();
  try {
    f.add('ses_parent', 'ordinary-agent');
    const a = assistant(f, 'ses_parent'), b = assistant(f, 'ses_parent');
    const seqA = f.host.messageRows.get('ses_parent')!.find(row => row.message.id === a.id)!.seq;
    const messages = f.host.session.messages.bind(f.host.session);
    expect(await holdsSeq(messages, 'ses_parent', a.id, seqA)).toBe('yes');
    expect(await holdsSeq(messages, 'ses_parent', b.id, seqA)).toBe('no');
    expect(await holdsSeq(messages, 'ses_parent', b.id, seqA + 1)).toBe('yes');
    expect(forkCopy('msg_0123456789abABCDEFGHIJKLMN_42')).toEqual({ base: 'msg_0123456789abABCDEFGHIJKLMN', seq: 42 });
    for (const id of ['msg_0123456789abABCDEFGHIJKLMN', 'msg_prompt_4', 'msg_compact_3', 'msg_0123456789abABCDEFGHIJKLM_4'])
      expect(forkCopy(id)).toBeUndefined();
    // Copies of two forks in one child cannot be attributed: every carrier stays unknown.
    f.add('ses_mixed', 'ordinary-agent');
    f.host.messageRows.set('ses_mixed', [a, b].map((message, i) => ({ seq: i + 1, message: { ...message,
      id: `msg_${String(i).padStart(12, '0')}ABCDEFGHIJKLMN_${i + 1}` } })));
    expect(await witnessCarriers(f.host.session, 'ses_parent', 'ses_mixed', [a.id])).toMatchObject({ map: {}, unknown: [a.id] });
    expect(await witnessCarriers({}, 'ses_parent', 'ses_mixed', [a.id])).toMatchObject({ map: {}, unknown: [a.id], reason: 'S9 absent' });
  } finally { await f.close(); }
});
