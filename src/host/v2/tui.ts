import { rpc, TOASTS, sameLocation, type Availability, type Outage } from './rpc.js';
import type { LocationRef } from '@sams/opencode-v2';

/** Consumed public subset at Core 8408: plugin/tui/context.ts and client/promise/rpc.ts. */
export interface TuiContext {
  readonly location: LocationRef | undefined;
  readonly client: { rpc(definition: typeof rpc): {
    currentAvailability(input: {}, options: { location: LocationRef; signal: AbortSignal }): Promise<unknown>;
    events: { on(name: 'outage', handler: (event: { data: unknown; location?: LocationRef }) => void): () => void };
  } };
  readonly data: { on(type: 'server.connected', handler: () => void): () => void };
  readonly storage: { memory<T extends object>(key: string, options: { initial: T }):
    readonly [T, (mutation: (draft: T) => void) => void] };
  readonly ui: { toast: { show(options: (typeof TOASTS)[keyof typeof TOASTS]): void };
    router: { current(): { type: string; sessionID?: string } } };
}
function isOutage(value: unknown): value is Outage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Outage;
  return typeof v.location?.directory === 'string' && (v.location.workspaceID === undefined || typeof v.location.workspaceID === 'string')
    && (v.scope === 'realm' || v.scope === 'local') && typeof v.episode === 'string'
    && Object.hasOwn(TOASTS, v.selector) && (v.sessionID === undefined || typeof v.sessionID === 'string');
}
/** Setup never waits on RPC: first paint must not depend on a network roundtrip. */
export function setupTui(context: TuiContext): () => void {
  const client = context.client.rpc(rpc);
  const [memory, update] = context.storage.memory('sams.outage.v1', { initial: { shown: {} as Record<string, string> } });
  const abort = new AbortController();
  let revision = 0, request = 0;
  const accepts = (event: Outage) => sameLocation(context.location, event.location)
    && (event.sessionID === undefined || context.ui.router.current().sessionID === event.sessionID);
  const show = (event: Outage) => {
    if (abort.signal.aborted || !accepts(event)) return;
    const key = JSON.stringify([event.location, event.scope, event.sessionID ?? '']);
    // A snapshot of a terminal condition uses 'entered', even if its live
    // transition was 'escalated'. It is the same condition, not a repeat toast.
    const stamp = `${event.episode}:${event.selector.split(':')[1]}:${event.selector.startsWith('cleared:')}`;
    if (memory.shown[key] === stamp) return;
    context.ui.toast.show(TOASTS[event.selector]);
    update(draft => { draft.shown[key] = stamp; });
  };
  const off = client.events.on('outage', event => {
    if (!isOutage(event.data) || !accepts(event.data) || event.location?.directory !== event.data.location.directory) return;
    revision++; show(event.data);
  });
  const sync = () => {
    const location = context.location;
    if (!location || abort.signal.aborted) return;
    const version = revision, id = ++request;
    void client.currentAvailability({}, { location: { ...location }, signal: abort.signal }).then(result => {
      if (abort.signal.aborted || version !== revision || id !== request || !sameLocation(context.location, location)) return;
      const current = result as Availability | null;
      if (!current || !sameLocation(current.location, location) || !Array.isArray(current.outages)) return;
      for (const event of current.outages) if (isOutage(event)) show(event);
    }).catch(() => { /* A reconnect resynchronizes current state, never historical outages. */ });
  };
  const reconnect = context.data.on('server.connected', sync);
  sync();
  return () => { abort.abort(); off(); reconnect(); };
}
export default { id: 'sams', setup: setupTui };
