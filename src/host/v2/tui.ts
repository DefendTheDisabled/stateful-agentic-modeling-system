import { rpc, TOASTS, PLUGIN_OPTION_NAMES, outageToast, sameLocation, type Availability, type Outage, type Toast } from './rpc.js';
import type { LocationRef } from '@sams/opencode-v2';

/** Consumed public subset at Core 8408: plugin/tui/context.ts and client/promise/rpc.ts. */
export interface TuiContext {
  readonly location: LocationRef | undefined;
  readonly client: { rpc(definition: typeof rpc): {
    currentAvailability(input: {}, options: { location: LocationRef; signal: AbortSignal }): Promise<unknown>;
    events: { on(name: 'outage', handler: (event: { data: unknown; location?: LocationRef }) => void): () => void };
  } };
  readonly data: {
    on(type: 'server.connected' | 'plugin.updated', handler: () => void): () => void;
    on(type: 'rpc.sams.outage', handler: (event: { data: unknown; location?: LocationRef }) => void): () => void;
  };
  readonly storage: { memory<T extends object>(key: string, options: { initial: T }):
    readonly [T, (mutation: (draft: T) => void) => void] };
  readonly ui: { toast: { show(options: Toast): void };
    router: { current(): { type: string; sessionID?: string } } };
}
function isOutage(value: unknown): value is Outage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Outage;
  return typeof v.location?.directory === 'string' && (v.location.workspaceID === undefined || typeof v.location.workspaceID === 'string')
    && (v.scope === 'realm' || v.scope === 'local') && typeof v.episode === 'string'
    && Object.hasOwn(TOASTS, v.selector) && (v.sessionID === undefined || typeof v.sessionID === 'string')
    && (v.setupAction === undefined || typeof v.setupAction === 'string')
    && (v.selector !== 'disabled:invalid_options' || Array.isArray(v.invalidOptions) && v.invalidOptions.length > 0
      && v.invalidOptions.every(name => PLUGIN_OPTION_NAMES.includes(name)) && new Set(v.invalidOptions).size === v.invalidOptions.length);
}
/** Setup never waits on RPC: first paint must not depend on a network roundtrip. */
export function setupTui(context: TuiContext): () => void {
  const [memory, update] = context.storage.memory('sams.outage.v1', { initial: { shown: {} as Record<string, Outage> } });
  const abort = new AbortController();
  const revisions = new Map<string, number>();
  let request = 0;
  const key = (event: Outage) => JSON.stringify([event.location.directory, event.location.workspaceID ?? '', event.scope, event.sessionID ?? '']);
  // setupAction too (release item D): a changed cause or remedy under the same warning is shown again.
  const stamp = (event: Outage) => `${event.episode}:${event.selector.split(':')[1]}:${event.selector.startsWith('cleared:')}:${event.invalidOptions?.join(',') ?? ''}:${event.setupAction ?? ''}`;
  const accepts = (event: Outage) => sameLocation(context.location, event.location)
    && (event.sessionID === undefined || context.ui.router.current().sessionID === event.sessionID);
  const show = (event: Outage) => {
    if (abort.signal.aborted || !accepts(event)) return;
    // A snapshot of a terminal condition uses 'entered', even if its live
    // transition was 'escalated'. It is the same condition, not a repeat toast.
    const prior = memory.shown[key(event)];
    if (prior && stamp(prior) === stamp(event)) return;
    context.ui.toast.show(outageToast(event));
    update(draft => { draft.shown[key(event)] = event; });
  };
  // The host emitter survives transport replacement; rpc.events.on is a single
  // iterator and terminates permanently on disconnect at Core 8408.
  const off = context.data.on('rpc.sams.outage', event => {
    try {
      if (!isOutage(event.data) || !accepts(event.data) || event.location?.directory !== event.data.location.directory) return;
      const k = key(event.data); revisions.set(k, (revisions.get(k) ?? 0) + 1); show(event.data);
    } catch { /* A toast must not break the host's reconnecting event consumer. */ }
  });
  const sync = () => {
    const location = context.location;
    if (!location || abort.signal.aborted) return;
    const client = context.client.rpc(rpc);
    const versions = new Map(revisions), id = ++request;
    void client.currentAvailability({}, { location: { directory: location.directory }, signal: abort.signal }).then(result => {
      if (abort.signal.aborted || id !== request || !sameLocation(context.location, location)) return;
      const current = result as Availability | null;
      if (!current || typeof current.realmID !== 'string' || !sameLocation(current.location, location) || !Array.isArray(current.outages)) return;
      if (!current.outages.every(isOutage)) return;
      const unchanged = (event: Outage) => versions.get(key(event)) === revisions.get(key(event));
      for (const event of current.outages) if (unchanged(event)) show(event);
      // A refusal is not evidence that a previously shown realm fault recovered.
      if (current.realmEnabled === false || current.outages.some(event => event.selector.startsWith('disabled:'))) return;
      // Close only broker statements this window actually showed. No historical
      // recovery replay. A new realm's healthy default is NOT observed broker
      // recovery; local producers need their own continuity identity at merge.
      for (const prior of Object.values(memory.shown)) if (prior.selector === 'entered:broker_may_recover'
        && prior.scope === 'realm' && prior.episode.startsWith(`${current.realmID}:`)
        && accepts(prior) && unchanged(prior) && !current.outages.some(event => key(event) === key(prior))) {
        show({ ...prior, selector: 'cleared:broker_may_recover' });
      }
    }).catch(() => { /* A reconnect resynchronizes current state, never historical outages. */ });
  };
  const reconnect = context.data.on('server.connected', sync);
  const reload = context.data.on('plugin.updated', sync);
  const selection = () => JSON.stringify([context.location?.directory, context.location?.workspaceID, context.ui.router.current().sessionID]);
  let selected = selection();
  // Public context has a live Location getter but no navigation subscription.
  // One cheap check/second; RPC runs only when that selection actually changes.
  const timer = setInterval(() => { const next = selection(); if (next !== selected) { selected = next; sync(); } }, 1000);
  sync();
  return () => { abort.abort(); clearInterval(timer); off(); reconnect(); reload(); };
}
export default { id: 'sams', setup: setupTui };
