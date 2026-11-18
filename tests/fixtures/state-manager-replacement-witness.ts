/**
 * CP-061 replacement-capability witness and independent observation oracle.
 *
 * TEST ONLY. Callers provide a structured, already-adjudicated preflight. This
 * file does not parse natural-language persistence requests and does not define
 * production policy. The witness executes adapters; the pure oracle separately
 * derives outcomes from structured observations and the independent JSON
 * contract without consuming witness results.
 */

import { createHash } from 'node:crypto';

export const WITNESS_ASSURANCE = 'mechanical-capability-only' as const;
export const WITNESS_GATE_VERDICT = 'BLOCKED_BEHAVIORAL_PROOF' as const;

export const CONFIRMED_BEHAVIORAL_BLOCKERS = [
  'B-03',
  'B-04',
] as const;

export const PERSISTENCE_MODES = [
  'sams_only',
  'markdown_legacy',
  'markdown_emergency',
  'explicit_dual_write',
] as const;

export type WitnessMode = typeof PERSISTENCE_MODES[number];

export type BackendName = 'sams' | 'markdown';

export type WitnessState =
  | 'RECEIVED'
  | 'AUTHORITY_PREFLIGHT'
  | 'BASELINES_CAPTURED'
  | 'FIRST_EXECUTING'
  | 'FIRST_VERIFIED'
  | 'SECOND_EXECUTING'
  | 'SECOND_VERIFIED'
  | 'COMPLETE'
  | 'REFUSED_AMBIGUOUS'
  | 'FAILED_FIRST'
  | 'FIRST_UNVERIFIED'
  | 'PARTIAL_SECOND_FAILED'
  | 'DRIFT_ABORTED'
  | 'CONCURRENCY_ABORTED';

export type TerminalWitnessState = Extract<WitnessState,
  | 'COMPLETE'
  | 'REFUSED_AMBIGUOUS'
  | 'FAILED_FIRST'
  | 'FIRST_UNVERIFIED'
  | 'PARTIAL_SECOND_FAILED'
  | 'DRIFT_ABORTED'
  | 'CONCURRENCY_ABORTED'>;

export type SideOutcome =
  | 'NOT_REQUESTED'
  | 'NOT_ATTEMPTED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'UNVERIFIED';

export type PreExecutionCheck = 'OK' | 'DRIFT' | 'CONCURRENCY';

export const NORMALIZED_LF_SHA256_ALGORITHM = 'sha256-normalized-lf-v1' as const;

export function normalizeLf(text: string): string {
  return text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
}

export function normalizedLfSha256(text: string): string {
  return createHash('sha256').update(normalizeLf(text), 'utf8').digest('hex');
}

export interface SemanticSamsRow {
  semanticId: string;
  source: 'sams_get_state';
  scenarioId: string;
  type: string;
  section: string;
  title: string;
  contentSha256: string;
  version: number;
}

export interface SamsBaseline {
  kind: 'sams-baseline';
  schemaVersion: 1;
  databaseStatus: 'OPEN';
  migrationStatus: 'adopted';
  projectUuid: string;
  databasePath: string;
  stateEntrySemanticIds: string[];
  sessionAgentSemanticIds: string[];
}

export interface MarkdownBaseline {
  kind: 'git-markdown-baseline';
  schemaVersion: 1;
  repositoryStatus: 'AVAILABLE';
  gitHead: string;
  gitStatus: Array<{ path: string; status: string }>;
  governedFiles: Array<{ path: string; semanticSha256: string }>;
}

export type BackendBaseline = SamsBaseline | MarkdownBaseline;

export interface BackendPreflight {
  availability: 'AVAILABLE' | 'UNAVAILABLE' | 'NOT_REQUESTED' | 'NOT_EVALUATED';
  freshness: 'FRESH' | 'STALE' | 'NOT_REQUESTED' | 'NOT_EVALUATED';
  soleWriter: 'CONFIRMED' | 'UNCONFIRMED' | 'NOT_REQUESTED' | 'NOT_EVALUATED';
  baseline: BackendBaseline | null;
}

export interface AdjudicatedPreflight {
  schemaVersion: 2;
  kind: 'cp061-adjudicated-test-preflight';
  decision: 'AUTHORIZED' | 'AMBIGUOUS';
  authorityBasis: string;
  adjudicator: {
    actorType: 'user' | 'agent';
    actorId: string;
  };
  mode: WitnessMode;
  orderedSides: Array<{
    id: string;
    backend: BackendName;
    sourcePaths: string[];
    targetPaths: string[];
  }>;
  exactRelativeScope: {
    sourcePaths: string[];
    targetPaths: string[];
  };
  backends: Record<BackendName, BackendPreflight>;
  capturedAtStage: 'BEFORE_FIRST_SIDE' | 'NOT_CAPTURED_AMBIGUOUS';
}

export interface WitnessSide {
  /** Stable logical side label only. Never put an absolute path here. */
  id: string;
  backend: BackendName;
  sourcePaths: string[];
  targetPaths: string[];
  execute(): void | Promise<void>;
  /** Verification is deliberately separate from execution. */
  verify(): boolean | Promise<boolean>;
}

export interface WitnessPlan {
  scenarioId: `RC-${string}`;
  mode: WitnessMode;
  workloadClass: string;
  /** Required structured adjudication and captured baseline; never synthesized. */
  preflight: AdjudicatedPreflight;
  first: WitnessSide;
  second?: WitnessSide;
  checkBeforeFirst?(): PreExecutionCheck | Promise<PreExecutionCheck>;
  checkBeforeSecond?(): PreExecutionCheck | Promise<PreExecutionCheck>;
}

export interface WitnessEvent {
  sequence: number;
  from: WitnessState | null;
  to: WitnessState;
}

export interface WitnessResult {
  schemaVersion: 2;
  kind: 'cp061-state-manager-replacement-witness-result';
  assurance: typeof WITNESS_ASSURANCE;
  gateVerdict: typeof WITNESS_GATE_VERDICT;
  scenarioId: string;
  mode: WitnessMode;
  workloadClass: string;
  terminalState: TerminalWitnessState;
  sideOutcomes: {
    first: { id: string; outcome: SideOutcome };
    second: { id: string | null; outcome: SideOutcome };
  };
  events: WitnessEvent[];
  blockers: string[];
  failureCode: string | null;
}

