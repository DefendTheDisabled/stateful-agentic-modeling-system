/**
 * CP-stm-094 A — federation selection, connection and registration facts.
 *
 * Selection keeps CP-028's precedence: configuration (project > OPENCODE_CONFIG_DIR >
 * installation, explicit `null`/`false` ends selection), then `SAMS_WORKSPACE_ROOT ??
 * SAMS_DTD_ROOT`, then ONE nearest-ancestor walk from the start directory (`.sams/federation.db`,
 * then the `.sams` marker at the same level). A nonempty explicit configuration or environment
 * selection whose root is missing, not a directory or unreadable is terminal `unavailable`: no
 * upward walk, no other environment choice, no other federation.
 *
 * Connection, active binding and refresh are separate facts. A failed registration refresh never
 * revokes an existing registration: when the ledger still holds this project's UUID, active, at
 * this path, every ordinary operation continues and the refresh is retried lazily in maintenance.
 * Only an absent/unconfirmed binding restricts own-ID effects (core/federation.ts guard).
 */
import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  checkWorkspaceDirectory, readOwnBinding, registerProject, type OwnBindingFact,
} from '../core/federation.js';
import { isSqliteBusy, withShortBusyWait } from '../core/short-busy.js';
import { FederationRootError, type FederationRootProblem } from '../errors.js';
import type { FederationRootProvenance } from './config.js';
import type { SessionListOwnershipSource } from '../session/session-access.js';
import type { SessionOwnership } from '../session/session-directory.js';

// ─── Selection ──────────────────────────────────────────────

export type FederationSelectionSource =
  | { kind: 'config'; layer: FederationRootProvenance['layer'] | 'unknown'; file: string | null }
  | { kind: 'environment'; variable: 'SAMS_WORKSPACE_ROOT' | 'SAMS_DTD_ROOT' }
  | { kind: 'marker'; marker: '.sams/federation.db' | '.sams' }
  | { kind: 'option' };

export type FederationSelection =
  | { kind: 'selected'; root: string; source: FederationSelectionSource }
  | { kind: 'disabled'; source: FederationSelectionSource }
  | { kind: 'unconfigured' }
  | { kind: 'unavailable'; root: string; source: FederationSelectionSource; problem: FederationRootProblem; detail: string };

export interface FederationSelectionInput {
  /** Merged `federation_root` (config.ts semantics: null/false disabled, nonempty string, undefined). */
  configRoot: string | null | false | undefined;
  /** Provenance of that value from the same merge, when known. */
  configSource?: FederationRootProvenance | null;
  startDir: string;
  environment: NodeJS.ProcessEnv;
}

function configSource(source: FederationRootProvenance | null | undefined): FederationSelectionSource {
  return { kind: 'config', layer: source?.layer ?? 'unknown', file: source?.file ?? null };
}

function explicit(root: string, source: FederationSelectionSource): FederationSelection {
  const problem = checkWorkspaceDirectory(root);
  return problem
    ? { kind: 'unavailable', root, source, problem: problem.problem, detail: problem.detail }
    : { kind: 'selected', root, source };
}

