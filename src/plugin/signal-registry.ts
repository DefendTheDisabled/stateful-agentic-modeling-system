/**
 * CP-stm-092 P4 - one SIGINT/SIGTERM handler pair per process, shared by every SAMS module copy.
 *
 * A process can hold several SAMS plugin instances (one per project, and a `--port` window starts
 * its project twice), possibly from separately loaded module copies. The record therefore lives on
 * `globalThis` under a `Symbol.for(...)` key, as the single-flight registry does: each live instance
 * adds its own cleanup callback, and the first copy that finds the record uninstalled installs the
 * one handler pair.
 *
 * On a termination signal:
 * - If any other listener exists (the host, another plugin), SAMS returns: the host owns the
 *   outcome. SAMS's shutdown work is then skipped if the process ends, as on other host-driven
 *   exits; no durable state depends on it (CP-stm-092 4 P4 residual).
 *   SAMS's handler is PREPENDED, so it decides before any other listener of that delivery runs.
 *   EventEmitter removes a `once` listener just before calling it, and an ordinary listener may
 *   remove itself, so a count taken after them misses a listener that has already handled this
 *   very signal (and may have chosen to keep the process running). Listeners added with `on` or
 *   `once` at any time, and listeners prepended before SAMS installed, are therefore all seen.
 *   Residual: a listener another party prepends AFTER SAMS installed, and that removes itself
 *   before SAMS's turn (`prependOnceListener`, or self-removal), is not seen.
 * - Otherwise every registered cleanup runs, each in its own `try`, then SAMS removes its listeners
 *   and ends the process the platform's ordinary way: re-raising the signal on POSIX (killed by
 *   the signal, status 128+n), `process.exit(0)` on Windows as before.
 *
 * An incompatible value at the slot is never replaced: SAMS then installs no signal handling in
 * this module copy and says so once. Nothing here throws into plugin start.
 */

import { samsDebug } from '../core/debug.js';

type TerminationSignal = 'SIGINT' | 'SIGTERM';
const SIGNALS: readonly TerminationSignal[] = ['SIGINT', 'SIGTERM'];

interface SignalEntry {
  readonly cleanup: () => void;
}

interface SignalRegistry {
  readonly version: 1;
  installed: boolean;
  readonly entries: Set<SignalEntry>;
}

const SLOT = Symbol.for('dtd.sams.signal-registry.v1');
const realm = globalThis as unknown as Record<symbol, unknown>;
let reportedIncompatible = false;

function isSignalRegistry(value: unknown): value is SignalRegistry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.version === 1 && typeof v.installed === 'boolean' && v.entries instanceof Set;
}

function signalRegistry(): SignalRegistry | null {
  const existing = realm[SLOT];
  if (existing === undefined) {
    const fresh: SignalRegistry = { version: 1, installed: false, entries: new Set() };
    Object.defineProperty(realm, SLOT, { value: fresh, writable: true, configurable: true, enumerable: false });
    return fresh;
  }
  if (isSignalRegistry(existing)) return existing;
  if (!reportedIncompatible) {
    reportedIncompatible = true;
    samsDebug.warn('plugin', 'signal_registry_incompatible', {
      detail: 'the process-global signal record holds an incompatible value; this SAMS copy installs no SIGINT/SIGTERM handling',
    });
  }
  return null;
}

function installHandlers(registry: SignalRegistry): void {
  const handlers = new Map<TerminationSignal, () => void>();
  const onSignal = (signal: TerminationSignal): void => {
    // Another listener (the host or another plugin) owns the outcome. This handler runs first in
    // the delivery (prepended below), so every other listener of it is still registered here.
    if (process.listenerCount(signal) > 1) return;
    for (const entry of [...registry.entries]) {
      try {
        entry.cleanup();
      } catch (error) {
        samsDebug.warn('plugin', 'signal cleanup failed', {
          signal, error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        registry.entries.delete(entry);
      }
    }
    for (const [sig, handler] of handlers) process.off(sig, handler);
    registry.installed = false;
    if (process.platform === 'win32') {
      process.exit(0);
    } else {
      process.kill(process.pid, signal);
    }
  };
  for (const sig of SIGNALS) {
    const handler = () => onSignal(sig);
    handlers.set(sig, handler);
    process.prependListener(sig, handler);
  }
  registry.installed = true;
}

/**
 * Register one plugin instance's cleanup for SIGINT/SIGTERM. Returns its deregistration, which the
 * instance's shutdown calls first, so an instance never stays in the record after it is shut down.
 */
export function registerSignalCleanup(cleanup: () => void): () => void {
  try {
    const registry = signalRegistry();
    if (registry === null) return () => {};
    const entry: SignalEntry = { cleanup };
    registry.entries.add(entry);
    if (!registry.installed) installHandlers(registry);
    return () => { registry.entries.delete(entry); };
  } catch (error) {
    samsDebug.warn('plugin', 'signal registration failed', { error: error instanceof Error ? error.message : String(error) });
    return () => {};
  }
}