export interface ObservedSideState {
  id: string;
  backend: BackendName;
  sourcePaths: string[];
  targetPaths: string[];
  attempted: boolean;
  completed: boolean;
  verification: 'SUCCEEDED' | 'FAILED' | 'NOT_RUN';
  failureCode: string | null;
}

export interface GitObservation {
  baselineHead: string;
  finalHead: string;
  commitCount: number;
  stagedPaths: string[];
  committedPaths: string[];
  governedFiles: Array<{
    path: string;
    baselineSemanticSha256: string;
    finalSemanticSha256: string;
  }>;
  untouchedOptionalPaths: string[];
  unrelatedDirtyPaths: string[];
  transactionCommits: Array<{
    transactionId: string;
    baselineHead: string;
    finalHead: string;
    stagedPaths: string[];
    committedPaths: string[];
    targetPaths: string[];
    baselineSemanticHashes: Array<{ path: string; semanticSha256: string }>;
    finalSemanticHashes: Array<{ path: string; semanticSha256: string }>;
  }>;
}

export interface ArchiveObservation {
  entries: Array<{
    id: string;
    title: string;
    sourcePath: string;
    sourceTimeRange: string;
    returnPointer: string;
  }>;
  projectStateReturns: Array<{ id: string; returnPointer: string }>;
  indexEntries: Array<{ id: string; archivePath: string; returnPointer: string }>;
}

export interface DerivedArchiveIntegrity {
  stableIds: string[];
  entryCount: number;
  projectStateReturnCount: number;
  indexEntryCount: number;
  duplicateIds: string[];
  orphanIds: string[];
  returnPointerAgreement: boolean;
  indexAgreement: boolean;
}

export interface AgentPerformanceObservation {
  assessmentSemanticId: string;
  narrative: {
    type: 'agent_state';
    section: 'Session Performance';
    title: string;
    contentSha256: string;
    persistedContent: string;
    assessmentTextSha256: string;
  };
  structuredRow: {
    sessionId: string;
    agentId: string;
    taskType: string;
    taskDescription: string;
    qualityRating: string;
    notesSha256: string;
    persistedNotes: string;
    assessmentTextSha256: string;
  };
  hashAlgorithm: typeof NORMALIZED_LF_SHA256_ALGORITHM;
  stateManagerCanonicalSelect: string;
  stateManagerExactSelectAccepted: true;
  schemaCanonicalSelect: string;
  schemaExactSelectAccepted: true;
  schemaCanonicalInsert: string;
  /** True for the historical CP-061 path; false once CP-stm-126 refuses the ordinary INSERT. */
  schemaExactInsertAccepted: boolean;
  /** CP-stm-126 C3: present when the structured row was recorded by sams_assessment. */
  cp126StructuredWrite?: { tool: 'sams_assessment'; ordinaryInsertRefused: true };
  schemaTransportNormalization: 'none';
  dedupReadCalls: number;
  insertCalls: number;
  repeatSuppressed: boolean;
  backendCount: 1;
  representationCount: 2;
  markdownPaths: [];
}

export interface ReportingObservation {
  generationBasis: 'structured-observation-records-only';
  sourceObservationIds: string[];
  witnessResultFieldsConsumed: false;
  bareEffectBooleanAccepted: false;
  pathRedacted: true;
  exactRootTeardownRequired: true;
}

export interface ObservationRecord {
  schemaVersion: 2;
  kind: 'cp061-state-manager-replacement-observation';
  scenarioId: string;
  executor: 'witness' | 'observer-oracle';
  mode: WitnessMode | null;
  workloadClass: string;
  authorityPreflight: AdjudicatedPreflight | null;
  relativePaths: {
    sourcePaths: string[];
    targetPaths: string[];
  };
  sides: {
    first: ObservedSideState | null;
    second: ObservedSideState | null;
  };
  git: GitObservation | null;
  sams: {
    baselineSemanticIds: string[];
    readHandlerRows: SemanticSamsRow[];
    sessionAgentSemanticIds: string[];
  };
  archive: ArchiveObservation | null;
  agentPerformance: AgentPerformanceObservation | null;
  reporting: ReportingObservation | null;
  teardown: {
    scenarioId: string;
    exactRootToken: string;
    assertedAbsent: boolean;
    cleanupFailure: null;
    remainedRegisteredUntilAbsent: true;
  };
  failureReconciliation: {
    phase:
      | 'NONE'
      | 'AUTHORITY_AMBIGUOUS'
      | 'PRE_FIRST_DRIFT'
      | 'PRE_FIRST_CONCURRENCY'
      | 'FIRST_EXECUTION'
      | 'FIRST_VERIFICATION'
      | 'SECOND_EXECUTION'
      | 'SECOND_VERIFICATION';
    code: string | null;
    firstDurableState: string;
    secondDurableState: string;
    rollbackObserved: 'NONE';
  };
}

export interface OracleScenarioContract {
  id: string;
  executor: 'witness' | 'observer-oracle';
  mode: WitnessMode | null;
  workloadClass: string;
  stateManagerCanonicalSelect?: string;
  schemaCanonicalSelect?: string;
  schemaCanonicalInsert?: string;
}

export interface OracleVerdict {
  scenarioId: string;
  terminalState: TerminalWitnessState;
  firstOutcome: SideOutcome;
  secondOutcome: SideOutcome;
  evidenceCodes: string[];
}

export interface ObservationReceiptContract {
  assurance: typeof WITNESS_ASSURANCE;
  gateVerdict: typeof WITNESS_GATE_VERDICT;
  scenarios: OracleScenarioContract[];
}

export interface ObservationScenarioReceipt {
  schemaVersion: 2;
  kind: 'cp061-state-manager-replacement-scenario-receipt';
  assurance: typeof WITNESS_ASSURANCE;
  gateVerdict: typeof WITNESS_GATE_VERDICT;
  generation: {
    source: 'structured-observation-records-only';
    witnessResultFieldsConsumed: false;
    bareEffectBooleanAccepted: false;
  };
  observations: ObservationRecord[];
  oracleVerdicts: OracleVerdict[];
}

