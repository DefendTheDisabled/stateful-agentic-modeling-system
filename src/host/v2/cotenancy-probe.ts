import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import type { SAMSPluginState } from '../../plugin/index.js';
import { normalizeRegistryPath, singleFlightHolder } from '../../core/single-flight-registry.js';
import { getEmbeddingRealmGuard } from '../../write/embedding-process-guard.js';
import { isSamsRuntimeReady } from '../../plugin/runtime-readiness.js';
import { hasAdoptedLifecycleAuthority, readMigrationStatus } from '../../plugin/lifecycle-authority.js';
import { activeBackupJobIds } from '../../lifecycle/backup-launcher.js';
import type { Activation } from './activation.js';

type Predicate = (stage: string) => boolean | 'UNESTABLISHED' | Promise<boolean | 'UNESTABLISHED'>;
type Assertions = Map<string, Map<string, Predicate>>;
type Watcher = { watcher: { on(event: string, listener: () => void): unknown } | null;
  checkInterval: unknown; pendingCount: number; stopped: boolean };
type Facts = { activation: Activation; owner: string; state: SAMSPluginState;
  watcher: Watcher | null; changes: number; readyAtSetup: boolean;
  routeAtSetup: Activation['readinessRoute']; earnedRoute: Activation['readinessRoute']; invalidPublication: boolean };
type PeerReadiness = { activation: Activation; ready: boolean; earnedRoute: Activation['readinessRoute'] };
type Shared = { facts: Map<Activation, Facts>; slots: ReadonlyArray<readonly [symbol, unknown]>;
  readiness: unknown; roots: Map<string, boolean>; initial?: Map<string, Activation>;
  readinessInitial?: Map<string, Activation>; readinessStage?: string;
  readinessLast?: Map<string, PeerReadiness>; readinessBefore?: Map<string, PeerReadiness> };
const FACTS = Symbol.for('dtd.sams.v2.cotenancy.facts');
const SLOTS = ['dtd.sams.embedding-health.v1', 'dtd.sams.embedding-realm-guard.v1',
  'dtd.sams.single-flight-registry', 'dtd.sams.v2.settlement.v1', 'dtd.sams.v2.outage-router.v1'];

