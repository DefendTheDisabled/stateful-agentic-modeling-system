import type { Context, Cleanup, ToolInfo, ToolContext, PermissionInput, ShapingKind, ShapingRequest, SessionInfo } from '@sams/opencode-v2';

/** Consumed P1/P2 subset. Native response envelopes match their pinned domains. */
export function fakeHost(directory: string, canonical = directory) {
  let disposer: Cleanup | undefined;
  const tools = new Map<string, ToolInfo>();
  const assertions: PermissionInput[] = [];
  const permissionHooks: Array<(evaluation: { effect: 'allow' | 'ask' | 'deny' }) => void> = [];
  const hooks = new Map<ShapingKind, Array<(event: ShapingRequest) => void | Promise<void>>>();
  const sessions = new Map<string, SessionInfo>();
  const host = {
    location: { directory, project: { id: 'fixture-project', directory: canonical, canonical } },
    app: { name: 'opencode', version: 'f4570e46c9', channel: 'test' },
    options: {}, generationCalls: 0, subscriptions: 0,
    tools, assertions, hooks, sessions, agents: [] as Array<{ id: string }>, rosterCalls: 0,
    agent: { async list() { host.rosterCalls++; return { location: { directory }, data: host.agents }; } },
    session: {
      async get({ sessionID }: { sessionID: string }): Promise<SessionInfo> {
        const session = sessions.get(sessionID);
        if (!session) throw new Error(`Session not found: ${sessionID}`);
        return session;
      },
      async hook(name: ShapingKind, callback: (event: ShapingRequest) => void | Promise<void>) {
        const callbacks = hooks.get(name) ?? [];
        hooks.set(name, callbacks); callbacks.push(callback);
        return { dispose: async () => { const index = callbacks.indexOf(callback); if (index >= 0) callbacks.splice(index, 1); } };
      },
    },
    async request(kind: ShapingKind, event: ShapingRequest) {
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
      const result = await tool.execute(tool.input.parse(input), call);
      // The real host rejects schema-less output (core/src/tool/runtime.ts:47–48).
      if ('output' in result) throw new Error('Tool result declared output without an output schema');
      return result;
    },
    tool: {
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
      subscribe({ signal }: { signal?: AbortSignal } = {}): AsyncIterable<unknown> {
        return {
          async *[Symbol.asyncIterator]() {
            host.subscriptions++;
            try {
              if (!signal?.aborted) await new Promise<void>(resolve => {
                signal?.addEventListener('abort', () => resolve(), { once: true });
              });
            } finally { host.subscriptions--; }
          },
        };
      },
    },
  };
  return host;
}