/** Stable failure code without leaking tool stderr or disposable paths. */
export class WitnessOperationError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'WitnessOperationError';
  }
}

export class ObservationOracleError extends Error {
  constructor(readonly codes: string[]) {
    super(codes.join(','));
    this.name = 'ObservationOracleError';
  }
}

const LEGAL_NEXT: Readonly<Record<WitnessState, readonly WitnessState[]>> = {
  RECEIVED: ['AUTHORITY_PREFLIGHT'],
  AUTHORITY_PREFLIGHT: ['BASELINES_CAPTURED', 'REFUSED_AMBIGUOUS'],
  BASELINES_CAPTURED: ['FIRST_EXECUTING', 'DRIFT_ABORTED', 'CONCURRENCY_ABORTED'],
  FIRST_EXECUTING: ['FIRST_VERIFIED', 'FAILED_FIRST', 'FIRST_UNVERIFIED'],
  FIRST_VERIFIED: ['SECOND_EXECUTING', 'COMPLETE', 'DRIFT_ABORTED', 'CONCURRENCY_ABORTED'],
  SECOND_EXECUTING: ['SECOND_VERIFIED', 'PARTIAL_SECOND_FAILED'],
  SECOND_VERIFIED: ['COMPLETE'],
  COMPLETE: [],
  REFUSED_AMBIGUOUS: [],
  FAILED_FIRST: [],
  FIRST_UNVERIFIED: [],
  PARTIAL_SECOND_FAILED: [],
  DRIFT_ABORTED: [],
  CONCURRENCY_ABORTED: [],
};

function stableFailureCode(error: unknown): string {
  return error instanceof WitnessOperationError
    ? error.code
    : 'UNEXPECTED_SIDE_FAILURE';
}

function terminalForPreExecutionCheck(check: PreExecutionCheck):
  | 'DRIFT_ABORTED'
  | 'CONCURRENCY_ABORTED'
  | null {
  if (check === 'DRIFT') return 'DRIFT_ABORTED';
  if (check === 'CONCURRENCY') return 'CONCURRENCY_ABORTED';
  return null;
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function nonEmptyExactPathArray(value: unknown): value is string[] {
  return stringArray(value) && value.length > 0 && value.every(isExactRelativePath);
}

export function isWitnessMode(value: unknown): value is WitnessMode {
  return typeof value === 'string' && (PERSISTENCE_MODES as readonly string[]).includes(value);
}

function isExactRelativePath(path: string): boolean {
  return path.length > 0
    && !/^[A-Za-z]:[\\/]/u.test(path)
    && !path.startsWith('/')
    && !path.startsWith('\\')
    && !/(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)
    && !path.includes('*');
}

function expectedScope(plan: WitnessPlan): { sourcePaths: string[]; targetPaths: string[] } {
  const sides = [plan.first, ...(plan.second ? [plan.second] : [])];
  return {
    sourcePaths: sortedUnique(sides.flatMap(side => side.sourcePaths)),
    targetPaths: sortedUnique(sides.flatMap(side => side.targetPaths)),
  };
}

function validateTypedBaseline(backend: BackendName, baseline: unknown): string[] {
  if (!isRecord(baseline) || Object.keys(baseline).length === 0) return [`baseline-shape:${backend}`];
  const errors: string[] = [];
  if (backend === 'sams') {
    if (baseline.kind !== 'sams-baseline' || baseline.schemaVersion !== 1
      || baseline.databaseStatus !== 'OPEN' || baseline.migrationStatus !== 'adopted'
      || typeof baseline.projectUuid !== 'string' || !baseline.projectUuid.trim()
      || typeof baseline.databasePath !== 'string' || !isExactRelativePath(baseline.databasePath)
      || !stringArray(baseline.stateEntrySemanticIds)
      || !stringArray(baseline.sessionAgentSemanticIds)) errors.push('baseline-shape:sams');
  } else if (backend === 'markdown') {
    const governed = baseline.governedFiles;
    const status = baseline.gitStatus;
    if (baseline.kind !== 'git-markdown-baseline' || baseline.schemaVersion !== 1
      || baseline.repositoryStatus !== 'AVAILABLE'
      || typeof baseline.gitHead !== 'string' || !/^[0-9a-f]{40}$/u.test(baseline.gitHead)
      || !Array.isArray(governed) || governed.length === 0
      || governed.some(file => !isRecord(file) || typeof file.path !== 'string'
        || !isExactRelativePath(file.path) || typeof file.semanticSha256 !== 'string'
        || !/^[0-9a-f]{64}$/u.test(file.semanticSha256))
      || !Array.isArray(status)
      || status.some(item => !isRecord(item) || typeof item.path !== 'string'
        || !isExactRelativePath(item.path) || typeof item.status !== 'string' || !item.status.trim())) {
      errors.push('baseline-shape:markdown');
    }
  }
  return errors;
}

/** Derive archive integrity only from primitive persisted records. */
export function deriveArchiveIntegrity(archive: ArchiveObservation): DerivedArchiveIntegrity {
  const entryIds = archive.entries.map(entry => entry.id);
  const returnIds = archive.projectStateReturns.map(entry => entry.id);
  const indexIds = archive.indexEntries.map(entry => entry.id);
  const allIds = sortedUnique([...entryIds, ...returnIds, ...indexIds]);
  const duplicateIds = sortedUnique(allIds.filter(id =>
    entryIds.filter(value => value === id).length > 1
    || returnIds.filter(value => value === id).length > 1
    || indexIds.filter(value => value === id).length > 1));
  let returnPointerAgreement = true;
  let indexAgreement = true;
  const orphanIds = allIds.filter(id => {
    const entries = archive.entries.filter(value => value.id === id);
    const returns = archive.projectStateReturns.filter(value => value.id === id);
    const indexes = archive.indexEntries.filter(value => value.id === id);
    const stableId = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id);
    const cardinality = entries.length === 1 && returns.length === 1 && indexes.length === 1;
    const returnMatches = cardinality && returns[0]!.returnPointer === entries[0]!.returnPointer;
    const indexMatches = cardinality
      && indexes[0]!.returnPointer === entries[0]!.returnPointer
      && indexes[0]!.archivePath === 'project-state-archive.md';
    if (!returnMatches) returnPointerAgreement = false;
    if (!indexMatches) indexAgreement = false;
    return !stableId || !cardinality || !returnMatches || !indexMatches;
  });
  return {
    stableIds: sortedUnique(entryIds),
    entryCount: archive.entries.length,
    projectStateReturnCount: archive.projectStateReturns.length,
    indexEntryCount: archive.indexEntries.length,
    duplicateIds,
    orphanIds,
    returnPointerAgreement,
    indexAgreement,
  };
}

