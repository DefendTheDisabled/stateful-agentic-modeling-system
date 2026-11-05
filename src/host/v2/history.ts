/** Full ascending S9 is the position-only oracle and the older-Core degraded mode. */
import { randomUUID } from 'node:crypto';
import type { Context, EncodedSessionMessage } from '@sams/opencode-v2';
import type { HistoryView, HistoryPosition, StoredSamsNotice } from '../../session/stored-history.js';
import type { MessageHandlerDeps, HistoryRequestView, HistoryReadResult } from '../../plugin/message.js';
import { normalizeMessages, samsNotice, refused, record } from './normalize.js';
import { SourceStatus, sourceFailure } from './source-status.js';
import { createChangesAdapter, ChangesSource } from './history-changes.js';
import { isAuthoredUserMessage, isUserWrittenTextPart } from '../../session/notice-marker.js';
import { startView, type StartRecognition } from './start-view.js';

export interface HistorySource {
  read(sessionID: string): Promise<readonly EncodedSessionMessage[]>;
  readonly status: SourceStatus;
}

export class S9Source implements HistorySource {
  readonly status: SourceStatus;
  constructor(private readonly session: Pick<Context['session'], 'messages'>) {
    this.status = new SourceStatus(() => typeof this.session.messages === 'function');
  }
  async read(sessionID: string): Promise<readonly EncodedSessionMessage[]> {
    if (!this.session.messages) {
      this.status.record(sessionID, { status: 'absent' });
      throw new Error('S9 absent');
    }
    try {
      const rows = await this.session.messages({ sessionID, order: 'asc' });
      // Do not turn an unreadable page or unexpected envelope into an empty history.
      if (!Array.isArray(rows)) throw new Error('S9 did not return an encoded message array');
      this.status.record(sessionID, { status: 'available' });
      return rows;
    } catch (error) {
      this.status.record(sessionID, { status: 'failed', reason: sourceFailure(error) });
      throw error;
    }
  }
}

const position = (row: EncodedSessionMessage): HistoryPosition => ({ id: row.id, timeCreated: row.time.created });

/** Snapshot data is owned by this hook invocation, never replaced underneath another await. */
export function materializeHistory(rows: readonly EncodedSessionMessage[], sessionID = '', ownership?: StartRecognition, floor?: number, factsOnly = false) {
  // Principal V5-1: every view gets a fresh token, even when every row ID/time stays unchanged.
  // No semantic digest/witness is needed or trusted when the entire source is refreshed anyway.
  const viewGeneration = randomUUID();
  const byID = new Map(rows.map((row, index) => [row.id, index]));
  const snapshotMessages = normalizeMessages(rows, sessionID, factsOnly);
  const normalized = new Map(snapshotMessages.map(message => [message.info.id, message]));
  // Core's synthetic -> LLM projection drops metadata. Only stored native user
  // IDs prove authored stimulus; this also excludes every notice producer.
  const authoredUserIDs = new Set(rows.filter(row => row.type === 'user').map(row => row.id));
  const completed = rows.findLastIndex(row => row.type === 'compaction' && row.status === 'completed');
  const compaction = completed < 0 ? null : position(rows[completed]);
  const notices = rows.flatMap((row, index) => {
    const marker = samsNotice(row);
    if (!marker) return [];
    const copyOf = record(row.metadata?.acf)?.copyOf;
    return [{ ...position(row), ...marker, index, ...(typeof copyOf === 'string' ? { copyOf } : {}) }];
  });
  const local = startView(notices, sessionID, notice => notice.index > completed, compaction?.id ?? 'none', ownership, floor);

  function readHistory(carrierIds: readonly string[] = [], view: HistoryRequestView = { storeOnly: true }): HistoryView {
    // V1 parity: stored position, not a reconstruction of the model's per-part served view.
    // Admission has no membership claim; ICM/request rewriting never withdraws saved delivery.
    const inView = (id: string) => {
      const index = byID.get(id), row = index === undefined ? undefined : rows[index];
      return 'served' in view && index !== undefined && index > completed && row !== undefined
        && !refused(row) && ['user', 'synthetic', 'assistant'].includes(row.type);
    };
    const facts = local.query();
    const projected: StoredSamsNotice[] = facts.notices.map(({ index: _index, producer: _producer, ...row }) =>
      ({ ...row, inView: inView(row.id) }));
    const noticeKeys = new Map<string, { inView: boolean }>();
    for (const row of projected) noticeKeys.set(row.key, { inView: row.inView || (noticeKeys.get(row.key)?.inView ?? false) });
    const carriers = new Map<string, { inView: boolean }>();
    for (const id of carrierIds) if (byID.has(id)) carriers.set(id, { inView: inView(id) });
    return { notices: projected, noticeKeys, carriers, compaction: compaction ? { ...compaction } : null, presence: { ...facts.presence } };
  }
  return { get viewGeneration() { return local.epoch(viewGeneration); },
    rawMessages: snapshotMessages,
    get snapshotMessages() { return ownership ? snapshotMessages.filter(message => local.allows(message.info.id)) : snapshotMessages; },
    lookup: (id: string) => local.allows(id) ? normalized.get(id) ?? null : null,
    readHistory, get minimalStartPresent() { return local.query().minimal; }, authoredUserIDs };
}

