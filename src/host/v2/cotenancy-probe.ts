import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute, resolve } from 'node:path';
import type { SAMSPluginState } from '../../plugin/index.js';
import { normalizeRegistryPath, singleFlightHolder } from '../../core/single-flight-registry.js';
import { getEmbeddingRealmGuard } from '../../write/embedding-process-guard.js';
import { getOwlCorpusRegistry } from '../../read/search-owl-corpus.js';
import { isSamsRuntimeReady } from '../../plugin/runtime-readiness.js';
import { hasAdoptedLifecycleAuthority, readMigrationStatus } from '../../plugin/lifecycle-authority.js';
import { activeBackupJobIds } from '../../lifecycle/backup-launcher.js';
import { BrokerClient } from '../../embedding/broker/client.js';
import { runtimeDirectoryIdentity } from '../../embedding/broker/discovery.js';
import type { Activation } from './activation.js';
import { SEARCH_READER_SLOT, type SearchReader } from './search-reader.js';
import type { seedSearchReaderPeer } from './cotenancy-search-reader.js';

type Predicate = (stage: string) => boolean | 'UNESTABLISHED' | Promise<boolean | 'UNESTABLISHED'>;
type Assertions = Map<string, Map<string, Predicate>>;
type Watcher = { watcher: { on(event: string, listener: () => void): unknown } | null;
  checkInterval: unknown; pendingCount: number; stopped: boolean };
type Facts = { activation: Activation; owner: string; state: SAMSPluginState;
  watcher: Watcher | null; changes: number; readyAtSetup: boolean;
  routeAtSetup: Activation['readinessRoute']; earnedRoute: Activation['readinessRoute']; invalidPublication: boolean };
type PeerReadiness = { activation: Activation; ready: boolean; earnedRoute: Activation['readinessRoute'] };
type Shared = { facts: Map<Activation, Facts>; slots: ReadonlyArray<readonly [symbol, unknown]>;
  brokerObjects: Map<unknown, unknown>; brokerClients: Map<BrokerClient, { root: string; probes: Map<string, number>;
    refused: number; repairs: number; closes: number; pending: number }>; brokerPrototypes: Set<object>;
  brokerConnections: WeakMap<object, string>; instrumentBroken?: boolean;
  readiness: unknown; roots: Map<string, boolean>; initial?: Map<string, Activation>;
  readinessInitial?: Map<string, Activation>; readinessStage?: string;
  readinessLast?: Map<string, PeerReadiness>; readinessBefore?: Map<string, PeerReadiness>;
  reader?: { peer: ReturnType<typeof seedSearchReaderPeer>; worker: NonNullable<SearchReader['worker']>; protocol: number; closure: string };
  readerSeed?: Promise<boolean> };
const FACTS = Symbol.for('dtd.sams.v2.cotenancy.facts');
const SLOTS = ['dtd.sams.embedding-health.v1', 'dtd.sams.embedding-realm-guard.v1',
  'dtd.sams.single-flight-registry', 'dtd.sams.v2.settlement.v1', 'dtd.sams.v2.outage-router.v1',
  'dtd.sams.owl-corpus-registry.v1', Symbol.keyFor(SEARCH_READER_SLOT)!];