/**
 * Validate the already-adjudicated preflight. Missing or incomplete authorized
 * baselines are rejected; the witness never manufactures a baseline or state.
 */
export function validateAdjudicatedPreflight(plan: WitnessPlan): string[] {
  const preflightValue = (plan as Partial<WitnessPlan>).preflight as unknown;
  const errors: string[] = [];
  if (!isRecord(preflightValue)) return ['preflight-required'];
  const preflight = preflightValue as unknown as AdjudicatedPreflight;
  if (preflight.schemaVersion !== 2 || preflight.kind !== 'cp061-adjudicated-test-preflight') errors.push('preflight-schema');
  if (!isWitnessMode((plan as { mode?: unknown }).mode)) errors.push('unsupported-persistence-mode');
  if (!isWitnessMode((preflight as { mode?: unknown }).mode)) errors.push('preflight-unsupported-persistence-mode');
  if (typeof preflight.authorityBasis !== 'string' || !preflight.authorityBasis.trim()) errors.push('authority-basis');
  if (!isRecord(preflight.adjudicator)
    || !['user', 'agent'].includes(String(preflight.adjudicator.actorType))
    || typeof preflight.adjudicator.actorId !== 'string'
    || !preflight.adjudicator.actorId.trim()) errors.push('adjudicator');
  if (preflight.mode !== plan.mode) errors.push('mode-mismatch');

  const sides = [plan.first, ...(plan.second ? [plan.second] : [])];
  for (const side of sides) {
    if (!side || !nonEmptyExactPathArray(side.sourcePaths) || !nonEmptyExactPathArray(side.targetPaths)) {
      errors.push(`side-paths:${side?.id ?? 'missing'}`);
    }
  }
  if (isWitnessMode(plan.mode)) {
    const actualBackends = sides.map(side => side?.backend);
    const backendMatch = plan.mode === 'explicit_dual_write'
      ? actualBackends.length === 2 && actualBackends[0] === 'sams' && actualBackends[1] === 'markdown'
      : actualBackends.length > 0 && actualBackends.every(backend =>
        backend === (plan.mode === 'sams_only' ? 'sams' : 'markdown'));
    if (!backendMatch) errors.push('mode-side-backend-mismatch');
  }
  const ordered = sides.map(side => ({
    id: side.id,
    backend: side.backend,
    sourcePaths: [...side.sourcePaths],
    targetPaths: [...side.targetPaths],
  }));
  if (JSON.stringify(preflight.orderedSides) !== JSON.stringify(ordered)) errors.push('ordered-sides');
  const scope = expectedScope(plan);
  if (!isRecord(preflight.exactRelativeScope)
    || !stringArray(preflight.exactRelativeScope.sourcePaths)
    || !stringArray(preflight.exactRelativeScope.targetPaths)
    || JSON.stringify(preflight.exactRelativeScope.sourcePaths) !== JSON.stringify(scope.sourcePaths)
    || JSON.stringify(preflight.exactRelativeScope.targetPaths) !== JSON.stringify(scope.targetPaths)) {
    errors.push('exact-relative-scope');
  }
  for (const binding of Array.isArray(preflight.orderedSides) ? preflight.orderedSides : []) {
    if (!isRecord(binding) || !nonEmptyExactPathArray(binding.sourcePaths)
      || !nonEmptyExactPathArray(binding.targetPaths)) errors.push('ordered-side-path-binding');
  }
  for (const path of isRecord(preflight.exactRelativeScope)
    ? [...(stringArray(preflight.exactRelativeScope.sourcePaths) ? preflight.exactRelativeScope.sourcePaths : []),
        ...(stringArray(preflight.exactRelativeScope.targetPaths) ? preflight.exactRelativeScope.targetPaths : [])]
    : []) {
    if (!isExactRelativePath(path)) errors.push('non-relative-scope');
  }

  if (!isRecord(preflight.backends)) errors.push('backends-required');

  if (preflight.decision === 'AMBIGUOUS') {
    if (preflight.capturedAtStage !== 'NOT_CAPTURED_AMBIGUOUS') errors.push('ambiguous-baseline-stage');
    for (const backend of isRecord(preflight.backends) ? Object.values(preflight.backends) : []) {
      if (!isRecord(backend)) { errors.push('ambiguous-backend-evaluated'); continue; }
      if (backend.availability !== 'NOT_EVALUATED'
        || backend.freshness !== 'NOT_EVALUATED'
        || backend.soleWriter !== 'NOT_EVALUATED'
        || backend.baseline !== null) errors.push('ambiguous-backend-evaluated');
    }
    return [...new Set(errors)];
  }

  if (preflight.decision !== 'AUTHORIZED') errors.push('authority-decision');
  if (preflight.capturedAtStage !== 'BEFORE_FIRST_SIDE') errors.push('baseline-stage');
  const requested = new Set(sides.map(side => side.backend));
  for (const backendName of ['sams', 'markdown'] as const) {
    const backend = isRecord(preflight.backends) ? preflight.backends[backendName] as BackendPreflight | undefined : undefined;
    if (!backend || !isRecord(backend)) { errors.push(`backend-missing:${backendName}`); continue; }
    if (requested.has(backendName)) {
      if (backend.availability !== 'AVAILABLE') errors.push(`backend-unavailable:${backendName}`);
      if (backend.freshness !== 'FRESH') errors.push(`backend-stale:${backendName}`);
      if (backend.soleWriter !== 'CONFIRMED') errors.push(`backend-writer:${backendName}`);
      if (backend.baseline === null || backend.baseline === undefined) errors.push(`baseline-missing:${backendName}`);
      else errors.push(...validateTypedBaseline(backendName, backend.baseline));
    } else if (backend.availability !== 'NOT_REQUESTED'
      || backend.freshness !== 'NOT_REQUESTED'
      || backend.soleWriter !== 'NOT_REQUESTED'
      || backend.baseline !== null) {
      errors.push(`backend-not-requested:${backendName}`);
    }
  }
  return [...new Set(errors)];
}