export type HistoryDeps = Pick<MessageHandlerDeps, 'readHistory' | 'historyAvailable' | 'presenceEpoch' | 'startFacts'>;

/**
 * P3-b awaits enter at EVERY hook entry, then binds deps only for that invocation. No hooks installed here.
 * Production's per-invocation MessageHandler.forHistory clones already prevent a positive cache from
 * crossing entries. Retain presenceEpoch too: it carries that guarantee for a long-lived handler
 * composition (including a future shared-instance-state fix), independently of the cloning strategy.
 */
export function createHistoryAdapter(source: HistorySource, startFacts?: MessageHandlerDeps['startFacts'], ownership?: StartRecognition,
  refreshFloor?: (sessionID: string) => number | undefined) {
  const generations = new Map<string, number>();
  return {
    status: source.status,
    /** Only P3-b's ownership-checked committed/completed event consumer calls this. */
    markStale(sessionID: string): void { generations.set(sessionID, (generations.get(sessionID) ?? 0) + 1); },
    async enter(sessionID: string, view: HistoryRequestView, preview?: { beforeID: string }) {
      const generation = generations.get(sessionID) ?? 0;
      let data: ReturnType<typeof materializeHistory> | undefined, failure: string | undefined;
      try {
        const rows = await source.read(sessionID);
        const boundary = preview ? rows.findIndex(row => row.id === preview.beforeID) : rows.length;
        // Staged revert is committed AFTER prompt hooks. Preview the exact retained prefix
        // in S9's authoritative ascending order; missing is unknown, never an empty prefix.
        if (boundary < 0) failure = 'staged revert boundary is absent from S9';
        else data = materializeHistory(preview ? rows.slice(0, boundary) : rows, sessionID, ownership, refreshFloor?.(sessionID), true);
      }
      catch (error) {
        failure = sourceFailure(error);
        if (source.status.read(sessionID).s9.status !== 'absent') source.status.record(sessionID, { status: 'failed', reason: failure });
      }
      const stale = () => generation !== (generations.get(sessionID) ?? 0);
      const available = () => data !== undefined && !stale();
      const deps: HistoryDeps = {
        historyAvailable: id => id === sessionID && available(),
        presenceEpoch: id => { try { return id === sessionID && available() ? data!.viewGeneration : null; } catch { return null; } },
        readHistory: (id, carrierIds, requested = view): HistoryReadResult => {
          if (id !== sessionID) return { status: 'unavailable', reason: 'session was not materialized at this hook entry' };
          if (stale()) return { status: 'stale', reason: 'owned history event arrived after hook entry' };
          if (!data) return { status: 'unavailable', reason: failure ?? 'S9 unavailable' };
          // Reconstructed membership in a stored snapshot is NOT proof of actual request delivery.
          try { return { status: 'available', storedSnapshot: data.readHistory(carrierIds, requested), membership: 'served' in requested ? 'served' : 'none' }; }
          catch (error) { return { status: 'unavailable', reason: sourceFailure(error) }; }
        },
        ...(startFacts ? { startFacts } : {}),
      };
      return { deps, rawMessages: data?.rawMessages ?? [], get snapshotMessages() { return data?.snapshotMessages ?? null; }, lookup: (id: string) => data?.lookup(id) ?? null,
        get minimalStartPresent() { return data?.minimalStartPresent ?? false; },
        authoredUserIDs: data?.authoredUserIDs ?? new Set<string>() };
    },
  };
}

/** The S14 swap is the entire adapter, not a source hidden behind full-refresh materialization. */
export function createHookHistory(session: Pick<Context['session'], 'messages' | 'changes'>, startFacts?: MessageHandlerDeps['startFacts'], ownership?: StartRecognition,
  recordedCarriers: (sessionID: string) => readonly string[] = () => [], refreshFloor?: (sessionID: string) => number | undefined) {
  if (typeof session.changes === 'function') return createChangesAdapter(new ChangesSource(session), startFacts, ownership, recordedCarriers, refreshFloor);
  const full = createHistoryAdapter(new S9Source(session), startFacts, ownership, refreshFloor);
  return { status: full.status, markStale: full.markStale, forget: full.markStale,
    async enter(sessionID: string, view: HistoryRequestView, preview?: { beforeID: string }, _suppliedCarriers: readonly string[] = []) {
      const entry = await full.enter(sessionID, view, preview), messages = entry.rawMessages;
      const users = messages.filter(message => isAuthoredUserMessage(message.info));
      const prompts = users.filter(message => message.parts.some(isUserWrittenTextPart));
      return { deps: entry.deps, get minimalStartPresent() { return entry.minimalStartPresent; }, authoredUserIDs: entry.authoredUserIDs,
        lookup: entry.lookup,
        /** Test-only reference probe; production consumes recentMessages. */
        get latestAuthoredPrompt() { return prompts.at(-1) ?? null; },
        get recentMessages() { return prompts.slice(-1); } };
    },
  };
}
