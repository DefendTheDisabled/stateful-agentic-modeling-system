/**
 * CP-stm-086 D14 — one single-flight registry per JavaScript realm.
 *
 * OpenCode loads plugins with `await import`, so two plugin instances in one process (a
 * `--port` window starts its project twice, opencode-pr:1643) share module state — and a
 * separately loaded copy of this module does not. The registry therefore lives on
 * `globalThis` under a `Symbol.for(...)` key, like the embedding-broker composition slot
 * (`embedding/broker/realm-slot.ts`).
 *
 * Keys are a work kind plus a normalized database (or project) path: resolved, and
 * case-folded on Windows. Each entry carries its owner (one plugin instance) and a lease id.
 * Only the lease that created an entry clears it, so an old run can never clear a
 * replacement's entry; disposing an instance releases every entry it owns.
 *
 * The registry is process-local by design. Cross-process duplication is bounded elsewhere
 * (the backup's `backup_started_at` marker; the stage-B verifier's conditional publication).
 */

import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { samsDebug } from './debug.js';

export type SingleFlightKind = 'session-index-run' | 'backup' | 'federation-backup' | 'file-index' | 'embedding-drains';

interface RegistryEntry {
  readonly owner: string;
  readonly leaseId: string;
  readonly since: number;
  /** What the holder declared it is doing (for 'session-index-run', its steps), when it declared it. */
  readonly detail?: string;
}

interface RegistryState {
  readonly schema: 1;
  readonly entries: Map<string, RegistryEntry>;
  readonly releaseListeners: Map<string, Set<() => void>>;
}

const SLOT = Symbol.for('dtd.sams.single-flight-registry');
const realm = globalThis as unknown as Record<symbol, unknown>;
let localFallback: RegistryState | null = null;

function validState(value: unknown): value is RegistryState {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.schema === 1 && v.entries instanceof Map && v.releaseListeners instanceof Map;
}

function state(): RegistryState {
  const existing = realm[SLOT];
  if (existing === undefined) {
    const fresh: RegistryState = { schema: 1, entries: new Map(), releaseListeners: new Map() };
    Object.defineProperty(realm, SLOT, { value: fresh, writable: true, configurable: true });
    return fresh;
  }
  if (validState(existing)) return existing;
  // A foreign or future value at the slot is never replaced: degrade to a module-local
  // registry (single flight within this module copy only) and say so once.
  if (!localFallback) {
    localFallback = { schema: 1, entries: new Map(), releaseListeners: new Map() };
    samsDebug.warn('registry', 'single-flight realm slot holds an incompatible value; using a module-local registry');
  }
  return localFallback;
}

/** Normalized path component of a registry key: resolved; case-folded on Windows. */
export function normalizeRegistryPath(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function keyOf(kind: SingleFlightKind, path: string): string {
  return `${kind}:${normalizeRegistryPath(path)}`;
}

/** A fresh owner token for one plugin instance. */
export function createOwnerToken(label = 'sams-plugin'): string {
  return `${label}:${process.pid}:${randomUUID()}`;
}

export interface SingleFlightLease {
  readonly key: string;
  readonly owner: string;
  readonly leaseId: string;
  /** True while this lease's entry is the registered one. */
  readonly held: boolean;
  /** Clear the entry only if it is still this lease's. Returns whether it cleared it. */
  release(): boolean;
}

function notifyReleased(registry: RegistryState, key: string): void {
  const listeners = registry.releaseListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch (err) {
      samsDebug.warn('registry', 'single-flight release listener failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Register `kind` on `path` for `owner`, or return null when another entry holds it. `detail` lets a contender
 * see what the holder is doing (CP-stm-106 G1 M1); it never changes who may acquire.
 */
export function tryAcquireSingleFlight(kind: SingleFlightKind, path: string, owner: string, detail?: string): SingleFlightLease | null {
  const registry = state();
  const key = keyOf(kind, path);
  if (registry.entries.has(key)) return null;
  const leaseId = randomUUID();
  registry.entries.set(key, { owner, leaseId, since: Date.now(), ...(detail === undefined ? {} : { detail }) });
  return {
    key,
    owner,
    leaseId,
    get held() {
      return registry.entries.get(key)?.leaseId === leaseId;
    },
    release() {
      if (registry.entries.get(key)?.leaseId !== leaseId) return false;
      registry.entries.delete(key);
      notifyReleased(registry, key);
      return true;
    },
  };
}

/** The owner currently holding `kind` on `path`, or null. */
export function singleFlightHolder(kind: SingleFlightKind, path: string): string | null {
  return state().entries.get(keyOf(kind, path))?.owner ?? null;
}

/**
 * The holder's declared detail, or null when `kind` on `path` is unheld. `undefined` means held by an entry
 * that declared none (for example a separately loaded older module copy): callers must not read it as any value.
 */
export function singleFlightDetail(kind: SingleFlightKind, path: string): string | undefined | null {
  const entry = state().entries.get(keyOf(kind, path));
  return entry ? entry.detail : null;
}

/** Release every entry `owner` holds (plugin disposal). Returns the released keys. */
export function releaseSingleFlightOwner(owner: string): string[] {
  const registry = state();
  const released: string[] = [];
  for (const [key, entry] of [...registry.entries]) {
    if (entry.owner !== owner) continue;
    registry.entries.delete(key);
    released.push(key);
  }
  for (const key of released) notifyReleased(registry, key);
  return released;
}

/**
 * Call `listener` whenever the entry for `kind` on `path` is released. Returns an
 * unsubscribe function. Used by a surviving instance to take over work whose owner left.
 */
export function onSingleFlightRelease(kind: SingleFlightKind, path: string, listener: () => void): () => void {
  const registry = state();
  const key = keyOf(kind, path);
  let set = registry.releaseListeners.get(key);
  if (!set) {
    set = new Set();
    registry.releaseListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = registry.releaseListeners.get(key);
    current?.delete(listener);
    if (current && current.size === 0) registry.releaseListeners.delete(key);
  };
}

/** Test seam: drop the realm registry. */
export function __resetSingleFlightRegistryForTests(): void {
  if (process.env.SAMS_TEST_PROCESS !== '1') return;
  delete realm[SLOT];
  localFallback = null;
}