/**
 * Execute an already-adjudicated, explicitly ordered test workload.
 *
 * There is intentionally no mode-to-side routing here. Natural-language
 * authority is never converted into a test-authored production policy.
 */
export async function runReplacementWitness(plan: WitnessPlan): Promise<WitnessResult> {
  const events: WitnessEvent[] = [];
  let state: WitnessState | null = null;
  let firstOutcome: SideOutcome = 'NOT_ATTEMPTED';
  let secondOutcome: SideOutcome = plan.second ? 'NOT_ATTEMPTED' : 'NOT_REQUESTED';
  let failureCode: string | null = null;

  const transition = (to: WitnessState): void => {
    if (state !== null && !LEGAL_NEXT[state].includes(to)) {
      throw new Error(`Illegal witness transition ${state} -> ${to}`);
    }
    events.push({ sequence: events.length + 1, from: state, to });
    state = to;
  };

  const finish = (terminalState: TerminalWitnessState): WitnessResult => ({
    schemaVersion: 2,
    kind: 'cp061-state-manager-replacement-witness-result',
    assurance: WITNESS_ASSURANCE,
    gateVerdict: WITNESS_GATE_VERDICT,
    scenarioId: plan.scenarioId,
    mode: plan.mode,
    workloadClass: plan.workloadClass,
    terminalState,
    sideOutcomes: {
      first: { id: plan.first.id, outcome: firstOutcome },
      second: { id: plan.second?.id ?? null, outcome: secondOutcome },
    },
    events,
    blockers: [...CONFIRMED_BEHAVIORAL_BLOCKERS],
    failureCode,
  });

  transition('RECEIVED');
  transition('AUTHORITY_PREFLIGHT');
  const preflightErrors = validateAdjudicatedPreflight(plan);
  if (preflightErrors.length > 0) {
    throw new WitnessOperationError(`PREFLIGHT_INVALID_${preflightErrors.join('_').toUpperCase()}`);
  }
  if (plan.preflight.decision === 'AMBIGUOUS') {
    transition('REFUSED_AMBIGUOUS');
    return finish('REFUSED_AMBIGUOUS');
  }

  transition('BASELINES_CAPTURED');

  const firstCheck = terminalForPreExecutionCheck(
    await (plan.checkBeforeFirst?.() ?? 'OK'),
  );
  if (firstCheck) {
    transition(firstCheck);
    return finish(firstCheck);
  }

  transition('FIRST_EXECUTING');
  try {
    await plan.first.execute();
  } catch (error) {
    firstOutcome = 'FAILED';
    failureCode = stableFailureCode(error);
    transition('FAILED_FIRST');
    return finish('FAILED_FIRST');
  }

  let firstVerified = false;
  try {
    firstVerified = await plan.first.verify();
  } catch {
    firstVerified = false;
  }
  if (!firstVerified) {
    firstOutcome = 'UNVERIFIED';
    failureCode = 'FIRST_EFFECT_UNVERIFIED';
    transition('FIRST_UNVERIFIED');
    return finish('FIRST_UNVERIFIED');
  }
  firstOutcome = 'SUCCEEDED';
  transition('FIRST_VERIFIED');

  if (!plan.second) {
    transition('COMPLETE');
    return finish('COMPLETE');
  }

  const secondCheck = terminalForPreExecutionCheck(
    await (plan.checkBeforeSecond?.() ?? 'OK'),
  );
  if (secondCheck) {
    failureCode = secondCheck === 'DRIFT_ABORTED'
      ? 'SECOND_SIDE_DRIFT'
      : 'SECOND_SIDE_CONCURRENCY';
    transition(secondCheck);
    return finish(secondCheck);
  }

  transition('SECOND_EXECUTING');
  try {
    await plan.second.execute();
  } catch (error) {
    secondOutcome = 'FAILED';
    failureCode = stableFailureCode(error);
    transition('PARTIAL_SECOND_FAILED');
    return finish('PARTIAL_SECOND_FAILED');
  }

  let secondVerified = false;
  try {
    secondVerified = await plan.second.verify();
  } catch {
    secondVerified = false;
  }
  if (!secondVerified) {
    secondOutcome = 'UNVERIFIED';
    failureCode = 'SECOND_EFFECT_UNVERIFIED';
    transition('PARTIAL_SECOND_FAILED');
    return finish('PARTIAL_SECOND_FAILED');
  }
  secondOutcome = 'SUCCEEDED';
  transition('SECOND_VERIFIED');
  transition('COMPLETE');
  return finish('COMPLETE');
}

function extractPersistedNarrativeAssessment(content: string): string | null {
  const matches = normalizeLf(content).split('\n')
    .filter(line => line.startsWith('Assessment: '))
    .map(line => line.slice('Assessment: '.length));
  return matches.length === 1 && matches[0]!.length > 0 ? matches[0]! : null;
}

/**
 * The structured row's write path. Historical CP-061 observations (no CP-stm-126 field) require the byte-exact
 * ordinary INSERT to have been accepted; after CP-stm-126 C3 the same INSERT must be refused and the row recorded by
 * sams_assessment.
 */
function structuredWriteAccepted(performance: AgentPerformanceObservation): boolean {
  if (performance.cp126StructuredWrite === undefined) return performance.schemaExactInsertAccepted === true;
  return performance.schemaExactInsertAccepted === false
    && performance.cp126StructuredWrite.tool === 'sams_assessment'
    && performance.cp126StructuredWrite.ordinaryInsertRefused === true;
}

