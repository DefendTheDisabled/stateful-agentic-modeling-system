/** S14 replica: whole rows deliberately retained for exact, late-bound per-part native proofs. */
import type { Context, ChangesResult, EncodedSessionMessage as Row } from '@sams/opencode-v2';
import type { MessageHandlerDeps, HistoryRequestView, HistoryReadResult, OpenCodeMessage } from '../../plugin/message.js';
import type { HistoryView } from '../../session/stored-history.js';
import { ACTIVATION_KEYWORD_WINDOW } from '../../constants.js';
import { isAuthoredUserMessage } from '../../session/notice-marker.js';
import { normalizeMessage, samsNotice, refused, keptCarrierIntact } from './normalize.js';
import { SourceStatus, sourceFailure } from './source-status.js';
import { get, put, range, type Index } from './history-index.js';
import { nativeWindow, nativeMembership, type HistoryDeps } from './history.js';
import { startView, type StartRecognition } from './start-view.js';

type Entry = ChangesResult['entries'][number];
type Store = { byID?: Index<string, Entry>; rows?: Index<number, Entry>; notices?: Index<number, Entry | undefined>;
  compactions?: Index<number, Entry | undefined>; users?: Index<number, Entry | undefined>;
  prompts?: Index<number, Entry | undefined>; last: number };
const native = (row: Row) => row.type === 'compaction' && row.status === 'completed' && row.native?.messages !== undefined;
const position = (row: Row) => ({ id: row.id, timeCreated: row.time.created });
class Rebaseline extends Error {}
class PreviewMissing extends Error {}
/** A Location can see many short-lived children. Evicted sessions restart with a full S14 baseline. */
const RETAINED_SESSIONS = 8;
const startsTurn = (row: Row) => {
  if (row.type !== 'user' && row.type !== 'synthetic') return false;
  const normalized = normalizeMessage(row);
  return !!normalized && isAuthoredUserMessage(normalized.info);
};
const writtenPrompt = (row: Row) => row.type === 'user' && row.text.length > 0;

export class ChangesSource {
  readonly status: SourceStatus;
  constructor(private readonly session: Pick<Context['session'], 'changes'>) {
    this.status = new SourceStatus(() => typeof session.changes === 'function');
  }
  async read(sessionID: string, after?: string): Promise<ChangesResult> {
    try {
      if (!this.session.changes) throw new Error('S14 absent');
      const result = await this.session.changes({ sessionID, ...(after === undefined ? {} : { after }) });
      if (typeof result?.revision !== 'string' || typeof result.reset !== 'boolean' || !Array.isArray(result.entries)) throw new Error('S14 returned an invalid result');
      this.status.record(sessionID, { status: 'available' });
      return result;
    } catch (error) { this.status.record(sessionID, { status: 'failed', reason: sourceFailure(error) }); throw error; }
  }
}

function apply(previous: Store | undefined, result: ChangesResult): Store {
  if (!result.reset && !previous) throw new Rebaseline('S14 delta without baseline');
  let store: Store = result.reset ? { last: -Infinity } : { ...previous! };
  const originalLast = store.last, ids = new Set<string>();
  let priorSeq = -Infinity;
  for (const entry of result.entries) {
    const { seq, message } = entry;
    if (!Number.isSafeInteger(seq) || seq <= priorSeq || !message?.id || ids.has(message.id)) throw new Error('S14 positions/IDs are not a complete ordered result');
    priorSeq = seq; ids.add(message.id);
    const old = get(store.byID, message.id);
    if (!result.reset && (old ? old.seq !== seq : seq <= originalLast)) throw new Rebaseline('S14 changed an original stored position');
    const occupying = get(store.rows, seq);
    if (occupying && occupying.message.id !== message.id) throw new Error('S14 duplicate stored position');
    store.byID = put(store.byID, message.id, entry); store.rows = put(store.rows, seq, entry);
    if (samsNotice(message) || old && samsNotice(old.message)) store.notices = put(store.notices, seq, samsNotice(message) ? entry : undefined);
    if (message.type === 'compaction' || old?.message.type === 'compaction') store.compactions = put(store.compactions, seq, message.type === 'compaction' ? entry : undefined);
    if (startsTurn(message) || old && startsTurn(old.message)) store.users = put(store.users, seq, startsTurn(message) ? entry : undefined);
    if (writtenPrompt(message) || old && writtenPrompt(old.message)) store.prompts = put(store.prompts, seq, writtenPrompt(message) ? entry : undefined);
    store.last = Math.max(store.last, seq);
  }
  return store;
}

