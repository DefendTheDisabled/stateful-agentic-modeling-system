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
import type { EncodedSessionMessage, SessionEvent } from '@sams/opencode-v2';
import { startWorld, text, MODEL } from './p3-start-fixtures.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { registerDelegation } from '../../../src/host/v2/delegation.js';
import { forkCopy } from '../../../src/host/v2/fork.js';
import { setPending, setStartFit } from './p2-instructions-fixtures.js';
import { materializeHistory } from '../../../src/host/v2/history.js';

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
const ownFacts = (f: World, sid: string) => (f.host.messageRows.get(sid) ?? []).filter(row => row.message.type === 'synthetic'
  && (row.message.metadata?.stored_notice as { key?: string })?.key === `start-facts:${sid}`);
const ownIDCount = (request: { messages: readonly unknown[]; tail?: readonly unknown[] }, sid: string) =>
  text([...request.messages, ...(request.tail ?? [])]).split(`Your session ID: ${sid}`).length - 1;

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
    // The copied full start stays current; only its inherited session facts need correction (ISC11691).
    const parentBefore = structuredClone(f.host.messageRows.get('ses_root'));
    const admitted = await f.admit(fork.child);
    const request = await f.prepare(fork.child);
    const identifiers = [...text(request.messages).matchAll(/^Your session ID: (.+)$/gm)].map(match => match[1]);
    console.log('CP107-FORK-FACTS ' + JSON.stringify({ fixture: true, parent: 'ses_root', child: fork.child,
      identifiers, governing: identifiers.at(-1) }));
    expect(identifiers.at(-1)).toBe(fork.child);
    expect(admitted.notices).toHaveLength(1);
    expect(admitted.notices[0].stored_notice).toEqual({ producer: 'sams', key: `start-facts:${fork.child}`, kind: 'event' });
    expect(admitted.notices[0].text).toContain(`Your session ID: ${fork.child}`);
    expect(admitted.notices[0].text).not.toContain('<sams:state');
    expect(text(request.messages).match(/sams:state/g)?.length ?? 0).toBeGreaterThan(0);
    expect(text(request.messages).split(`Your session ID: ${fork.child}`).length - 1).toBe(1);
    expect(text(request.messages).match(/^Your session ID: (.+)$/gm)?.at(-1)).toBe(`Your session ID: ${fork.child}`);
    expect(f.host.messageRows.get('ses_root')).toEqual(parentBefore);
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
    expect(deliveries(f.db, eager.child).filter(r => r.carrier_message_id !== null).map(r => r.carrier_message_id))
      .toEqual([eager.copyID(eager.seqOf(search.id))]);
    await f.prepare(cold.child); // explicit-unknown recovery cannot reconstruct unkeyed identities
    expect(deliveries(f.db, cold.child).filter(r => r.carrier_message_id !== null)).toEqual([]);
    expect(startsWith(f, cold.child)).toHaveLength(startsWith(f, 'ses_root').length);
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

test('P3-T8 missed S11, delivered event: unknown carriers defer, then the boundary recovers keyed rows only', async () => {
  const { f, startKey, search } = await seeded();
  try {
    const exact = forkSession(f, 'ses_root'), recovered = forkSession(f, 'ses_root');
    await exact.s11(); await recovered.event();
    expect(deliveries(f.db, recovered.child)).toEqual([]);
    await f.admit(recovered.child); await f.prepare(recovered.child);
    const shape = (fork: typeof exact) => deliveries(f.db, fork.child).map(row => ({ ...row,
      carrier_message_id: row.carrier_message_id && Object.fromEntries(fork.rows.map(([p, c]) => [c, p]))[row.carrier_message_id] }));
    expect(shape(recovered)).toEqual(shape(exact).filter(row => row.carrier_message_id === null));
    expect(deliveries(f.db, recovered.child).some(row => row.notice_key === startKey)).toBe(true);
    expect(shape(exact).some(row => row.carrier_message_id === search.id)).toBe(true);
    expect(shape(recovered).some(row => row.carrier_message_id !== null)).toBe(false);
  } finally { await f.close(); }
});