/** Test-only observations. No Map means no slots, timers, files, registrations or log writes. */
export function registerCotenancyProbe(activation: Activation, state: SAMSPluginState, home: string, readerFixture?: boolean): void {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const assertions = realm[Symbol.for('acf.cotenancy.assert')];
  if (!(assertions instanceof Map)) return;
  const registry = assertions as Assertions;
  const harnessHome = process.env.ACF_COTENANCY_HOME;
  const observeReader = readerFixture ?? (!!harnessHome && resolve(harnessHome) === resolve(home));
  const readerSlot = () => realm[SEARCH_READER_SLOT] as SearchReader | undefined;
  // These accessors install-if-absent at SETUP, never on replacement-module import.
  singleFlightHolder('file-index', state.projectPath);
  getEmbeddingRealmGuard();
  getOwlCorpusRegistry(); // CP-stm-132 D (porter ISC 19256)
  const shared = registry as Assertions & { [FACTS]?: Shared };
  const first: Shared = shared[FACTS] ??= { facts: new Map(),
    slots: SLOTS.map(key => [Symbol.for(key), realm[Symbol.for(key)]] as const),
    brokerObjects: new Map(), brokerClients: new Map(), brokerPrototypes: new Set(), brokerConnections: new WeakMap(),
    readiness: realm[Symbol.for('dtd.sams.runtime-readiness.v1')], roots: new Map() };
  // Private TS methods are ordinary JS methods. Wrap only in the explicit harness
  // realm, before its first request; never retain argv, tokens, text or vectors.
  const prototype = BrokerClient.prototype as unknown as Record<string, (...args: any[]) => any>;
  const clientFact = (client: BrokerClient) => { let fact = first.brokerClients.get(client);
    if (!fact) first.brokerClients.set(client, fact = { root: client.runtimeDirectory, probes: new Map(), refused: 0, repairs: 0, closes: 0, pending: 0 }); return fact; };
  if (!first.brokerPrototypes.has(prototype)) {
    first.brokerPrototypes.add(prototype);
    for (const method of ['probe', 'adoptServedProfile', 'runRepair', 'close']) {
      const original = prototype[method];
      if (typeof original !== 'function') { first.instrumentBroken = true; continue; }
      if (method === 'adoptServedProfile') {
        prototype[method] = function(this: BrokerClient, connection: object) {
          const result = original.call(this, connection);
          if (realm[Symbol.for('acf.cotenancy.assert')] !== registry) return result;
          const fact = clientFact(this), endpoint = first.brokerConnections.get(connection);
          if (endpoint) fact.probes.set(endpoint, (fact.probes.get(endpoint) ?? 0) + 1); else first.instrumentBroken = true;
          return result;
        }; continue;
      }
      prototype[method] = async function(this: BrokerClient, ...args: any[]) {
        if (realm[Symbol.for('acf.cotenancy.assert')] !== registry) return original.apply(this, args);
        const fact = clientFact(this);
        if (method === 'runRepair') fact.repairs++;
        if (method === 'close') fact.closes++;
        fact.pending++;
        try {
          const result = await original.apply(this, args);
          if (method === 'probe') {
            if (args[2]?.opened) first.brokerConnections.set(args[2].opened, args[0]);
            if (result.status === 'proven_peer_closed') fact.refused++; // Includes duplicate-PID refusal, not normal starting polls.
          }
          return result;
        } finally { fact.pending--; }
      };
    }
  }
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
    scope: 'S04 client-side broker witnesses; absent/unobserved brokers remain UNESTABLISHED' });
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
  add('singleton', async stage => {
    let value: boolean | 'UNESTABLISHED' = first.slots.every(([key, prior]) => realm[key] === prior);
    if (observeReader) {
      const a = [...(first.initial?.keys() ?? [])].sort()[0];
      if (stage === 'activated' && state.projectPath === a && activation.admitting) first.readerSeed ??= (async () => {
        const peer = (await import('./cotenancy-search-reader.js')).seedSearchReaderPeer(ledgerRoot);
        const searched = await peer.search(activation, state);
        observe('reader-peer', { path: peer.path, searched });
        const slot = readerSlot();
        if (!searched || !slot?.worker) return false;
        first.reader = { peer, worker: slot.worker, protocol: slot.protocol, closure: slot.closure };
        return true;
      })().catch(error => { observe('reader-fixture-failed', { error: String(error) }); return false; });
      const seeded = await first.readerSeed;
      const slot = readerSlot(), reader = first.reader;
      const same = !!reader && slot?.worker === reader.worker && slot.protocol === reader.protocol && slot.closure === reader.closure;
      const fact = seeded === undefined ? 'UNESTABLISHED' : seeded && same && value === true;
      observe('reader-singleton', { stage, value: fact, seeded, same });
      if (fact !== true && value !== false) value = fact;
    }
    for (const [key, object] of first.brokerObjects) if (typeof key === 'symbol' && realm[key] !== object) value = false;
    const clients: BrokerClient[] = [];
    const retain = (key: unknown, object: unknown) => {
      if (first.brokerObjects.has(key) && first.brokerObjects.get(key) !== object) value = false;
      else if (object !== undefined) first.brokerObjects.set(key, object);
    };
    const slot = (key: unknown, object: any) => {
      retain(key, object);
      if (object?.composition?.client) { retain(object, object.composition.client); clients.push(object.composition.client); }
    };
    slot('nomic', realm[Symbol.for('dtd.sams.embedding-broker')]);
    const spaces = realm[Symbol.for('dtd.sams.embedding-broker.spaces')];
    retain('spaces', spaces);
    if (spaces instanceof Map) {
      const prior = first.brokerObjects.get(spaces) as Map<string, unknown> | undefined;
      if (prior && [...prior].some(([key, object]) => spaces.get(key) !== object)) value = false;
      first.brokerObjects.set(spaces, new Map(spaces));
      for (const [key, object] of spaces) slot(key, object);
    }
    const keys = ['dtd.sams.embedding-space-health', 'dtd.sams.embedding-space-providers', 'dtd.sams.embedding-space-contexts'];
    const interpreter = Object.getOwnPropertySymbols(realm).filter(key => Symbol.keyFor(key)?.startsWith('dtd.sams.broker-interpreter.'));
    for (const key of [...keys.map(key => Symbol.for(key)), ...interpreter]) retain(key, realm[key]);
    const facts = [...first.brokerClients.values()];
    if (facts.some(fact => fact.refused || fact.repairs || fact.closes || [...fact.probes.values()].some(count => count !== 1))
      || new Set(facts.map(fact => runtimeDirectoryIdentity(fact.root))).size !== facts.length) value = false;
    const complete = !first.instrumentBroken && clients.length > 0
      && clients.every(client => { const fact = first.brokerClients.get(client); return fact && fact.probes.size > 0 && !fact.pending && client.validatedGeneration() !== null; });
    if (value && !complete) value = 'UNESTABLISHED';
    observe('broker-observed', { stage, value, clients: facts.map(({ probes, ...fact }) => ({ ...fact, establishments: [...probes.values()] })) });
    return value;
  });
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
  add('resources', async stage => {
    if (observeReader) {
      const slot = readerSlot();
      const waiting = slot?.queue.filter(job => job.activation.owner === mine.owner).length ?? 0;
      const running = slot?.running?.pending.activation.owner === mine.owner;
      const custody = [...activation.operations.values(), ...residuals()].some(op => op.kind === 'search-read');
      const released = !waiting && !running && !custody;
      observe('reader-resources', { stage, waiting, running, custody, released, disposed: activation.disposed });
      if (!activation.admitting && (waiting > 0 || activation.disposed && !released || running && !custody)) return false;
      if (!activation.admitting && !released) return 'UNESTABLISHED';
      const b = [...(first.initial?.keys() ?? [])].sort()[1];
      if (stage.startsWith('reload-') && state.projectPath === b && activation.admitting) {
        const answered = first.reader ? await first.reader.peer.search(activation, state).catch(() => false) : 'UNESTABLISHED';
        observe('reader-peer-continuity', { stage, value: answered });
        if (answered !== true) return answered;
      }
    }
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
