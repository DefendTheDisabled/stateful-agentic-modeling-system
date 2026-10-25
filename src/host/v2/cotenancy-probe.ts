import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import type { SAMSPluginState } from '../../plugin/index.js';
import { singleFlightHolder } from '../../core/single-flight-registry.js';
import { getEmbeddingRealmGuard } from '../../write/embedding-process-guard.js';
import type { Activation } from './activation.js';

type Predicate = (stage: string) => boolean | 'UNESTABLISHED' | Promise<boolean | 'UNESTABLISHED'>;
type Assertions = Map<string, Map<string, Predicate>>;
type Facts = { activation: Activation; state: SAMSPluginState; watcher: SAMSPluginState['fileWatcher'] };
const FACTS = Symbol.for('dtd.sams.v2.cotenancy.facts');
const SLOTS = ['dtd.sams.embedding-health.v1', 'dtd.sams.embedding-realm-guard.v1',
  'dtd.sams.single-flight-registry', 'dtd.sams.v2.settlement.v1', 'dtd.sams.v2.outage-router.v1'];

/** Test-only observations. No Map means no slots, timers, files, registrations or log writes. */
export function registerCotenancyProbe(activation: Activation, state: SAMSPluginState, home: string): void {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const assertions = realm[Symbol.for('acf.cotenancy.assert')];
  if (!(assertions instanceof Map)) return;
  const registry = assertions as Assertions;
  const shared = registry as Assertions & { [FACTS]?: Map<string, Facts> };
  const facts = shared[FACTS] ??= new Map();
  const mine: Facts = { activation, state, watcher: null };
  facts.set(activation.owner, mine);
  // These accessors install-if-absent at SETUP, never on replacement-module import.
  singleFlightHolder('file-index', state.projectPath);
  getEmbeddingRealmGuard();
  const slots = SLOTS.map(key => [Symbol.for(key), realm[Symbol.for(key)]] as const);
  const readiness = realm[Symbol.for('dtd.sams.runtime-readiness.v1')];
  const readinessEntries = readiness instanceof Set ? [...readiness] : undefined;
  const handles = [state.db, state.readDb, state.internalDb, state.federationDb, state.federationReadDb].filter(Boolean);
  const ledgerRoot = join(home, 'cp107-h4');
  mkdirSync(ledgerRoot, { recursive: true });
  const ledger = join(ledgerRoot, 'observations.jsonl');
  const observe = (event: string, detail: Record<string, unknown>) => appendFileSync(ledger,
    JSON.stringify({ at: new Date().toISOString(), owner: activation.owner, event, ...detail }) + '\n');
  observe('opened', { directory: state.projectPath, handles: handles.map(handle => handle!.filename) });
  const usable = (handle: typeof state.db) => {
    try { handle!.query('SELECT 1').get(); return true; } catch { return false; }
  };
  const underHome = (path: string) => { const rel = relative(home, path); return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel); };
  const add = (key: string, callback: Predicate) => {
    if (!registry.has(key)) registry.set(key, new Map());
    registry.get(key)!.set(activation.owner, callback); // retained after disposal, for all generations
  };
  add('identity', () => new Set([...facts.values()].map(fact => fact.activation)).size === facts.size
    && new Set([...facts.values()].map(fact => fact.activation.owner)).size === facts.size
    && [...facts.values()].every(fact => fact.activation.owner.startsWith('sams-v2:') && fact.activation.owner.includes('@')));
  add('singleton', () => slots.every(([key, value]) => realm[key] === value));
  add('locks', () => {
    const holder = singleFlightHolder('file-index', state.projectPath);
    if (activation.admitting) {
      if (!state.fileWatcher) return 'UNESTABLISHED';
      return holder === activation.owner;
    }
    if ([...activation.registry.residuals.values()].some(operation => operation.owner === activation.owner)) return 'UNESTABLISHED';
    return holder !== activation.owner;
  });
  add('resources', async () => {
    if (state.fileWatcher) mine.watcher = state.fileWatcher;
    if (activation.admitting) return handles.every(usable);
    const residuals = [...activation.registry.residuals.values()].filter(operation => operation.owner === activation.owner);
    if (residuals.length) {
      observe('unestablished-resources', { operations: residuals.map(({ done: _, ...identity }) => identity) });
      return 'UNESTABLISHED';
    }
    const fired = activation.timerFirings;
    const path = join(state.projectPath, `cp107-h4-${activation.owner.split('@')[0].replaceAll(':', '-')}.md`);
    writeFileSync(path, 'CP107 owned watcher-close observation\n');
    await new Promise(resolve => setTimeout(resolve, 550));
    const watcher = mine.watcher as unknown as { watcher: unknown; checkInterval: unknown; pendingCount: number } | null;
    const closed = !handles.some(usable) && activation.timers.size === 0 && activation.timerFirings === fired
      && (!watcher || (watcher.watcher === null && watcher.checkInterval === null && watcher.pendingCount === 0))
      && activation.operations.size === 0 && activation.disposed;
    observe('closed-observed', { closed, timerFirings: activation.timerFirings, path, underHome: underHome(path) });
    return closed;
  });
  add('readiness', () => {
    const now = realm[Symbol.for('dtd.sams.runtime-readiness.v1')];
    const unchanged = now === readiness && (!(now instanceof Set) || JSON.stringify([...now]) === JSON.stringify(readinessEntries));
    observe('readiness-unestablished', { reason: 'P1 has neither guarded native route; PASS owed at P2', realmUnchanged: unchanged });
    return unchanged ? 'UNESTABLISHED' : false;
  });
}
