/** S14 upkeep: scan changed rows, retain SAMS facts, discard conversation payloads. */
import type { Context, ChangesResult } from '@sams/opencode-v2';
import type { MessageHandlerDeps, HistoryRequestView, HistoryReadResult, OpenCodeMessage } from '../../plugin/message.js';
import type { HistoryView } from '../../session/stored-history.js';
import { samsNotice, refused, record } from './normalize.js';
import { SourceStatus, sourceFailure } from './source-status.js';
import type { HistoryDeps } from './history.js';
import { startView, type StartRecognition } from './start-view.js';

type Position = { id: string; seq: number; timeCreated: number };
type Notice = Position & { key: string; kind: 'event' | 'context'; copyOf?: string };
/** Notice metadata before the epoch preserves the earliest bound, local ownership and fork facts.
 * No notice body, assistant content, tool output or native replay window is retained. */
export type HistoryRecord = {
  compaction: Position | null;
  notices: Map<string, Notice>;
  carriers: Map<string, (Position & { eligible: boolean }) | undefined>;
  authored: Set<string>;
  prompt: { id: string; seq: number; text: string } | null;
};
class Rebaseline extends Error {}
class PreviewMissing extends Error {}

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

function scan(previous: HistoryRecord | undefined, result: ChangesResult, carrierIDs: ReadonlySet<string>): HistoryRecord {
  if (!result.reset && !previous) throw new Rebaseline('S14 delta without baseline');
  const prior = result.reset ? undefined : previous;
  const next: HistoryRecord = { compaction: prior?.compaction ?? null, notices: new Map(prior?.notices),
    carriers: new Map([...carrierIDs].map(id => [id, prior?.carriers.get(id)])),
    authored: prior?.authored ?? new Set(), prompt: prior?.prompt ?? null };
  const ids = new Set<string>();
  let seq = -Infinity;
  for (const entry of result.entries) {
    const row = entry.message;
    if (!Number.isSafeInteger(entry.seq) || entry.seq <= seq || !row?.id || ids.has(row.id)) throw new Error('S14 positions/IDs are not a complete ordered result');
    seq = entry.seq; ids.add(row.id);
    const known = prior?.notices.get(row.id) ?? prior?.carriers.get(row.id)
      ?? (prior?.prompt?.id === row.id ? prior.prompt : undefined)
      ?? (prior?.compaction?.id === row.id ? prior.compaction : undefined);
    if (known && known.seq !== seq) throw new Rebaseline('S14 changed an original stored position');
    const position = { id: row.id, seq, timeCreated: row.time.created };
    const notice = samsNotice(row);
    if (notice) {
      const copyOf = record(row.metadata?.acf)?.copyOf;
      next.notices.set(row.id, { ...position, key: notice.key, kind: notice.kind,
        ...(typeof copyOf === 'string' ? { copyOf } : {}) });
    } else next.notices.delete(row.id);
    if (carrierIDs.has(row.id)) next.carriers.set(row.id, { ...position,
      eligible: !refused(row) && ['user', 'synthetic', 'assistant'].includes(row.type) });
    if (row.type === 'compaction' && row.status === 'completed') {
      if (seq >= (next.compaction?.seq ?? -Infinity)) next.compaction = position;
    } else if (prior?.compaction?.id === row.id) throw new Rebaseline('Latest completed compaction changed kind/status');
    if (row.type === 'user') {
      if (prior && !prior.authored.has(row.id) && seq <= Math.max(prior.prompt?.seq ?? -Infinity, prior.compaction?.seq ?? -Infinity))
        throw new Rebaseline('S14 inserted an authored message at an old position');
      if (!next.authored.has(row.id)) {
        if (next.authored === prior?.authored) next.authored = new Set(next.authored);
        next.authored.add(row.id);
      }
      if (row.text.length && seq >= (next.prompt?.seq ?? -Infinity)) next.prompt = { id: row.id, seq, text: row.text };
      else if (prior?.prompt?.id === row.id) throw new Rebaseline('Latest non-empty authored prompt was cleared');
    } else if (next.authored.has(row.id)) throw new Rebaseline('Authored message changed kind');
  }
  return next;
}

function project(record: HistoryRecord, sessionID: string, revision: string, ownership?: StartRecognition, floor?: number) {
  const notices = [...record.notices.values()].sort((a, b) => a.seq - b.seq);
  const cutoff = record.compaction?.seq ?? -Infinity;
  const local = startView(notices, sessionID, notice => notice.seq > cutoff, record.compaction?.id ?? 'none', ownership, floor);
  const prompt = (): OpenCodeMessage | null => record.prompt ? {
    info: { id: record.prompt.id, sessionID, role: 'user' }, parts: [{ type: 'text', text: record.prompt.text }],
  } : null;
  function readHistory(carrierIDs: readonly string[] = [], view: HistoryRequestView = { storeOnly: true }): HistoryView {
    const inView = (position: { seq: number }) => 'served' in view && position.seq > cutoff;
    const facts = local.query();
    const projected = facts.notices.map(({ seq, ...notice }) => ({ ...notice, inView: inView({ seq }) }));
    const noticeKeys = new Map<string, { inView: boolean }>();
    for (const notice of projected) noticeKeys.set(notice.key, { inView: notice.inView || (noticeKeys.get(notice.key)?.inView ?? false) });
    const carriers = new Map<string, { inView: boolean }>();
    for (const id of carrierIDs) {
      const position = record.carriers.get(id) ?? record.notices.get(id);
      if (position) carriers.set(id, { inView: (!('eligible' in position) || position.eligible) && inView(position) });
    }
    const c = record.compaction;
    return { notices: projected, noticeKeys, carriers, compaction: c ? { id: c.id, timeCreated: c.timeCreated } : null,
      presence: { ...facts.presence } };
  }
  return { get viewGeneration() { return local.epoch(revision); }, readHistory,
    lookup: (id: string): OpenCodeMessage | null => {
      if (record.prompt?.id === id) return prompt();
      const notice = record.notices.get(id);
      return notice && local.allows(id) ? { info: { id, sessionID, role: 'user',
        notice: { producer: 'sams', key: notice.key, kind: notice.kind } }, parts: [] } : null;
    },
    get latestAuthoredPrompt() { return prompt(); },
    // Event-first work only selects a due start; request stimulus comes from Core's prepared list.
    get recentMessages() { const p = prompt(); return p ? [p] : []; },
    authoredUserIDs: { has: (id: string) => record.authored.has(id) },
    get minimalStartPresent() { return local.query().minimal; } };
}