function materialize(store: Store, sessionID: string, revision: string, beforeID?: string, ownership?: StartRecognition) {
  const upper = beforeID === undefined ? undefined : get(store.byID, beforeID)?.seq;
  if (beforeID !== undefined && upper === undefined) throw new PreviewMissing('staged revert boundary is absent from S14');
  const find = (id: string) => { const entry = get(store.byID, id); return entry && (upper === undefined || entry.seq < upper) ? entry : undefined; };
  const notices = [...range(store.notices, undefined, upper)].flatMap(entry => entry ? [{ ...position(entry.message), ...samsNotice(entry.message)!, seq: entry.seq }] : []);
  const compactions = [...range(store.compactions, undefined, upper, true)].filter((entry): entry is Entry => !!entry);
  const completed = compactions.find(entry => entry.message.type === 'compaction' && entry.message.status === 'completed');
  const compaction = completed ? position(completed.message) : null, completedSeq = completed?.seq ?? -Infinity;
  const local = startView(notices, sessionID, notice => notice.seq > completedSeq, compaction?.id ?? 'none', ownership);
  const windows = new WeakMap<Row, ReturnType<typeof nativeWindow.safeParse>>();
  const window = (row: Row) => {
    let decoded = windows.get(row);
    if (!decoded) { decoded = nativeWindow.safeParse(row.type === 'compaction' && row.status === 'completed' ? row.native?.messages : undefined); windows.set(row, decoded); }
    return decoded.success ? decoded.data : null;
  };
  const lookup = (id: string): OpenCodeMessage | null => { const entry = find(id); return entry && local.allows(id) ? normalizeMessage(entry.message, sessionID) : null; };
  const recentUsers: Entry[] = [];
  for (const entry of range(store.users, undefined, upper, true)) if (entry) { recentUsers.push(entry); if (recentUsers.length === ACTIVATION_KEYWORD_WINDOW) break; }
  const recentPrompts: Entry[] = [];
  for (const entry of range(store.prompts, undefined, upper, true)) if (entry) { recentPrompts.push(entry); break; }
  const recentMessages = () => {
    const lower = recentUsers.at(-1)?.seq;
    // Event-first work only selects a due start (message.ts:555-558); it does not form changes.
    // Preserve its latest non-empty authored prompt even beyond five empty/attachment-only turns.
    const older = recentPrompts.filter(entry => lower === undefined || entry.seq < lower);
    const entries = lower === undefined ? older : [...older, ...range(store.rows, lower, upper)];
    return entries.flatMap(entry => { const row = lookup(entry.message.id); return row ? [row] : []; });
  };
  function readHistory(carrierIds: readonly string[] = [], view: HistoryRequestView = { storeOnly: true }): HistoryView {
    const boundary = 'served' in view ? compactions.find(entry => {
      const row = entry.message;
      return row.type === 'compaction' && row.status === 'completed' && (!native(row)
        || row.model?.providerID === view.served.providerID && row.model.id === view.served.id && window(row) !== null);
    }) : undefined;
    const b = boundary?.message, keep = b && !native(b) ? find(String(b.metadata?.keepID)) : undefined;
    const candidates = [...new Set([...notices.map(notice => notice.id), ...carrierIds])].flatMap(id => { const row = find(id); return row ? [row] : []; });
    const proof = b && native(b) ? new Set(nativeMembership(window(b)!, candidates.filter(row => row.seq < boundary!.seq).map(row => row.message))) : new Set<string>();
    const inView = (entry: Entry) => {
      if (!('served' in view) || refused(entry.message)) return false;
      if (proof.has(entry.message.id)) return true;
      if (entry.seq >= (boundary?.seq ?? -Infinity) && ['user', 'synthetic', 'assistant'].includes(entry.message.type)) return true;
      return !!(keep && boundary && keep.seq < boundary.seq && entry.seq >= keep.seq && entry.seq < boundary.seq && keptCarrierIntact(entry.message));
    };
    const facts = local.query();
    const projected = facts.notices.map(({ seq: _seq, producer: _producer, ...notice }) => ({ ...notice, inView: inView(find(notice.id)!) }));
    const noticeKeys = new Map<string, { inView: boolean }>();
    for (const notice of projected) noticeKeys.set(notice.key, { inView: notice.inView || (noticeKeys.get(notice.key)?.inView ?? false) });
    const carriers = new Map<string, { inView: boolean }>();
    for (const id of carrierIds) { const entry = find(id); if (entry) carriers.set(id, { inView: inView(entry) }); }
    return { notices: projected, noticeKeys, carriers, compaction: compaction ? { ...compaction } : null, presence: { ...facts.presence } };
  }
  return { get viewGeneration() { return local.epoch(beforeID === undefined ? revision : JSON.stringify([revision, beforeID])); }, lookup, readHistory,
    get recentMessages() { return recentMessages(); },
    /** Test-only reference probe; production consumes recentMessages, not this getter. */
    get latestAuthoredPrompt() { return recentPrompts[0] ? lookup(recentPrompts[0].message.id) : null; },
    authoredUserIDs: { has: (id: string) => find(id)?.message.type === 'user' },
    get minimalStartPresent() { return local.query().minimal; } };
}