test('P3-T8 keyed-only event recovery: without parent carriers the event copies settled keys before a request', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare();
    const fork = forkSession(f, 'ses_root');
    expect(deliveries(f.db, fork.child)).toEqual([]);
    await fork.event();
    expect(deliveries(f.db, fork.child)).toEqual(startsWith(f, 'ses_root'));
    expect(deliveries(f.db, fork.child)).toHaveLength(1);
    expect(f.host.waiting.get(fork.child) ?? []).toEqual([]);
    const before = structuredClone(deliveries(f.db, fork.child));
    await fork.s11();
    expect(deliveries(f.db, fork.child)).toEqual(before);
  } finally { await f.close(); }
});

test('P3-T8 missed S11 and event: recovered at the first prompt, before admission writes into the child', async () => {
  const { f, startKey } = await seeded();
  try {
    // A copied compaction makes the child's first prompt select and log a NEW start; recovery must precede it.
    f.compact('ses_root');
    const late = assistant(f, 'ses_root'); carrier(f.db, 'ses_root', late.id);
    const fork = forkSession(f, 'ses_root');
    const admitted = await f.admit(fork.child);
    expect(admitted.notices).toHaveLength(1);
    await f.prepare(fork.child);
    expect(deliveries(f.db, fork.child).some(row => row.notice_key === startKey)).toBe(true);
    expect(deliveries(f.db, fork.child).some(row => row.carrier_message_id !== null)).toBe(false);
    expect(fork.rows.some(([id]) => id === late.id)).toBe(true); // copy exists, but its identity is UNKNOWN without S11
  } finally { await f.close(); }
});

test('P3-T8 failed S11 (S9 failing in the callback) is not settled and is recovered at the first request', async () => {
  const { f, startKey } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root');
    f.host.messageFailures.set(fork.child, new Error('transient S9 failure'));
    await fork.s11();
    expect(deliveries(f.db, fork.child)).toEqual([]);
    f.host.messageFailures.delete(fork.child);
    await f.prepare(fork.child);
    expect(deliveries(f.db, fork.child).some(row => row.notice_key === startKey)).toBe(true);
    expect(deliveries(f.db, fork.child).some(row => row.carrier_message_id !== null)).toBe(false);
  } finally { await f.close(); }
});

test('P3-T8 cold resume: a new activation recovers a fork that no earlier activation settled', async () => {
  const { f, startKey, search } = await seeded();
  const second = new Activation('p3c-cold');
  try {
    const fork = forkSession(f, 'ses_root');
    await f.activation.cleanup(); // the fork happened while no SAMS activation handled S11 or the event
    const work = await registerWork(f.host, second, f.state);
    const delegation = await registerDelegation(f.host, second, f.state);
    registerEvents(f.host, second, { ...work, manager: f.manager, created: delegation.created });
    expect((await f.admit(fork.child)).notices.map(notice => notice.stored_notice.key)).toEqual([`start-facts:${fork.child}`]);
    const rows = deliveries(f.db, fork.child);
    expect(rows.some(row => row.notice_key === startKey)).toBe(true);
    expect(rows.some(row => row.carrier_message_id !== null)).toBe(false);
    expect(fork.rows.some(([id]) => id === search.id)).toBe(true);
    expect(f.manager.getSessionTree().get(fork.child)?.parentSessionId ?? null).toBeNull();
  } finally { await second.cleanup(); await f.close(); }
});

test('P3-T8 event waits for an exact map; a later S11 still copies the unknown carrier', async () => {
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
    expect(records.find(([event]) => event === 'fork-settled')?.[1]).toMatchObject({ carriers: { proven: 0, unknown: 1 }, map: 'keyed-only' });
    expect((records.find(([event]) => event === 'fork-settled')?.[1] as { reason: string }).reason).toContain('incarnation');
  } finally { await f.close(); }
});

