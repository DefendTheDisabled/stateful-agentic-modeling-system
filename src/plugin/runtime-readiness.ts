/**
 * Process-local SAMS runtime-readiness registry (CP-061 Partition C).
 *
 * SAMS and the independently loaded ACF compaction plugin do not share a
 * source-tree import graph after installation. They do share one JavaScript
 * process, so the narrow interoperability boundary is a versioned contract at
 * globalThis[Symbol.for(...)]. The registry stores no database/config state and
 * never infers readiness from filesystem artifacts.
 */

import { posix, win32 } from 'node:path';

export type RuntimePathFlavor = 'win32' | 'posix';

export const SAMS_RUNTIME_READINESS_SYMBOL_KEY = 'dtd.sams.runtime-readiness.v1';

const SAMS_RUNTIME_READINESS_CONTRACT = 'sams-runtime-readiness';
const SAMS_RUNTIME_READINESS_VERSION = 1 as const;
const SAMS_RUNTIME_READINESS_SYMBOL = Symbol.for(SAMS_RUNTIME_READINESS_SYMBOL_KEY);

interface SamsRuntimeReadinessRegistry {
  readonly contract: typeof SAMS_RUNTIME_READINESS_CONTRACT;
  readonly version: typeof SAMS_RUNTIME_READINESS_VERSION;
  publish(projectRoot: string, flavor?: RuntimePathFlavor): string;
  isReady(projectRoot: string, flavor?: RuntimePathFlavor): boolean;
  clear(projectRoot: string, flavor?: RuntimePathFlavor): boolean;
  clearAll(): void;
}

type RuntimeGlobal = typeof globalThis & { [key: symbol]: unknown };

function defaultPathFlavor(): RuntimePathFlavor {
  return process.platform === 'win32' ? 'win32' : 'posix';
}

/**
 * Canonicalize a project root without filesystem or database access.
 *
 * Windows roots use Windows path semantics regardless of separator style and
 * are case-folded because ordinary Windows project paths are case-insensitive.
 * POSIX roots preserve case and preserve backslash as a normal filename
 * character. Both flavors resolve relative/dot segments and remove redundant
 * trailing separators (while retaining the filesystem-root separator).
 */
export function normalizeSamsRuntimeProjectRoot(
  projectRoot: string,
  flavor: RuntimePathFlavor = defaultPathFlavor(),
): string {
  if (typeof projectRoot !== 'string' || projectRoot.trim().length === 0) {
    throw new TypeError('SAMS runtime readiness requires a non-empty project root');
  }

  if (flavor === 'win32') {
    return win32.resolve(projectRoot).replaceAll('\\', '/').toLowerCase();
  }
  return posix.resolve(projectRoot);
}

function isRegistry(value: unknown): value is SamsRuntimeReadinessRegistry {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<SamsRuntimeReadinessRegistry>;
  return candidate.contract === SAMS_RUNTIME_READINESS_CONTRACT
    && candidate.version === SAMS_RUNTIME_READINESS_VERSION
    && typeof candidate.publish === 'function'
    && typeof candidate.isReady === 'function'
    && typeof candidate.clear === 'function'
    && typeof candidate.clearAll === 'function';
}

function readRegistry(): SamsRuntimeReadinessRegistry | undefined {
  const value = (globalThis as RuntimeGlobal)[SAMS_RUNTIME_READINESS_SYMBOL];
  return isRegistry(value) ? value : undefined;
}

function createRegistry(): SamsRuntimeReadinessRegistry {
  const readyRoots = new Set<string>();

  return Object.freeze({
    contract: SAMS_RUNTIME_READINESS_CONTRACT,
    version: SAMS_RUNTIME_READINESS_VERSION,

    publish(projectRoot: string, flavor?: RuntimePathFlavor): string {
      const normalized = normalizeSamsRuntimeProjectRoot(projectRoot, flavor);
      readyRoots.add(normalized);
      return normalized;
    },

    isReady(projectRoot: string, flavor?: RuntimePathFlavor): boolean {
      try {
        return readyRoots.has(normalizeSamsRuntimeProjectRoot(projectRoot, flavor));
      } catch {
        return false;
      }
    },

    clear(projectRoot: string, flavor?: RuntimePathFlavor): boolean {
      try {
        return readyRoots.delete(normalizeSamsRuntimeProjectRoot(projectRoot, flavor));
      } catch {
        return false;
      }
    },

    clearAll(): void {
      readyRoots.clear();
    },
  });
}

function getOrCreateRegistry(): SamsRuntimeReadinessRegistry {
  const runtimeGlobal = globalThis as RuntimeGlobal;
  const current = runtimeGlobal[SAMS_RUNTIME_READINESS_SYMBOL];
  if (current === undefined) {
    const created = createRegistry();
    Object.defineProperty(runtimeGlobal, SAMS_RUNTIME_READINESS_SYMBOL, {
      value: created,
      configurable: false,
      enumerable: false,
      writable: false,
    });
    return created;
  }
  if (!isRegistry(current)) {
    throw new Error(
      `Incompatible global SAMS runtime-readiness contract at Symbol.for(${SAMS_RUNTIME_READINESS_SYMBOL_KEY})`,
    );
  }
  return current;
}

/** Publish source-proven readiness for one project root. Hook wiring lands later. */
export function publishSamsRuntimeReadiness(
  projectRoot: string,
  flavor?: RuntimePathFlavor,
): string {
  return getOrCreateRegistry().publish(projectRoot, flavor);
}

/** Check readiness without creating a registry when SAMS has published nothing. */
export function isSamsRuntimeReady(
  projectRoot: string,
  flavor?: RuntimePathFlavor,
): boolean {
  return readRegistry()?.isReady(projectRoot, flavor) ?? false;
}

/** Clear one project marker while preserving other active project roots. */
export function clearSamsRuntimeReadiness(
  projectRoot: string,
  flavor?: RuntimePathFlavor,
): boolean {
  return readRegistry()?.clear(projectRoot, flavor) ?? false;
}

/** Clear every marker during process-wide teardown or deterministic test cleanup. */
export function clearAllSamsRuntimeReadiness(): void {
  readRegistry()?.clearAll();
}
