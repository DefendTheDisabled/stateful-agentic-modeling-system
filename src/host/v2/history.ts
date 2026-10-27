/** CP107 P3a / R11. Full, ascending S9 refresh ONCE per hook entry; no invented seq/cursor witness. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Context, EncodedSessionMessage } from '@sams/opencode-v2';
import type { HistoryView, HistoryPosition, StoredSamsNotice } from '../../session/stored-history.js';
import type { MessageHandlerDeps, HistoryRequestView, HistoryReadResult } from '../../plugin/message.js';
import { normalizeMessages, samsNotice, refused, keptCarrierIntact } from './normalize.js';
import { SourceStatus, sourceFailure } from './source-status.js';
import { createChangesAdapter, ChangesSource } from './history-changes.js';
import { ACTIVATION_KEYWORD_WINDOW } from '../../constants.js';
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

/** Native JSON replay validation, mirrored from @opencode/ai at ede71dcb74; no runtime host import. */
import { z } from 'zod';
const object = z.record(z.string(), z.unknown());
const providerMetadata = z.record(z.string(), object);
const cache = z.object({ type: z.enum(['ephemeral', 'persistent']), ttlSeconds: z.number().optional() });
const common = { cache: cache.optional(), metadata: object.optional(), providerMetadata: providerMetadata.optional() };
const fileContent = z.union([z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('file'), uri: z.string(), mime: z.string(), name: z.string().optional() })]);
const source = z.union([
  z.object({ type: z.enum(['bytes', 'base64']), data: z.string(), mediaType: z.string() }),
  z.object({ type: z.literal('url'), url: z.string(), mediaType: z.string().optional(), expiresAt: z.number().optional() }),
  z.object({ type: z.literal('ref'), provider: z.string(), id: z.string(), mediaType: z.string().optional() }),
]);
const media = z.object({ source, providerMetadata: providerMetadata.optional(), info: z.object({
  width: z.number().optional(), height: z.number().optional(), durationSeconds: z.number().optional(), sampleRate: z.number().optional(),
  channels: z.number().optional(), encoding: z.string().optional(), format: z.string().optional(),
}).optional() });
export const nativeWindow = z.array(z.object({ id: z.string().optional(), role: z.enum(['system', 'user', 'assistant', 'tool']),
  metadata: object.optional(), content: z.array(z.union([
    z.object({ type: z.literal('text'), text: z.string(), ...common }),
    z.object({ type: z.literal('reasoning'), text: z.string(), encrypted: z.string().optional(), ...common }),
    z.object({ type: z.literal('media'), media, filename: z.string().optional(), ...common }),
    z.object({ type: z.literal('tool-call'), id: z.string(), name: z.string(), namespace: z.string().optional(), input: z.unknown(),
      providerExecuted: z.boolean().optional(), ...common }),
    z.object({ type: z.literal('tool-result'), id: z.string(), name: z.string(), namespace: z.string().optional(),
      result: z.union([z.object({ type: z.enum(['json', 'text', 'error']), value: z.unknown() }),
        z.object({ type: z.literal('content'), value: z.array(fileContent) })]), providerExecuted: z.boolean().optional(), ...common }),
    z.object({ type: z.literal('compaction'), provider: z.string(), id: z.string().optional(), encrypted: z.string().optional(),
      text: z.string().nullable().optional() }).refine(p => (p.encrypted !== undefined) !== (p.text !== undefined)),
    z.object({ type: z.literal('effort'), effort: z.string().optional(), previous: z.string().optional() }),
  ])) }));

type Completed = Extract<EncodedSessionMessage, { type: 'compaction'; status: 'completed' }>;
const native = (row: EncodedSessionMessage): row is Completed => row.type === 'compaction'
  && row.status === 'completed' && row.native?.messages !== undefined;
const position = (row: EncodedSessionMessage): HistoryPosition => ({ id: row.id, timeCreated: row.time.created });

/** Content proof, not ID-only credit, for original rows echoed inside a provider replacement window. */
export function nativeMembership(window: z.infer<typeof nativeWindow>, rows: readonly EncodedSessionMessage[]): string[] {
  const byID = new Map(window.filter(message => message.id !== undefined).map(message => [message.id!, message]));
  const results = window.flatMap(message => message.content).filter(part => part.type === 'tool-result');
  return rows.filter(row => {
    if (refused(row)) return false;
    const message = byID.get(row.id);
    if (row.type === 'user' || row.type === 'synthetic') {
      return message?.content.some(part => part.type === 'text' && part.text === row.text);
    }
    if (row.type !== 'assistant' || !row.content.some(part => part.type !== 'reasoning')) return false;
    return row.content.every(part => {
      if (part.type === 'reasoning') return true;
      if (part.type === 'text') return message?.content.some(p => p.type === 'text' && p.text === part.text);
      if (part.state.status !== 'completed') return false;
      const result = results.find(p => p.id === part.id && p.name === part.name)?.result;
      const content = part.state.content;
      return result && (result.type === 'content' ? isDeepStrictEqual(result.value, content)
        : result.type === 'text' && Array.isArray(content) && content.length === 1
          && content[0].type === 'text' && content[0].text === result.value);
    });
  }).map(row => row.id);
}