test('P3-T10 fork facts: a cold context bridges pending facts once, then stored identity suppresses co-tenant replay', async () => {
  const { f } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root'); // neither S11 nor the event is observed
    const first = await f.prepare(fork.child, false);
    expect(ownIDCount(first, fork.child)).toBe(1);
    expect(first.tail).toHaveLength(1);
    expect(ownFacts(f, fork.child)).toHaveLength(0); // pending receipt is not stored
    expect(f.host.waiting.get(fork.child)).toHaveLength(1);
    const second = await f.prepare(fork.child);
    expect(ownIDCount(second, fork.child)).toBe(1);
    expect(second.tail).toEqual([]);
    expect(ownFacts(f, fork.child)).toHaveLength(1);
    // The actual request has been pruned by an earlier co-tenant. Stored existence is not
    // delivery, but cannot justify resending the facts or the copied full-state block.
    const pruned = { ...second, messages: [], tail: [] };
    await f.host.dispatch('context', pruned);
    expect(pruned.tail).toEqual([]);
    expect(f.host.waiting.get(fork.child) ?? []).toEqual([]);
    expect(ownFacts(f, fork.child)).toHaveLength(1);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: a non-adopted copied minimal start gets the fork identity, not false full-state presence', async () => {
  const f = await startWorld('allow', { status: 'pending' });
  try {
    await f.admit(); await f.prepare();
    const parentBefore = structuredClone(f.host.messageRows.get('ses_root'));
    const fork = forkSession(f, 'ses_root');
    const admitted = await f.admit(fork.child);
    expect(admitted.notices).toHaveLength(1);
    expect(admitted.notices[0].stored_notice).toEqual({ producer: 'sams', key: `start-facts:${fork.child}`, kind: 'event' });
    const request = await f.prepare(fork.child);
    expect(ownIDCount(request, fork.child)).toBe(1);
    expect(text(request.messages)).not.toContain('<sams:state');
    expect(ownFacts(f, fork.child)).toHaveLength(1);
    const factsOnly = ownFacts(f, fork.child).map(row => row.message);
    expect(materializeHistory(factsOnly, fork.child).readHistory().presence.present).toBe(false);
    expect(materializeHistory(factsOnly, fork.child).minimalStartPresent).toBe(false);
    expect(deliveries(f.db, fork.child)).toEqual([]);
    expect(f.host.messageRows.get('ses_root')).toEqual(parentBefore);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: import drops the fork flag but the preserved copy ID still requires own identity', async () => {
  const { f } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root'); await fork.s11();
    // Core transfer.ts:93-109 recreates the session without fork fields and preserves message IDs.
    f.host.sessions.set(fork.child, { id: fork.child, agent: 'ordinary-agent' });
    const admitted = await f.admit(fork.child);
    expect(admitted.notices).toHaveLength(1);
    expect(admitted.notices[0].stored_notice.kind).toBe('event');
    expect(ownIDCount(await f.prepare(fork.child), fork.child)).toBe(1);
    expect(f.starts(fork.child)).toHaveLength(1);
    expect(ownFacts(f, fork.child)).toHaveLength(1);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: invalidation during the pending store rejects its stale tail before the one re-entry', async () => {
  const { f } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root'); await fork.s11();
    const synthetic = f.host.session.synthetic.bind(f.host.session);
    let writes = 0;
    f.host.session.synthetic = async input => {
      const receipt = await synthetic(input);
      if ((input.metadata?.stored_notice as { key?: string })?.key === `start-facts:${fork.child}` && ++writes === 1) {
        f.work.history.markStale(fork.child);
      }
      return receipt;
    };
    const request = await f.prepare(fork.child, false);
    expect(writes).toBe(2);
    expect(ownIDCount(request, fork.child)).toBe(1);
    expect(request.tail).toHaveLength(1);
    expect(f.host.waiting.get(fork.child)).toHaveLength(1);
    expect(ownIDCount(await f.prepare(fork.child), fork.child)).toBe(1);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: manager correction carries the child current tables unchanged, not the parent snapshot', async () => {
  const f = await startWorld();
  try {
    f.add('ses_manager', 'state-manager');
    await f.admit('ses_manager'); await f.prepare('ses_manager');
    const parentBefore = structuredClone(f.host.messageRows.get('ses_manager'));
    setPending(f.db, true); setStartFit(f.db, true);
    const fork = forkSession(f, 'ses_manager');
    f.host.sessions.set(fork.child, { ...f.host.sessions.get(fork.child)!, agent: 'state-manager' });
    await fork.s11();
    const admitted = await f.admit(fork.child);
    expect(admitted.notices).toHaveLength(1);
    const facts = f.instructions.getSessionStartFacts('state-manager', fork.child)!;
    expect(admitted.notices[0].text.endsWith(facts)).toBe(true);
    expect(admitted.notices[0].text).toContain('replace the inherited session facts');
    expect(admitted.notices[0].text).toContain('Pending compact_summary Generation');
    expect(admitted.notices[0].text).toContain('Start fit');
    expect(ownIDCount(await f.prepare(fork.child), fork.child)).toBe(1);
    expect(f.starts(fork.child)).toHaveLength(1);
    expect(f.host.messageRows.get('ses_manager')).toEqual(parentBefore);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: a fork of a fork earns its own key, while a post-compaction native start needs no correction', async () => {
  const { f } = await seeded();
  try {
    const a = forkSession(f, 'ses_root'); await a.s11(); await f.admit(a.child); await f.prepare(a.child);
    const b = forkSession(f, a.child); await b.s11(); await f.admit(b.child);
    expect(ownIDCount(await f.prepare(b.child), b.child)).toBe(1);
    expect(ownFacts(f, b.child)).toHaveLength(1);
    f.compact(a.child);
    const fresh = await f.admit(a.child);
    expect(fresh.notices).toHaveLength(1);
    expect(fresh.notices[0].stored_notice.kind).toBe('context');
    expect(ownIDCount(await f.prepare(a.child), a.child)).toBe(1);
    expect(ownFacts(f, a.child)).toHaveLength(1); // old row only; no per-compaction facts notice
    expect((await f.admit(a.child)).notices).toEqual([]);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: revert removes a correction but not the copied start, so the same key is restored once', async () => {
  const { f } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root'); await fork.s11(); await f.admit(fork.child); await f.prepare(fork.child);
    const before = f.host.messageRows.get(fork.child)!;
    const facts = ownFacts(f, fork.child)[0];
    // Committed control retains the copied prefix and deletes the later facts and input.
    f.host.messageRows.set(fork.child, before.filter(row => row.seq < facts.seq));
    await f.events.handle(f.event('session.revert.committed', fork.child));
    const request = await f.prepare(fork.child);
    expect(ownIDCount(request, fork.child)).toBe(1);
    f.host.promoteSynthetics(fork.child);
    expect(ownFacts(f, fork.child)).toHaveLength(1);
    expect(ownIDCount(await f.prepare(fork.child), fork.child)).toBe(1);
    expect((await f.admit(fork.child)).notices).toEqual([]);
  } finally { await f.close(); }
});

test('P3-T10 fork facts: cancellation keeps a deterministic child key and no correction replaces a due own start', async () => {
  const { f } = await seeded();
  try {
    const fork = forkSession(f, 'ses_root'); await fork.s11();
    const cancelled = await f.admit(fork.child, false, 'queue');
    f.host.cancelPrompt(cancelled.messageID);
    const retry = await f.admit(fork.child);
    expect(retry.notices[0].stored_notice.key).toBe(cancelled.notices[0].stored_notice.key);
    expect(ownIDCount(await f.prepare(fork.child), fork.child)).toBe(1);
    const noCurrent = forkSession(f, 'ses_root', { before: f.starts('ses_root')[0].message.id });
    await noCurrent.s11();
    const ownStart = await f.admit(noCurrent.child);
    expect(ownStart.notices).toHaveLength(1);
    expect(ownStart.notices[0].stored_notice.kind).toBe('context');
    expect(ownIDCount(await f.prepare(noCurrent.child), noCurrent.child)).toBe(1);
    expect(ownFacts(f, noCurrent.child)).toEqual([]);
  } finally { await f.close(); }
});

// ── A current seq is not a historical identity witness across Core incarnations ──

test('P3-T8 incarnation: normal export/import renumbering makes all three current seq probes agree on the wrong copy', async () => {
  const f = await startWorld();
  try {
    await f.admit(); await f.prepare();
    const created = Date.now(), d = assistant(f, 'ses_root', { created });
    if (d.type === 'assistant') {
      const tool = d.content.find(part => part.type === 'tool');
      if (tool?.type === 'tool') Object.assign(tool.state, { content: [{ type: 'text', text: 'D is a different retrieval, not the carrier C.' }] });
    }
    const source = f.host.messageRows.get('ses_root')!;
    source.find(row => row.message.id === d.id)!.seq = 4; high.set('ses_root', 4);
    const fork = forkSession(f, 'ses_root', { through: d.id });
    const c = assistant(f, 'ses_root', { created }); carrier(f.db, 'ses_root', c.id);
    source.find(row => row.message.id === c.id)!.seq = 6; high.set('ses_root', 6);
    // Core transfer.ts:77-89 preserves ID/data/time and sets seq=index+1, removing Bus gaps.
    // Ordinary export order is unchanged: [start,user,D,C]. C now holds the old D's seq=4.
    f.host.messageRows.set('ses_root', source.sort((a, b) => a.seq - b.seq).map((row, index) => ({ seq: index + 1, message: row.message })));
    const first = async (afterSeq: number) => (await f.host.session.messages({ sessionID: 'ses_root', order: 'asc', type: 'assistant', afterSeq, limit: 1 }))[0]?.id;
    expect(await first(3)).toBe(c.id);
    expect(await first(4)).not.toBe(c.id);
    expect(await first(3)).toBe(c.id); // old three-probe proof would accept C -> the copy of D
    await f.prepare(fork.child);
    expect(fork.rows.find(([id]) => id === d.id)?.[1]).toBe(fork.copyID(4));
    expect(fork.rows.some(([id]) => id === c.id)).toBe(false);
    expect(deliveries(f.db, fork.child).filter(row => row.carrier_message_id !== null)).toEqual([]);
    expect(startsWith(f, fork.child)).toHaveLength(1); // keyed evidence still recovers
  } finally { await f.close(); }
});

test('P3-T8 cold recovery reports UNKNOWN without probing a parent projection or claiming absent carriers', async () => {
  const { f } = await seeded();
  const records: Array<[string, unknown]> = [], reads: Array<{ sessionID: string; afterSeq?: number; type?: string }> = [];
  try {
    const fork = forkSession(f, 'ses_root'), messages = f.host.session.messages.bind(f.host.session);
    f.host.session.messages = async input => {
      reads.push({ ...input });
      if (input.sessionID === 'ses_root') throw new Error('Parent projection unavailable');
      return messages(input);
    };
    const record = f.activation.record;
    Object.defineProperty(f.activation, 'record', { value: (event: string, detail: unknown) => { records.push([event, detail]); record(event, detail as never); } });
    await fork.event();
    expect(records.find(([event]) => event === 'fork-deferred')?.[1]).toMatchObject({ source: 'event', unknown: 1 });
    expect(reads).toEqual([]); // F5: deferral is decided before the full child S9 entry
    await f.admit(fork.child); await f.prepare(fork.child);
    expect(reads.every(input => input.sessionID === fork.child && input.afterSeq === undefined && input.type === undefined)).toBe(true);
    expect(records.find(([event]) => event === 'fork-settled')?.[1]).toMatchObject({ map: 'keyed-only', carriers: { proven: 0, unknown: 1 } });
    expect((records.find(([event]) => event === 'fork-settled')?.[1] as { reason: string }).reason).toContain('incarnation');
    expect(deliveries(f.db, fork.child).filter(row => row.carrier_message_id !== null)).toEqual([]);
    expect(startsWith(f, fork.child)).toHaveLength(1);
  } finally { await f.close(); }
});

test('P3-T8 copy IDs prove only Core fork-copy shape, not an unkeyed parent identity', () => {
  expect(forkCopy('msg_0123456789abABCDEFGHIJKLMN_42')).toEqual({ base: 'msg_0123456789abABCDEFGHIJKLMN', seq: 42 });
  for (const id of ['msg_0123456789abABCDEFGHIJKLMN', 'msg_prompt_4', 'msg_compact_3', 'msg_0123456789abABCDEFGHIJKLM_4'])
    expect(forkCopy(id)).toBeUndefined();
});
