import type { Context, SessionContext, SessionPrompt, SessionInfo } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { OpenCodeMessage, NoticeStoreInput } from '../../plugin/message.js';
import { hasAdoptedLifecycleAuthority, readMigrationStatus } from '../../plugin/lifecycle-authority.js';
import type { Activation } from './activation.js';
import { createHookHistory } from './history.js';
import { admissionIdentity } from './identity.js';
import { attachAdmission, noticeWriter, startFallback, tailMessage, minimalStartKey, type NoticePolicy } from './notices.js';
import { record } from './normalize.js';
import { forkSettlement, forkCopy } from './fork.js';
import { pendingStartStore } from './pending-start.js';
import { parseStartSelectionMs } from '../../session/stored-history.js';
import { startOwnership } from './start-ownership.js';
import { readRecordedCarriers } from '../../injection/held-state.js';

/** Internal DTO only: host identity survives summaries without inventing authored text. */
const identityCarrier = (sessionID: string, agent: string): OpenCodeMessage => ({
  info: { id: 'request:identity', sessionID, role: 'user', agent }, parts: [],
});

/** Adapt the ACTUAL prepared messages for shared stimulus logic, not the S9 snapshot as delivery. */
export function requestMessages(input: readonly unknown[], sessionID: string, agent: string,
  snapshot: readonly OpenCodeMessage[] | ((id: string) => OpenCodeMessage | null),
  authoredIDs?: Pick<ReadonlySet<string>, 'has'>): OpenCodeMessage[] {
  const byID = typeof snapshot === 'function' ? undefined : new Map(snapshot.map(message => [message.info.id, message]));
  const lookup = typeof snapshot === 'function' ? snapshot : (id: string) => byID!.get(id) ?? null;
  const authored = authoredIDs ?? { has: (id: string) => { const message = lookup(id); return message?.info.role === 'user'
    && !message.parts.some(part => part.synthetic === true); } };
  const calls = new Map<string, { name: string; input: Record<string, unknown> | undefined }>();
  for (const value of input) {
    const message = record(value);
    for (const value of Array.isArray(message?.content) ? message.content : []) {
      const part = record(value);
      if (part?.type === 'tool-call' && typeof part.id === 'string' && typeof part.name === 'string') {
        calls.set(part.id, { name: part.name, input: record(part.input) });
      }
    }
  }
  const messages: OpenCodeMessage[] = [];
  for (const [index, value] of input.entries()) {
    const message = record(value);
    if (!message || !['user', 'assistant', 'tool'].includes(String(message.role))) continue;
    const id = typeof message.id === 'string' ? message.id : `request:${index}`;
    // Skills, shells, recovery narration and ID-less native replay are not a new task.
    if (message.role === 'user' && !authored.has(id)) continue;
    const previous = lookup(id);
    const synthetic = previous?.parts.some(part => part.synthetic === true) ?? false;
    const parts: OpenCodeMessage['parts'] = [];
    for (const value of Array.isArray(message.content) ? message.content : []) {
      const part = record(value);
      if (part?.type === 'text' && typeof part.text === 'string') parts.push({ type: 'text', text: part.text, synthetic });
      if (part?.type !== 'tool-result' || typeof part.id !== 'string') continue;
      const call = calls.get(part.id), result = record(part.result);
      if (call && ['read', 'grep', 'glob', 'webfetch'].includes(call.name)) {
        const output = result?.type === 'text' ? result.value : result?.type === 'content' && Array.isArray(result.value)
          ? result.value.flatMap(value => { const p = record(value); return p?.type === 'text' ? [p.text] : []; }).join('\n') : '';
        parts.push({ type: 'tool', tool: call.name, callID: part.id,
          state: { status: 'completed', input: call.input, output: typeof output === 'string' ? output : '' } });
      }
    }
    messages.push({ info: { ...previous?.info, id, sessionID,
      role: previous?.info.summary || message.role !== 'user' ? 'assistant' : 'user', agent }, parts });
  }
  // A child may have only a checkpoint + assistant/tool rows after compaction.
  // Resolve its authoritative event.agent even when no authored user row survives.
  messages.unshift(identityCarrier(sessionID, agent));
  return messages;
}