export function createChangesAdapter(source: ChangesSource, startFacts?: MessageHandlerDeps['startFacts'], ownership?: StartRecognition) {
  type Data = ReturnType<typeof materialize>;
  const generations = new Map<string, number>(), replicas = new Map<string, { revision: string; store: Store; data: Data }>();
  const forgotten = new Map<string, number>();
  const flights = new Map<string, Promise<unknown>>();
  return { status: source.status,
    markStale(id: string) { generations.set(id, (generations.get(id) ?? 0) + 1); },
    forget(id: string) {
      replicas.delete(id); forgotten.set(id, (forgotten.get(id) ?? 0) + 1);
      generations.set(id, (generations.get(id) ?? 0) + 1);
    },
    async enter(sessionID: string, view: HistoryRequestView, preview?: { beforeID: string }) {
      const generation = generations.get(sessionID) ?? 0;
      const retention = forgotten.get(sessionID) ?? 0;
      let data: Data | undefined, failure: string | undefined;
      const pending = (flights.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const previous = replicas.get(sessionID);
        let result = await source.read(sessionID, previous?.revision);
        // reset precedes the equality fast path: the full baseline is authoritative even at an equal token.
        if (previous && !result.reset && result.revision === previous.revision) {
          if (retention === (forgotten.get(sessionID) ?? 0)) { replicas.delete(sessionID); replicas.set(sessionID, previous); }
          return previous;
        }
        let store: Store;
        try { store = apply(previous?.store, result); }
        catch (error) {
          if (!(error instanceof Rebaseline)) throw error;
          result = await source.read(sessionID);
          if (!result.reset) throw new Error('S14 refused the required full baseline');
          store = apply(undefined, result);
        }
        const next = { revision: result.revision, store, data: materialize(store, sessionID, result.revision, undefined, ownership) };
        // publish only after complete validation, application and view construction; a deleted
        // session's in-flight read cannot resurrect its cache. Invocation roots survive eviction.
        if (retention === (forgotten.get(sessionID) ?? 0)) {
          replicas.delete(sessionID); replicas.set(sessionID, next);
          if (replicas.size > RETAINED_SESSIONS) replicas.delete(replicas.keys().next().value!);
        }
        return next;
      });
      flights.set(sessionID, pending);
      try {
        const replica = await pending;
        data = preview ? materialize(replica.store, sessionID, replica.revision, preview.beforeID, ownership) : replica.data;
      } catch (error) {
        failure = sourceFailure(error);
        if (!(error instanceof PreviewMissing)) source.status.record(sessionID, { status: 'failed', reason: failure });
      }
      finally { if (flights.get(sessionID) === pending) flights.delete(sessionID); }
      const stale = () => generation !== (generations.get(sessionID) ?? 0), available = () => !!data && !stale();
      const deps: HistoryDeps = {
        historyAvailable: id => id === sessionID && available(),
        presenceEpoch: id => { try { return id === sessionID && available() ? data!.viewGeneration : null; } catch { return null; } },
        readHistory: (id, carrierIds, requested = view): HistoryReadResult => {
          if (id !== sessionID) return { status: 'unavailable', reason: 'session was not materialized at this hook entry' };
          if (stale()) return { status: 'stale', reason: 'owned history event arrived after hook entry' };
          if (!data) return { status: 'unavailable', reason: failure ?? 'S14 unavailable' };
          try { return { status: 'available', storedSnapshot: data.readHistory(carrierIds, requested), membership: 'served' in requested ? 'served' : 'none' }; }
          catch (error) { return { status: 'unavailable', reason: sourceFailure(error) }; }
        }, ...(startFacts ? { startFacts } : {}),
      };
      return { deps, lookup: data?.lookup ?? (() => null),
        /** Test-only reference probe; keep lazy so production does not evaluate it. */
        get latestAuthoredPrompt() { return data?.latestAuthoredPrompt ?? null; },
        get recentMessages() { return data?.recentMessages ?? []; }, authoredUserIDs: data?.authoredUserIDs ?? { has: () => false },
        get minimalStartPresent() { return data?.minimalStartPresent ?? false; } };
    },
  };
}