/** Test-only observations. No Map means no slots, timers, files, registrations or log writes. */
export function registerCotenancyProbe(activation: Activation, state: SAMSPluginState, home: string): void {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const assertions = realm[Symbol.for('acf.cotenancy.assert')];
  if (!(assertions instanceof Map)) return;
  const registry = assertions as Assertions;
  // These accessors install-if-absent at SETUP, never on replacement-module import.
  singleFlightHolder('file-index', state.projectPath);
  getEmbeddingRealmGuard();
  const shared = registry as Assertions & { [FACTS]?: Shared };
  const first: Shared = shared[FACTS] ??= { facts: new Map(),
    slots: SLOTS.map(key => [Symbol.for(key), realm[Symbol.for(key)]] as const),
    readiness: realm[Symbol.for('dtd.sams.runtime-readiness.v1')], roots: new Map() };
  const mine: Facts = { activation, owner: activation.owner, state, watcher: null, changes: 0,
    readyAtSetup: activation.ready, routeAtSetup: activation.readinessRoute, earnedRoute: null, invalidPublication: false };
  first.facts.set(activation, mine);
  if (!first.roots.has(state.projectPath)) first.roots.set(state.projectPath, isSamsRuntimeReady(state.projectPath));
  const handles = [state.db, state.readDb, state.internalDb, state.federationDb, state.federationReadDb].filter(Boolean);
  const ledgerRoot = join(home, 'cp107-h4');
  mkdirSync(ledgerRoot, { recursive: true });
  const ledger = join(ledgerRoot, 'observations.jsonl');
  const observe = (event: string, detail: Record<string, unknown>) => appendFileSync(ledger,
    JSON.stringify({ at: new Date().toISOString(), owner: activation.owner, event, ...detail }) + '\n');
  const publishReady = activation.publishReady.bind(activation);
  // Test-only wrapper around the actual predicate's producer, not a ready setter.
  // A route label alone cannot establish a request: late setup/timer mutations
  // must not earn PASS. Observe the route's live operation and exact stored authority.
  activation.publishReady = route => {
    if (!activation.admitting) return publishReady(route);
    const operation = [...activation.operations.values()].find(operation =>
      (route === 'admission' ? operation.kind === 'work:prompt'
        : /^shaping:(context|compaction|generate)$/.test(operation.kind)) && !!operation.sessionID);
    let adopted = false;
    try { adopted = hasAdoptedLifecycleAuthority(readMigrationStatus(state.db!)); } catch { /* missing evidence */ }
    const eligible = !!operation && adopted;
    publishReady(route);
    if (eligible && activation.ready && activation.readinessRoute === route) mine.earnedRoute = route;
    else mine.invalidPublication = true;
    observe('readiness-publication', { route, operation: operation?.id, kind: operation?.kind,
      sessionID: operation?.sessionID, adopted, eligible, ready: activation.ready });
  };
  observe('opened', { directory: state.projectPath, handles: handles.map(handle => handle!.filename),
    scope: 'P1 only: RPC/outage routes absent; broker witnesses deferred to S04' });
  const usable = (handle: typeof state.db) => {
    try { handle!.query('SELECT 1').get(); return true; } catch { return false; }
  };
  const underHome = (path: string) => { const rel = relative(home, path); return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel); };
  const residuals = () => [...activation.registry.residuals.values()].filter(operation => operation.owner === mine.owner);
  const identities = () => residuals().map(({ done: _, ...identity }) => identity);
  const add = (key: string, callback: Predicate) => {
    if (!registry.has(key)) registry.set(key, new Map());
    registry.get(key)!.set(activation.owner, async stage => {
      const value = await callback(stage);
      observe('owner-check', { key, stage, value, admitting: activation.admitting,
        disposed: activation.disposed, residuals: identities() });
      return value;
    }); // retained after disposal, for all generations
  };
  add('identity', stage => {
    const facts = [...first.facts.values()];
    // The keys are the actual objects, not owner strings: duplicate PID-derived owners
    // cannot hide a generation by overwriting a fact. Each peer retains its captured token.
    const unique = new Set(facts.map(fact => fact.activation.owner)).size === facts.length
      && facts.every(fact => fact.activation.owner === fact.owner && fact.state.owner === fact.owner
        && typeof fact.owner === 'string' && /^sams-v2:[0-9a-f-]{36}@/.test(fact.owner)
        && fact.owner.endsWith('@' + fact.activation.locationKey));
    if (!unique) return false;
    const live = facts.filter(fact => fact.activation.admitting);
    if (stage === 'activated') first.initial ??= new Map(live.map(fact => [fact.state.projectPath, fact.activation]));
    if (stage.startsWith('reload-')) {
      // HOUSE08 names its two projects project-a/project-b and changes A alone.
      // Check the real peer object as well as its retained owner token. Global reload
      // is separately labelled and legitimately replaces both objects.
      const roots = [...(first.initial?.keys() ?? [])].sort();
      if (roots.length !== 2) return 'UNESTABLISHED';
      const a = live.filter(fact => fact.state.projectPath === roots[0]);
      const b = live.filter(fact => fact.state.projectPath === roots[1]);
      return a.length === 1 && b.length === 1 && a[0].activation !== first.initial!.get(roots[0])
        && b[0].activation === first.initial!.get(roots[1]);
    }
    return true;
  });
  add('singleton', () => first.slots.every(([key, value]) => realm[key] === value));
  add('locks', () => {
    const flights = realm[Symbol.for('dtd.sams.single-flight-registry')] as
      { entries: Map<string, { owner: string }> };
    if (!(flights?.entries instanceof Map)) return false;
    const pending = [...activation.operations.values(), ...residuals()];
    // Backup and other exclusive leases remain held until the ACTUAL operation settles.
    if (pending.some(operation => operation.leases.some(lease =>
      /^(file-index|backup|federation-backup|session-index-run):/.test(lease)
      && flights.entries.get(lease)?.owner !== mine.owner))) return false;
    const holder = singleFlightHolder('file-index', state.projectPath);
    if (activation.admitting) {
      if (!state.fileWatcher) return 'UNESTABLISHED';
      return holder === mine.owner && flights.entries.get(`file-index:${normalizeRegistryPath(state.projectPath)}`)?.owner === mine.owner;
    }
    if (residuals().length) {
      observe('retained-leases', { operations: identities() });
      return !state.fileWatcher || holder === mine.owner; // retained, NOT counted as released
    }
    return [...flights.entries.values()].every(entry => entry.owner !== mine.owner);
  });
  add('resources', async () => {
    if (state.fileWatcher && !mine.watcher) {
      mine.watcher = state.fileWatcher as unknown as Watcher;
      mine.watcher.watcher?.on('change', () => { mine.changes++; });
    }
    if (activation.admitting) return handles.every(usable) && (!mine.watcher || !!mine.watcher.watcher);
    if (residuals().length) {
      observe('unestablished-resources', { operations: identities() });
      return 'UNESTABLISHED';
    }
    const fired = activation.timerFirings, changes = mine.changes;
    const path = join(state.projectPath, `cp107-h4-${activation.owner.split('@')[0].replaceAll(':', '-')}.md`);
    writeFileSync(path, 'CP107 owned watcher-close observation\n');
    await new Promise(resolve => setTimeout(resolve, 550));
    const watcher = mine.watcher;
    const workerJobs = activeBackupJobIds();
    const closed = !handles.some(usable) && activation.timers.size === 0 && activation.timerFirings === fired
      && (!watcher || (watcher.stopped && watcher.watcher === null && watcher.checkInterval === null && watcher.pendingCount === 0 && mine.changes === changes))
      && activation.operations.size === 0 && activation.disposed && state.backgroundTasks?.size === 0 && workerJobs.length === 0;
    observe('closed-observed', { closed, timerFirings: activation.timerFirings, watcherChanges: mine.changes - changes,
      workerJobs, path, underHome: underHome(path) });
    return closed;
  });
  add('readiness', stage => {
    const now = realm[Symbol.for('dtd.sams.runtime-readiness.v1')];
    // The v1 registry is a frozen envelope: its roots live in a closure, not in
    // the envelope's enumerable fields. Compare real isReady calls on known roots.
    const roots = [...first.roots].map(([root, before]) => ({ root, before, after: isSamsRuntimeReady(root) }));
    const unchanged = now === first.readiness && roots.every(root => root.before === root.after);
    const facts = [...first.facts.values()];
    const live = facts.filter(fact => fact.activation.admitting);
    if (stage === 'activated') first.readinessInitial ??= new Map(live.map(fact => [fact.state.projectPath, fact.activation]));
    // Save values, not just mutable activation references. All owner callbacks for a
    // stage compare against the last observation of the preceding stage.
    if (first.readinessStage !== stage) {
      first.readinessBefore = first.readinessLast;
      first.readinessStage = stage;
    }
    first.readinessLast = new Map(live.map(fact => [fact.state.projectPath,
      { activation: fact.activation, ready: fact.activation.ready, earnedRoute: fact.earnedRoute }]));
    // Probe registration follows initialization and precedes the first request.
    // A ready initializer is a defect even if a later real turn also earns route 2.
    const premature = facts.some(fact => fact.readyAtSetup || fact.routeAtSetup !== null || fact.invalidPublication);
    const invalid = facts.some(({ activation: peer, earnedRoute }) =>
      (peer.ready && (earnedRoute === null || peer.readinessRoute !== earnedRoute))
      || (peer.admitting && earnedRoute !== null && !peer.ready));
    let peerChanged = false;
    if (stage.startsWith('reload-') && first.readinessInitial?.size === 2) {
      const bRoot = [...first.readinessInitial.keys()].sort()[1];
      const b = live.filter(fact => fact.state.projectPath === bRoot);
      const before = first.readinessBefore?.get(bRoot);
      peerChanged = b.length !== 1 || !!before && (b[0].activation !== before.activation
        || before.ready && !b[0].activation.ready || before.earnedRoute !== null && b[0].earnedRoute === null);
    }
    // Cleanup clears its own ready bit. Retain its earlier guarded-route witness,
    // but never let that witness excuse a live peer losing readiness on A's reload.
    const complete = first.readinessInitial?.size === 2 && facts.every(fact => fact.earnedRoute !== null);
    const value = !unchanged || premature || invalid || peerChanged ? false : complete ? true : 'UNESTABLISHED';
    observe('readiness-observed', { value, realmUnchanged: unchanged, roots, premature, invalid, peerChanged,
      activations: facts.map(fact => ({ owner: fact.owner, admitting: fact.activation.admitting,
        ready: fact.activation.ready, route: fact.activation.readinessRoute, earnedRoute: fact.earnedRoute })),
      ...(value === 'UNESTABLISHED' ? { reason: 'Missing two-location baseline or successful adopted admission/shaping publication for an activation' } : {}) });
    return value;
  });
}