/** Select the federation workspace root (no database is opened here). */
export function selectFederationRoot(input: FederationSelectionInput): FederationSelection {
  const { configRoot, environment } = input;
  if (configRoot === null || configRoot === false) return { kind: 'disabled', source: configSource(input.configSource) };
  if (typeof configRoot === 'string' && configRoot.length > 0) {
    return explicit(resolve(configRoot), configSource(input.configSource));
  }

  // `??` keeps today's choice: a defined SAMS_WORKSPACE_ROOT (even empty) masks the alias.
  // An empty chosen value is no environment selection; a nonempty one is explicit.
  const variable = environment.SAMS_WORKSPACE_ROOT !== undefined && environment.SAMS_WORKSPACE_ROOT !== null
    ? 'SAMS_WORKSPACE_ROOT' as const : 'SAMS_DTD_ROOT' as const;
  const envRoot = environment.SAMS_WORKSPACE_ROOT ?? environment.SAMS_DTD_ROOT;
  if (typeof envRoot === 'string' && envRoot.length > 0) {
    return explicit(resolve(envRoot), { kind: 'environment', variable });
  }

  // One walk: the start directory itself, then each ancestor; nearest qualifying level wins.
  let current = resolve(input.startDir);
  while (true) {
    const samsDir = join(current, '.sams');
    if (existsSync(join(samsDir, 'federation.db'))) {
      return { kind: 'selected', root: current, source: { kind: 'marker', marker: '.sams/federation.db' } };
    }
    if (existsSync(samsDir)) return { kind: 'selected', root: current, source: { kind: 'marker', marker: '.sams' } };
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { kind: 'unconfigured' };
}

/** Bounded human description of a selection source ("Selected by: …"). */
export function describeFederationSource(source: FederationSelectionSource): string {
  switch (source.kind) {
    case 'config': return source.layer === 'unknown'
      ? 'federation_root in sams.json'
      : `federation_root in the ${source.layer} sams.json${source.file ? ` (${source.file})` : ''}`;
    case 'environment': return `environment variable ${source.variable}`;
    case 'marker': return `nearest ${source.marker} marker`;
    case 'option': return 'explicit initializer option';
  }
}

// ─── Runtime facts ──────────────────────────────────────────

/** Which recovery line a failure needs (CP §3A table). */
export type FederationFaultCause =
  | 'root'                // missing/unreadable root, root is a file, .sams not a directory
  | 'open_lock'           // open/initialization lock
  | 'corrupt'             // corrupt database
  | 'registration_lock'   // registration lock without a usable binding
  | 'identity'            // reserved/legacy identity ambiguity (Part D refusal route)
  | 'other';

export interface FederationRegistrationFacts {
  /** Ledger fact: own UUID, active, at this path. */
  binding: OwnBindingFact;
  /** This window's own registration refresh. */
  refresh: 'current' | 'deferred' | 'refused';
  /** Bounded reason for a deferred/refused refresh, never a stack. */
  reason: string | null;
  cause: FederationFaultCause | null;
}

export type FederationRuntimeState =
  | { state: 'selected'; root: string; dbPath: string; source: FederationSelectionSource; registration: FederationRegistrationFacts }
  | { state: 'disabled'; source: FederationSelectionSource }
  | { state: 'unconfigured' }
  | { state: 'unavailable'; root: string; source: FederationSelectionSource; reason: string; cause: FederationFaultCause };

/**
 * A live, shared record: consumers hold the object and read `current`, so binding/refresh changes
 * after startup (live checks, the maintenance retry) never leave a stale copied value behind.
 */
export interface FederationRuntime {
  current: FederationRuntimeState;
}

/**
 * CP-stm-094 E (audit M-E1/M-E4): recorded session tenure is expected whenever a federation is
 * selected, even one unavailable right now; only a disabled or unconfigured federation is
 * intentional local operation. The one rule every session-ownership construction uses (the
 * indexer's object, which current-project listing shares, and named-target list scopes).
 */
export function federationTenureExpected(runtime: FederationRuntime): boolean {
  return runtime.current.state === 'selected' || runtime.current.state === 'unavailable';
}

/**
 * The ownership a current/named session-list scope uses (audit M-E4): the running project's own
 * object - the indexer's - when supplied, and the runtime rule above for any object the scope
 * builder must construct. Builders without a federation runtime (tests) fall back to "a
 * federation handle is present". Shared by the native tools and the MCP bridge.
 */
export function listOwnershipSource(deps: {
  sessionOwnership?: SessionOwnership | null;
  federation?: FederationRuntime;
  federationDb?: Database | null;
}): SessionListOwnershipSource {
  const runtime = deps.federation;
  return {
    current: deps.sessionOwnership ?? null,
    tenureExpected: runtime ? () => federationTenureExpected(runtime) : () => (deps.federationDb ?? null) !== null,
  };
}

export function runtimeFromSelection(selection: FederationSelection): FederationRuntime {
  switch (selection.kind) {
    case 'disabled': return { current: { state: 'disabled', source: selection.source } };
    case 'unconfigured': return { current: { state: 'unconfigured' } };
    case 'unavailable': return { current: {
      state: 'unavailable', root: selection.root, source: selection.source, reason: selection.detail, cause: 'root',
    } };
    case 'selected': return { current: { state: 'unconfigured' } }; // replaced once the open succeeds or fails
  }
}

const bounded = (text: string, max = 240): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function errorText(error: unknown): string {
  return bounded(error instanceof Error ? error.message : String(error));
}

/** Classify a failed open/initialization of the selected federation. */
export function classifyOpenFailure(error: unknown): { cause: FederationFaultCause; reason: string } {
  if (error instanceof FederationRootError) return { cause: 'root', reason: errorText(error) };
  if (isSqliteBusy(error)) return { cause: 'open_lock', reason: 'Federation database is locked by another writer or migration' };
  const text = error instanceof Error ? `${(error as { code?: unknown }).code ?? ''} ${error.message}` : String(error);
  if (/SQLITE_CORRUPT|SQLITE_NOTADB|malformed|not a database/i.test(text)) {
    return { cause: 'corrupt', reason: 'Federation database is corrupt or not a SQLite database' };
  }
  return { cause: 'other', reason: errorText(error) };
}

/** The open failed: the runtime becomes terminal `unavailable` for this window. */
export function markOpenFailed(runtime: FederationRuntime, selection: Extract<FederationSelection, { kind: 'selected' }>, error: unknown): void {
  const { cause, reason } = classifyOpenFailure(error);
  runtime.current = { state: 'unavailable', root: selection.root, source: selection.source, reason, cause };
}

export interface OwnRegistration {
  projectId: string;
  projectPath: string;
  projectName?: string;
}

/**
 * Register (refresh) this project and record the resulting facts. A thrown refresh is not an
 * outage: the ledger is inspected, and an active own-ID/path row keeps every operation working.
 * `busyWaitMs` bounds the lock wait (the maintenance retry passes 0: nonblocking); undefined
 * keeps the connection's own wait (startup, as today).
 */
export function refreshRegistration(
  runtime: FederationRuntime,
  fed: Database,
  own: OwnRegistration,
  options?: { busyWaitMs?: number; register?: (fed: Database, own: OwnRegistration) => void },
): FederationRegistrationFacts | null {
  const current = runtime.current;
  if (current.state !== 'selected') return null;
  const register = options?.register ?? ((db: Database, project: OwnRegistration) =>
    registerProject(db, project.projectId, project.projectPath, project.projectName));
  let facts: FederationRegistrationFacts;
  try {
    if (options?.busyWaitMs === undefined) register(fed, own);
    else withShortBusyWait(fed, () => register(fed, own), options.busyWaitMs);
    facts = { binding: 'active', refresh: 'current', reason: null, cause: null };
  } catch (error) {
    // CP-stm-094 D5: unreadable/changing identity evidence defers like a lock (retried lazily);
    // a typed identity conflict takes the named refusal route.
    const code = (error as { code?: unknown })?.code;
    const lock = isSqliteBusy(error) || code === 'FEDERATION_IDENTITY_DEFERRED';
    const identity = code === 'FEDERATION_IDENTITY_CONFLICT';
    facts = {
      binding: readOwnBinding(fed, own.projectId, own.projectPath),
      refresh: lock ? 'deferred' : 'refused',
      reason: isSqliteBusy(error) ? 'Federation registration lock busy; refresh deferred' : errorText(error),
      cause: lock ? 'registration_lock' : identity ? 'identity' : 'other',
    };
  }
  current.registration = facts;
  return facts;
}

/** Live binding observation from the guard: update the shared record without touching refresh. */
export function observeBindingFact(runtime: FederationRuntime, fact: OwnBindingFact): void {
  const current = runtime.current;
  if (current.state === 'selected' && current.registration.binding !== fact) {
    current.registration = { ...current.registration, binding: fact };
  }
}

/**
 * Maintenance's lazy retry (CP §3A.7): at most once per pass, nonblocking. Only a lock-deferred
 * refresh is retried; a refused (non-lock) refresh keeps its named route.
 */
export function retryDeferredRegistration(
  runtime: FederationRuntime,
  fed: Database | null,
  own: OwnRegistration | null,
): string {
  const current = runtime.current;
  if (current.state !== 'selected' || !fed || !own) return 'not_selected';
  if (current.registration.refresh !== 'deferred') return 'not_needed';
  const facts = refreshRegistration(runtime, fed, own, { busyWaitMs: 0 });
  return facts?.refresh === 'current' ? 'refreshed' : `still_${facts?.refresh ?? 'unknown'}`;
}

// ─── Reporting ──────────────────────────────────────────────

const ROOT_RECOVERY = 'Correct the setting or restore/mount an accessible workspace directory, then restart this window.';
const RECOVERY: Record<FederationFaultCause, string> = {
  root: ROOT_RECOVERY,
  open_lock: 'Let the writer or migration finish, then restart this window; no alternate federation was opened.',
  corrupt: 'Use the documented federation recovery procedure with its holder/backup checks, then restart; do not initialize a replacement at another root.',
  registration_lock: 'Let the writer finish; SAMS retries registration in maintenance. If it remains unavailable, inspect the lock or restart this window. Existing active registrations are not blocked by a deferred refresh.',
  identity: "Have the project's lead inspect the named path and IDs and arrange an approved identity correction, then restart. Do not rekey the database or transfer links automatically.",
  other: 'Inspect the named cause and repair that endpoint or registration before restarting; no automatic repair or alternate root was attempted.',
};

export const REFRESH_DEFERRED_EXPLANATION =
  'Federation refresh deferred; existing registration in use. No operations are refused for this refresh failure.';

export function federationRecovery(cause: FederationFaultCause): string {
  return RECOVERY[cause];
}

/** The current work-blocking federation fault, or null (healthy, deferred-with-binding, or recovered). */
export function federationFaultText(runtime: FederationRuntime): { cause: FederationFaultCause; text: string } | null {
  const current = runtime.current;
  if (current.state === 'unavailable') {
    return { cause: current.cause, text: [
      'SAMS federation connection is unavailable in this window.',
      `Workspace: ${current.root}`,
      `Selected by: ${describeFederationSource(current.source)}`,
      `Reason: ${current.reason}`,
      'Local project state remains available. No other federation was selected.',
      RECOVERY[current.cause],
    ].join('\n') };
  }
  if (current.state === 'selected' && current.registration.binding !== 'active') {
    const cause = current.registration.cause ?? 'other';
    const reason = current.registration.reason
      ?? (current.registration.binding === 'unknown' ? 'Registration could not be read' : 'No active registration for this project at this path');
    return { cause, text: [
      `SAMS selected ${current.root}, but this window has not confirmed an active registration for this project at this path.`,
      `Reason: ${reason}`,
      'Federation reads, local state and independent backups continue. Own-registration-dependent mutations and federation-target SQL writes are refused until registration succeeds.',
      RECOVERY[cause],
    ].join('\n') };
  }
  return null;
}

/** Bounded status descriptor: descriptors, paths and IDs only, never handles. */
export function describeFederationRuntime(runtime: FederationRuntime): Record<string, unknown> {
  const current = runtime.current;
  switch (current.state) {
    case 'unconfigured': return { state: 'unconfigured', observation: 'No federation selected; local project state only.' };
    case 'disabled': return { state: 'disabled', selected_by: describeFederationSource(current.source) };
    case 'unavailable': return {
      state: 'unavailable', root: current.root, selected_by: describeFederationSource(current.source),
      reason: current.reason, recovery: RECOVERY[current.cause],
    };
    case 'selected': {
      const registration: Record<string, unknown> = {
        binding: current.registration.binding, refresh: current.registration.refresh,
      };
      if (current.registration.reason) registration.reason = current.registration.reason;
      if (current.registration.binding === 'active' && current.registration.refresh !== 'current') {
        registration.explanation = current.registration.refresh === 'deferred'
          ? REFRESH_DEFERRED_EXPLANATION
          : 'Federation registration refresh failed; existing registration in use. No operations are refused for this refresh failure.';
      } else if (current.registration.binding !== 'active') {
        registration.restriction = 'Own-registration-dependent mutations and federation-target SQL writes are refused until registration succeeds.';
        registration.recovery = RECOVERY[current.registration.cause ?? 'other'];
      }
      return {
        state: 'selected', root: current.root, db_path: current.dbPath,
        selected_by: describeFederationSource(current.source), registration,
      };
    }
  }
}