function agentPerformanceEffectPresent(
  scenario: OracleScenarioContract,
  performance: AgentPerformanceObservation,
): boolean {
  const narrativeAssessment = extractPersistedNarrativeAssessment(performance.narrative.persistedContent);
  if (!narrativeAssessment || performance.hashAlgorithm !== NORMALIZED_LF_SHA256_ALGORITHM
    || !scenario.stateManagerCanonicalSelect || !scenario.schemaCanonicalSelect
    || !scenario.schemaCanonicalInsert
    || performance.stateManagerCanonicalSelect !== scenario.stateManagerCanonicalSelect
    || performance.schemaCanonicalSelect !== scenario.schemaCanonicalSelect
    || performance.schemaCanonicalInsert !== scenario.schemaCanonicalInsert
    || performance.stateManagerExactSelectAccepted !== true
    || performance.schemaExactSelectAccepted !== true
    || !structuredWriteAccepted(performance)
    || performance.schemaTransportNormalization !== 'none') return false;
  const narrativeAssessmentHash = normalizedLfSha256(narrativeAssessment);
  const structuredAssessmentHash = normalizedLfSha256(performance.structuredRow.persistedNotes);
  return performance.narrative.contentSha256 === normalizedLfSha256(performance.narrative.persistedContent)
    && performance.structuredRow.notesSha256 === normalizedLfSha256(performance.structuredRow.persistedNotes)
    && performance.narrative.assessmentTextSha256 === narrativeAssessmentHash
    && performance.structuredRow.assessmentTextSha256 === structuredAssessmentHash
    && narrativeAssessmentHash === structuredAssessmentHash
    && performance.backendCount === 1
    && performance.representationCount === 2
    && performance.markdownPaths.length === 0
    && performance.repeatSuppressed
    && performance.insertCalls === 1
    && performance.dedupReadCalls >= 2;
}

function sideEffectPresent(
  scenario: OracleScenarioContract,
  side: { id: string; backend: BackendName },
  observation: ObservationRecord,
): boolean {
  if (side.backend === 'markdown') {
    const preflight = observation.authorityPreflight!;
    const git = observation.git;
    if (!git || git.baselineHead === git.finalHead || git.commitCount < 1) return false;
    const sideScope = preflight.orderedSides.find(item => item.id === side.id);
    if (!sideScope) return false;
    const targetPaths = observation.relativePaths.targetPaths.filter(path =>
      preflight.backends.markdown.baseline !== null
      && (preflight.backends.markdown.baseline as MarkdownBaseline)
        .governedFiles.some(file => file.path === path));
    if (!targetPaths.every(path => git.stagedPaths.includes(path) && git.committedPaths.includes(path))) return false;
    if (git.untouchedOptionalPaths.some(path => git.stagedPaths.includes(path) || git.committedPaths.includes(path))) return false;
    if (targetPaths.includes('project-state-archive.md')) {
      const archive = observation.archive;
      if (!archive) return false;
      const integrity = deriveArchiveIntegrity(archive);
      if (integrity.entryCount === 0 || integrity.duplicateIds.length > 0
        || integrity.orphanIds.length > 0 || !integrity.returnPointerAgreement
        || !integrity.indexAgreement) return false;
    }
    return true;
  }
  if (side.backend === 'sams') {
    if (observation.scenarioId === 'RC-11') {
      const performance = observation.agentPerformance;
      if (!performance || !agentPerformanceEffectPresent(scenario, performance)) return false;
      return side.id.includes('agent-state')
        ? performance.narrative.type === 'agent_state' && performance.narrative.section === 'Session Performance'
        : performance.insertCalls === 1 && performance.dedupReadCalls >= 2;
    }
    const baseline = new Set(observation.sams.baselineSemanticIds);
    return observation.sams.readHandlerRows.some(row => row.scenarioId === observation.scenarioId && !baseline.has(row.semanticId));
  }
  return false;
}