export function createChangesAdapter(source: ChangesSource, startFacts?: MessageHandlerDeps['startFacts'], ownership?: StartRecognition,
  recordedCarriers: (sessionID: string) => readonly string[] = () => [], refreshFloor?: (sessionID: string) => number | undefined) {
  type Saved = { revision: string; record: HistoryRecord };
  const generations = new Map<string, number>(), records = new Map<string, Saved>();
  const forgotten = new Map<string, number>(), flights = new Map<string, Promise<unknown>>();
  return { status: source.status,
    markStale(id: string) { generations.set(id, (generations.get(id) ?? 0) + 1); },
    forget(id: string) {
      records.delete(id); forgotten.set(id, (forgotten.get(id) ?? 0) + 1);
      generations.set(id, (generations.get(id) ?? 0) + 1);
    },
    async enter(sessionID: string, view: HistoryRequestView, preview?: { beforeID: string }, suppliedCarriers: readonly string[] = []) {
      const generation = generations.get(sessionID) ?? 0, retention = forgotten.get(sessionID) ?? 0;
      let data: ReturnType<typeof project> | undefined, failure: string | undefined;
      const pending = (flights.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const previous = records.get(sessionID);
        const carrierIDs = new Set([...recordedCarriers(sessionID), ...suppliedCarriers]);
        // A staged revert needs one full pass for its prefix: there is no all-message position index.
        let result = await source.read(sessionID, preview ? undefined : previous?.revision);
        if (previous && !result.reset && [...carrierIDs].some(id => !previous.record.carriers.has(id)
          && !result.entries.some(entry => entry.message.id === id))) result = await source.read(sessionID);
        let record: HistoryRecord;
        try { record = scan(previous?.record, result, carrierIDs); }
        catch (error) {
          if (!(error instanceof Rebaseline)) throw error;
          result = await source.read(sessionID);
          if (!result.reset) throw new Error('S14 refused the required full baseline');
          record = scan(undefined, result, carrierIDs);
        }
        const next = { revision: result.revision, record };
        // Deleted/reverted sessions cannot be resurrected by a read already in flight.
        if (retention === (forgotten.get(sessionID) ?? 0)) records.set(sessionID, next);
        if (!preview) return project(record, sessionID, result.revision, ownership, refreshFloor?.(sessionID));
        const boundary = result.entries.findIndex(entry => entry.message.id === preview.beforeID);
        if (boundary < 0) throw new PreviewMissing('staged revert boundary is absent from S14');
        const prefix = scan(undefined, { ...result, reset: true, entries: result.entries.slice(0, boundary) }, carrierIDs);
        return project(prefix, sessionID, JSON.stringify([result.revision, preview.beforeID]), ownership, refreshFloor?.(sessionID));
      });
      flights.set(sessionID, pending);
      try { data = await pending; }
      catch (error) {
        failure = sourceFailure(error);
        if (!(error instanceof PreviewMissing)) source.status.record(sessionID, { status: 'failed', reason: failure });
      } finally { if (flights.get(sessionID) === pending) flights.delete(sessionID); }
      const stale = () => generation !== (generations.get(sessionID) ?? 0), available = () => !!data && !stale();
      const deps: HistoryDeps = {
        historyAvailable: id => id === sessionID && available(),
        presenceEpoch: id => { try { return id === sessionID && available() ? data!.viewGeneration : null; } catch { return null; } },
        readHistory: (id, carrierIDs, requested = view): HistoryReadResult => {
          if (id !== sessionID) return { status: 'unavailable', reason: 'session was not materialized at this hook entry' };
          if (stale()) return { status: 'stale', reason: 'owned history event arrived after hook entry' };
          if (!data) return { status: 'unavailable', reason: failure ?? 'S14 unavailable' };
          try { return { status: 'available', storedSnapshot: data.readHistory(carrierIDs, requested), membership: 'served' in requested ? 'served' : 'none' }; }
          catch (error) { return { status: 'unavailable', reason: sourceFailure(error) }; }
        }, ...(startFacts ? { startFacts } : {}),
      };
      return { deps, lookup: (id: string) => data?.lookup(id) ?? null,
        get latestAuthoredPrompt() { return data?.latestAuthoredPrompt ?? null; },
        get recentMessages() { return data?.recentMessages ?? []; }, authoredUserIDs: data?.authoredUserIDs ?? { has: () => false },
        get minimalStartPresent() { return data?.minimalStartPresent ?? false; } };
    },
  };
}