/** Snapshot data is owned by this hook invocation, never replaced underneath another await. */
export function materializeHistory(rows: readonly EncodedSessionMessage[], sessionID = '', ownership?: StartRecognition) {
  // Principal V5-1: every view gets a fresh token, even when every row ID/time stays unchanged.
  // No semantic digest/witness is needed or trusted when the entire source is refreshed anyway.
  const viewGeneration = randomUUID();
  const byID = new Map(rows.map((row, index) => [row.id, index]));
  const snapshotMessages = normalizeMessages(rows, sessionID);
  const normalized = new Map(snapshotMessages.map(message => [message.info.id, message]));
  // Core's synthetic -> LLM projection drops metadata. Only stored native user
  // IDs prove authored stimulus; this also excludes every notice producer.
  const authoredUserIDs = new Set(rows.filter(row => row.type === 'user').map(row => row.id));
  // Decode each provider window once per materialization, not again for each sync consumption.
  const windows = new Map<string, z.infer<typeof nativeWindow> | null>();
  for (const row of rows) if (native(row)) {
    const decoded = nativeWindow.safeParse(row.native!.messages);
    windows.set(row.id, decoded.success ? decoded.data : null);
  }
  const completed = rows.findLastIndex(row => row.type === 'compaction' && row.status === 'completed');
  const compaction = completed < 0 ? null : position(rows[completed]);
  const notices = rows.flatMap((row, index) => {
    const marker = samsNotice(row);
    return marker ? [{ ...position(row), ...marker, index }] : [];
  });
  const local = startView(notices, sessionID, notice => notice.index > completed, compaction?.id ?? 'none', ownership);

  function readHistory(carrierIds: readonly string[] = [], view: HistoryRequestView = { storeOnly: true }): HistoryView {
    // Admission has no model. Existence and obligation only, NEVER membership.
    const membership = new Set<string>();
    if ('served' in view) {
      const replayable = (row: EncodedSessionMessage) => !native(row)
        || (row.model?.providerID === view.served.providerID && row.model.id === view.served.id
          && windows.get(row.id) !== null);
      const boundary = rows.findLastIndex(row => row.type === 'compaction' && row.status === 'completed' && replayable(row));
      for (let i = Math.max(0, boundary); i < rows.length; i++) {
        const row = rows[i];
        if (!replayable(row) || refused(row)) continue;
        if (native(row)) {
          const window = windows.get(row.id)!;
          for (const id of nativeMembership(window, rows.slice(0, i))) membership.add(id);
          continue;
        }
        if (row.type === 'user' || row.type === 'synthetic' || row.type === 'assistant') membership.add(row.id);
      }
      const first = rows[boundary];
      const keep = first && !native(first) ? byID.get(String(first.metadata?.keepID)) : undefined;
      if (keep !== undefined && keep < boundary) {
        for (let i = keep; i < boundary; i++) if (keptCarrierIntact(rows[i])) membership.add(rows[i].id);
      }
    }
    const facts = local.query();
    const projected: StoredSamsNotice[] = facts.notices.map(({ index: _index, producer: _producer, ...row }) =>
      ({ ...row, inView: membership.has(row.id) }));
    const noticeKeys = new Map<string, { inView: boolean }>();
    for (const row of projected) noticeKeys.set(row.key, { inView: row.inView || (noticeKeys.get(row.key)?.inView ?? false) });
    const carriers = new Map<string, { inView: boolean }>();
    for (const id of carrierIds) if (byID.has(id)) carriers.set(id, { inView: membership.has(id) });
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
export function createHistoryAdapter(source: HistorySource, startFacts?: MessageHandlerDeps['startFacts'], ownership?: StartRecognition) {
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
        else data = materializeHistory(preview ? rows.slice(0, boundary) : rows, sessionID, ownership);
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
export function createHookHistory(session: Pick<Context['session'], 'messages' | 'changes'>, startFacts?: MessageHandlerDeps['startFacts'], ownership?: StartRecognition) {
  if (typeof session.changes === 'function') return createChangesAdapter(new ChangesSource(session), startFacts, ownership);
  const full = createHistoryAdapter(new S9Source(session), startFacts, ownership);
  return { status: full.status, markStale: full.markStale, forget: full.markStale,
    async enter(...args: Parameters<typeof full.enter>) {
      const entry = await full.enter(...args), messages = entry.rawMessages;
      const users = messages.filter(message => isAuthoredUserMessage(message.info));
      const prompts = users.filter(message => message.parts.some(isUserWrittenTextPart));
      const first = users.at(-ACTIVATION_KEYWORD_WINDOW) ?? users[0];
      const boundary = first ? messages.indexOf(first) : messages.length;
      return { deps: entry.deps, get minimalStartPresent() { return entry.minimalStartPresent; }, authoredUserIDs: entry.authoredUserIDs,
        lookup: entry.lookup,
        /** Test-only reference probe; production consumes recentMessages. */
        get latestAuthoredPrompt() { return prompts.at(-1) ?? null; },
        get recentMessages() { return [...prompts.slice(-1).filter(message => messages.indexOf(message) < boundary), ...messages.slice(boundary)]
          .filter(message => entry.lookup(message.info.id) !== null); } };
    },
  };
}