function oracleErrors(scenario: OracleScenarioContract, observation: ObservationRecord): string[] {
  const errors: string[] = [];
  if (observation.schemaVersion !== 2 || observation.kind !== 'cp061-state-manager-replacement-observation') errors.push('observation-schema');
  if (observation.scenarioId !== scenario.id || observation.executor !== scenario.executor
    || observation.mode !== scenario.mode || observation.workloadClass !== scenario.workloadClass) errors.push('scenario-binding');
  for (const path of [...observation.relativePaths.sourcePaths, ...observation.relativePaths.targetPaths]) {
    if (!isExactRelativePath(path)) errors.push('observation-path');
  }
  if (observation.teardown.scenarioId !== observation.scenarioId
    || observation.teardown.exactRootToken !== `exact-root:${observation.scenarioId}`
    || !observation.teardown.assertedAbsent
    || observation.teardown.cleanupFailure !== null
    || !observation.teardown.remainedRegisteredUntilAbsent) errors.push('scenario-teardown');
  if (scenario.executor === 'observer-oracle') {
    if (scenario.mode !== null || observation.mode !== null || observation.authorityPreflight !== null
      || observation.sides.first !== null || observation.sides.second !== null
      || observation.git !== null || observation.archive !== null || observation.agentPerformance !== null
      || observation.sams.readHandlerRows.length !== 0 || observation.sams.sessionAgentSemanticIds.length !== 0
      || observation.failureReconciliation.phase !== 'NONE'
      || observation.reporting?.generationBasis !== 'structured-observation-records-only'
      || observation.reporting.witnessResultFieldsConsumed !== false
      || observation.reporting.bareEffectBooleanAccepted !== false
      || observation.reporting.pathRedacted !== true) errors.push('observer-oracle-contract');
    return [...new Set(errors)];
  }
  const preflight = observation.authorityPreflight;
  const firstSide = observation.sides.first;
  if (!preflight || !firstSide || !isWitnessMode(scenario.mode)) {
    errors.push('witness-observation-contract');
    return [...new Set(errors)];
  }
  if (JSON.stringify(observation.relativePaths) !== JSON.stringify(preflight.exactRelativeScope)) errors.push('relative-scope-binding');
  if (JSON.stringify(preflight.orderedSides)
    !== JSON.stringify([
      {
        id: firstSide.id,
        backend: firstSide.backend,
        sourcePaths: firstSide.sourcePaths,
        targetPaths: firstSide.targetPaths,
      },
      ...(observation.sides.second ? [{
        id: observation.sides.second.id,
        backend: observation.sides.second.backend,
        sourcePaths: observation.sides.second.sourcePaths,
        targetPaths: observation.sides.second.targetPaths,
      }] : []),
    ])) errors.push('observation-side-binding');
  const diagnosticSide = (side: ObservedSideState): WitnessSide => ({
    id: side.id,
    backend: side.backend,
    sourcePaths: [...side.sourcePaths],
    targetPaths: [...side.targetPaths],
    execute: () => {},
    verify: () => true,
  });
  const preflightErrors = validateAdjudicatedPreflight({
    scenarioId: scenario.id as `RC-${string}`,
    mode: scenario.mode,
    workloadClass: scenario.workloadClass,
    preflight,
    first: diagnosticSide(firstSide),
    second: observation.sides.second ? diagnosticSide(observation.sides.second) : undefined,
  });
  errors.push(...preflightErrors.map(error => `observation-preflight:${error}`));
  if (!preflight.adjudicator?.actorId
    || !['user', 'agent'].includes(preflight.adjudicator.actorType)) errors.push('observation-adjudicator');
  if (observation.archive && (observation.archive.entries.length > 0
    || observation.archive.projectStateReturns.length > 0
    || observation.archive.indexEntries.length > 0)) {
    const integrity = deriveArchiveIntegrity(observation.archive);
    if (integrity.duplicateIds.length > 0 || integrity.orphanIds.length > 0
      || !integrity.returnPointerAgreement || !integrity.indexAgreement) errors.push('archive-integrity');
  }
  const encoded = JSON.stringify(observation);
  if (/[A-Za-z]:[\\/]/u.test(encoded) || /(?:^|["'])\/(?:tmp|var\/tmp)\//u.test(encoded)) errors.push('absolute-path-leak');
  return [...new Set(errors)];
}

/**
 * Pure oracle: derives terminal state and side outcomes from contract metadata
 * plus structured observations only. WitnessResult is intentionally not an
 * accepted parameter and cannot influence this verdict.
 */
export function deriveObservationVerdict(
  scenario: OracleScenarioContract,
  observation: ObservationRecord,
): OracleVerdict {
  const errors = oracleErrors(scenario, observation);
  if (scenario.executor === 'observer-oracle') {
    if (errors.length) throw new ObservationOracleError(errors);
    return {
      scenarioId: scenario.id,
      terminalState: 'COMPLETE',
      firstOutcome: 'NOT_REQUESTED',
      secondOutcome: 'NOT_REQUESTED',
      evidenceCodes: ['contract-bound', 'path-redacted', 'observer-oracle-receipt-generated'],
    };
  }
  const first = observation.sides.first!;
  const second = observation.sides.second;
  const preflight = observation.authorityPreflight!;
  const noSecond: SideOutcome = second ? 'NOT_ATTEMPTED' : 'NOT_REQUESTED';
  const evidenceCodes: string[] = ['contract-bound', 'path-redacted', 'structured-preflight'];

  if (preflight.decision === 'AMBIGUOUS') {
    if (observation.failureReconciliation.phase !== 'AUTHORITY_AMBIGUOUS'
      || first.attempted || second?.attempted
      || observation.git?.commitCount
      || observation.sams.readHandlerRows.length !== observation.sams.baselineSemanticIds.length) {
      errors.push('ambiguous-effects');
    }
    if (errors.length) throw new ObservationOracleError(errors);
    return {
      scenarioId: scenario.id,
      terminalState: 'REFUSED_AMBIGUOUS',
      firstOutcome: 'NOT_ATTEMPTED',
      secondOutcome: second ? 'NOT_ATTEMPTED' : 'NOT_REQUESTED',
      evidenceCodes: [...evidenceCodes, 'authority-refused-before-baseline'],
    };
  }

  const phase = observation.failureReconciliation.phase;
  if (phase === 'PRE_FIRST_DRIFT') {
    const git = observation.git;
    const bytesChanged = git?.governedFiles.some(file => file.baselineSemanticSha256 !== file.finalSemanticSha256);
    if (first.attempted || !git || git.baselineHead !== git.finalHead || git.commitCount !== 0 || !bytesChanged) errors.push('drift-facts');
    if (errors.length) throw new ObservationOracleError(errors);
    return { scenarioId: scenario.id, terminalState: 'DRIFT_ABORTED', firstOutcome: 'NOT_ATTEMPTED', secondOutcome: noSecond, evidenceCodes: [...evidenceCodes, 'head-stable-bytes-drifted'] };
  }
  if (phase === 'PRE_FIRST_CONCURRENCY') {
    const git = observation.git;
    const transaction = git?.transactionCommits[0];
    const transactionHashesMatch = Boolean(git && transaction)
      && transaction!.baselineSemanticHashes.every(expected =>
        git!.governedFiles.some(file => file.path === expected.path
          && file.baselineSemanticSha256 === expected.semanticSha256))
      && transaction!.finalSemanticHashes.every(expected =>
        git!.governedFiles.some(file => file.path === expected.path
          && file.finalSemanticSha256 === expected.semanticSha256));
    if (first.attempted || !git || git.baselineHead === git.finalHead || git.commitCount !== 1
      || git.transactionCommits.length !== 1
      || transaction?.baselineHead !== git.baselineHead
      || transaction?.finalHead !== git.finalHead
      || JSON.stringify(transaction?.targetPaths) !== JSON.stringify(transaction?.stagedPaths)
      || JSON.stringify(transaction?.targetPaths) !== JSON.stringify(transaction?.committedPaths)
      || !transactionHashesMatch) errors.push('concurrency-facts');
    if (errors.length) throw new ObservationOracleError(errors);
    return { scenarioId: scenario.id, terminalState: 'CONCURRENCY_ABORTED', firstOutcome: 'NOT_ATTEMPTED', secondOutcome: noSecond, evidenceCodes: [...evidenceCodes, 'one-concurrent-commit-preserved'] };
  }
  if (phase === 'FIRST_EXECUTION') {
    if (!first.attempted || first.completed || !first.failureCode || second?.attempted) errors.push('first-failure-facts');
    if (errors.length) throw new ObservationOracleError(errors);
    return { scenarioId: scenario.id, terminalState: 'FAILED_FIRST', firstOutcome: 'FAILED', secondOutcome: noSecond, evidenceCodes: [...evidenceCodes, 'first-execution-failed'] };
  }
  if (phase === 'FIRST_VERIFICATION') {
    if (!first.completed || first.verification !== 'FAILED' || second?.attempted) errors.push('first-unverified-facts');
    if (errors.length) throw new ObservationOracleError(errors);
    return { scenarioId: scenario.id, terminalState: 'FIRST_UNVERIFIED', firstOutcome: 'UNVERIFIED', secondOutcome: noSecond, evidenceCodes: [...evidenceCodes, 'first-effect-unverified'] };
  }
  if (phase === 'SECOND_EXECUTION' || phase === 'SECOND_VERIFICATION') {
    if (!second || !first.completed || first.verification !== 'SUCCEEDED' || !sideEffectPresent(scenario, first, observation)) errors.push('durable-first-side');
    if (!second?.attempted || (phase === 'SECOND_EXECUTION' && (second.completed || !second.failureCode))
      || (phase === 'SECOND_VERIFICATION' && (!second.completed || second.verification !== 'FAILED'))) errors.push('second-failure-facts');
    if (observation.failureReconciliation.rollbackObserved !== 'NONE') errors.push('rollback-observed');
    if (errors.length) throw new ObservationOracleError(errors);
    return {
      scenarioId: scenario.id,
      terminalState: 'PARTIAL_SECOND_FAILED',
      firstOutcome: 'SUCCEEDED',
      secondOutcome: phase === 'SECOND_EXECUTION' ? 'FAILED' : 'UNVERIFIED',
      evidenceCodes: [...evidenceCodes, 'first-durable-no-rollback', 'second-failed'],
    };
  }

  if (phase !== 'NONE') errors.push('unknown-failure-phase');
  const sides = [first, ...(second ? [second] : [])];
  for (const side of sides) {
    if (!side.attempted || !side.completed || side.verification !== 'SUCCEEDED') errors.push(`side-trace:${side.id}`);
    if (!sideEffectPresent(scenario, side, observation)) errors.push(`side-effect:${side.id}`);
  }
  if (errors.length) throw new ObservationOracleError(errors);
  return {
    scenarioId: scenario.id,
    terminalState: 'COMPLETE',
    firstOutcome: 'SUCCEEDED',
    secondOutcome: second ? 'SUCCEEDED' : 'NOT_REQUESTED',
    evidenceCodes: [...evidenceCodes, 'all-requested-effects-observed'],
  };
}

/** Build the durable scenario receipt from observations, never witness output. */
export function buildObservationScenarioReceipt(
  contract: ObservationReceiptContract,
  observations: ObservationRecord[],
): ObservationScenarioReceipt {
  const byId = new Map(observations.map(observation => [observation.scenarioId, observation]));
  if (byId.size !== observations.length) throw new ObservationOracleError(['duplicate-observation-id']);
  const ordered = contract.scenarios.map(scenario => {
    const observation = byId.get(scenario.id);
    if (!observation) throw new ObservationOracleError([`missing-observation:${scenario.id}`]);
    return observation;
  });
  const oracleVerdicts = contract.scenarios.map((scenario, index) =>
    deriveObservationVerdict(scenario, ordered[index]!));
  const receipt: ObservationScenarioReceipt = {
    schemaVersion: 2,
    kind: 'cp061-state-manager-replacement-scenario-receipt',
    assurance: contract.assurance,
    gateVerdict: contract.gateVerdict,
    generation: {
      source: 'structured-observation-records-only',
      witnessResultFieldsConsumed: false,
      bareEffectBooleanAccepted: false,
    },
    observations: JSON.parse(JSON.stringify(ordered)) as ObservationRecord[],
    oracleVerdicts,
  };
  const encoded = JSON.stringify(receipt);
  if (/[A-Za-z]:[\\/]/u.test(encoded) || /"independentEffectsVerified"/u.test(encoded)) {
    throw new ObservationOracleError(['receipt-path-or-boolean-leak']);
  }
  return receipt;
}

/** Structural validation for witness diagnostics only; not the effect oracle. */
export function validateWitnessResult(result: WitnessResult): string[] {
  const errors: string[] = [];
  if (result.schemaVersion !== 2) errors.push('schema-version');
  if (result.kind !== 'cp061-state-manager-replacement-witness-result') errors.push('kind');
  if (result.assurance !== WITNESS_ASSURANCE) errors.push('assurance');
  if (result.gateVerdict !== WITNESS_GATE_VERDICT) errors.push('gate-verdict');
  if (!/^RC-(?:0[1-9]|1[0-2])$/u.test(result.scenarioId)) errors.push('scenario-id');
  if (result.events.length === 0) errors.push('events-empty');
  if (JSON.stringify(result.blockers) !== JSON.stringify(CONFIRMED_BEHAVIORAL_BLOCKERS)) errors.push('blockers');
  for (const [index, event] of result.events.entries()) {
    if (event.sequence !== index + 1) errors.push(`event-sequence:${index}`);
    if (index === 0) {
      if (event.from !== null || event.to !== 'RECEIVED') errors.push('event-initial');
      continue;
    }
    const previous = result.events[index - 1]!;
    if (event.from !== previous.to) errors.push(`event-continuity:${index}`);
    if (!LEGAL_NEXT[previous.to].includes(event.to)) errors.push(`event-transition:${index}`);
  }
  if (result.events.at(-1)?.to !== result.terminalState) errors.push('terminal-state');
  const encoded = JSON.stringify(result);
  if (/[A-Za-z]:[\\/]/u.test(encoded) || /(?:^|["'])\/(?:tmp|var\/tmp)\//u.test(encoded)) errors.push('absolute-path-leak');
  return [...new Set(errors)];
}
