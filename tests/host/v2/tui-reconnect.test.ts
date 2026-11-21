import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { setupTui, type TuiContext } from '../../../src/host/v2/tui.js';
import { rpc } from '../../../src/host/v2/rpc.js';

function fixture(liveGetter = true) {
  let selected = 0, reads = 0;
  const calls = [0, 0];
  const listeners = new Map<string, () => void>();
  const clients = [0, 1].map(index => ({
    rpc: (_definition: typeof rpc) => ({
      currentAvailability: async () => { calls[index]!++; return null; },
      events: { on: () => () => {} },
    }),
  }));
  const data: TuiContext['data'] = {
    on(type: 'server.connected' | 'plugin.updated' | 'rpc.sams.outage',
      handler: (() => void) | ((event: { data: unknown; location?: TuiContext['location'] }) => void)) {
      if (type !== 'rpc.sams.outage') listeners.set(type, handler as () => void);
      return () => { listeners.delete(type); };
    },
  };
  const context: TuiContext = {
    location: { directory: 'C:/owned/tui-reconnect-project' },
    get client() { reads++; return clients[liveGetter ? selected : 0]!; },
    data,
    storage: { memory: <T extends object>(_key: string, options: { initial: T }) =>
      [options.initial, (mutation: (draft: T) => void) => mutation(options.initial)] as const },
    ui: { toast: { show: () => {} }, router: { current: () => ({ type: 'session', sessionID: 'owned-session' }) } },
  };
  if (!liveGetter) Object.defineProperty(context, 'client', { value: clients[0], enumerable: true });
  return { context, calls, reads: () => reads,
    select: (value: number) => { selected = value; },
    emit: (type: 'server.connected' | 'plugin.updated') => { assert(listeners.has(type)); listeners.get(type)!(); } };
}

const usesBothClients = (calls: number[]) => assert.deepEqual(calls, [1, 1]);

describe('CP-107 seal: TUI reconnect takes the current client', () => {
  test('server.connected and plugin.updated resynchronize through the call-time client getter', () => {
    const f = fixture(), dispose = setupTui(f.context);
    try {
      expect(f.calls).toEqual([1, 0]);
      f.select(1); f.emit('server.connected');
      usesBothClients(f.calls);
      expect(f.reads()).toBe(2);
      f.select(0); f.emit('plugin.updated');
      expect(f.calls).toEqual([2, 1]);
      expect(f.reads()).toBe(3);
    } finally { dispose(); }
  });

  test('the same reconnect oracle rejects the old setup-captured client form', async () => {
    const f = fixture();
    // Exact former lifetime: rpc client captured at setup, not at each sync.
    const client = f.context.client.rpc(rpc);
    const oldSync = () => client.currentAvailability({}, {
      location: f.context.location!, signal: new AbortController().signal,
    });
    await oldSync(); f.select(1); await oldSync();
    expect(f.calls).toEqual([2, 0]);
    expect(() => usesBothClients(f.calls)).toThrow();
    expect(f.reads()).toBe(1);
  });

  test('a plain client property keeps the previous behavior on older Cores', () => {
    const f = fixture(false), dispose = setupTui(f.context);
    try {
      f.select(1); f.emit('server.connected');
      expect(f.calls).toEqual([2, 0]);
    } finally { dispose(); }
  });
});
