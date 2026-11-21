import { randomUUID } from 'node:crypto';
import type { Context, LocationRef } from '@sams/opencode-v2';
import { FROZEN_TOAST_PAYLOADS, getEmbeddingAvailability, registerToastAdapter,
  type FrozenToastPayload, type ToastAdapter } from '../../core/embedding-health.js';
import { embeddingRecoveryClass } from '../../types.js';
import type { Activation } from './activation.js';
import { rpc, type Availability, type Outage, type OutageSelector, type PluginOptionName } from './rpc.js';

export const OUTAGE_ROUTER = Symbol.for('dtd.sams.v2.outage-router.v1');
type Emit = (event: Outage) => Promise<void>;
interface Route { location: LocationRef; emit: Emit; local: Map<string, Outage>; shared: boolean; refused: boolean }
interface Router {
  version: 1; id: string; serial: number; routes: Map<string, Route>;
  payloads: WeakMap<object, OutageSelector>; adapter: ToastAdapter;
}
/** Install only at setup. Duplicate packet graphs share the object and adapter,
 * not the module's frozen constants; the weak identity map admits each live copy. */
export function outageRouter(): Router {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const existing = realm[OUTAGE_ROUTER];
  if (existing !== undefined) {
    const r = existing as Router;
    if (r?.version !== 1 || typeof r.id !== 'string' || !Number.isInteger(r.serial)
      || !(r.routes instanceof Map) || !(r.payloads instanceof WeakMap) || typeof r.adapter !== 'function') {
      throw new Error('SAMS v2 outage router is incompatible');
    }
    return r;
  }
  const router: Router = { version: 1, id: randomUUID(), serial: 0, routes: new Map(), payloads: new WeakMap(),
    adapter(payload) {
      const selector = router.payloads.get(payload);
      if (!selector) return;
      const health = getEmbeddingAvailability();
      const episode = `${router.id}:${health.available ? 'clear' : health.episodeEpoch}`;
      for (const route of router.routes.values()) send(route, { location: route.location, scope: 'realm', episode, selector });
    } };
  realm[OUTAGE_ROUTER] = router;
  return router;
}
function send(route: Route, event: Outage): void {
  try { void Promise.resolve(route.emit(Object.freeze(event))).catch(() => {}); }
  catch { /* Notification failure must not enter containment or block a peer. */ }
}
export function attachOutageRoute(owner: string, location: LocationRef, emit: Emit, shared = true) {
  const router = outageRouter();
  for (const [selector, payload] of Object.entries(FROZEN_TOAST_PAYLOADS)) {
    router.payloads.set(payload, selector as OutageSelector);
  }
  const route: Route = { location: Object.freeze({ directory: location.directory,
    ...(location.workspaceID === undefined ? {} : { workspaceID: location.workspaceID }) }), shared, refused: false,
    // Gate the route's emitter too: an adapter installed by an older packet graph
    // still calls this owned function, so it cannot bypass a refused route.
    emit: async event => { if (event.scope === 'realm' && !route.shared) return; await emit(event); }, local: new Map() };
  if (router.routes.has(owner)) throw new Error('SAMS v2 outage owner already attached');
  router.routes.set(owner, route);
  registerToastAdapter(router.adapter); // Step 1, before initializePlugin/provider construction.
  return {
    detach() { if (router.routes.get(owner) === route) router.routes.delete(owner); },
    admit() { if (router.routes.get(owner) === route && !route.refused) route.shared = true; },
    current(): Availability {
      const health = getEmbeddingAvailability();
      const outages: Outage[] = [];
      if (route.shared && !health.available) outages.push(Object.freeze({ location: route.location, scope: 'realm',
        episode: `${router.id}:${health.episodeEpoch}`, selector: `entered:${embeddingRecoveryClass(health.reason)}` as OutageSelector }));
      return { location: route.location, realmID: router.id, realmEnabled: route.shared, outages: [...outages, ...route.local.values()] };
    },
    disable(selector: Extract<OutageSelector, `disabled:${string}`>, invalidOptions?: readonly PluginOptionName[],
      setupAction?: string): void {
      if (router.routes.get(owner) !== route) return;
      route.shared = false; route.refused = true;
      const prior = route.local.get('');
      if (prior?.selector === selector && JSON.stringify(prior.invalidOptions) === JSON.stringify(invalidOptions)
        && prior.setupAction === setupAction) return;
      const event: Outage = Object.freeze({ location: route.location, scope: 'local',
        // Stable across an owner reload: one warning per selected Location, also
        // discoverable by late clients through currentAvailability.
        episode: `${router.id}:disabled:${JSON.stringify(route.location)}`, selector,
        ...(invalidOptions ? { invalidOptions: Object.freeze([...invalidOptions]) } : {}), ...(setupAction ? { setupAction } : {}) });
      route.local.clear();
      route.local.set('', event);
      send(route, event);
    },
    refuseNewerDatabase(): void { this.disable('disabled:newer_database'); },
    /** Release item D: the pre-migration backup failed; detail is its cause and remedy, shown as the message. */
    refuseUnbackedMigration(detail: string): void { this.disable('disabled:backup_failed', undefined, detail); },
    /** Owner-only adapter for project-local producers (Build N wires its local
     * broker notice here at merge). No realm health write or peer fan-out. */
    local(payload: FrozenToastPayload, sessionID?: string, setupAction?: string): void {
      if (router.routes.get(owner) !== route || route.refused) return;
      const selector = router.payloads.get(payload);
      if (!selector) return;
      const key = sessionID ?? '';
      const prior = route.local.get(key);
      if (prior?.selector === selector) return;
      if (selector === 'cleared:broker_may_recover' && prior?.selector !== 'entered:broker_may_recover') return;
      const event: Outage = { location: route.location, scope: 'local',
        ...(sessionID === undefined ? {} : { sessionID }), ...(setupAction ? { setupAction } : {}), episode: `${router.id}:local:${++router.serial}`, selector };
      if (selector === 'cleared:broker_may_recover') route.local.delete(key);
      else route.local.set(key, Object.freeze(event));
      send(route, event);
    },
  };
}
export async function registerOutage(context: Context, activation: Activation) {
  let route: ReturnType<typeof attachOutageRoute> | undefined;
  const registration = await context.rpc.register(rpc, { currentAvailability: async () => {
    if (!activation.admitting || !route) throw new Error('SAMS activation is closing');
    return route.current();
  } });
  // Register an awaited resource close too; RPC disposal is asynchronous.
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= registration.dispose();
  activation.own('outage-rpc', dispose);
  activation.register(() => { void dispose().catch(() => {}); });
  route = attachOutageRoute(activation.owner, context.location, event => registration.events.emit('outage', event), false);
  activation.register(() => route!.detach());
  return route;
}