export async function registerWork(context: Context, activation: Activation, state: SAMSPluginState,
  options: { policy?: NoticePolicy } = {}) {
  const report = (kind: string, error: unknown) => {
    try { activation.record('work-failed', { owner: activation.owner, kind, error: String(error) }); } catch { /* nonfatal */ }
  };
  const ownership = startOwnership(state.db!, state.projectPath, report);
  // The activation owns refresh floors, not the replaceable/reverted history records.
  const refreshFloors = new Map<string, number>();
  const floor = (id: string) => refreshFloors.get(id);
  const history = { ...createHookHistory(context.session, (id, agent) =>
    (state.systemInstructionHandler?.getSessionStartFacts(agent ?? 'unknown', id) ?? '')
      + (floor(id) === undefined ? '' : '\n\nThis is the current SAMS snapshot; it supersedes any earlier SAMS snapshot in this conversation.'), ownership,
    id => readRecordedCarriers(state.db!, id).carrierIds, floor),
    noteRefresh(id: string, created: number) { refreshFloors.set(id, Math.max(created, floor(id) ?? -Infinity)); } };
  const minimal = new Map<string, NoticeStoreInput>();
  const pendingForkFacts = new Map<string, NoticeStoreInput>();
  const stagedAdmissions = new Map<string, string>();
  // P3c: fork inheritance settles before SAMS's first write in a forked session.
  const forks = forkSettlement(context, activation, state);
  const recordOwnership = (key: string) => {
    try { ownership.record(key); return true; }
    catch (error) { report('start-ownership:save', error); return false; }
  };
  const pendingStarts = pendingStartStore(state.db!, report);
  const identify = (session: SessionInfo, agent: string) => {
    const { context: sessionContext } = state.sessionManager.getOrCreateSession(state.db!, session.id, state.projectPath, agent);
    state.sessionManager.setResolvedAgentName(session.id, agent, state.db!);
    if (session.parentID !== undefined) state.sessionManager.addToSessionTree(session.parentID, session.id, agent,
      session.model ? `${session.model.providerID}/${session.model.id}` : 'unknown', state.db!);
    return sessionContext;
  };
  const eligible = (session: SessionInfo, agent: string) => {
    if (!state.resolvedConfig.hook_enabled || !state.systemInstructionHandler) return false;
    // P2b: prime the snapshot with KNOWN ancestry before reading any facts.
    return state.systemInstructionHandler.getStableInstructions(agent, session.parentID !== undefined, session.id) !== null;
  };
  type Entry = Awaited<ReturnType<typeof history.enter>>;
  const restorePending = (id: string, entry: Entry) => {
    const read = entry.deps.readHistory!(id, [], { storeOnly: true });
    if (read.status !== 'available') return;
    const saved = pendingStarts.read(id);
    const session = state.sessionManager.getSession(id);
    if (!session || !saved) return;
    // Core can run a manual compaction while a notice waits at idle, then promote that
    // SAME notice into the new epoch. Retire on a stored key or a current start already
    // present (as the shared handler does after revert), not on the diagnostic epochId.
    if (read.storedSnapshot.noticeKeys.has(saved.key) || read.storedSnapshot.presence.present) {
      pendingStarts.remove(id);
      if (!session.startWrite && session.pendingStart?.key === saved.key) session.pendingStart = null;
      if (minimal.get(id)?.key === saved.key) minimal.delete(id);
      return;
    }
    if (minimalStartKey(saved.key)) {
      if (!minimal.has(id)) minimal.set(id, { producer: 'sams', key: saved.key, text: saved.text, kind: 'context' });
    } else if (!session.pendingStart && !read.storedSnapshot.presence.present) {
      session.pendingStart = { key: saved.key, text: saved.text, selectionMs: saved.selectionMs };
    }
  };
  const minimalStart = (id: string, entry: Entry): NoticeStoreInput | null => {
    const view = entry.deps.readHistory!(id, [], { storeOnly: true });
    if (view.status !== 'available') return null;
    if (entry.minimalStartPresent || view.storedSnapshot.presence.present) { minimal.delete(id); return null; }
    let notice = minimal.get(id);
    if (notice && view.storedSnapshot.noticeKeys.has(notice.key)) { minimal.delete(id); notice = undefined; }
    if (!notice) {
      // CP-060 scopes dedupe by session. No consumer depends on the old random suffix.
      notice = { producer: 'sams', key: ownership.minimalKey(view.storedSnapshot.presence.epochId), kind: 'context', text: `\n\nYour session ID: ${id}` };
      minimal.set(id, notice);
    }
    return notice;
  };
  /** ISC 11691: copied state remains valid, but the source session's facts do not identify this session. */
  const forkFacts = (session: SessionInfo, agent: string, entry: Entry): NoticeStoreInput | null => {
    const id = session.id, key = `start-facts:${id}`;
    const read = entry.deps.readHistory!(id, [], { storeOnly: true });
    if (read.status !== 'available') return null;
    if (read.storedSnapshot.noticeKeys.has(key)) { pendingForkFacts.delete(id); return null; }
    const start = read.storedSnapshot.notices.findLast(notice => notice.kind === 'context');
    // Core ede71dcb74: projector.ts:187,213 makes copy IDs `fromEvent_seq`; fresh admission notices
    // use message-updater.ts:168-174, and our synthetic writes omit id (session/session.ts:313).
    // Import preserves these IDs but drops Session.Info.fork (transfer.ts:93-109), so the
    // stored row's origin, not the session flag, governs. Normal own starts pay no SQL read.
    if (!start || !forkCopy(start.id)) return null;
    // A handover copies this session's own facts. A later fork preserves copyOf but remaps all row IDs.
    // This optional primitive is validated by both native adapters, not added to v1's shared history contract.
    const copyOf = (start as typeof start & { copyOf?: string }).copyOf;
    if (typeof copyOf === 'string' && read.storedSnapshot.notices.some(notice => notice.id === copyOf)) return null;
    const adopted = hasAdoptedLifecycleAuthority(readMigrationStatus(state.db!));
    const current = read.storedSnapshot.presence.present || (!adopted && entry.minimalStartPresent);
    if (!current) return null;
    let notice = pendingForkFacts.get(id);
    if (!notice) {
      const facts = state.systemInstructionHandler?.getSessionStartFacts(agent, id);
      if (!facts) return null;
      notice = { producer: 'sams', key, kind: 'event',
        text: `These facts apply to this session and replace the inherited session facts:${facts}` };
      pendingForkFacts.set(id, notice);
    }
    return notice;
  };
  type Completion = { stale: boolean };
  const noteStale = (entry: Entry | undefined, sessionID: string, completion?: Completion) => {
    if (completion && entry && !entry.deps.historyAvailable!(sessionID)) {
      completion.stale = entry.deps.readHistory!(sessionID, [], { storeOnly: true }).status === 'stale';
    }
  };
  const prompt = async (event: SessionPrompt, completion?: Completion) => {
    let entry: Entry | undefined;
    try {
    const { session, agent } = await admissionIdentity(context, event.sessionID);
    if (!state.resolvedConfig.hook_enabled || !state.systemInstructionHandler) return;
    const cognitive = eligible(session, agent);
    const sessionContext = identify(session, agent);
    const output = { message: { role: 'user', agent, sessionID: event.sessionID },
      parts: [{ type: 'text', text: event.prompt.text }], notices: [] as NoticeStoreInput[] };
    if (!cognitive) { await state.messageHandler!.handleChatMessage({ sessionID: event.sessionID, agent }, output); return; }
    if (session.revert && stagedAdmissions.get(event.sessionID) !== session.revert.messageID) {
      stagedAdmissions.set(event.sessionID, session.revert.messageID);
      // Old waiting inputs will be deleted by this commit. Do not reuse an unrequested
      // pre-undo selection; an already-requested writer remains the one-key authority.
      state.sessionManager.markHistoryRemoval(event.sessionID);
      if (!sessionContext.startWrite) {
        sessionContext.pendingStart = null;
        pendingStarts.remove(event.sessionID);
      }
      minimal.delete(event.sessionID);
    } else if (!session.revert) stagedAdmissions.delete(event.sessionID);
    entry = await history.enter(event.sessionID, { storeOnly: true }, session.revert ? { beforeID: session.revert.messageID } : undefined);
    if (!activation.admitting) return;
    restorePending(event.sessionID, entry);
    await forks.settle(session, entry.deps, 'prompt');
    if (!activation.admitting) return;
    // Readiness belongs to a successful attachment, not an internally selected/discarded block.
    let ready = false;
    await state.messageHandler!.forHistory({ ...entry.deps, onRuntimeReady: () => { ready = true; } })
      .handleChatMessage({ sessionID: event.sessionID, agent, messageID: event.messageID }, output);
    if (!activation.admitting || !entry.deps.historyAvailable!(event.sessionID)) return;
    const facts = forkFacts(session, agent, entry);
    if (!hasAdoptedLifecycleAuthority(readMigrationStatus(state.db!))) {
      const notice = facts ?? minimalStart(event.sessionID, entry);
      if (notice && (notice.kind !== 'context' || recordOwnership(notice.key))) attachAdmission(event, [notice]);
      return;
    }
    if (activation.admitting && entry.deps.historyAvailable!(event.sessionID)) {
      const notices = output.notices.filter(notice => notice.kind !== 'context' || recordOwnership(notice.key));
      attachAdmission(event, notices);
      if (facts) attachAdmission(event, [facts]);
      if (ready && notices.length) state.host?.readiness?.publish(state.projectPath, 'admission');
    }
    } finally { noteStale(entry, event.sessionID, completion); }
  };
  const prepare = async (sessionID: string, event?: SessionContext, completion?: Completion) => {
    const policy = options.policy ?? event?.notices?.requestOnly ?? 'allow';
    let entry: Entry | undefined;
    try {
    const identity = event ? { session: await context.session.get({ sessionID }), agent: event.agent }
      : await admissionIdentity(context, sessionID);
    const { session, agent } = identity;
    if (session.id !== sessionID || session.location.directory !== context.location.directory
      || !state.resolvedConfig.hook_enabled || !state.systemInstructionHandler) return;
    const cognitive = eligible(session, agent);
    const sessionContext = identify(session, agent);
    if (!cognitive) {
      if (event) await state.messageHandler!.handleTransform({ purpose: 'prompt', notices: { requestOnly: policy } },
        { messages: [{ info: { id: 'request:excluded', sessionID, role: 'user', agent }, parts: [] }] });
      return;
    }
    // Core withholds ordinary requests during staged control; events do not select against it.
    if (session.revert) return;
    entry = await history.enter(sessionID, event ? { served: event.model } : { storeOnly: true });
    if (!activation.admitting || !entry.deps.historyAvailable!(sessionID)) return;
    restorePending(sessionID, entry);
    await forks.settle(session, entry.deps, event ? 'context' : 'refresh');
    if (!activation.admitting) return;
    const nativeWriter = noticeWriter(context, sessionID, entry.deps, activation, notice => {
      if (notice.producer !== 'sams' || notice.kind !== 'context') return;
      const read = entry!.deps.readHistory!(sessionID, [], { storeOnly: true });
      if (read.status !== 'available') return; // a removed/obsolete session must not recreate the record
      pendingStarts.save({ sessionID, key: notice.key, text: notice.text,
        selectionMs: parseStartSelectionMs(notice.key)
          ?? (sessionContext.pendingStart?.key === notice.key ? sessionContext.pendingStart.selectionMs : null) ?? Date.now(),
        epochId: read.storedSnapshot.presence.epochId });
    });
    const writer = { ...nativeWriter, store: async (notice: NoticeStoreInput) => {
      if (!activation.admitting || activation.abort.signal.aborted) return 'refused' as const;
      // Provenance must exist BEFORE Core can queue a row. A failed ownership write
      // must neither queue an unowned start nor bypass P3e's pending persistence.
      if (notice.kind === 'context' && !recordOwnership(notice.key)) return 'refused' as const;
      return nativeWriter.store(notice);
    } };
    const generation = state.sessionManager.historyGeneration(sessionID);
    const facts = forkFacts(session, agent, entry);
    if (!hasAdoptedLifecycleAuthority(readMigrationStatus(state.db!))) {
      state.sessionManager.updateLastActivity(sessionID, state.db!);
      sessionContext.samsLifecycleAdopted = false;
      sessionContext.noticeHistory = null;
      if (event) sessionContext.message_count = (sessionContext.message_count ?? 0) + 1;
      const notice = facts ?? minimalStart(sessionID, entry);
      if (notice) await writer.store(notice);
    } else {
      const presence = entry.deps.readHistory!(sessionID, [], { storeOnly: true });
      // Event-first work selects ONLY a due start; it never acknowledges unsent change text.
      if (!event && (presence.status !== 'available' || presence.storedSnapshot.presence.present)) {
        if (facts) await writer.store(facts);
        return;
      }
      const messages = event ? requestMessages(event.messages, sessionID, agent, entry.lookup, entry.authoredUserIDs)
        : [identityCarrier(sessionID, agent), ...entry.recentMessages.map(message => ({ ...message, info: { ...message.info, agent } }))];
      const output = { messages: [...messages] };
      // Missing tail is a capability failure, not K2 refusal policy. Reconcile, but defer
      // ephemeral changes (no writer) rather than acknowledge text we cannot deliver.
      const noTail = event !== undefined && policy === 'allow' && !Array.isArray(event.tail);
      await state.messageHandler!.forHistory({ ...entry.deps, onRuntimeReady: () => {} }).handleTransform({ purpose: 'prompt',
        notices: { requestOnly: noTail ? 'refuse' : policy,
          store: noTail && presence.status === 'available' && presence.storedSnapshot.presence.present ? null : writer.store } }, output);
      // The shared handler appended and acknowledged these atomically. Once acknowledged,
      // forward even if Cleanup/invalidation arrived during its finally await: never lose it.
      if (event && policy === 'allow' && Array.isArray(event.tail)) {
        for (const message of output.messages.slice(messages.length)) {
          event.tail.push(tailMessage(message.parts.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')));
        }
      }
      // Another event-first/admission invocation may own the one writer or selection.
      // Reuse its pending key rather than suppressing this request's delivery bridge.
      const pending = sessionContext.startWrite ?? sessionContext.pendingStart;
      // Never replay an already-stored start because a co-tenant changed its request
      // text. Native notice promotion precedes the request history load (Core pin).
      const bridge = presence.status === 'available' && !presence.storedSnapshot.presence.present && pending
        ? { producer: 'sams', key: pending.key, text: pending.text, kind: 'context' as const } : null;
      if (event && bridge && !writer.accepted.some(notice => notice.key === bridge.key)
        && activation.admitting && entry.deps.historyAvailable!(sessionID)
        && state.sessionManager.historyGeneration(sessionID) === generation) {
        await writer.store(bridge);
      }
    }
    if (event && activation.admitting && entry.deps.historyAvailable!(sessionID)
      && state.sessionManager.historyGeneration(sessionID) === generation) {
      if (facts && !writer.accepted.some(notice => notice.key === facts.key)) await writer.store(facts);
      if (!activation.admitting || !entry.deps.historyAvailable!(sessionID)
        || state.sessionManager.historyGeneration(sessionID) !== generation) return;
      startFallback(event.tail, writer.accepted, policy);
      // An inbox receipt is not delivery. Bridge only this new, still-pending facts notice;
      // a stored key suppresses replay even when a co-tenant rewrites or removes its text.
      if (facts && policy === 'allow' && Array.isArray(event.tail)
        && writer.accepted.some(notice => notice.key === facts.key)) event.tail.push(tailMessage(facts.text));
    }
    } finally { noteStale(entry, sessionID, completion); }
  };
  for (const kind of ['prompt', 'context'] as const) {
    const registration = await context.session.hook(kind, async event => {
      try {
        if (!activation.admitting) return;
        await activation.run(`work:${kind}`, async () => {
          // Approved CP107 v0.5.2 bounded re-entry (ISC 11621): a late event may invalidate an
          // already-post-transition view. The handler still rejects stale snapshots;
          // re-enter ONCE with a fresh S14 delta (or full S9), then defer if invalidated again.
          for (let attempt = 0; attempt < 2; attempt++) {
            const completion = { stale: false };
            if (kind === 'prompt') await prompt(event as SessionPrompt, completion);
            else await prepare(event.sessionID, event as SessionContext, completion);
            if (!completion.stale || !activation.admitting) break;
            try { activation.record(attempt === 0 ? 'history-reentry' : 'history-reentry-exhausted',
              { owner: activation.owner, sessionID: event.sessionID, kind }); } catch { /* diagnostics only */ }
          }
        }, [], event.sessionID);
      } catch (error) { report(kind, error); }
    });
    activation.register(() => { void registration.dispose().catch(error => report(`${kind}:dispose`, error)); });
  }
  // S11 (CP-ocp-074 Part B): awaited after the copy commits, in the child's Location, with the exact
  // ordered [parentRowID, childRowID] map. A failure here does not undo the fork; recovery covers it.
  const forkRegistration = await context.session.hook('fork', async event => {
    try {
      if (!activation.admitting) return;
      await activation.run('work:fork', () => forks.eager(event,
        (sessionID, carrierIDs) => history.enter(sessionID, { storeOnly: true }, undefined, carrierIDs)), [], event.sessionID);
    } catch (error) { report('fork', error); }
  });
  activation.register(() => { void forkRegistration.dispose().catch(error => report('fork:dispose', error)); });
  return { history, refresh: (sessionID: string) => prepare(sessionID),
    // HTTP deletion has no envelope location and its Session.Info row is already gone.
    // Prior owned work (cached context or this project's pending record) still proves cleanup scope.
    knownSession: (sessionID: string) => state.sessionManager.getSession(sessionID) !== undefined || pendingStarts.has(sessionID),
    removed: (sessionID: string) => {
      refreshFloors.delete(sessionID);
      history.forget(sessionID);
      pendingStarts.remove(sessionID);
      minimal.delete(sessionID); pendingForkFacts.delete(sessionID); stagedAdmissions.delete(sessionID);
      const session = state.sessionManager.getSession(sessionID);
      if (session) session.pendingStart = null;
    },
    moved: async (sessionID: string) => {
      // Destination ownership has already been checked by events.ts. A cold destination
      // also reaches this rule on its first prompt/context through the scoped source.
      history.markStale(sessionID);
      state.sessionManager.markHistoryRemoval(sessionID);
      await prepare(sessionID);
    },
    // session.forked carries no row map and is NOT delegation: no created()/session-tree edge.
    // Keyed-only recovery is sound. Unknown carriers defer here to S11 or the first request boundary.
    forked: async (event: { data: { sessionID: string } }) => {
      if (!state.resolvedConfig.hook_enabled) return;
      const session = await context.session.get({ sessionID: event.data.sessionID });
      if (session.id !== event.data.sessionID || !session.fork || session.location.directory !== context.location.directory) return;
      await forks.settle(session, async () => (await history.enter(session.id, { storeOnly: true })).deps, 'event');
    } };
}
