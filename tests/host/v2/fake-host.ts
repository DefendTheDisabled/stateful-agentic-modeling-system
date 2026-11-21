import type { Context, Cleanup, ToolInfo, ToolContext, PermissionInput, ShapingKind, ShapingRequest, SessionInfo, AgentInfo, AgentEditor, SkillInfo, SkillEditor,
  SessionHooks, SessionPrompt, MessagesInput, ChangesInput, ChangesResult, EncodedSessionMessage, SyntheticInput, SyntheticItem, SessionEvent, StoredNotice, ToolAfter } from '@sams/opencode-v2';
import type { Availability, Outage, OutageRpcHost } from '../../../src/host/v2/rpc.js';

// Native IDs are unique across Locations, not per fakeHost invocation (P4 moves).
let nextID = 0;
/** 8408fe5178 Promise subset. Sequence positions are private to S9, public on S14.
 * This is a controllable fixture, not Core's complete decoder, scheduler or durable event log. */
export function fakeHost(directory: string, canonical = directory) {
  let disposer: Cleanup | undefined;
  const tools = new Map<string, ToolInfo>();
  const registeredAgents = new Map<string, AgentInfo>(), registeredSkills = new Map<string, SkillInfo>();
  const toolAfter: Array<(event: ToolAfter) => void | Promise<void>> = [];
  const assertions: PermissionInput[] = [];
  const permissionHooks: Array<(evaluation: { effect: 'allow' | 'ask' | 'deny' }) => void> = [];
  const hooks = new Map<keyof SessionHooks, Array<(event: ShapingRequest) => void | Promise<void>>>();
  const lives = new Map<string, number>();
  const sessions = new class extends Map<string, Omit<SessionInfo, 'location'> & { location?: { directory: string } }> {
    override set(id: string, value: Omit<SessionInfo, 'location'> & { location?: { directory: string } }) {
      if (!this.has(id)) lives.set(id, (lives.get(id) ?? 0) + 1);
      return super.set(id, value);
    }
  }();
  const messageRows = new Map<string, Array<{ seq: number; message: EncodedSessionMessage }>>();
  const messageFailures = new Map<string, Error>();
  const waiting = new Map<string, SyntheticItem[]>();
  const prompts = new Map<string, SessionPrompt>();
  /** Bounded CP-060 fixture: a control already ahead of every waiting notice. */
  const controlAhead = new Set<string>();
  const subscribers = new Set<{ queue: SessionEvent[]; wake?: () => void }>();
  const rpcRoutes = new Map<string, { currentAvailability(input: unknown): Promise<Availability> }>();
  const rpcStacks = new Map<string, Array<{ currentAvailability(input: unknown): Promise<Availability> }>>();
  const rpcEvents: Outage[] = [];
  // Effect4 runPromise preserves these tagged Error objects (p3-0/error-shapes.json).
  // Match the observable tag/fields/message, not Core's concrete class identity.
  const sessionError = (tag: string, sessionID: string, detail: { messageID?: string; inputID?: string } = {}) => {
    const message = tag === 'Session.MessageDecodeError' ? `Failed to decode message ${detail.messageID} in session ${sessionID}` : '';
    const error = Object.assign(new Error(message), { _tag: tag, sessionID, ...detail });
    Object.defineProperty(error, 'name', { value: tag });
    return error;
  };
  const requireSession = (sessionID: string) => {
    const value = sessions.get(sessionID);
    if (!value) throw sessionError('Session.NotFoundError', sessionID);
    return value;
  };
  const marker = (value: unknown, writing = false): StoredNotice | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const v = value as Record<string, unknown>, kind = writing && v.kind === undefined ? 'event' : v.kind;
    if (typeof v.producer !== 'string' || !v.producer.length || typeof v.key !== 'string' || !v.key.length
      || (kind !== 'context' && kind !== 'event')) return;
    return { producer: v.producer, key: v.key, kind };
  };
  const host = {
    location: { directory, project: { id: 'fixture-project', directory: canonical, canonical } },
    app: { name: 'opencode', version: '8408fe5178', channel: 'test' },
    // Release item M (K-03): SAMS is opt-in, so the fixture home names its Location as a root by
    // default. Tests of the off-everywhere default set `options = {}` explicitly.
    options: { projectRoots: [directory] } as Record<string, unknown>, generationCalls: 0, subscriptions: 0,
    rpcRoutes, rpcEvents,
    rpc: { register: async (definition, handlers) => {
      const stack = rpcStacks.get(definition.id) ?? [];
      rpcStacks.set(definition.id, stack); stack.push(handlers);
      rpcRoutes.set(definition.id, handlers);
      return { dispose: async () => {
        const index = stack.indexOf(handlers); if (index >= 0) stack.splice(index, 1);
        if (stack.length) rpcRoutes.set(definition.id, stack.at(-1)!);
        else { rpcRoutes.delete(definition.id); rpcStacks.delete(definition.id); }
      }, events: {
        emit: async (_name, event) => { rpcEvents.push(structuredClone(event)); },
      } };
    } } satisfies OutageRpcHost,
    tools, assertions, hooks, sessions, messageRows, messageFailures, waiting, queuedPrompts: prompts, controlAhead, registeredAgents, registeredSkills,
    agents: [] as Array<{ id: string }>, rosterCalls: 0, wakes: 0,
    agent: {
      async list() { host.rosterCalls++; return { location: { directory }, data: [...host.agents,
        ...[...registeredAgents.values()].filter(agent => !host.agents.some(existing => existing.id === agent.id))] }; },
      async transform(callback: (editor: AgentEditor) => void) {
        const previous = new Map([...registeredAgents].map(([id, info]) => [id, structuredClone(info)]));
        callback({ update(id, update) {
          const current = registeredAgents.get(id) ?? { id, name: id, request: { settings: {}, headers: {}, body: {} },
            mode: 'primary', hidden: false, permissions: [
              { action: '*', resource: '*', effect: 'allow' },
              { action: 'read', resource: '*.env', effect: 'ask' },
              { action: 'read', resource: '*.env.*', effect: 'ask' },
              { action: 'read', resource: '*.env.example', effect: 'allow' },
            ] } satisfies AgentInfo;
          update(current); registeredAgents.set(id, current);
        } });
        return { dispose: async () => { registeredAgents.clear(); for (const [id, info] of previous) registeredAgents.set(id, info); } };
      },
    },
    skill: {
      async transform(callback: (editor: SkillEditor) => void) {
        const previous = new Map(registeredSkills);
        callback({ add(skill) { registeredSkills.set(skill.id, skill); } });
        return { dispose: async () => { registeredSkills.clear(); for (const [id, info] of previous) registeredSkills.set(id, info); } };
      },
      async list() { return { location: { directory }, data: [...registeredSkills.values()] }; },
    },
    session: {
      changes: undefined as ((input: ChangesInput) => Promise<ChangesResult>) | undefined,
      async get({ sessionID }: { sessionID: string }): Promise<SessionInfo> {
        const value = requireSession(sessionID);
        return structuredClone({ ...value, location: { directory: value.location?.directory ?? directory } });
      },
      async messages(input: MessagesInput): Promise<ReadonlyArray<EncodedSessionMessage>> {
        requireSession(input.sessionID);
        const failure = messageFailures.get(input.sessionID);
        if (failure) throw failure;
        const all = messageRows.get(input.sessionID) ?? [];
        const anchor = input.cursor && all.find(row => row.message.id === input.cursor!.id);
        if (input.cursor && !anchor) return [];
        const previous = input.cursor?.direction === 'previous';
        const ascending = (input.order ?? 'desc') === 'asc';
        const queryAscending = previous ? !ascending : ascending;
        let rows = all.filter(row => (!anchor || (queryAscending ? row.seq > anchor.seq : row.seq < anchor.seq))
          && (input.afterSeq === undefined || row.seq > input.afterSeq)
          && (input.type === undefined || row.message.type === input.type))
          .sort((a, b) => queryAscending ? a.seq - b.seq : b.seq - a.seq);
        if (input.limit !== undefined && input.limit >= 0) rows = rows.slice(0, input.limit);
        if (previous) rows.reverse();
        // A corrupt selected row fails the entire call, never returns a partial page.
        for (const { message } of rows) if (!message.id.startsWith('msg_') || typeof message.time?.created !== 'number') {
          throw sessionError('Session.MessageDecodeError', input.sessionID, { messageID: message.id });
        }
        return structuredClone(rows.map(row => row.message));
      },
      async synthetic(input: SyntheticInput): Promise<SyntheticItem> {
        requireSession(input.sessionID);
        const inputID = input.id ?? `msg_fixture_${++nextID}`;
        const marked = input.metadata?.stored_notice !== undefined;
        const notice = marker(input.metadata?.stored_notice, true);
        if (marked && !notice) throw sessionError('Session.SyntheticConflictError', input.sessionID, { inputID });
        const pending = waiting.get(input.sessionID) ?? [];
        const same = (metadata?: Record<string, unknown>) => {
          const existing = marker(metadata?.stored_notice);
          return notice && existing?.producer === notice.producer && existing.key === notice.key;
        };
        const existing = notice && pending.find(item => same(item.payload.metadata));
        if (existing) return structuredClone(existing);
        const stored = notice && (messageRows.get(input.sessionID) ?? []).find(row => row.message.type === 'synthetic' && same(row.message.metadata));
        if (stored && stored.message.type === 'synthetic') return structuredClone({ id: stored.message.id, sessionID: input.sessionID,
          type: 'synthetic', delivery: 'steer', payload: { text: stored.message.text,
            ...(stored.message.description === undefined ? {} : { description: stored.message.description }),
            ...(stored.message.metadata === undefined ? {} : { metadata: stored.message.metadata }) }, time: stored.message.time });
        if (notice && (pending.some(item => item.id === inputID) || (messageRows.get(input.sessionID) ?? []).some(row => row.message.id === inputID))) {
          throw sessionError('Session.SyntheticConflictError', input.sessionID, { inputID });
        }
        const item: SyntheticItem = { id: inputID, sessionID: input.sessionID,
          type: 'synthetic', delivery: notice ? 'steer' : input.delivery ?? 'steer', time: { created: Date.now() },
          payload: { text: input.text, ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.metadata === undefined ? {} : { metadata: notice ? { ...input.metadata, stored_notice: notice } : input.metadata }) } };
        pending.push(item); waiting.set(input.sessionID, pending);
        if (!notice && input.resume !== false && !requireSession(input.sessionID).revert) host.wakes++;
        return structuredClone(item); // bare encoded inbox item, not {data} and not a stored row
      },
      async hook<Name extends keyof SessionHooks>(name: Name, callback: (event: SessionHooks[Name]) => void | Promise<void>,
        _options?: SessionHooks[Name] extends { readonly model: unknown } ? { readonly providerID?: string } : never) {
        const callbacks = hooks.get(name) ?? [];
        const erased = callback as unknown as (event: ShapingRequest) => void | Promise<void>;
        hooks.set(name, callbacks); callbacks.push(erased);
        return { dispose: async () => { const index = callbacks.indexOf(erased); if (index >= 0) callbacks.splice(index, 1); } };
      },
    },
    /** S14 opt-in: existing S9 race fixtures deliberately keep the absent-capability reference path.
     * Snapshot diffing models the contract, NOT Core's writer stamps or its performance. */
    enableChanges() {
      let serial = 0;
      const snapshots = new Map<string, { revision: string; life: number; entries: ChangesResult['entries'] }>();
      host.session.changes = async ({ sessionID, after }) => {
        requireSession(sessionID);
        const rows = await host.session.messages({ sessionID, order: 'asc' }); // decoder/error semantics
        const entries = rows.map(message => ({ seq: messageRows.get(sessionID)!.find(row => row.message.id === message.id)!.seq, message }));
        const prior = snapshots.get(sessionID), life = lives.get(sessionID)!;
        const equal = prior?.life === life && JSON.stringify(prior.entries) === JSON.stringify(entries);
        const revision = equal ? prior!.revision : `fixture:${++serial}`;
        const old = new Map(prior?.entries.map(row => [row.message.id, row]));
        const reset = !prior || prior.life !== life || after !== prior.revision
          || prior.entries.some(row => !entries.some(next => next.message.id === row.message.id));
        const changed = reset ? entries : entries.filter(row => JSON.stringify(old.get(row.message.id)) !== JSON.stringify(row));
        snapshots.set(sessionID, { revision, life, entries: structuredClone(entries) });
        return { revision, reset, entries: changed };
      };
    },
    /** Explicit boundary control; admission alone never populates S9. */
    promoteSynthetics(sessionID: string) {
      if (controlAhead.has(sessionID)) return;
      const rows = messageRows.get(sessionID) ?? [];
      for (const item of waiting.get(sessionID) ?? []) {
        const notice = marker(item.payload.metadata?.stored_notice);
        if (notice && rows.some(row => {
          const previous = row.message.type === 'synthetic' && marker(row.message.metadata?.stored_notice);
          return previous && previous.producer === notice.producer && previous.key === notice.key;
        })) continue;
        rows.push({ seq: Math.max(-1, ...rows.map(row => row.seq)) + 1,
          message: { id: item.id, type: 'synthetic', time: item.time, ...item.payload } });
      }
      messageRows.set(sessionID, rows); waiting.set(sessionID, []);
    },
    queuePrompt(event: SessionPrompt) { prompts.set(event.messageID, structuredClone(event)); },
    cancelPrompt(messageID: string) { prompts.delete(messageID); },
    /** CP-060: a prompt and its attachments store atomically, notices first, deduped per session/key. */
    promotePrompt(messageID: string) {
      const event = prompts.get(messageID);
      if (!event) throw new Error('Unknown queued prompt');
      const rows = structuredClone(messageRows.get(event.sessionID) ?? []);
      const append = (message: EncodedSessionMessage) => rows.push({ seq: Math.max(-1, ...rows.map(row => row.seq)) + 1, message });
      for (const attachment of event.notices) {
        const notice = marker(attachment.stored_notice, true);
        if (!notice) continue;
        if (rows.some(row => { const old = row.message.type === 'synthetic' && marker(row.message.metadata?.stored_notice);
          return old && old.producer === notice.producer && old.key === notice.key; })) continue;
        append({ id: `msg_fixture_${++nextID}`, type: 'synthetic', text: attachment.text,
          time: { created: Date.now() }, metadata: { stored_notice: notice } });
      }
      append({ id: event.messageID, type: 'user', text: event.prompt.text, time: { created: Date.now() } });
      messageRows.set(event.sessionID, rows); prompts.delete(messageID);
    },
    async dispatch<Name extends keyof SessionHooks>(name: Name, event: SessionHooks[Name]) {
      for (const callback of hooks.get(name) ?? []) await callback(event as unknown as ShapingRequest);
      return event;
    },
    async request(kind: ShapingKind, event: ShapingRequest) {
      // Native required fields; old P1/P2 fixture callers supply only their consumed minimum.
      Object.assign(event, { model: event.model ?? { providerID: 'fixture', id: 'fake' }, messages: event.messages ?? [],
        tail: event.tail ?? [], options: event.options ?? {} });
      for (const callback of hooks.get(kind) ?? []) await callback(event);
      // The real host validates structured SystemParts after hooks, outside their catch.
      // A permissive fake here would turn invalid plugin output into a false green.
      for (const part of event.system) {
        if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') {
          throw new TypeError('Invalid SystemPart: expected { type: text, text: string }');
        }
      }
      return event;
    },
    permissionHookCount() { return permissionHooks.length; },
    prompts: 0,
    directTools() { return [...tools.values()].filter(tool => tool.options?.codemode === false); },
    async invoke(name: string, input: unknown, call: ToolContext) {
      const tool = host.directTools().find(tool => tool.name === name);
      if (!tool) throw new Error(`Direct tool not found: ${name}`);
      const parsed = tool.input.parse(input);
      let result;
      try { result = await tool.execute(parsed, call); }
      catch (error) {
        for (const callback of toolAfter) await callback({ tool: name, ...call, input: parsed,
          status: 'error', error: { message: String(error) } });
        throw error;
      }
      for (const callback of toolAfter) await callback({ tool: name, ...call, input: parsed, status: 'completed', result });
      // The real host rejects schema-less output (core/src/tool/runtime.ts:47–48).
      if ('output' in result) throw new Error('Tool result declared output without an output schema');
      return result;
    },
    tool: {
      async hook(_name: 'execute.after', callback: (event: ToolAfter) => void | Promise<void>) {
        toolAfter.push(callback);
        return { dispose: async () => { const index = toolAfter.indexOf(callback); if (index >= 0) toolAfter.splice(index, 1); } };
      },
      async transform(callback: (editor: { add(tool: ToolInfo): void }) => void) {
        const owned: string[] = [];
        callback({ add(tool) { tools.set(tool.name, tool); owned.push(tool.name); } });
        return { dispose: async () => { for (const name of owned) tools.delete(name); } };
      },
    },
    permission: {
      async hook(_name: 'evaluate', callback: (evaluation: { effect: 'allow' | 'ask' | 'deny' }) => void) {
        permissionHooks.push(callback);
        return { dispose: async () => { const index = permissionHooks.indexOf(callback); if (index >= 0) permissionHooks.splice(index, 1); } };
      },
      async assert(input: PermissionInput) {
        assertions.push(input);
        const evaluation = { effect: 'allow' as 'allow' | 'ask' | 'deny' };
        for (const hook of permissionHooks) hook(evaluation);
        if (evaluation.effect === 'deny') throw new Error('Permission denied');
        if (evaluation.effect === 'ask') host.prompts++; // fake user approves once
      },
    },
    async mount(setup: (context: Context) => Cleanup | Promise<Cleanup>) {
      disposer = await setup(host); return disposer;
    },
    evict() {
      if (!disposer) throw new Error('Location has no resolved Cleanup');
      return disposer(); // idle eviction does not import or set up another generation
    },
    event: {
      emit(event: SessionEvent) {
        for (const subscriber of subscribers) { subscriber.queue.push(structuredClone(event)); subscriber.wake?.(); }
      },
      subscribe({ signal }: { signal?: AbortSignal } = {}): AsyncIterable<unknown> {
        return {
          async *[Symbol.asyncIterator]() {
            host.subscriptions++;
            const subscriber: { queue: SessionEvent[]; wake?: () => void } = { queue: [] };
            subscribers.add(subscriber);
            try {
              while (!signal?.aborted) {
                if (subscriber.queue.length) { yield subscriber.queue.shift()!; continue; }
                await new Promise<void>(resolve => {
                  const wake = () => { signal?.removeEventListener('abort', wake); subscriber.wake = undefined; resolve(); };
                  subscriber.wake = wake; signal?.addEventListener('abort', wake, { once: true });
                });
              }
            } finally { subscribers.delete(subscriber); host.subscriptions--; }
          },
        };
      },
    },
  };
  return host;
}
