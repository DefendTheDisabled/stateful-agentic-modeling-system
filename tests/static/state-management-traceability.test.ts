import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { describe, expect, test } from 'bun:test';
import matter from 'gray-matter';
import { privateParent, privateParentPath, skipWithout } from '../fixtures/external-material.js';

const ROOT = resolve(import.meta.dir, '../..');
// Tests that read the private parent (its Git history, evidence, staging mirror or the CP-061 record) are internal-only.
const PARENT = privateParent();
const noParent = skipWithout(PARENT, import.meta.path);
const PARENT_ROOT = PARENT.root ?? resolve(ROOT, '..');
// The CP-061 traceability record lists the SAMS authors' own projects, so it lives in the private parent.
const FIXTURE_PATH = privateParentPath('Artifacts_Agents', 'tooling', 'sams-tests', 'fixtures', 'cp061-traceability.json');
const FIXTURE_REF = 'nested:tests/fixtures/cp061-traceability.json';

type Status = 'implemented' | 'inherited-reverified' | 'split-live-gate' | 'deferred-pre-sync';
type OwnerLane = 'N' | 'V' | 'AUD' | 'closeout';
type RowKind = 'change' | 'test' | 'audit' | 'invariant';

interface TraceRow {
  id: string;
  kind: RowKind;
  exactSummary: string;
  status: Status;
  ownerLane: OwnerLane;
  closure: { partition: string; gate: string };
  mechanism: string;
  implementationFiles: string[];
  validationEvidence: string[];
  reverseGovernedFiles: string[];
  hfTags: string[];
}

interface ValidationContract {
  repo: string;
  path: string;
  testName: string;
  assertionContract: string;
}

interface ScopeContract {
  canonicalRepoRoot: string;
  baselineHead: string;
  finalHeadResolution: string;
  baselineMustBeAncestorOfRuntimeHead: boolean;
  commitRequired: boolean;
  requireScopedIndexClean: boolean;
  requireScopedWorktreeClean: boolean;
  baselineToFinalPaths: string[];
}

interface FinalizationEvidenceRecord {
  requirementId: string;
  evidenceId: string;
  evidencePath: string;
  evidenceSha256: string;
  payload: EvidencePayload | null;
}

interface EvidencePayload {
  version: number;
  kind: string;
  requirementId: string;
  evidenceType: string;
  verdict: string;
  executedChecks?: string[];
  commands?: string[];
  reviewedArtifacts?: string[];
  reviewScope?: string[];
  artifactHashes: Array<{ artifactId: string; artifactPath: string; sha256: string }>;
  assertionResults: Array<{ assertionId: string; passed: boolean; detail: string; artifactIds: string[] }>;
  timestamp: string;
  auditor: { actorType: string; actorId: string };
}

interface EvidenceArtifact {
  artifactId: string;
  requirementId: string;
  path: string;
  kind: string;
  bytes: string;
  parsed: Record<string, unknown>;
  symlink: boolean;
}

interface ProjectTipScope {
  project: string;
  canonicalRepoRoot: string;
  originalOwnerBaseline: string;
  tipPaths: string[];
}

interface AcceptedPartitionBoundary {
  id: string;
  base: string;
  commits: string[];
  terminal: string;
  changedPaths?: string[];
}

interface AcceptedPartitionLane {
  acceptedTerminal: string;
  partitions: AcceptedPartitionBoundary[];
}

interface AcceptedAdjacentCommitBoundary extends AcceptedPartitionBoundary {
  owner: 'parent';
  changedPaths: string[];
  observedCurrentHeadAtAcceptance: string;
  diffMode: 'no-renames';
  currentHeadPolicy: 'terminal-or-descendant';
  requireScopedIndexClean: boolean;
  requireScopedWorktreeClean: boolean;
  requirePostTerminalPathStability: boolean;
  cp061CumulativeParentTerminal: string;
  scopeSeparation: {
    cp061ImplementationMembership: boolean;
    cp061RowsGapsMapsMembership: boolean;
    cp061FinalScopeMembership: boolean;
    preSyncProjectionMembership: boolean;
  };
}

interface AdjacentFollowOn {
  logicalId: string;
  title: string;
  status: string;
  disposition: string;
  implementationApproved: boolean;
  owner: {
    project: string;
    subsystem: string;
    implementationLead: string;
    sequence: string;
    approvalGate: string;
  };
  introducingCommit: string;
  cpPath: string;
  acceptedEvidenceBasis: Array<{
    kind: string;
    scope: string;
    establishes: string[];
  }>;
  rejectedEvidence: Array<{
    source: string;
    status: string;
    reason: string;
    maySupportClaims: boolean;
  }>;
  disclaimer: {
    boundRequirementIds: string[];
    classification: string;
    proves: string[];
    doesNotProve: string[];
  };
  nonClaims: string[];
  escalationTriggers: string[];
  traceabilitySurfaces: string[];
  acceptedCommitBoundary: AcceptedAdjacentCommitBoundary;
}

interface Fixture {
  schemaVersion: number;
  contract: string;
  replacementCapabilityGate: {
    schemaVersion: number;
    status: string;
    assurance: string;
    disposition: string;
    evidenceRoot: string;
    nestedPaths: string[];
    parentPaths: string[];
    newPaths: string[];
    acceptedSidecarBoundary: {
      schemaVersion: number;
      status: string;
      diffMode: string;
      currentHeadPolicy: string;
      commitSemantics: string;
      owners: Record<'nested' | 'parent', { acceptedCommit: string; expectedPaths: string[] }>;
      scopeSeparation: {
        preSyncProjectionMembership: boolean;
        cp061RowsGapsMapsMembership: boolean;
        cp061CumulativeMapsMembership: boolean;
      };
    };
    sourceBehaviorChanged: boolean;
    modelInLoop: boolean;
    testOnly: boolean;
    structuredPreflightRequired: boolean;
    adjudicatorIdentityRequired: boolean;
    orderedSidePathBindingRequired: boolean;
    typedBackendBaselinesRequired: boolean;
    runtimeFourModeEnforcementRequired: boolean;
    observerOracleRc12Required: boolean;
    observationReceiptRequired: boolean;
    oracleIndependentOfWitness: boolean;
    primitiveArchiveOracleRequired: boolean;
    persistedAssessmentOracleRequired: boolean;
    perScenarioTeardownRequired: boolean;
    durableHashAlgorithm: string;
    canonicalDedupSourceControls: boolean;
    stateManagerSelectExecutesByteExact: boolean;
    schemaSelectDirectSamsSqlAccepted: boolean;
    schemaInsertDirectSamsSqlAccepted: boolean;
    schemaTransportNormalization: string;
    bareEffectBooleanAcceptance: boolean;
    markdownGovernedPaths: string[];
    agentPerformanceDualOutput: { backendCount: number; representationCount: number; markdownPaths: string[] };
    verifiedAuditFindingIds: string[];
    stateUpdaterDisposition: string;
    cohortTransformationBlocked: boolean;
    addsCp061LedgerGap: boolean;
    preSyncProjectionMembership: boolean;
    expectedPreSyncGapCountUnchanged: number;
    executableRequirementIds: string[];
    governingRequirementIds: string[];
    relevantHardFailureIds: string[];
    historicalFindingStatuses: Record<string, 'VERIFIED_FIX' | 'OPEN_BLOCKER'>;
    sourceDefectStatuses: Record<string, 'VERIFIED_FIX'>;
    confirmedBlockerIds: string[];
  };
  sourceDefectCorrectionGate: {
    schemaVersion: number;
    status: string;
    disposition: string;
    evidenceRoot: string;
    authorizedStartingHeads: Record<'nested' | 'parent' | 'deployed', string>;
    nestedPaths: string[];
    parentPaths: string[];
    deployedPaths: string[];
    newPaths: string[];
    pendingOrTipBoundary: {
      schemaVersion: number;
      status: string;
      diffMode: string;
      futureCommitHashesEmbedded: boolean;
      pendingSemantics: string;
      tipSemantics: string;
      owners: Record<'nested' | 'parent' | 'deployed', { acceptedBase: string; expectedPaths: string[] }>;
      scopeSeparation: {
        preSyncProjectionMembership: boolean;
        cp061RowsGapsMapsMembership: boolean;
        cp061CumulativeMapsMembership: boolean;
      };
    };
    scopeSeparation: {
      preSyncProjectionMembership: boolean;
      cp061RowsGapsMapsMembership: boolean;
      cp061CumulativeMapsMembership: boolean;
      expectedRowCountUnchanged: number;
      expectedPreSyncGapCountUnchanged: number;
      immutableMechanicalReceiptChanged: boolean;
    };
  };
  authoritative: {
    cpLifecycle: {
      logicalId: string;
      pendingPath: string;
      archivedAppliedPath: string;
      phaseSourceSelection: { PreSync: string; Readiness: string };
    };
    preflightManifest: string;
    controllingContractCommit: string;
    nestedImplementationCommits: string[];
    preContractBaselines: Record<string, string>;
    partition1StartHeads: Record<string, string>;
  };
  adjacentFollowOns: AdjacentFollowOn[];
  acceptedPartitionCommitBoundaries: {
    parent: AcceptedPartitionLane;
    nested: AcceptedPartitionLane;
    deployed: AcceptedPartitionLane;
  };
  immutableStage2B: Record<string, string>;
  managedAssetThreeLocationMap: Array<{ id: string; canonical: string; staging: string; deployed: string }>;
  modelLineException: {
    assetId: string;
    allowedDifferentLinePrefixes: string[];
    canonicalLine: string;
    stagingLine: string;
    deployedLine: string;
    bodyEqualityRequiredAfterSync: boolean;
  };
  openGapExpectations: Record<string, {
    stateManagerStagingBodyEqual: boolean;
    stagingAbsentManagedAssets: string[];
  }>;
  reviewedHistoricalAllowlist: Array<{ path: string; allowed: string[]; reason: string }>;
  projectManifest: {
    expectedExtantImmediateChildren: number;
    expectedAdmitted: number;
    expectedExcluded: number;
    admitted: Array<{
      name: string;
      canonicalRoot: string;
      classification: string;
      action: string;
      editScope: string[];
    }>;
    excluded: Array<{ name: string; reason: string }>;
    absentFormerRoots: Array<{ name: string; canonicalRoot: string; reason: string }>;
    scopeRecords: Array<{
      name: string;
      activeTargets: string[];
      gitOwnership: string;
      lifecycle: string;
      action: string;
      dirtyDisposition: string;
      commitScope: string[];
    }>;
  };
  projectTargetBaselines: Array<{
    project: string;
    canonicalRepoRoot: string;
    ownerHead: string;
    targetPath: string;
    expectedSha256OrState: string;
    commitScopeMember: boolean;
    approvedFinalSha256: string | null;
    normalizedTextPreservation?: {
      heading: string;
      exactNormalizedLineCount: number;
      normalization: string;
      bomAndLineEndingByteIdentityRequired: boolean;
      required: boolean;
    };
  }>;
  preSyncProjection: Record<string, unknown>;
  preSyncProjectionContract: {
    projectionField: string;
    canonicalization: string;
    digestAlgorithm: string;
    receiptPath: string;
    receiptDigestField: string;
    preSyncStoresDigestOnce: boolean;
    projectionImmutableAfterPreSyncPass: boolean;
    readinessRecomputesCurrentProjectionDigest: boolean;
    readinessRequiresStoredDigestEquality: boolean;
    sourceAgreementRequired: boolean;
    cpLifecycleSelectionDoesNotMutateProjection: boolean;
    continuityRule: string;
    excludedMutableFields: string[];
  };
  preSyncEvidenceContract: {
    path: string;
    phase: string;
    role: string;
    immutableAfterPreSyncPass: boolean;
    readinessAccess: string;
    readinessMayRewrite: boolean;
    terminalReceipt: boolean;
    projectionField: string;
    projectionDigestField: string;
    projectionCanonicalization: string;
    readinessMustMatchStoredProjectionDigest: boolean;
    successfulReceiptNonOverwritable: boolean;
    replacementAuthority: string;
    replacementForbiddenRegardlessOfScriptOrFixtureHashes: boolean;
  };
  finalizationEvidenceContract: {
    path: string;
    currentState: string;
    createdBeforeFinalParentCommit: boolean;
    immutableAfterFinalParentCommit: boolean;
    readinessRequiresCompleteEvidence: boolean;
    statusPromotionInsufficient: boolean;
    hashBasis: string;
    schema: {
      schemaVersion: number;
      requiredRecordFields: string[];
      uniqueRequirementIds: boolean;
      uniqueEvidenceIds: boolean;
      uniqueEvidencePaths: boolean;
      evidenceIdPattern: string;
      evidenceSha256Pattern: string;
      exactRequiredSet: boolean;
    };
    payloadSchema: {
      version: number;
      allowedKinds: string[];
      requiredCommonFields: string[];
      executionRequiredFields: string[];
      auditRequiredFields: string[];
      verdict: string;
      timestampPattern: string;
      auditorRequiredFields: string[];
      artifactHashRequiredFields: string[];
      assertionResultRequiredFields: string[];
      minimumSourceLength: number;
      minimumDetailLength: number;
      rejectNull: boolean;
      rejectEmptyRequiredValues: boolean;
      rejectPlaceholderText: boolean;
      placeholderPattern: string;
    };
    safeArtifactResolution: {
      root: string;
      exactUniverseOnly: boolean;
      symlinksForbidden: boolean;
      pathEscapeForbidden: boolean;
      forbiddenPathPattern: string;
      actualByteSha256Required: boolean;
      jsonParseRequired: boolean;
      crossCheckArtifactIdRequirementKindVerdict: boolean;
    };
    artifactSchemas: Record<string, {
      version: number;
      requiredFields: string[];
      verdict: string;
      minimumSourceLength: number;
      minimumDetailLength: number;
    }>;
    evidenceArtifactUniverse: Array<{ artifactId: string; requirementId: string; path: string; kind: string }>;
    requiredEvidence: Array<Omit<FinalizationEvidenceRecord, 'evidenceSha256' | 'payload'> & {
      kind: string;
      evidenceType: string;
      requiredPayloadFields: string[];
      requiredArtifactIds: string[];
      requiredAssertionIds: string[];
    }>;
  };
  futureDiffScope: {
    readinessMode: string;
    readinessExecution: {
      readOnly: boolean;
      stdoutOnly: boolean;
      writesTrackedReceipt: boolean;
      finalParentHeadResolution: string;
      fixtureEmbeddedFinalParentHash: boolean;
    };
    nullPostimageDisposition: string;
    baselineField: string;
    postimageField: string;
    projectRepoScopesSource: string;
    parentOwnsStateModelTarget: boolean;
    requireExactScopedDiffOnly: boolean;
    requireAllFinalPostimages: boolean;
    scopeGateRequirements: Omit<ScopeContract, 'canonicalRepoRoot' | 'baselineHead' | 'baselineToFinalPaths'>;
    projectTipCommitRequirements: {
      runtimeHeadResolution: string;
      runtimeHeadRole: string;
      tipParentRelation: string;
      tipCommitRequired: boolean;
      tipDiffCommand: string;
      tipDiffMustExactlyEqualManifestCommitScope: boolean;
      targetPostimageRequired: boolean;
      requireScopedIndexClean: boolean;
      requireScopedWorktreeClean: boolean;
    };
    targetTagToFinalParent: {
      tag: string;
      peeledTargetResolution: string;
      compareTo: string;
      requirePeeledCommitEquality: boolean;
    };
    externalOwnerUniverse: string[];
    externalOwnerScopes: Array<ScopeContract & { owner: string }>;
    projectRepoScopes: ProjectTipScope[];
  };
  primaryLitigationPreservation: {
    canonicalRoot: string;
    disposition: string;
    populationOwner: string;
    safeBaselineInventory: unknown[] | null;
    nestedDereferenceAllowed: boolean;
  };
  expectedFindingOwnership: Record<string, { expectedFinding: string; ownerGapIds: string[] }>;
  activeSurfaceOwnershipContract: {
    linksImmutableAcrossModes: boolean;
    preSync: { gapLedger: string; ownerRequirement: string };
    readiness: { gapLedgerMustBeEmpty: boolean; ownerRequirement: string; greenStatuses: Status[]; concreteEvidenceRequiredForEvidenceGatedOwners: boolean };
  };
  activeSurfaceInventory: Array<{
    ref: string;
    surfaceKind: string;
    scannerRules: string[];
    owningGapIds: string[];
  }>;
  rowValidationContracts: Record<string, ValidationContract[]>;
  currentExpectedPreSyncGapIds: string[];
  coreRequirementGapIds: string[];
  closeoutContract: {
    status: Status;
    finalGreen: boolean;
    authorizedLiveStateUpdates: number;
    executor: string;
    backend: string;
    markdownAuthorized: boolean;
    precondition: string;
    terminalImmutability: string;
  };
  terminalContract: {
    gateScript: string;
    preSyncEvidence: string;
    preSyncEvidenceImmutable: boolean;
    finalizationEvidence: string;
    readinessMode: string;
    readinessSignal: string;
    readinessReadOnly: boolean;
    readinessStdoutOnly: boolean;
    readinessWritesReceipt: boolean;
    runtimeFinalParentHead: string;
    peeledTag: string;
    requireRuntimeHeadEqualsPeeledTag: boolean;
    fixtureEmbedsFinalParentHash: boolean;
    stateManagerReturnIsTerminalEvidence: boolean;
    fixtureFrozenBeforeFinalUpdate: boolean;
    postTerminalProhibited: string[];
  };
  identitySkillAbsence: string[];
  partition1: {
    diffBaselines: { nested: string; parent: string };
    auditDerivesDiffs: boolean;
    deletedPaths: { nested: string[]; parent: string[] };
    changedFileRequirements: {
      nested: Record<string, string[]>;
      parent: Record<string, string[]>;
    };
    fullImplementationChangedFileRequirements: {
      nested: Record<string, string[]>;
      parent: Record<string, string[]>;
    };
  };
  hardFailures: Array<{ id: string; exactSummary: string }>;
  rows: TraceRow[];
}

const normalize = (value: string): string => value.replace(/\r\n/gu, '\n');
const read = (path: string): string => normalize(readFileSync(path, 'utf8'));
const fixture = (noParent ? { rows: [] } : JSON.parse(read(FIXTURE_PATH))) as Fixture;

// CP-061's fixture records the historical change, not the current shipping tree.
// Account explicitly for later, reviewed E1-B cuts without rewriting that record. Release F moved the record itself
// to the private parent; FIXTURE_REF still names its historical place in the record.
const releaseE1RemovedFromProduct = new Set([
  'tests/fixtures/cp061-traceability.json',
  'tests/migration/exact-snapshot.test.ts', // the history-port suite moved to private tooling
  'src/migration/bootstrap.ts',
  'src/migration/agent-identity.ts',
  'src/cli/agent-identity-migration.ts',
  'src/cli/agent-identity-structured-only.ts',
  'src/cli/internal/agent-identity-production-console.ts',
  'src/migration/agent-identity-structured-only.ts',
  'src/migration/agent-identity-semantic-executor.ts',
  'src/migration/agent-identity-production.ts',
  'src/plugin/config-hook.ts',
  'src/templates/plugin/acf-compaction.ts',
  'tests/integration/agent-identity-cli.test.ts',
  'tests/integration/agent-identity-retirement.test.ts',
  'tests/migration/agent-identity.test.ts',
  'tests/migration/bootstrap.test.ts',
  'tests/static/agent-identity-docs.test.ts',
  'tests/static/cp060-retirement-surfaces.test.ts',
]);

const expectedIds = {
  change: Array.from({ length: 20 }, (_, i) => `C-${String(i + 1).padStart(2, '0')}`),
  test: Array.from({ length: 33 }, (_, i) => `T-${String(i + 1).padStart(2, '0')}`),
  audit: Array.from({ length: 7 }, (_, i) => `A-${String(i + 1).padStart(2, '0')}`),
  invariant: Array.from({ length: 26 }, (_, i) => `INV-${String(i + 1).padStart(2, '0')}`),
} as const;
const exactUniverse = [
  ...expectedIds.change,
  ...expectedIds.test,
  ...expectedIds.audit,
  ...expectedIds.invariant,
];
const expectedHfIds = Array.from({ length: 34 }, (_, i) => `HF-${String(i + 1).padStart(2, '0')}`);
const rowsById = new Map(fixture.rows.map(row => [row.id, row]));
const statuses = new Set<Status>(['implemented', 'inherited-reverified', 'split-live-gate', 'deferred-pre-sync']);
const lanes = new Set<OwnerLane>(['N', 'V', 'AUD', 'closeout']);
const repoQualifiers = new Set(['nested', 'parent', 'deployed', 'testing', 'mirror', 'cohort']);

function parseQualifiedRef(ref: string): { repo: string; path: string } {
  const delimiter = ref.indexOf(':');
  if (delimiter < 1) throw new Error(`Unqualified traceability ref: ${ref}`);
  const repo = ref.slice(0, delimiter);
  const path = ref.slice(delimiter + 1);
  if (!repoQualifiers.has(repo) || !path || path.includes('*')) {
    throw new Error(`Invalid traceability ref: ${ref}`);
  }
  return { repo, path };
}

function localQualifiedPath(ref: string): string {
  if (ref === FIXTURE_REF) return FIXTURE_PATH;
  const parsed = parseQualifiedRef(ref);
  const root = parsed.repo === 'nested' ? ROOT : parsed.repo === 'parent' ? PARENT_ROOT : null;
  if (!root) throw new Error(`Cannot locally dereference traceability ref: ${ref}`);
  const candidate = resolve(root, parsed.path);
  const local = relative(root, candidate);
  if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    throw new Error(`Traceability ref escapes ${parsed.repo}: ${ref}`);
  }
  return candidate;
}

function nestedPath(ref: string): string | null {
  const parsed = parseQualifiedRef(ref);
  if (parsed.repo !== 'nested') return null;
  const candidate = resolve(ROOT, parsed.path);
  const local = relative(ROOT, candidate);
  if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
    throw new Error(`Nested ref escapes repository: ${ref}`);
  }
  return candidate;
}

function rowIdsForRef(ref: string): string[] {
  return fixture.rows
    .filter(row => row.implementationFiles.includes(ref) || row.reverseGovernedFiles.includes(ref))
    .map(row => row.id);
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalize(object[key])}`).join(',')}}`;
}

function canonicalSha256(value: unknown): string {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

function buildActiveSurfaceScannerBinding(source: Fixture): Record<string, unknown> {
  const surfaces = source.activeSurfaceInventory
    .map(item => [item.ref, item.surfaceKind, [...item.scannerRules].sort(), [...item.owningGapIds].sort()])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const findings = Object.entries(source.expectedFindingOwnership)
    .map(([id, value]) => [id, value.expectedFinding, [...value.ownerGapIds].sort()])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const bindingSource = {
    tupleFormat: ['ref', 'surfaceKind', 'sortedScannerRules', 'sortedOwningGapIds'],
    surfaceCount: surfaces.length,
    surfaces,
    expectedFindingOwnership: findings,
    ownershipContract: source.activeSurfaceOwnershipContract,
  };
  return {
    tupleFormat: bindingSource.tupleFormat,
    tupleSort: 'ref-ascending',
    surfaceCount: surfaces.length,
    surfaceTuplesCanonicalSha256: canonicalSha256(surfaces),
    expectedFindingOwnershipCanonicalSha256: canonicalSha256(findings),
    ownershipContractCanonicalSha256: canonicalSha256(source.activeSurfaceOwnershipContract),
    canonicalSha256: canonicalSha256(bindingSource),
  };
}

function buildPreSyncProjection(source: Fixture): Record<string, unknown> {
  const targetPreimages = source.projectTargetBaselines.map(({ approvedFinalSha256: _postimage, ...preimage }) => preimage);
  const scopePathSource = {
    partition1DiffBaselines: source.partition1.diffBaselines,
    currentPartition1Paths: {
      nested: Object.keys(source.partition1.changedFileRequirements.nested),
      parent: Object.keys(source.partition1.changedFileRequirements.parent),
    },
    externalOwners: source.futureDiffScope.externalOwnerScopes.map(({ owner, canonicalRepoRoot, baselineHead, baselineToFinalPaths }) => ({ owner, canonicalRepoRoot, baselineHead, baselineToFinalPaths })),
    projectRepos: source.futureDiffScope.projectRepoScopes.map(({ project, canonicalRepoRoot, originalOwnerBaseline, tipPaths }) => ({ project, canonicalRepoRoot, originalOwnerBaseline, tipPaths })),
  };
  const preservation = {
    primaryLitigation: {
      canonicalRoot: source.primaryLitigationPreservation.canonicalRoot,
      disposition: source.primaryLitigationPreservation.disposition,
      nestedDereferenceAllowed: source.primaryLitigationPreservation.nestedDereferenceAllowed,
    },
    identitySkillAbsence: source.identitySkillAbsence,
    contextNormalizedText: targetPreimages.find(item => item.project === 'context-management')!.normalizedTextPreservation,
  };
  const evidenceContractSource = {
    manifestPath: source.finalizationEvidenceContract.path,
    artifactRoot: source.finalizationEvidenceContract.safeArtifactResolution.root,
    artifacts: source.finalizationEvidenceContract.evidenceArtifactUniverse,
    requiredEvidence: source.finalizationEvidenceContract.requiredEvidence.map(({
      requirementId, evidenceId, evidencePath, kind, evidenceType, requiredArtifactIds, requiredAssertionIds,
    }) => ({ requirementId, evidenceId, evidencePath, kind, evidenceType, requiredArtifactIds, requiredAssertionIds })),
  };
  return {
    projectionVersion: 2,
    authority: {
      cpLifecycle: source.authoritative.cpLifecycle,
      preflightManifest: source.authoritative.preflightManifest,
      controllingContractCommit: source.authoritative.controllingContractCommit,
      nestedImplementationCommits: source.authoritative.nestedImplementationCommits,
      preContractBaselines: source.authoritative.preContractBaselines,
      partition1StartHeads: source.authoritative.partition1StartHeads,
      immutableStage2B: source.immutableStage2B,
    },
    baselineBinding: {
      partition1DiffBaselines: source.partition1.diffBaselines,
      externalOwnerBaselines: source.futureDiffScope.externalOwnerScopes.map(item => ({ owner: item.owner, head: item.baselineHead })),
    },
    cohortBinding: {
      admittedNames: source.projectManifest.admitted.map(item => item.name),
      excludedNames: source.projectManifest.excluded.map(item => item.name),
      absentFormerRootNames: source.projectManifest.absentFormerRoots.map(item => item.name),
      canonicalSha256: canonicalSha256(source.projectManifest),
    },
    targetPreimageBinding: {
      count: targetPreimages.length,
      keys: targetPreimages.map(item => `${item.project}/${item.targetPath}`),
      canonicalSha256: canonicalSha256(targetPreimages),
    },
    scopePathBinding: {
      currentPartition1PathCounts: {
        nested: scopePathSource.currentPartition1Paths.nested.length,
        parent: scopePathSource.currentPartition1Paths.parent.length,
      },
      externalOwnerPathCounts: Object.fromEntries(scopePathSource.externalOwners.map(item => [item.owner, item.baselineToFinalPaths.length])),
      projectRepoScopeCount: scopePathSource.projectRepos.length,
      canonicalSha256: canonicalSha256(scopePathSource),
    },
    preservationBinding: { ...preservation, canonicalSha256: canonicalSha256(preservation) },
    managedAssetBinding: {
      ids: source.managedAssetThreeLocationMap.map(item => item.id),
      canonicalSha256: canonicalSha256(source.managedAssetThreeLocationMap),
    },
    modelExceptionBinding: { ...source.modelLineException, canonicalSha256: canonicalSha256(source.modelLineException) },
    allowlistBinding: {
      paths: source.reviewedHistoricalAllowlist.map(item => item.path),
      canonicalSha256: canonicalSha256(source.reviewedHistoricalAllowlist),
    },
    evidenceArtifactBinding: {
      manifestPath: evidenceContractSource.manifestPath,
      artifactRoot: evidenceContractSource.artifactRoot,
      artifactCount: evidenceContractSource.artifacts.length,
      artifactKeys: evidenceContractSource.artifacts.map(item => `${item.artifactId}|${item.requirementId}|${item.kind}|${item.path}`),
      requiredRequirementIds: evidenceContractSource.requiredEvidence.map(item => item.requirementId),
      canonicalSha256: canonicalSha256(evidenceContractSource),
    },
    activeSurfaceScannerBinding: buildActiveSurfaceScannerBinding(source),
    fullImplementationMapBinding: {
      nestedCount: Object.keys(source.partition1.fullImplementationChangedFileRequirements.nested).length,
      canonicalSha256: canonicalSha256(source.partition1.fullImplementationChangedFileRequirements.nested),
    },
  };
}

function deriveNestedWorktreeDelta(): string[] {
  const commands = [
    ['git', 'diff', '--name-only'],
    ['git', 'diff', '--cached', '--name-only'],
    ['git', 'ls-files', '--others', '--exclude-standard'],
  ];
  const paths = new Set<string>();
  for (const command of commands) {
    const result = Bun.spawnSync(command, { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    for (const path of new TextDecoder().decode(result.stdout).split(/\r?\n/u).filter(Boolean)) paths.add(path.replace(/\\/gu, '/'));
  }
  return [...paths].sort();
}

// The files of the commit that added the CP-061 record. The published history no longer holds the record's path
// (it was filtered at publication), so when no commit adds it, the Partition-1 commit the private record names is
// read instead if this clone has it (the maintainers' repository keeps the pre-publication line); otherwise null.
function deriveNestedPartition1Delta(): string[] | null {
  const addition = Bun.spawnSync([
    'git', 'log', '--diff-filter=A', '--format=%H', '--', 'tests/fixtures/cp061-traceability.json',
  ], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (addition.exitCode !== 0) throw new Error(new TextDecoder().decode(addition.stderr));
  let commits = new TextDecoder().decode(addition.stdout).split(/\r?\n/u).filter(Boolean);
  if (commits.length === 0) {
    const recorded = fixture.acceptedPartitionCommitBoundaries.nested.partitions[0]!.terminal;
    const present = Bun.spawnSync(['git', 'cat-file', '-e', `${recorded}^{commit}`], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    if (present.exitCode !== 0) return null;
    commits = [recorded];
  }
  if (commits.length !== 1) throw new Error(`Expected one Partition-1 fixture-add commit, found ${commits.length}`);

  const result = Bun.spawnSync(['git', 'show', '--format=', '--no-renames', '--name-only', commits[0]], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).split(/\r?\n/u).filter(Boolean).map(path => path.replace(/\\/gu, '/')).sort();
}

function gitText(root: string, args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}

interface HistoricalGitBlobReference {
  commit: string;
  path: string;
  objectName: string;
}

function validateHistoricalGitBlobReference(
  commit: string,
  changedPaths: readonly string[],
  expectedPath: string,
): HistoricalGitBlobReference {
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error('Historical Git terminal must be 40 lowercase hexadecimal characters');
  if (changedPaths.length !== 1) throw new Error('Historical Git boundary must contain exactly one changed path');
  const path = changedPaths[0]!;
  const segments = path.split('/');
  if (!path || path !== path.trim() || path !== expectedPath || isAbsolute(path)
    || path.includes(':') || path.includes('\\') || path.startsWith('/') || path.endsWith('/')
    || path.includes('//') || path.includes('*') || path.includes('?') || path.includes('[') || path.includes(']')
    || /[\u0000-\u001f\u007f]/u.test(path) || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Invalid historical Git blob path: ${path}`);
  }
  return { commit, path, objectName: `${commit}:${path}` };
}

function gitBlobText(root: string, reference: HistoricalGitBlobReference): string {
  const result = Bun.spawnSync(['git', 'cat-file', 'blob', reference.objectName], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder('utf-8', { fatal: true }).decode(result.stderr));
  return new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
}

function deriveCommittedDelta(root: string, from: string, to: string, paths: string[] = []): string[] {
  return gitText(root, ['diff', '--no-renames', '--name-only', '--diff-filter=ACDMRTUXB', `${from}..${to}`, '--', ...paths])
    .split(/\r?\n/u).filter(Boolean).map(path => path.replace(/\\/gu, '/')).sort();
}

function deriveAcceptedCommits(root: string, boundary: AcceptedPartitionBoundary): string[] {
  return gitText(root, ['rev-list', '--reverse', '--ancestry-path', `${boundary.base}..${boundary.terminal}`])
    .split(/\r?\n/u).filter(Boolean);
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  const result = Bun.spawnSync(['git', 'merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return result.exitCode === 0;
}

function exactPathSet(left: string[], right: string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

interface AcceptedDeployedBoundaryRuntimeState {
  observedBase: string;
  observedTerminal: string;
  actualCommits: string[];
  actualChangedPaths: string[];
  currentHead: string;
  baseAncestorOfTerminal: boolean;
  headDescendsTerminal: boolean;
  scopedIndexClean: boolean;
  scopedWorktreeClean: boolean;
}

type AcceptedAdjacentBoundaryRuntimeState = Omit<
  AcceptedDeployedBoundaryRuntimeState,
  'scopedIndexClean' | 'scopedWorktreeClean'
>;

function validateAcceptedAdjacentBoundary(
  boundary: AcceptedAdjacentCommitBoundary,
  state: AcceptedAdjacentBoundaryRuntimeState,
): string[] {
  const errors: string[] = [];
  if (boundary.id !== 'CP-064-adjacent-proposal' || boundary.owner !== 'parent') errors.push('wrong-boundary-id-or-owner');
  if (boundary.base !== state.observedBase) errors.push('wrong-start');
  if (boundary.terminal !== state.observedTerminal || boundary.commits.at(-1) !== boundary.terminal) errors.push('wrong-tip');
  if (JSON.stringify(boundary.commits) !== JSON.stringify(state.actualCommits)) errors.push('wrong-commit-sequence');
  if (!state.baseAncestorOfTerminal) errors.push('wrong-ancestry');
  if (!/^[0-9a-f]{40}$/u.test(state.currentHead) || !state.headDescendsTerminal) errors.push('current-head-before-tip');
  if (!exactPathSet(boundary.changedPaths, state.actualChangedPaths)) errors.push('wrong-paths');
  if (boundary.observedCurrentHeadAtAcceptance !== boundary.terminal
    || boundary.diffMode !== 'no-renames'
    || boundary.currentHeadPolicy !== 'terminal-or-descendant'
    || boundary.requireScopedIndexClean
    || boundary.requireScopedWorktreeClean
    || boundary.requirePostTerminalPathStability
    || boundary.cp061CumulativeParentTerminal !== boundary.base) {
    errors.push('wrong-boundary-contract');
  }
  if (Object.values(boundary.scopeSeparation).some(Boolean)) errors.push('cp061-scope-conflation');
  return errors;
}

function validateAcceptedDeployedBoundary(
  boundary: AcceptedPartitionBoundary,
  state: AcceptedDeployedBoundaryRuntimeState,
): string[] {
  const errors: string[] = [];
  if (boundary.id !== 'Partition-4') errors.push('wrong-partition-id');
  if (boundary.base !== state.observedBase) errors.push('wrong-start');
  if (boundary.terminal !== state.observedTerminal || boundary.commits.at(-1) !== boundary.terminal) errors.push('wrong-tip');
  if (!exactPathSet(boundary.commits, state.actualCommits)) errors.push('wrong-commit-sequence');
  if (!state.baseAncestorOfTerminal) errors.push('wrong-ancestry');
  if (!/^[0-9a-f]{40}$/u.test(state.currentHead) || !state.headDescendsTerminal) errors.push('current-head-before-tip');
  if (!boundary.changedPaths || !exactPathSet(boundary.changedPaths, state.actualChangedPaths)) errors.push('wrong-paths');
  return errors;
}

function selectCpLifecycleSource(projection: Record<string, unknown>, phase: 'PreSync' | 'Readiness'): string {
  const authority = projection.authority as { cpLifecycle: Fixture['authoritative']['cpLifecycle'] };
  const lifecycle = authority.cpLifecycle;
  const selectedField = lifecycle.phaseSourceSelection[phase];
  if (selectedField !== 'pendingPath' && selectedField !== 'archivedAppliedPath') throw new Error(`Invalid CP lifecycle selector: ${selectedField}`);
  return lifecycle[selectedField];
}

interface ProjectTipRuntimeState {
  baselineAncestorOfTipParent: boolean;
  tipParentIsOriginalBaseline: boolean;
  tipPaths: string[];
  targetPostimagesPresent: boolean;
  scopedIndexClean: boolean;
  scopedWorktreeClean: boolean;
}

function validateProjectTip(scope: ProjectTipScope, state: ProjectTipRuntimeState): string[] {
  const errors: string[] = [];
  if (!/^[0-9a-f]{40}$/u.test(scope.originalOwnerBaseline)) errors.push(`invalid-original-baseline:${scope.project}`);
  if (!state.baselineAncestorOfTipParent) errors.push(`tip-parent-not-descendant:${scope.project}`);
  if (JSON.stringify([...state.tipPaths].sort()) !== JSON.stringify([...scope.tipPaths].sort())) errors.push(`wrong-tip-paths:${scope.project}`);
  if (!state.targetPostimagesPresent) errors.push(`missing-target-postimage:${scope.project}`);
  if (!state.scopedIndexClean) errors.push(`dirty-project-index:${scope.project}`);
  if (!state.scopedWorktreeClean) errors.push(`dirty-project-worktree:${scope.project}`);
  return errors;
}

interface RuntimeScopeState {
  owner: string;
  committed: boolean;
  baselineAncestorOfHead: boolean;
  scopedIndexClean: boolean;
  scopedWorktreeClean: boolean;
}

function validateExternalScopeSchema(scopes: Array<ScopeContract & { owner: string }>): string[] {
  const errors: string[] = [];
  const owners = scopes.map(scope => scope.owner);
  if (new Set(owners).size !== owners.length) errors.push('duplicate-external-owner');
  for (const owner of fixture.futureDiffScope.externalOwnerUniverse) {
    if (!owners.includes(owner)) errors.push(`missing-external-owner:${owner}`);
  }
  for (const owner of owners) {
    if (!fixture.futureDiffScope.externalOwnerUniverse.includes(owner)) errors.push(`unexpected-external-owner:${owner}`);
  }
  for (const scope of scopes) {
    if (!/^[0-9a-f]{40}$/u.test(scope.baselineHead)) errors.push(`invalid-baseline:${scope.owner}`);
    if (scope.finalHeadResolution !== 'runtime-current-head') errors.push(`non-runtime-head:${scope.owner}`);
    if (!scope.baselineMustBeAncestorOfRuntimeHead) errors.push(`ancestor-contract-disabled:${scope.owner}`);
    if (!scope.commitRequired) errors.push(`commit-contract-disabled:${scope.owner}`);
    if (!scope.requireScopedIndexClean) errors.push(`index-contract-disabled:${scope.owner}`);
    if (!scope.requireScopedWorktreeClean) errors.push(`worktree-contract-disabled:${scope.owner}`);
    if (scope.baselineToFinalPaths.length === 0 || new Set(scope.baselineToFinalPaths).size !== scope.baselineToFinalPaths.length) {
      errors.push(`invalid-path-set:${scope.owner}`);
    }
    if (scope.baselineToFinalPaths.some(path => !path || path.includes('*') || /(?:^|\/)\.\.(?:\/|$)/u.test(path))) {
      errors.push(`non-exact-path:${scope.owner}`);
    }
  }
  return errors;
}

function validateRuntimeScopes(states: RuntimeScopeState[]): string[] {
  const errors: string[] = [];
  const owners = states.map(state => state.owner);
  if (new Set(owners).size !== owners.length) errors.push('duplicate-runtime-owner');
  for (const owner of fixture.futureDiffScope.externalOwnerUniverse) {
    const state = states.find(candidate => candidate.owner === owner);
    if (!state) {
      errors.push(`missing-runtime-owner:${owner}`);
      continue;
    }
    if (!state.committed) errors.push(`uncommitted-scope:${owner}`);
    if (!state.baselineAncestorOfHead) errors.push(`non-ancestor:${owner}`);
    if (!state.scopedIndexClean) errors.push(`dirty-index:${owner}`);
    if (!state.scopedWorktreeClean) errors.push(`dirty-worktree:${owner}`);
  }
  return errors;
}

function validateFinalizationEvidence(records: FinalizationEvidenceRecord[], rows: TraceRow[], artifacts: EvidenceArtifact[]): string[] {
  const errors: string[] = [];
  const contract = fixture.finalizationEvidenceContract;
  const schema = contract.schema;
  const payloadSchema = contract.payloadSchema;
  const required = contract.requiredEvidence;
  const universe = contract.evidenceArtifactUniverse;
  const placeholder = new RegExp(payloadSchema.placeholderPattern, 'iu');
  const hasNull = (value: unknown): boolean => value === null || (typeof value === 'object' && value !== null && Object.values(value).some(hasNull));
  const hasPlaceholder = (value: unknown): boolean => typeof value === 'string'
    ? placeholder.test(value)
    : typeof value === 'object' && value !== null && Object.values(value).some(hasPlaceholder);
  if (new Set(records.map(record => record.requirementId)).size !== records.length) errors.push('duplicate-evidence-requirement');
  if (new Set(records.map(record => record.evidenceId)).size !== records.length) errors.push('duplicate-evidence-id');
  if (new Set(records.map(record => record.evidencePath)).size !== records.length) errors.push('duplicate-evidence-path');
  if (new Set(artifacts.map(artifact => artifact.artifactId)).size !== artifacts.length) errors.push('duplicate-concrete-artifact-id');
  if (new Set(artifacts.map(artifact => artifact.path)).size !== artifacts.length) errors.push('duplicate-concrete-artifact-path');
  for (const artifact of artifacts) {
    if (!universe.some(item => item.artifactId === artifact.artifactId)) errors.push(`artifact-outside-universe:${artifact.artifactId}`);
  }
  for (const expectedArtifact of universe) {
    const artifact = artifacts.find(candidate => candidate.artifactId === expectedArtifact.artifactId);
    if (!artifact) {
      errors.push(`missing-concrete-artifact:${expectedArtifact.artifactId}`);
      continue;
    }
    if (artifact.path !== expectedArtifact.path) errors.push(`wrong-concrete-artifact-path:${expectedArtifact.artifactId}`);
    if (artifact.symlink) errors.push(`symlink-artifact:${expectedArtifact.artifactId}`);
    if (!artifact.path.startsWith(`${contract.safeArtifactResolution.root}/`) || /(?:^|\/)\.\.(?:\/|$)/u.test(artifact.path)
      || new RegExp(contract.safeArtifactResolution.forbiddenPathPattern, 'iu').test(artifact.path)) {
      errors.push(`unsafe-artifact-path:${expectedArtifact.artifactId}`);
    }
    const schemaForKind = contract.artifactSchemas[expectedArtifact.kind];
    if (!schemaForKind) {
      errors.push(`unknown-artifact-kind:${expectedArtifact.artifactId}`);
      continue;
    }
    const parsed = artifact.parsed;
    if (JSON.stringify(Object.keys(parsed).sort()) !== JSON.stringify([...schemaForKind.requiredFields].sort())) errors.push(`wrong-artifact-fields:${expectedArtifact.artifactId}`);
    if (parsed.version !== schemaForKind.version || parsed.kind !== expectedArtifact.kind || parsed.artifactId !== expectedArtifact.artifactId
      || parsed.requirementId !== expectedArtifact.requirementId || parsed.verdict !== schemaForKind.verdict) {
      errors.push(`artifact-content-mismatch:${expectedArtifact.artifactId}`);
    }
    const sourceFields = expectedArtifact.kind === 'execution' ? ['commands', 'executedChecks'] : ['reviewedArtifacts', 'reviewScope', 'findings'];
    for (const field of sourceFields) {
      const values = parsed[field];
      if (!Array.isArray(values) || values.length === 0 || values.some(value => typeof value !== 'string' || value.trim().length < schemaForKind.minimumSourceLength)) {
        errors.push(`vacuous-artifact-source:${expectedArtifact.artifactId}:${field}`);
      }
    }
    const assertions = parsed.assertions;
    if (!Array.isArray(assertions) || assertions.length === 0 || assertions.some(value => typeof value !== 'object' || value === null
      || typeof (value as Record<string, unknown>).assertionId !== 'string'
      || (value as Record<string, unknown>).passed !== true
      || typeof (value as Record<string, unknown>).detail !== 'string'
      || ((value as Record<string, unknown>).detail as string).trim().length < schemaForKind.minimumDetailLength)) {
      errors.push(`vacuous-artifact-assertions:${expectedArtifact.artifactId}`);
    }
    if (!new RegExp(payloadSchema.timestampPattern, 'u').test(String(parsed.timestamp))) errors.push(`invalid-artifact-timestamp:${expectedArtifact.artifactId}`);
    const producer = parsed.producer as Record<string, unknown> | undefined;
    if (!producer || typeof producer.actorType !== 'string' || !producer.actorType.trim() || typeof producer.actorId !== 'string' || !producer.actorId.trim()) {
      errors.push(`missing-artifact-producer:${expectedArtifact.artifactId}`);
    }
    if (artifact.bytes !== canonicalize(parsed)) errors.push(`artifact-bytes-content-mismatch:${expectedArtifact.artifactId}`);
    try {
      if (canonicalize(JSON.parse(artifact.bytes)) !== canonicalize(parsed)) errors.push(`artifact-json-content-mismatch:${expectedArtifact.artifactId}`);
    } catch {
      errors.push(`invalid-artifact-json:${expectedArtifact.artifactId}`);
    }
  }
  for (const expected of required) {
    const record = records.find(candidate => candidate.requirementId === expected.requirementId);
    if (!record) {
      errors.push(`missing-concrete-evidence:${expected.requirementId}`);
      continue;
    }
    if (record.evidenceId !== expected.evidenceId) errors.push(`wrong-evidence-id:${expected.requirementId}`);
    if (record.evidencePath !== expected.evidencePath) errors.push(`wrong-evidence-path:${expected.requirementId}`);
    if (!new RegExp(schema.evidenceSha256Pattern, 'u').test(record.evidenceSha256)) {
      errors.push(`invalid-evidence-hash:${expected.requirementId}`);
    }
    const payload = record.payload;
    if (!payload || typeof payload !== 'object' || Object.keys(payload).length === 0) {
      errors.push(`missing-substantive-payload:${expected.requirementId}`);
      continue;
    }
    if (hasNull(payload)) errors.push(`null-payload-value:${expected.requirementId}`);
    if (hasPlaceholder(payload)) errors.push(`placeholder-payload-value:${expected.requirementId}`);
    if (payload.version !== payloadSchema.version) errors.push(`wrong-payload-version:${expected.requirementId}`);
    if (payload.kind !== expected.kind || !payloadSchema.allowedKinds.includes(payload.kind)) errors.push(`wrong-payload-kind:${expected.requirementId}`);
    if (payload.requirementId !== expected.requirementId) errors.push(`wrong-payload-requirement:${expected.requirementId}`);
    if (payload.evidenceType !== expected.evidenceType) errors.push(`wrong-evidence-type:${expected.requirementId}`);
    if (payload.verdict !== payloadSchema.verdict) errors.push(`wrong-verdict:${expected.requirementId}`);
    if (!new RegExp(payloadSchema.timestampPattern, 'u').test(payload.timestamp)) errors.push(`invalid-timestamp:${expected.requirementId}`);
    if (!payload.auditor || !payload.auditor.actorType?.trim() || !payload.auditor.actorId?.trim()) errors.push(`missing-auditor:${expected.requirementId}`);

    const payloadRecord = payload as unknown as Record<string, unknown>;
    const exactFields = [
      ...payloadSchema.requiredCommonFields,
      ...(expected.kind === 'execution' ? payloadSchema.executionRequiredFields : payloadSchema.auditRequiredFields),
    ].sort();
    if (JSON.stringify(Object.keys(payloadRecord).sort()) !== JSON.stringify(exactFields)) errors.push(`wrong-payload-fields:${expected.requirementId}`);
    for (const field of expected.requiredPayloadFields) {
      const value = payloadRecord[field];
      if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== 'string' || item.trim().length < payloadSchema.minimumSourceLength)) {
        errors.push(`missing-source-field:${expected.requirementId}:${field}`);
      } else if (new Set(value).size !== value.length) {
        errors.push(`duplicate-source-id:${expected.requirementId}:${field}`);
      }
      const artifactValues = expected.requiredArtifactIds.flatMap(artifactId => {
        const concrete = artifacts.find(artifact => artifact.artifactId === artifactId);
        const source = concrete?.parsed[field];
        return Array.isArray(source) ? source : [];
      });
      if (JSON.stringify(value) !== JSON.stringify(artifactValues)) errors.push(`artifact-source-mismatch:${expected.requirementId}:${field}`);
    }
    if (!Array.isArray(payload.artifactHashes) || payload.artifactHashes.length === 0) {
      errors.push(`missing-artifact-hashes:${expected.requirementId}`);
    } else {
      if (new Set(payload.artifactHashes.map(item => item.artifactId)).size !== payload.artifactHashes.length) errors.push(`duplicate-artifact-id:${expected.requirementId}`);
      if (JSON.stringify([...payload.artifactHashes.map(item => item.artifactId)].sort()) !== JSON.stringify([...expected.requiredArtifactIds].sort())) {
        errors.push(`wrong-artifact-set:${expected.requirementId}`);
      }
      for (const artifact of payload.artifactHashes) {
        const universeItem = universe.find(item => item.artifactId === artifact.artifactId);
        const concrete = artifacts.find(item => item.artifactId === artifact.artifactId);
        if (!universeItem || artifact.artifactPath !== universeItem.path) errors.push(`fabricated-artifact-path:${expected.requirementId}:${artifact.artifactId}`);
        if (!/^[0-9a-f]{64}$/u.test(artifact.sha256) || !concrete || artifact.sha256 !== createHash('sha256').update(concrete.bytes, 'utf8').digest('hex')) {
          errors.push(`fabricated-artifact-hash:${expected.requirementId}:${artifact.artifactId}`);
        }
      }
    }
    if (!Array.isArray(payload.assertionResults) || payload.assertionResults.length === 0) {
      errors.push(`missing-assertions:${expected.requirementId}`);
    } else {
      const assertionIds = payload.assertionResults.map(item => item.assertionId);
      if (new Set(assertionIds).size !== assertionIds.length) errors.push(`duplicate-assertion-id:${expected.requirementId}`);
      if (JSON.stringify([...assertionIds].sort()) !== JSON.stringify([...expected.requiredAssertionIds].sort())) errors.push(`wrong-assertion-set:${expected.requirementId}`);
      for (const assertion of payload.assertionResults) {
        if (assertion.passed !== true || assertion.detail?.trim().length < payloadSchema.minimumDetailLength) errors.push(`failed-or-empty-assertion:${expected.requirementId}:${assertion.assertionId}`);
        if (!Array.isArray(assertion.artifactIds) || assertion.artifactIds.length === 0
          || assertion.artifactIds.some(id => !expected.requiredArtifactIds.includes(id) || !artifacts.some(artifact => artifact.artifactId === id))) {
          errors.push(`assertion-missing-verified-artifact:${expected.requirementId}:${assertion.assertionId}`);
        }
        const linkedAssertions = assertion.artifactIds.flatMap(id => {
          const linked = artifacts.find(artifact => artifact.artifactId === id)?.parsed.assertions;
          return Array.isArray(linked) ? linked : [];
        });
        if (!linkedAssertions.some(item => typeof item === 'object' && item !== null
          && (item as Record<string, unknown>).assertionId === assertion.assertionId
          && (item as Record<string, unknown>).passed === true)) {
          errors.push(`assertion-not-grounded-in-artifact:${expected.requirementId}:${assertion.assertionId}`);
        }
      }
    }
    if (record.evidenceSha256 !== canonicalSha256(payload)) errors.push(`payload-hash-mismatch:${expected.requirementId}`);
    if (!rows.some(row => row.id === expected.requirementId)) errors.push(`unknown-evidence-row:${expected.requirementId}`);
  }
  for (const record of records) {
    if (!required.some(expected => expected.requirementId === record.requirementId)) errors.push(`unexpected-evidence:${record.requirementId}`);
  }
  return errors;
}

describe.skipIf(noParent)('CP-061 hermetic machine-readable traceability contract', () => {
  test('holds the exact 86-row and 34-hard-failure universes without reading parent authority files', () => {
    expect(fixture.schemaVersion).toBe(5);
    expect(fixture.rows).toHaveLength(86);
    expect(fixture.rows.map(row => row.id)).toEqual(exactUniverse);
    expect(new Set(fixture.rows.map(row => row.id)).size).toBe(86);
    expect(fixture.hardFailures.map(item => item.id)).toEqual(expectedHfIds);
    expect(fixture.hardFailures.every(item => item.exactSummary.trim().length > 0)).toBe(true);
    expect(new Set(fixture.rows.flatMap(row => row.hfTags))).toEqual(new Set(expectedHfIds));
  });

  test('requires complete row fields and exact structured validation contracts', () => {
    expect(Object.keys(fixture.rowValidationContracts)).toEqual(exactUniverse);
    const allHf = new Set(expectedHfIds);

    for (const row of fixture.rows) {
      expect(statuses.has(row.status)).toBe(true);
      expect(lanes.has(row.ownerLane)).toBe(true);
      expect(row.exactSummary.trim().length).toBeGreaterThan(0);
      expect(row.closure.partition.trim().length).toBeGreaterThan(0);
      expect(row.closure.gate.trim().length).toBeGreaterThan(0);
      expect(row.mechanism.trim().length).toBeGreaterThan(0);
      expect(row.implementationFiles.length).toBeGreaterThan(0);
      expect(row.validationEvidence.length).toBeGreaterThan(0);
      expect(row.reverseGovernedFiles.length).toBeGreaterThan(0);
      expect(row.hfTags.length).toBeGreaterThan(0);

      for (const ref of [...row.implementationFiles, ...row.validationEvidence, ...row.reverseGovernedFiles]) {
        const local = nestedPath(ref);
        if (local && (row.status === 'implemented' || row.status === 'inherited-reverified')) {
          const relativePath = parseQualifiedRef(ref).path;
          const deleted = fixture.partition1.deletedPaths.nested.includes(relativePath) || releaseE1RemovedFromProduct.has(relativePath);
          expect(existsSync(local)).toBe(!deleted);
        }
      }
      for (const hf of row.hfTags) expect(allHf.has(hf)).toBe(true);

      const contracts = fixture.rowValidationContracts[row.id]!;
      expect(contracts.length).toBeGreaterThan(0);
      for (const contract of contracts) {
        const ref = `${contract.repo}:${contract.path}`;
        parseQualifiedRef(ref);
        expect(contract.testName.trim().length).toBeGreaterThan(8);
        expect(contract.assertionContract.trim().length).toBeGreaterThan(16);
        expect(`${contract.testName} ${contract.assertionContract}`).not.toMatch(/\b(?:TODO|TBD|placeholder|generic prose)\b/iu);
        expect(row.validationEvidence).toContain(ref);
        if (row.status !== 'implemented' && row.status !== 'inherited-reverified') {
          expect([fixture.terminalContract.gateScript, fixture.finalizationEvidenceContract.path]).toContain(ref);
          if (ref === fixture.finalizationEvidenceContract.path) {
            expect([
              ...fixture.finalizationEvidenceContract.requiredEvidence.map(item => item.requirementId),
              'T-33',
              'INV-26',
            ]).toContain(row.id);
            expect(contract.testName).toMatch(/^Finalization evidence/u);
          } else {
            expect(contract.testName).toMatch(/^(?:Readiness|Independent audit)/u);
          }
        }
      }
    }
  });

  test('enforces true bidirectionality for separate nested and parent changed-file maps', () => {
    expect(fixture.partition1.auditDerivesDiffs).toBe(true);
    expect(fixture.partition1.diffBaselines.nested).toMatch(/^[0-9a-f]{40}$/u);
    expect(fixture.partition1.diffBaselines.parent).toMatch(/^[0-9a-f]{40}$/u);

    for (const repo of ['nested', 'parent'] as const) {
      const map = fixture.partition1.changedFileRequirements[repo];
      const deleted = new Set(fixture.partition1.deletedPaths[repo]);
      for (const [path, declaredIds] of Object.entries(map)) {
        expect(path.length).toBeGreaterThan(0);
        expect(path).not.toMatch(/(?:^|\/)\.\.(?:\/|$)|\*/u);
        expect(new Set(declaredIds).size).toBe(declaredIds.length);
        expect(declaredIds).toEqual(rowIdsForRef(`${repo}:${path}`));
        for (const id of declaredIds) expect(rowsById.has(id)).toBe(true);
        if (repo === 'nested') {
          expect(existsSync(resolve(ROOT, path))).toBe(!deleted.has(path) && !releaseE1RemovedFromProduct.has(path));
        }
      }
    }
    const fullNested = fixture.partition1.fullImplementationChangedFileRequirements.nested;
    expect(Object.keys(fullNested)).toHaveLength(63);
    for (const [path, declaredIds] of Object.entries(fullNested)) {
      expect(declaredIds).toEqual(rowIdsForRef(`nested:${path}`));
    }
    const fullParent = fixture.partition1.fullImplementationChangedFileRequirements.parent;
    expect(Object.keys(fullParent)).toHaveLength(21);
    for (const [path, declaredIds] of Object.entries(fullParent)) {
      expect(declaredIds).toEqual(rowIdsForRef(`parent:${path}`));
    }

    const nestedPartitionFiles = [
      'tests/fixtures/cp061-traceability.json',
      'tests/integration/state-management-transition.test.ts',
      'tests/static/state-management-traceability.test.ts',
    ];
    const parentPartitionFiles = [
      'Artifacts_Agents/tests/cp061/Invoke-Cp061PreSyncAudit.ps1',
      'Artifacts_Agents/tests/cp061/pre-sync-baseline.json',
      'Artifacts_Agents/relay-files/2026-07-16T16-53_report_cp-061-deployment-preflight-manifest.md',
      'Artifacts_Agents/relay-files/2026-07-16T19-55_report_cp-061-partition-1-traceability.md',
    ];
    for (const path of nestedPartitionFiles) {
      expect(fixture.partition1.changedFileRequirements.nested[path]).toBeDefined();
    }
    expect(Object.keys(fixture.partition1.changedFileRequirements.nested)).toEqual(nestedPartitionFiles);
    const partitionDelta = deriveNestedPartition1Delta();
    if (partitionDelta === null) {
      console.log('[SAMS internal-only] tests/static/state-management-traceability.test.ts: Partition-1 file-delta check skipped: '
        + "this clone's history does not hold the CP-061 record or the commit it names");
    } else {
      expect(partitionDelta).toEqual([...nestedPartitionFiles].sort());
      expect([...partitionDelta, 'src/plugin/message.ts'].sort()).not.toEqual([...nestedPartitionFiles].sort());
    }
    expect(Object.keys(fixture.partition1.changedFileRequirements.parent)).toEqual(parentPartitionFiles);
    expect(rowsById.get('T-32')!.status).toBe('implemented');
    expect(rowsById.get('INV-25')!.status).toBe('implemented');
  });

  test('hermetically rejects deployed historical boundary tip/path/ancestry/head drift while allowing descendant corrections', () => {
    const deployedP4 = fixture.acceptedPartitionCommitBoundaries.deployed.partitions[0]!;
    const deployedState: AcceptedDeployedBoundaryRuntimeState = {
      observedBase: deployedP4.base,
      observedTerminal: deployedP4.terminal,
      actualCommits: [...deployedP4.commits],
      actualChangedPaths: [...deployedP4.changedPaths!],
      currentHead: deployedP4.terminal,
      baseAncestorOfTerminal: true,
      headDescendsTerminal: true,
      scopedIndexClean: true,
      scopedWorktreeClean: true,
    };
    expect(validateAcceptedDeployedBoundary(deployedP4, deployedState)).toEqual([]);
    const wrongTip = { ...deployedP4, terminal: deployedP4.base };
    expect(validateAcceptedDeployedBoundary(wrongTip, deployedState)).toContain('wrong-tip');
    expect(validateAcceptedDeployedBoundary(deployedP4, {
      ...deployedState,
      actualChangedPaths: deployedState.actualChangedPaths.slice(1),
    })).toContain('wrong-paths');
    expect(validateAcceptedDeployedBoundary(deployedP4, {
      ...deployedState,
      baseAncestorOfTerminal: false,
    })).toContain('wrong-ancestry');
    expect(validateAcceptedDeployedBoundary(deployedP4, {
      ...deployedState,
      headDescendsTerminal: false,
    })).toContain('current-head-before-tip');
    expect(validateAcceptedDeployedBoundary(deployedP4, {
      ...deployedState,
      scopedWorktreeClean: false,
    })).toEqual([]);

    const deployedFinalScope = fixture.futureDiffScope.externalOwnerScopes.find(scope => scope.owner === 'deployed')!;
    const partitionPaths = deployedP4.changedPaths!;
    const finalOnlyPaths = deployedFinalScope.baselineToFinalPaths.filter(path => !partitionPaths.includes(path)).sort();
    expect(deployedFinalScope.baselineHead).toBe(deployedP4.base);
    expect(deployedFinalScope.baselineToFinalPaths).toHaveLength(31);
    expect(partitionPaths.every(path => deployedFinalScope.baselineToFinalPaths.includes(path))).toBe(true);
    expect(finalOnlyPaths).toEqual([
      'agent/state-updater.md',
      'icm.jsonc',
      'opencode.json',
      'skills/sams-state-update/references/working-model-curation.md',
    ]);
    expect(exactPathSet(partitionPaths, deployedFinalScope.baselineToFinalPaths)).toBe(false);
    expect(rowsById.get('C-12')!.status).toBe('implemented');
    expect(fixture.currentExpectedPreSyncGapIds).not.toContain('C-12');
  });

  test.skipIf(noParent)('preserves CP-064 Rev 2 in Git while allowing the live proposal to evolve outside CP-061 scope', () => {
    expect(fixture.adjacentFollowOns).toHaveLength(1);
    const followOn = fixture.adjacentFollowOns[0]!;
    expect(followOn.logicalId).toBe('CP-064');
    expect(followOn.title).toBe('SAMS Test-Harness Lifecycle Supervision');
    expect(followOn.status).toBe('proposed');
    expect(followOn.disposition).toBe('deferred');
    expect(followOn.implementationApproved).toBe(false);
    expect(followOn.owner).toEqual({
      project: 'state-model',
      subsystem: 'SAMS',
      implementationLead: 'Principal',
      sequence: 'after-CP-061',
      approvalGate: 'explicit-user-approval',
    });
    expect(followOn.introducingCommit).toBe('ac0438fb1b3dc4cb407e7e35dc4d2d7bf1db1239');
    expect(followOn.cpPath).toBe('parent:Artifacts_Agents/proposal/pending/CP-064-sams-test-harness-lifecycle-supervision.md');
    expect(followOn.acceptedCommitBoundary).toEqual({
      id: 'CP-064-adjacent-proposal',
      owner: 'parent',
      base: '70b341b6d364ed0aac377ae7432859fa2a53f484',
      commits: ['baecbfab54ebea23cdd5c26b0dc3002336e3a715'],
      terminal: 'baecbfab54ebea23cdd5c26b0dc3002336e3a715',
      observedCurrentHeadAtAcceptance: 'baecbfab54ebea23cdd5c26b0dc3002336e3a715',
      changedPaths: ['Artifacts_Agents/proposal/pending/CP-064-sams-test-harness-lifecycle-supervision.md'],
      diffMode: 'no-renames',
      currentHeadPolicy: 'terminal-or-descendant',
      requireScopedIndexClean: false,
      requireScopedWorktreeClean: false,
      requirePostTerminalPathStability: false,
      cp061CumulativeParentTerminal: '70b341b6d364ed0aac377ae7432859fa2a53f484',
      scopeSeparation: {
        cp061ImplementationMembership: false,
        cp061RowsGapsMapsMembership: false,
        cp061FinalScopeMembership: false,
        preSyncProjectionMembership: false,
      },
    });
    expect(followOn.acceptedEvidenceBasis.map(item => item.kind)).toEqual([
      'source-and-history',
      'bounded-exact-root-probes',
    ]);
    expect(followOn.acceptedEvidenceBasis.every(item => item.scope.trim().length > 40 && item.establishes.length > 0)).toBe(true);
    expect(followOn.rejectedEvidence).toEqual([{
      source: 'Associate-Kimi broad Temp-root enumeration/counts',
      status: 'rejected',
      reason: "The enumeration violated the user's hard constraint; neither the counts nor conclusions derived from them may support CP-064 or CP-061 claims.",
      maySupportClaims: false,
    }]);
    expect(followOn.disclaimer).toEqual({
      boundRequirementIds: ['T-30', 'INV-23'],
      classification: 'spatial-isolation-only',
      proves: [
        'disposable per-process XDG/HOME/config/project/SAMS/federation/session paths',
        'canonical production-path and reparse rejection',
        'byte-equal candidate configuration copies and pre/post read-only sentinels',
      ],
      doesNotProve: [
        'eventual test-root reclamation',
        'supervisor-crash recovery',
        'power-loss recovery',
        'child-status-preserving cleanup',
      ],
    });
    expect(followOn.nonClaims).toEqual([
      'No claim that every SAMS test artifact is eventually reclaimed.',
      'No claim that cleanup runs after child or supervisor crash.',
      'No claim that cleanup runs during or immediately after power loss.',
      "No claim that the current exit-97 path preserves the child's original status.",
      'No claim about the count, age, or provenance of unknown existing temporary roots.',
    ]);
    expect(followOn.escalationTriggers).toHaveLength(6);

    const expectedSurfaces = [
      'parent:Artifacts_Agents/proposal/pending/CP-064-sams-test-harness-lifecycle-supervision.md',
      'nested:tests/fixtures/cp061-traceability.json',
      'nested:tests/static/state-management-traceability.test.ts',
      'parent:Artifacts_Agents/tests/cp061/Invoke-Cp061PreSyncAudit.ps1',
      'parent:Artifacts_Agents/relay-files/2026-07-16T19-55_report_cp-061-partition-1-traceability.md',
    ];
    expect(followOn.traceabilitySurfaces).toEqual(expectedSurfaces);
    for (const ref of followOn.traceabilitySurfaces) {
      parseQualifiedRef(ref);
      if (ref !== followOn.cpPath) expect(existsSync(localQualifiedPath(ref))).toBe(true);
    }

    const cpRelativePath = parseQualifiedRef(followOn.cpPath).path;
    const adjacentBoundary = followOn.acceptedCommitBoundary;
    const historicalReference = validateHistoricalGitBlobReference(
      adjacentBoundary.terminal,
      adjacentBoundary.changedPaths,
      cpRelativePath,
    );
    const adjacentState: AcceptedAdjacentBoundaryRuntimeState = {
      observedBase: adjacentBoundary.base,
      observedTerminal: gitText(PARENT_ROOT, ['rev-parse', historicalReference.commit]),
      actualCommits: deriveAcceptedCommits(PARENT_ROOT, adjacentBoundary),
      actualChangedPaths: deriveCommittedDelta(PARENT_ROOT, adjacentBoundary.base, adjacentBoundary.terminal),
      currentHead: gitText(PARENT_ROOT, ['rev-parse', 'HEAD']),
      baseAncestorOfTerminal: isAncestor(PARENT_ROOT, adjacentBoundary.base, adjacentBoundary.terminal),
      headDescendsTerminal: isAncestor(PARENT_ROOT, adjacentBoundary.terminal, 'HEAD'),
    };
    expect(validateAcceptedAdjacentBoundary(adjacentBoundary, adjacentState)).toEqual([]);
    // Rev 2's architecture is immutable historical evidence at terminal:path.
    // The live CP path is intentionally not read, tracked, cleanliness-checked, or frozen here.
    const rawCp = gitBlobText(PARENT_ROOT, historicalReference);
    expect(rawCp.endsWith('\n')).toBe(true);
    const cp = normalize(rawCp);
    expect(cp).toMatch(/^# CP-064: SAMS Test-Harness Lifecycle Supervision$/mu);
    expect(cp).toMatch(/^Author: Associate-GPT 2026-07-17T13:56-06:00$/mu);
    expect(cp).toMatch(/^\*\*Revision\*\*: 2$/mu);
    expect(cp).toMatch(/^\*\*Status\*\*: PROPOSED — pending; implementation NOT APPROVED$/mu);
    expect(cp).toContain('D-01 —');
    expect(cp).toContain('§4.10');
    expect(cp).toMatch(/^\*\*Implementation approval\*\*: NOT APPROVED$/mu);
    expect(cp).toMatch(/^\*\*Owner\*\*: `state-model` \/ nested SAMS$/mu);
    expect(cp).not.toMatch(/^\*\*Status\*\*:\s*APPLIED\s*$/mu);

    for (const section of [
      '## 1. Problem Statement',
      '## 2. Relationship to CP-061 and Deferral Decision',
      '## 3. Hard Constraints',
      '## Design Decisions',
      '## 4. Proposed Architecture',
      '## 5. Direct Temporary-Root and Invocation Inventory',
      '## 6. Changes',
      '## 7. Surfaces Enumeration',
      '## 8. Acceptance Test Specification',
      '## 9. Alternatives and Rejections',
      '## 10. Preservation Table',
      '## 11. Implementation Order',
      '## 12. Rollback, Stop Conditions, and Failure Handling',
      '## 13. Approval Boundary and Current Disposition',
    ]) expect(cp).toContain(section);

    for (const requiredArchitecture of [
      'external supervisor',
      'private namespace',
      'owner token',
      'process creation time',
      'executable identity',
      'PID reuse',
      'reparse',
      'hardlink',
      'same-volume quarantine',
      'bounded retry',
      'removal record',
      'identity-safely prove',
      'Child-result and cleanup-result precedence',
      'No broad temporary-root operation',
      'No unknown deletion',
      'Actor-specific liveness is mandatory',
      'inherited authenticated parent-child channel',
      'bootstrap-only mode',
      'durably publish `CHILD_LAUNCHED`',
      'publication/acknowledgement race matrix',
    ]) expect(cp.toLowerCase()).toContain(requiredArchitecture.toLowerCase());

    const designDecisions = cp.match(/(?:^|\n)## Design Decisions\n(?<body>[\s\S]*?)(?=\n---\n\n## 4\. Proposed Architecture)/u)?.groups?.body;
    expect(designDecisions).toBeDefined();
    for (let id = 1; id <= 8; id++) expect(designDecisions).toContain(`D-${String(id).padStart(2, '0')} —`);
    for (const decisionField of ['Approval choice', 'Recommendation', 'Rationale', 'Reversal condition']) {
      expect(designDecisions).toContain(decisionField);
    }
    for (const decisionSubject of [
      'Supervisor architecture',
      'Private namespace',
      'Liveness distinction',
      'Generation identity and handshake',
      'Quarantine and removal records',
      'Exit precedence',
      'Direct invocation',
      'Platform support',
    ]) expect(designDecisions).toContain(decisionSubject);

    expect(cp).toContain('The exact owning supervisor MAY quarantine or remove its own exact root while the supervisor is still live, but only after the child generation is proven dead and every supervisor-side handle that could retain the root is closed.');
    expect(cp).toContain('Any external or next-run reclaimer MUST identity-safely prove both the recorded supervisor generation and the recorded child generation dead before quarantine or deletion.');
    expect(cp).not.toContain('Never delete or quarantine a root while any recorded supervisor or child process generation is live');
    expect(cp).toContain('The child starts blocked in bootstrap-only mode and MUST NOT create or install the mutable layout before acknowledgement.');
    expect(cp).toContain('The supervisor durably publishes `CHILD_LAUNCHED` before sending the acknowledgement.');
    expect(cp).toContain('Timeout, channel loss, mismatch, publication failure, or acknowledgement failure returns a dedicated harness error');

    for (const directRootFile of [
      'tests/core/federation-registry.test.ts',
      'tests/migration/agent-identity-structured-only.test.ts',
      'tests/plugin/index.test.ts',
      'tests/plugin/tools.test.ts',
      'tests/plugin/dev-registry.test.ts',
      'tests/plugin/config.test.ts',
      'tests/write/cross-project.test.ts',
      'tests/plugin/compaction-backend.test.ts',
      'tests/plugin/runtime-readiness.test.ts',
      'tests/plugin/installer.test.ts',
      'tests/read/sams-sql-federation.test.ts',
      'tests/lifecycle/backup.test.ts',
      'tests/integration/state-management-transition.test.ts',
      'tests/integration/agent-identity-retirement.test.ts',
      'tests/integration/agent-identity-cli.test.ts',
    ]) expect(cp).toContain(`\`${directRootFile}\``);
    for (let id = 1; id <= 34; id++) expect(cp).toContain(`| AT-${String(id).padStart(2, '0')} |`);
    expect(cp).toContain('| AT-31 | Child blocked before acknowledgement |');
    expect(cp).toContain('| AT-32 | Spoofed or mismatched child report |');
    expect(cp).toContain('| AT-33 | Handshake timeout/channel loss/publication failure |');
    expect(cp).toContain('| AT-34 | Publication/acknowledgement race matrix |');

    const parentCurrentMap = fixture.partition1.changedFileRequirements.parent;
    const parentFullMap = fixture.partition1.fullImplementationChangedFileRequirements.parent;
    const parentFinalScope = fixture.futureDiffScope.externalOwnerScopes.find(scope => scope.owner === 'parent')!;
    expect(parentCurrentMap[cpRelativePath]).toBeUndefined();
    expect(parentFullMap[cpRelativePath]).toBeUndefined();
    expect(parentFinalScope.baselineToFinalPaths).not.toContain(cpRelativePath);
    expect(rowIdsForRef(followOn.cpPath)).toEqual([]);
    expect(deriveCommittedDelta(
      PARENT_ROOT,
      fixture.partition1.diffBaselines.parent,
      adjacentBoundary.cp061CumulativeParentTerminal,
    )).toEqual(Object.keys(parentFullMap).sort());

    const exactGaps = [
      'C-10', 'C-11', 'C-13', 'C-14', 'C-16', 'C-18', 'C-20',
      'T-14', 'T-15', 'T-16', 'T-22', 'T-23', 'T-24', 'T-25', 'T-28', 'T-31', 'T-33',
      'A-01', 'A-02', 'A-03', 'A-04', 'A-05', 'A-06', 'A-07',
      'INV-03', 'INV-08', 'INV-09', 'INV-10', 'INV-16', 'INV-18', 'INV-19', 'INV-21', 'INV-22', 'INV-24', 'INV-26',
    ];
    expect(fixture.rows).toHaveLength(86);
    expect(fixture.currentExpectedPreSyncGapIds).toEqual(exactGaps);
    expect(fixture.coreRequirementGapIds).toEqual(exactGaps.filter(id => /^[CT]-/u.test(id)));
    expect(rowsById.get('T-30')!.status).toBe('inherited-reverified');
    expect(rowsById.get('INV-23')!.status).toBe('inherited-reverified');
    expect(buildPreSyncProjection(fixture)).toEqual(fixture.preSyncProjection);
    expect(canonicalSha256(fixture.preSyncProjection)).toBe('804b1f2fb077b754996c40e875cf532167f9d2449a491a383949c8be6e45673b');
    expect(JSON.stringify(fixture.preSyncProjection)).not.toContain('CP-064');
    expect(JSON.stringify(fixture.preSyncProjection)).not.toContain('adjacentFollowOns');
    expect(JSON.stringify(fixture.preSyncProjection)).not.toContain('acceptedCommitBoundary');
  });

  test('rejects wrong historical CP-064 Rev 2 boundary tip, path, and ancestry without freezing the live path', () => {
    const boundary = fixture.adjacentFollowOns[0]!.acceptedCommitBoundary;
    const expectedPath = 'Artifacts_Agents/proposal/pending/CP-064-sams-test-harness-lifecycle-supervision.md';
    const validState: AcceptedAdjacentBoundaryRuntimeState = {
      observedBase: boundary.base,
      observedTerminal: boundary.terminal,
      actualCommits: [...boundary.commits],
      actualChangedPaths: [...boundary.changedPaths],
      currentHead: boundary.terminal,
      baseAncestorOfTerminal: true,
      headDescendsTerminal: true,
    };
    expect(validateAcceptedAdjacentBoundary(boundary, validState)).toEqual([]);
    expect(validateAcceptedAdjacentBoundary(
      { ...boundary, terminal: boundary.base },
      validState,
    )).toContain('wrong-tip');
    expect(validateAcceptedAdjacentBoundary(boundary, {
      ...validState,
      actualChangedPaths: ['Artifacts_Agents/proposal/pending/unapproved-extra.md'],
    })).toContain('wrong-paths');
    expect(validateAcceptedAdjacentBoundary(boundary, {
      ...validState,
      baseAncestorOfTerminal: false,
    })).toContain('wrong-ancestry');

    expect(validateHistoricalGitBlobReference(boundary.terminal, boundary.changedPaths, expectedPath)).toEqual({
      commit: boundary.terminal,
      path: expectedPath,
      objectName: `${boundary.terminal}:${expectedPath}`,
    });
    const malformedReferences: Array<[string, string[]]> = [
      [boundary.terminal.toUpperCase(), [expectedPath]],
      [boundary.terminal, []],
      [boundary.terminal, [expectedPath, 'extra.md']],
      [boundary.terminal, ['../CP-064.md']],
      [boundary.terminal, ['C:/CP-064.md']],
      [boundary.terminal, ['proposal:CP-064.md']],
      [boundary.terminal, ['Artifacts_Agents/proposal/pending/*.md']],
      [boundary.terminal, ['Artifacts_Agents//proposal/pending/CP-064.md']],
    ];
    for (const [commit, paths] of malformedReferences) {
      expect(() => validateHistoricalGitBlobReference(commit, paths, expectedPath)).toThrow();
    }
  });

  test('treats heads and Stage2B locks as data while binding the local T-30 test to fixture anchors', () => {
    expect(fixture.authoritative.controllingContractCommit).toMatch(/^[0-9a-f]{40}$/u);
    for (const commit of fixture.authoritative.nestedImplementationCommits) expect(commit).toMatch(/^[0-9a-f]{40}$/u);
    for (const key of ['parent', 'nested', 'deployed', 'testing', 'mirror']) {
      expect(fixture.authoritative.partition1StartHeads[key]).toMatch(/^[0-9a-f]{40}$/u);
    }
    expect(fixture.immutableStage2B.head).toMatch(/^[0-9a-f]{40}$/u);
    expect(fixture.immutableStage2B.compositeSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(fixture.immutableStage2B.head).toBe(fixture.authoritative.partition1StartHeads.testing);
    expect(rowsById.get('T-30')!.status).toBe('inherited-reverified');
    expect(rowsById.get('INV-23')!.status).toBe('inherited-reverified');

    const integration = read(resolve(ROOT, 'tests/integration/state-management-transition.test.ts'));
    expect(integration).toContain('cp061-traceability.json');
    expect(integration).not.toContain(fixture.immutableStage2B.head);
    expect(integration).not.toContain(fixture.immutableStage2B.compositeSha256);
    expect(`${JSON.stringify(fixture)}\n${integration}`).not.toContain('49e84df');
  });

  test('validates managed-asset and historical/absence refs without dereferencing parent or external roots', () => {
    expect(fixture.managedAssetThreeLocationMap.map(item => item.id)).toEqual([
      'state-manager',
      'sams-state-update',
      'sams-schema',
      'fallback-state-update',
      'state-migration',
      'sams-calibrated-sqlite-migration',
      'sams-backup-restore',
      'working-model-curation',
      'acf-compaction',
    ]);
    for (const asset of fixture.managedAssetThreeLocationMap) {
      const canonical = nestedPath(asset.canonical);
      expect(canonical).not.toBeNull();
      expect(existsSync(canonical!)).toBe(!releaseE1RemovedFromProduct.has(parseQualifiedRef(asset.canonical).path));
      expect(parseQualifiedRef(asset.staging).repo).toBe('parent');
      expect(parseQualifiedRef(asset.deployed).repo).toBe('deployed');
    }
    expect(fixture.modelLineException.allowedDifferentLinePrefixes).toEqual(['model:']);
    expect(fixture.openGapExpectations['C-16']!.stagingAbsentManagedAssets).toEqual(['sams-backup-restore']);

    for (const item of fixture.reviewedHistoricalAllowlist) {
      expect(item.allowed.length).toBeGreaterThan(0);
      expect(item.reason.trim().length).toBeGreaterThan(0);
      const local = nestedPath(item.path);
      if (local) expect(existsSync(local)).toBe(!releaseE1RemovedFromProduct.has(parseQualifiedRef(item.path).path));
    }
    for (const ref of fixture.identitySkillAbsence) {
      const local = nestedPath(ref);
      if (local) expect(existsSync(local)).toBe(false);
    }
    expect(read(resolve(ROOT, 'src/plugin/installer.ts'))).not.toContain('sams-agent-identity-migration');
  });

  test('schema-validates the project manifest, target locks, null postimages, and future exact scopes', () => {
    const manifest = fixture.projectManifest;
    expect(manifest.expectedExtantImmediateChildren).toBe(30);
    expect(manifest.admitted).toHaveLength(manifest.expectedAdmitted);
    expect(manifest.excluded).toHaveLength(manifest.expectedExcluded);
    expect(manifest.scopeRecords.map(row => row.name)).toEqual(manifest.admitted.map(row => row.name));

    const scopeByProject = new Map(manifest.scopeRecords.map(row => [row.name, row]));
    const admittedByProject = new Map(manifest.admitted.map(row => [row.name, row]));
    const keys = fixture.projectTargetBaselines.map(record => `${record.project}/${record.targetPath}`);
    expect(fixture.projectTargetBaselines).toHaveLength(26);
    expect(new Set(keys).size).toBe(26);
    for (const record of fixture.projectTargetBaselines) {
      const admitted = admittedByProject.get(record.project)!;
      const scope = scopeByProject.get(record.project)!;
      expect(admitted).toBeDefined();
      expect(scope).toBeDefined();
      expect(admitted.action).not.toBe('preserve-no-cp061-edit-separate-onboarding');
      expect(record.canonicalRepoRoot).toBe(admitted.canonicalRoot);
      expect(record.ownerHead).toMatch(/^[0-9a-f]{40}$/u);
      expect(record.expectedSha256OrState).toMatch(/^(?:[0-9a-f]{64}|ABSENT_EXPECTED)$/u);
      expect(record.commitScopeMember).toBe(true);
      expect(scope.commitScope).toContain(record.targetPath);
      expect(record.approvedFinalSha256).toBeNull();
      expect(record.targetPath).not.toMatch(/(?:^|\/)(?:(?:project-state|project-state-archive|agent-state|working-model|state-archive-index)\.md|\.state|\.sams)(?:\/|$)|\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm))?$/iu);
    }
    const scopedTargets = manifest.scopeRecords.flatMap(row => row.commitScope.map(path => `${row.name}/${path}`)).sort();
    expect([...keys].sort()).toEqual(scopedTargets);
    expect(fixture.futureDiffScope).toMatchObject({
      readinessMode: 'Readiness',
      readinessExecution: {
        readOnly: true,
        stdoutOnly: true,
        writesTrackedReceipt: false,
        finalParentHeadResolution: 'runtime-current-head',
        fixtureEmbeddedFinalParentHash: false,
      },
      nullPostimageDisposition: 'BLOCKED_UNTIL_APPROVED_FINAL_POSTIMAGES',
      parentOwnsStateModelTarget: true,
      requireExactScopedDiffOnly: true,
      requireAllFinalPostimages: true,
      targetTagToFinalParent: {
        tag: 'spec-v0.21.65',
        peeledTargetResolution: 'runtime-git-rev-parse-tag-caret-braces',
        compareTo: 'runtime-current-parent-head',
        requirePeeledCommitEquality: true,
      },
    });
    expect(fixture.futureDiffScope.externalOwnerUniverse).toEqual(['parent', 'nested', 'deployed', 'mirror']);
    expect(validateExternalScopeSchema(fixture.futureDiffScope.externalOwnerScopes)).toEqual([]);
    expect(fixture.futureDiffScope.externalOwnerScopes.map(scope => scope.owner)).toEqual(fixture.futureDiffScope.externalOwnerUniverse);
    const ownerScopes = new Map(fixture.futureDiffScope.externalOwnerScopes.map(scope => [scope.owner, scope]));
    expect(ownerScopes.get('parent')!.baselineHead).toBe('f7e9f1a186bd3466c0332bc3b7752a4788ae1b39');
    expect(ownerScopes.get('parent')!.baselineToFinalPaths).toHaveLength(38);
    expect(ownerScopes.get('parent')!.baselineToFinalPaths).toContain('AGENTS.md');
    expect(ownerScopes.get('parent')!.baselineToFinalPaths).toContain('Artifacts_Agents/proposal/pending/CP-061-sams-only-state-management-transition.md');
    expect(ownerScopes.get('parent')!.baselineToFinalPaths).toContain('Artifacts_Agents/proposal/archived/CP-061-sams-only-state-management-transition.md');
    expect(ownerScopes.get('parent')!.baselineToFinalPaths).toContain('Artifacts_Agents/tests/cp061/finalization-evidence.json');
    for (const artifact of fixture.finalizationEvidenceContract.evidenceArtifactUniverse) {
      expect(ownerScopes.get('parent')!.baselineToFinalPaths).toContain(parseQualifiedRef(artifact.path).path);
    }
    expect(ownerScopes.get('nested')!.baselineHead).toBe(fixture.partition1.diffBaselines.nested);
    expect(ownerScopes.get('nested')!.baselineToFinalPaths).toEqual(Object.keys(fixture.partition1.fullImplementationChangedFileRequirements.nested));
    const deployedInventoryPaths = fixture.activeSurfaceInventory
      .filter(item => item.ref.startsWith('deployed:') && !item.surfaceKind.includes('expected-absent'))
      .map(item => parseQualifiedRef(item.ref).path);
    expect(ownerScopes.get('deployed')!.baselineToFinalPaths).toEqual(deployedInventoryPaths);
    expect(ownerScopes.get('mirror')!.baselineToFinalPaths).toHaveLength(64);
    expect(ownerScopes.get('mirror')!.baselineToFinalPaths).toContain('refresh-from-production.ps1');
    expect(ownerScopes.get('mirror')!.baselineToFinalPaths).toContain('config/AGENTS.md');

    const expectedProjectScopes = manifest.scopeRecords
      .filter(scope => scope.commitScope.length > 0 && scope.name !== 'state-model')
      .map(scope => scope.name);
    expect(fixture.futureDiffScope.projectRepoScopes).toHaveLength(19);
    expect(fixture.futureDiffScope.projectRepoScopes.map(scope => scope.project)).toEqual(expectedProjectScopes);
    expect(fixture.futureDiffScope.projectRepoScopes.some(scope => scope.project === 'state-model')).toBe(false);
    for (const repoScope of fixture.futureDiffScope.projectRepoScopes) {
      const manifestScope = scopeByProject.get(repoScope.project)!;
      const targets = fixture.projectTargetBaselines.filter(record => record.project === repoScope.project);
      expect(repoScope.canonicalRepoRoot).toBe(admittedByProject.get(repoScope.project)!.canonicalRoot);
      expect(repoScope.originalOwnerBaseline).toMatch(/^[0-9a-f]{40}$/u);
      expect(new Set(targets.map(record => record.ownerHead))).toEqual(new Set([repoScope.originalOwnerBaseline]));
      expect(repoScope.tipPaths).toEqual(manifestScope.commitScope);
      expect([...targets.map(record => record.targetPath)].sort()).toEqual([...repoScope.tipPaths].sort());
    }
    const contextTarget = fixture.projectTargetBaselines.find(record => record.project === 'context-management')!;
    const contextScope = scopeByProject.get('context-management')!;
    const contextFutureScope = fixture.futureDiffScope.projectRepoScopes.find(scope => scope.project === 'context-management')!;
    expect(contextScope.gitOwnership).toBe(`self@${contextTarget.ownerHead}`);
    expect(contextFutureScope.originalOwnerBaseline).toBe(contextTarget.ownerHead);
    expect(contextTarget.normalizedTextPreservation).toEqual({
      heading: '## ICM Change Proposal Naming',
      exactNormalizedLineCount: 4,
      normalization: 'UTF-8 text normalized to LF before comparison',
      bomAndLineEndingByteIdentityRequired: false,
      required: true,
    });
    expect(contextScope.dirtyDisposition).toContain(contextTarget.normalizedTextPreservation!.heading);
    expect(contextScope.dirtyDisposition).toContain('BOM and line-ending byte identity are not required');
    expect(fixture.projectTargetBaselines.filter(record => record.normalizedTextPreservation)).toEqual([contextTarget]);
    expect(JSON.stringify(fixture)).not.toContain('approvedFinalCommit');
    // The preserved project's root is a private workspace path, so the record's value is checked by its digest.
    const preserved = fixture.primaryLitigationPreservation;
    expect(createHash('sha256').update(preserved.canonicalRoot, 'utf8').digest('hex'))
      .toBe('ff31650eeb722d6bb1aa48c178d7c65ca3a05bcce46529e88ef6527e4ae1403e');
    expect(preserved).toEqual({
      canonicalRoot: preserved.canonicalRoot,
      disposition: 'preserve-no-cp061-edit-separate-onboarding',
      populationOwner: 'parent-audit',
      safeBaselineInventory: null,
      nestedDereferenceAllowed: false,
    });
    const preservedProject = preserved.canonicalRoot.split('/').at(-1);
    expect(fixture.projectTargetBaselines.some(record => record.project === preservedProject)).toBe(false);
  });

  test('makes PreSync immutable and requires concrete pre-final-commit evidence independently of row status', () => {
    expect(fixture.preSyncEvidenceContract).toEqual({
      path: 'parent:Artifacts_Agents/tests/cp061/pre-sync-baseline.json',
      phase: 'PreSync',
      role: 'immutable-pre-sync-evidence-only',
      immutableAfterPreSyncPass: true,
      readinessAccess: 'read-only',
      readinessMayRewrite: false,
      terminalReceipt: false,
      projectionField: 'preSyncProjection',
      projectionDigestField: 'immutableProjectionSha256',
      projectionCanonicalization: 'RFC8785',
      readinessMustMatchStoredProjectionDigest: true,
      successfulReceiptNonOverwritable: true,
      replacementAuthority: 'none',
      replacementForbiddenRegardlessOfScriptOrFixtureHashes: true,
    });
    const contract = fixture.finalizationEvidenceContract;
    expect(contract.path).toBe('parent:Artifacts_Agents/tests/cp061/finalization-evidence.json');
    expect(contract.currentState).toBe('ABSENT_EXPECTED');
    expect(contract.createdBeforeFinalParentCommit).toBe(true);
    expect(contract.immutableAfterFinalParentCommit).toBe(true);
    expect(contract.statusPromotionInsufficient).toBe(true);
    expect(contract.schema.requiredRecordFields).toEqual(['requirementId', 'evidenceId', 'evidencePath', 'payload', 'evidenceSha256']);
    expect(contract.requiredEvidence.map(item => item.requirementId)).toEqual([
      'T-14', 'T-15', 'T-16', 'T-18', 'A-01', 'A-02', 'A-03', 'A-04', 'A-05', 'A-06', 'A-07',
    ]);
    expect(new Set(contract.requiredEvidence.map(item => item.evidenceId)).size).toBe(11);
    expect(new Set(contract.requiredEvidence.map(item => item.evidencePath)).size).toBe(11);
    expect(contract.evidenceArtifactUniverse).toHaveLength(11);
    expect(new Set(contract.evidenceArtifactUniverse.map(item => item.artifactId)).size).toBe(11);
    expect(new Set(contract.evidenceArtifactUniverse.map(item => item.path)).size).toBe(11);
    for (const item of contract.requiredEvidence) {
      expect(item.evidenceId).toMatch(new RegExp(contract.schema.evidenceIdPattern, 'u'));
      expect(item.evidencePath).toStartWith(`${contract.path}#/evidence/${item.requirementId}/payload`);
      expect(rowsById.get(item.requirementId)!.implementationFiles).toContain(contract.path);
      expect(rowsById.get(item.requirementId)!.validationEvidence).toContain(contract.path);
      expect(item.requiredAssertionIds.length).toBeGreaterThan(1);
      expect(item.requiredArtifactIds).toHaveLength(1);
      expect(contract.evidenceArtifactUniverse.find(artifact => artifact.artifactId === item.requiredArtifactIds[0])?.requirementId).toBe(item.requirementId);
      expect(item.requiredPayloadFields).toEqual(item.kind === 'execution' ? ['executedChecks', 'commands'] : ['reviewedArtifacts', 'reviewScope']);
    }
    const artifacts: EvidenceArtifact[] = contract.evidenceArtifactUniverse.map((item, index) => {
      const evidence = contract.requiredEvidence.find(required => required.requirementId === item.requirementId)!;
      const groundedAssertions = evidence.requiredAssertionIds.map(assertionId => ({
        assertionId,
        passed: true,
        detail: `${assertionId} is grounded in actual artifact content`,
      }));
      const parsed: Record<string, unknown> = item.kind === 'execution'
        ? {
            version: 1, kind: item.kind, artifactId: item.artifactId, requirementId: item.requirementId, verdict: 'PASS',
            commands: [`bun test cp061 evidence ${index + 1}`], executedChecks: [`executed required check ${index + 1}`],
            assertions: groundedAssertions,
            timestamp: '2026-07-17T12:00:00Z', producer: { actorType: 'agent', actorId: `producer-${index + 1}` },
          }
        : {
            version: 1, kind: item.kind, artifactId: item.artifactId, requirementId: item.requirementId, verdict: 'PASS',
            reviewedArtifacts: [`reviewed exact artifact ${index + 1}`], reviewScope: [`independent audit scope ${index + 1}`],
            findings: [`Substantive independent audit finding ${index + 1}`],
            assertions: groundedAssertions,
            timestamp: '2026-07-17T12:00:00Z', producer: { actorType: 'agent', actorId: `producer-${index + 1}` },
          };
      return { ...item, bytes: canonicalize(parsed), parsed, symlink: false };
    });
    const concrete: FinalizationEvidenceRecord[] = contract.requiredEvidence.map((item, index) => {
      const requiredArtifacts = item.requiredArtifactIds.map(artifactId => artifacts.find(artifact => artifact.artifactId === artifactId)!);
      const payload: EvidencePayload = {
        version: contract.payloadSchema.version,
        kind: item.kind,
        requirementId: item.requirementId,
        evidenceType: item.evidenceType,
        verdict: 'PASS',
        ...(item.kind === 'execution'
          ? { executedChecks: [`executed required check ${index + 1}`], commands: [`bun test cp061 evidence ${index + 1}`] }
          : { reviewedArtifacts: [`reviewed exact artifact ${index + 1}`], reviewScope: [`independent audit scope ${index + 1}`] }),
        artifactHashes: requiredArtifacts.map(artifact => ({
          artifactId: artifact.artifactId,
          artifactPath: artifact.path,
          sha256: createHash('sha256').update(artifact.bytes, 'utf8').digest('hex'),
        })),
        assertionResults: item.requiredAssertionIds.map(assertionId => ({
          assertionId,
          passed: true,
          detail: `${assertionId} was independently established`,
          artifactIds: [...item.requiredArtifactIds],
        })),
        timestamp: '2026-07-17T12:00:00Z',
        auditor: { actorType: 'agent', actorId: `auditor-${index + 1}` },
      };
      return { requirementId: item.requirementId, evidenceId: item.evidenceId, evidencePath: item.evidencePath, payload, evidenceSha256: canonicalSha256(payload) };
    });
    expect(validateFinalizationEvidence(concrete, fixture.rows, artifacts)).toEqual([]);
    expect(canonicalSha256({ b: 2, a: 1 })).toBe(canonicalSha256({ a: 1, b: 2 }));

    const promoted = fixture.rows.map(row => row.id === 'T-14' ? { ...row, status: 'implemented' as Status } : row);
    expect(validateFinalizationEvidence([], promoted, artifacts)).toContain('missing-concrete-evidence:T-14');

    const nullPayload = concrete.map((record, index) => index === 0 ? { ...record, payload: null, evidenceSha256: '0'.repeat(64) } : record);
    expect(validateFinalizationEvidence(nullPayload, fixture.rows, artifacts)).toContain('missing-substantive-payload:T-14');
    const emptyPayload = concrete.map((record, index) => index === 0
      ? { ...record, payload: {} as EvidencePayload, evidenceSha256: canonicalSha256({}) }
      : record);
    expect(validateFinalizationEvidence(emptyPayload, fixture.rows, artifacts)).toContain('missing-substantive-payload:T-14');
    const placeholderPayload = structuredClone(concrete);
    placeholderPayload[0]!.payload!.commands = ['TODO'];
    placeholderPayload[0]!.evidenceSha256 = canonicalSha256(placeholderPayload[0]!.payload);
    expect(validateFinalizationEvidence(placeholderPayload, fixture.rows, artifacts)).toContain('placeholder-payload-value:T-14');
    const inadequateButCorrectlyHashed = structuredClone(concrete);
    inadequateButCorrectlyHashed[0]!.payload!.verdict = 'FAIL';
    inadequateButCorrectlyHashed[0]!.payload!.artifactHashes = [];
    inadequateButCorrectlyHashed[0]!.evidenceSha256 = canonicalSha256(inadequateButCorrectlyHashed[0]!.payload);
    const inadequateErrors = validateFinalizationEvidence(inadequateButCorrectlyHashed, fixture.rows, artifacts);
    expect(inadequateErrors).toContain('wrong-verdict:T-14');
    expect(inadequateErrors).toContain('missing-artifact-hashes:T-14');
    const wrongKind = structuredClone(concrete);
    wrongKind[0]!.payload!.kind = 'independent-audit';
    wrongKind[0]!.evidenceSha256 = canonicalSha256(wrongKind[0]!.payload);
    expect(validateFinalizationEvidence(wrongKind, fixture.rows, artifacts)).toContain('wrong-payload-kind:T-14');
    const missingCommandSource = structuredClone(concrete);
    missingCommandSource[0]!.payload!.commands = [];
    missingCommandSource[0]!.evidenceSha256 = canonicalSha256(missingCommandSource[0]!.payload);
    expect(validateFinalizationEvidence(missingCommandSource, fixture.rows, artifacts)).toContain('missing-source-field:T-14:commands');
    const missingReviewSource = structuredClone(concrete);
    missingReviewSource[4]!.payload!.reviewScope = [];
    missingReviewSource[4]!.evidenceSha256 = canonicalSha256(missingReviewSource[4]!.payload);
    expect(validateFinalizationEvidence(missingReviewSource, fixture.rows, artifacts)).toContain('missing-source-field:A-01:reviewScope');
    const missingAssertions = structuredClone(concrete);
    missingAssertions[0]!.payload!.assertionResults = [];
    missingAssertions[0]!.evidenceSha256 = canonicalSha256(missingAssertions[0]!.payload);
    expect(validateFinalizationEvidence(missingAssertions, fixture.rows, artifacts)).toContain('missing-assertions:T-14');
    const hashMismatch = structuredClone(concrete);
    hashMismatch[0]!.evidenceSha256 = 'f'.repeat(64);
    expect(validateFinalizationEvidence(hashMismatch, fixture.rows, artifacts)).toContain('payload-hash-mismatch:T-14');
    expect(validateFinalizationEvidence([...concrete, structuredClone(concrete[0]!)], fixture.rows, artifacts)).toEqual(expect.arrayContaining([
      'duplicate-evidence-requirement', 'duplicate-evidence-id', 'duplicate-evidence-path',
    ]));

    const fabricatedPath = structuredClone(concrete);
    fabricatedPath[0]!.payload!.artifactHashes[0]!.artifactPath = 'parent:Artifacts_Agents/tests/cp061/evidence/fabricated.json';
    fabricatedPath[0]!.evidenceSha256 = canonicalSha256(fabricatedPath[0]!.payload);
    expect(validateFinalizationEvidence(fabricatedPath, fixture.rows, artifacts)).toContain('fabricated-artifact-path:T-14:artifact-t14-closeout-rehearsal');
    const fabricatedHash = structuredClone(concrete);
    fabricatedHash[0]!.payload!.artifactHashes[0]!.sha256 = 'f'.repeat(64);
    fabricatedHash[0]!.evidenceSha256 = canonicalSha256(fabricatedHash[0]!.payload);
    expect(validateFinalizationEvidence(fabricatedHash, fixture.rows, artifacts)).toContain('fabricated-artifact-hash:T-14:artifact-t14-closeout-rehearsal');
    const vacuous = structuredClone(concrete);
    vacuous[0]!.payload!.commands = ['run'];
    vacuous[4]!.payload!.reviewScope = ['x'];
    vacuous[0]!.payload!.assertionResults[0]!.detail = 'ok';
    vacuous[0]!.evidenceSha256 = canonicalSha256(vacuous[0]!.payload);
    vacuous[4]!.evidenceSha256 = canonicalSha256(vacuous[4]!.payload);
    expect(validateFinalizationEvidence(vacuous, fixture.rows, artifacts)).toEqual(expect.arrayContaining([
      'missing-source-field:T-14:commands', 'missing-source-field:A-01:reviewScope',
      `failed-or-empty-assertion:T-14:${concrete[0]!.payload!.assertionResults[0]!.assertionId}`,
    ]));
    const noArtifactLink = structuredClone(concrete);
    noArtifactLink[0]!.payload!.assertionResults[0]!.artifactIds = [];
    noArtifactLink[0]!.evidenceSha256 = canonicalSha256(noArtifactLink[0]!.payload);
    expect(validateFinalizationEvidence(noArtifactLink, fixture.rows, artifacts)).toContain(
      `assertion-missing-verified-artifact:T-14:${noArtifactLink[0]!.payload!.assertionResults[0]!.assertionId}`,
    );
    const mismatchedArtifact = structuredClone(artifacts);
    mismatchedArtifact[0]!.parsed.requirementId = 'T-15';
    mismatchedArtifact[0]!.bytes = canonicalize(mismatchedArtifact[0]!.parsed);
    expect(validateFinalizationEvidence(concrete, fixture.rows, mismatchedArtifact)).toContain('artifact-content-mismatch:artifact-t14-closeout-rehearsal');
    const unsafeArtifact = structuredClone(artifacts);
    unsafeArtifact[0]!.path = 'parent:Artifacts_Agents/tests/cp061/evidence/../.env.secret';
    expect(validateFinalizationEvidence(concrete, fixture.rows, unsafeArtifact)).toContain('unsafe-artifact-path:artifact-t14-closeout-rehearsal');
    const linkedArtifact = structuredClone(artifacts);
    linkedArtifact[0]!.symlink = true;
    expect(validateFinalizationEvidence(concrete, fixture.rows, linkedArtifact)).toContain('symlink-artifact:artifact-t14-closeout-rehearsal');
    const malformedArtifact = structuredClone(artifacts);
    malformedArtifact[0]!.bytes = '{not-json';
    expect(validateFinalizationEvidence(concrete, fixture.rows, malformedArtifact)).toContain('invalid-artifact-json:artifact-t14-closeout-rehearsal');
  });

  test('binds immutable PreSync sources through an RFC8785 projection digest and rejects continuity mutation', () => {
    expect(buildPreSyncProjection(fixture)).toEqual(fixture.preSyncProjection);
    expect(fixture.preSyncProjectionContract).toMatchObject({
      projectionField: 'preSyncProjection',
      canonicalization: 'RFC8785',
      digestAlgorithm: 'SHA-256',
      receiptPath: fixture.preSyncEvidenceContract.path,
      receiptDigestField: 'immutableProjectionSha256',
      preSyncStoresDigestOnce: true,
      projectionImmutableAfterPreSyncPass: true,
      readinessRecomputesCurrentProjectionDigest: true,
      readinessRequiresStoredDigestEquality: true,
      sourceAgreementRequired: true,
      cpLifecycleSelectionDoesNotMutateProjection: true,
    });
    const serialized = JSON.stringify(fixture.preSyncProjection);
    for (const excluded of ['approvedFinalSha256', 'currentExpectedPreSyncGapIds', 'coreRequirementGapIds', 'closeoutContract', 'terminalContract']) {
      expect(serialized).not.toContain(excluded);
    }

    const storedReceiptDigest = canonicalSha256(fixture.preSyncProjection);
    expect(storedReceiptDigest).toBe('804b1f2fb077b754996c40e875cf532167f9d2449a491a383949c8be6e45673b');
    expect(JSON.stringify(fixture.preSyncProjection)).not.toContain('acceptedPartitionCommitBoundaries');
    // The stored PreSync receipt is evidence in the private parent; only this comparison needs it.
    if (!noParent) {
      const receiptBytes = readFileSync(localQualifiedPath(fixture.preSyncEvidenceContract.path));
      expect(createHash('sha256').update(receiptBytes).digest('hex')).toBe('02a69cf627b65d58ceda5f497f92f449dae53bbc7553b1279fca067b1b4af2c4');
      const receipt = JSON.parse(receiptBytes.toString('utf8')) as { immutableProjectionSha256: string };
      expect(receipt.immutableProjectionSha256).toBe(storedReceiptDigest);
    }
    expect((fixture.preSyncProjection.activeSurfaceScannerBinding as Record<string, unknown>)).toEqual(buildActiveSurfaceScannerBinding(fixture));
    expect((fixture.preSyncProjection.activeSurfaceScannerBinding as Record<string, unknown>).surfaceCount).toBe(117);
    expect((fixture.preSyncProjection.authority as Record<string, unknown>).cpLifecycle).toEqual(fixture.authoritative.cpLifecycle);
    expect(selectCpLifecycleSource(fixture.preSyncProjection, 'PreSync')).toBe(fixture.authoritative.cpLifecycle.pendingPath);
    expect(canonicalSha256(fixture.preSyncProjection)).toBe(storedReceiptDigest);
    expect(selectCpLifecycleSource(fixture.preSyncProjection, 'Readiness')).toBe(fixture.authoritative.cpLifecycle.archivedAppliedPath);
    expect(canonicalSha256(fixture.preSyncProjection)).toBe(storedReceiptDigest);
    const projectionOnlyMutation = structuredClone(fixture.preSyncProjection);
    (projectionOnlyMutation.scopePathBinding as Record<string, unknown>).projectRepoScopeCount = 18;
    expect(projectionOnlyMutation).not.toEqual(buildPreSyncProjection(fixture));
    expect(canonicalSha256(projectionOnlyMutation)).not.toBe(storedReceiptDigest);

    const sourceAndProjectionMutation = structuredClone(fixture);
    sourceAndProjectionMutation.projectTargetBaselines[0]!.expectedSha256OrState = 'f'.repeat(64);
    sourceAndProjectionMutation.preSyncProjection = buildPreSyncProjection(sourceAndProjectionMutation);
    expect(sourceAndProjectionMutation.preSyncProjection).toEqual(buildPreSyncProjection(sourceAndProjectionMutation));
    expect(canonicalSha256(sourceAndProjectionMutation.preSyncProjection)).not.toBe(storedReceiptDigest);

    const coordinatedSurfaceRemoval = structuredClone(fixture);
    coordinatedSurfaceRemoval.activeSurfaceInventory = coordinatedSurfaceRemoval.activeSurfaceInventory
      .filter(item => item.ref !== 'nested:src/plugin/lifecycle-authority.ts');
    coordinatedSurfaceRemoval.preSyncProjection = buildPreSyncProjection(coordinatedSurfaceRemoval);
    expect(coordinatedSurfaceRemoval.preSyncProjection).toEqual(buildPreSyncProjection(coordinatedSurfaceRemoval));
    expect(canonicalSha256(coordinatedSurfaceRemoval.preSyncProjection)).not.toBe(storedReceiptDigest);

    const coordinatedFindingMutation = structuredClone(fixture);
    coordinatedFindingMutation.expectedFindingOwnership['runtime-lifecycle']!.expectedFinding += ' mutated';
    coordinatedFindingMutation.preSyncProjection = buildPreSyncProjection(coordinatedFindingMutation);
    expect(canonicalSha256(coordinatedFindingMutation.preSyncProjection)).not.toBe(storedReceiptDigest);

    const coordinatedOwnershipContractMutation = structuredClone(fixture);
    coordinatedOwnershipContractMutation.activeSurfaceOwnershipContract.linksImmutableAcrossModes = false;
    coordinatedOwnershipContractMutation.preSyncProjection = buildPreSyncProjection(coordinatedOwnershipContractMutation);
    expect(canonicalSha256(coordinatedOwnershipContractMutation.preSyncProjection)).not.toBe(storedReceiptDigest);
  });

  test('rejects missing/duplicate owners, uncommitted nested scope, and non-ancestor runtime state', () => {
    const scopes = fixture.futureDiffScope.externalOwnerScopes;
    expect(validateExternalScopeSchema(scopes.filter(scope => scope.owner !== 'mirror'))).toContain('missing-external-owner:mirror');
    expect(validateExternalScopeSchema([...scopes, { ...scopes[0]! }])).toContain('duplicate-external-owner');

    const validRuntime = fixture.futureDiffScope.externalOwnerUniverse.map(owner => ({
      owner,
      committed: true,
      baselineAncestorOfHead: true,
      scopedIndexClean: true,
      scopedWorktreeClean: true,
    }));
    expect(validateRuntimeScopes(validRuntime)).toEqual([]);
    expect(validateRuntimeScopes(validRuntime.map(state => state.owner === 'nested' ? { ...state, committed: false } : state)))
      .toContain('uncommitted-scope:nested');
    expect(validateRuntimeScopes(validRuntime.map(state => state.owner === 'parent' ? { ...state, baselineAncestorOfHead: false } : state)))
      .toContain('non-ancestor:parent');
  });

  test('accepts an unrelated compatible descendant before the CP tip and rejects wrong tip paths or ancestry', () => {
    expect(fixture.futureDiffScope.projectTipCommitRequirements).toEqual({
      runtimeHeadResolution: 'runtime-current-head',
      runtimeHeadRole: 'cp061-target-tip-commit',
      tipParentRelation: 'original-owner-baseline-is-ancestor-of-HEAD^',
      tipCommitRequired: true,
      tipDiffCommand: 'git show --format= --no-renames --name-only HEAD',
      tipDiffMustExactlyEqualManifestCommitScope: true,
      targetPostimageRequired: true,
      requireScopedIndexClean: true,
      requireScopedWorktreeClean: true,
    });
    const scope = fixture.futureDiffScope.projectRepoScopes.find(item => item.project === 'testing')!;
    const compatibleDescendantBeforeTip: ProjectTipRuntimeState = {
      baselineAncestorOfTipParent: true,
      tipParentIsOriginalBaseline: false,
      tipPaths: [...scope.tipPaths],
      targetPostimagesPresent: true,
      scopedIndexClean: true,
      scopedWorktreeClean: true,
    };
    expect(validateProjectTip(scope, compatibleDescendantBeforeTip)).toEqual([]);
    expect(validateProjectTip(scope, { ...compatibleDescendantBeforeTip, tipPaths: ['AGENTS.md', 'unrelated.md'] }))
      .toContain('wrong-tip-paths:testing');
    expect(validateProjectTip(scope, { ...compatibleDescendantBeforeTip, baselineAncestorOfTipParent: false }))
      .toContain('tip-parent-not-descendant:testing');
    expect(validateProjectTip(scope, { ...compatibleDescendantBeforeTip, targetPostimagesPresent: false }))
      .toContain('missing-target-postimage:testing');
    expect(validateProjectTip(scope, { ...compatibleDescendantBeforeTip, scopedWorktreeClean: false }))
      .toContain('dirty-project-worktree:testing');
  });

  test('keeps status truth, dynamic gap ledgers, and pre-terminal sequencing coherent', () => {
    const computedGaps = fixture.rows
      .filter(row => row.status === 'split-live-gate' || row.status === 'deferred-pre-sync')
      .map(row => row.id);
    expect(computedGaps).toHaveLength(35);
    expect(fixture.currentExpectedPreSyncGapIds).toEqual(computedGaps);
    expect(fixture.coreRequirementGapIds).toEqual(computedGaps.filter(id => /^[CT]-/u.test(id)));
    for (const id of ['C-13', 'C-18', 'C-20', 'INV-21', 'INV-22']) {
      expect(rowsById.get(id)!.status).toBe('split-live-gate');
    }
    expect(rowsById.get('T-30')!.status).toBe('inherited-reverified');
    expect(rowsById.get('INV-23')!.status).toBe('inherited-reverified');
    expect(rowsById.get('T-33')!.closure.gate).toContain('READY_FOR_FINAL_STATE_UPDATE');
    expect(rowsById.get('T-33')!.closure.gate).not.toContain('update executes');
    expect(rowsById.get('INV-26')!.closure.gate).toContain('closes before');

    expect(fixture.terminalContract).toEqual({
      gateScript: 'parent:Artifacts_Agents/tests/cp061/Invoke-Cp061PreSyncAudit.ps1',
      preSyncEvidence: 'parent:Artifacts_Agents/tests/cp061/pre-sync-baseline.json',
      preSyncEvidenceImmutable: true,
      finalizationEvidence: 'parent:Artifacts_Agents/tests/cp061/finalization-evidence.json',
      readinessMode: 'Readiness',
      readinessSignal: 'READY_FOR_FINAL_STATE_UPDATE',
      readinessReadOnly: true,
      readinessStdoutOnly: true,
      readinessWritesReceipt: false,
      runtimeFinalParentHead: 'current HEAD',
      peeledTag: 'spec-v0.21.65^{}',
      requireRuntimeHeadEqualsPeeledTag: true,
      fixtureEmbedsFinalParentHash: false,
      stateManagerReturnIsTerminalEvidence: true,
      fixtureFrozenBeforeFinalUpdate: true,
      postTerminalProhibited: ['fixture-edit', 'file-write', 'config-write', 'SPEC-write', 'archive-move', 'commit', 'tag'],
    });
    expect(fixture.closeoutContract.finalGreen).toBe(false);
    expect(fixture.closeoutContract.authorizedLiveStateUpdates).toBe(1);
    expect(fixture.closeoutContract.terminalImmutability).toContain('state-manager return is terminal evidence');
  });

  test('retains fresh-no-markdown and exact focused C-01/C-02/C-11/T-33 surfaces', () => {
    expect(read(resolve(ROOT, 'tests/host/v2/release-m.test.ts')))
      .toContain('AGENTS.md alone does not adopt or create markdown state');
    expect(read(resolve(ROOT, 'src/prompts/system-instructions/onboarding.md')))
      .toContain('Do not create markdown state for an explicitly fresh project');
    expect(rowsById.get('C-02')!.reverseGovernedFiles)
      .toContain('nested:src/templates/skills/sams-state-update/SKILL.md');
    expect(rowsById.get('C-11')!.implementationFiles).toContain('deployed:command/project-state-evolve.md');
    expect(rowsById.get('T-33')!.implementationFiles).toContain('parent:Artifacts_Agents/SPEC-SAMS.md');
  });
});

describe.skipIf(noParent)('CP-061 canonical-to-staging synchronization contract', () => {
  const profiles = [
    { alias: 'gpt-6.2-sol', model: 'openai/gpt-6.2-sol', variant: 'xhigh' },
    { alias: 'gpt-6.1-sol', model: 'openai/gpt-6.1-sol', variant: 'xhigh' },
    { alias: 'opus-5-5', model: 'anthropic/opus-5-5', variant: 'high' },
  ];
  test('four system layers and the surviving managed assets are byte-identical in staging', () => {
    for (const layer of ['base', 'state-update', 'setup', 'onboarding']) {
      const canonical = resolve(ROOT, 'src', 'prompts', 'system-instructions', `${layer}.md`);
      const staging = resolve(PARENT_ROOT, 'sams-opencode-config', 'system-instructions', `${layer}.md`);
      expect(existsSync(canonical)).toBe(true);
      expect(existsSync(staging)).toBe(true);
      expect(Buffer.compare(readFileSync(canonical), readFileSync(staging))).toBe(0);
      if (layer === 'base' || layer === 'state-update') expect(read(canonical)).not.toContain('Emit this normal');
    }

    expect(fixture.managedAssetThreeLocationMap).toHaveLength(9);
    for (const asset of fixture.managedAssetThreeLocationMap) {
      expect(asset.canonical.startsWith('nested:')).toBe(true);
      expect(asset.staging.startsWith('parent:')).toBe(true);
      const canonical = localQualifiedPath(asset.canonical);
      const staging = localQualifiedPath(asset.staging);
      if (asset.id === 'acf-compaction') {
        expect(existsSync(canonical)).toBe(false); // native compaction no longer uses this v1 asset
        continue;
      }
      expect(existsSync(canonical)).toBe(true);
      expect(existsSync(staging)).toBe(true);
      expect(Buffer.compare(readFileSync(canonical), readFileSync(staging))).toBe(0);
    }

    const manager = fixture.managedAssetThreeLocationMap.find(asset => asset.id === 'state-manager');
    expect(manager).toBeDefined();
    for (const ref of [manager!.canonical, manager!.staging]) {
      expect(matter(read(localQualifiedPath(ref))).data.model_profiles).toEqual(profiles);
    }

    const localIdentitySkillRefs = fixture.identitySkillAbsence.filter(
      ref => ref.startsWith('nested:') || ref.startsWith('parent:'),
    );
    expect(localIdentitySkillRefs).toHaveLength(2);
    for (const ref of localIdentitySkillRefs) expect(existsSync(localQualifiedPath(ref))).toBe(false);
  });

  test('corrected source and staging assets preserve live fallback and assessment guidance', () => {
    const correctedIds = ['state-manager', 'fallback-state-update', 'sams-schema'];
    const corrected = correctedIds.map(id => fixture.managedAssetThreeLocationMap.find(asset => asset.id === id));
    expect(corrected.every(Boolean)).toBe(true);
    for (const asset of corrected) {
      const canonicalPath = localQualifiedPath(asset!.canonical);
      const stagingPath = localQualifiedPath(asset!.staging);
      const canonical = read(canonicalPath);
      const staging = read(stagingPath);
      expect(staging).toBe(canonical);
      if (asset!.id === 'state-manager') {
        expect(matter(canonical).data.model_profiles).toEqual(profiles);
        expect(matter(staging).data.model_profiles).toEqual(profiles);
        expect(canonical).toContain('before any markdown preflight, access, or persistence, you MUST load `/fallback-state-update`');
      }
    }

    const fallback = read(localQualifiedPath(corrected[1]!.canonical));
    expect(fallback).toContain('Apply changes through the available, authorized file-editing capability; never use Git checkout or restore as the writer.');
    expect(fallback).not.toContain('mcp_edit');

    const historicalStateUpdate = read(resolve(ROOT, 'src/templates/skills/sams-state-update/SKILL.md'));
    const historicalSchema = read(resolve(ROOT, 'src/templates/skills/sams-schema/SKILL.md'));
    // CP-068 C-14/C-15 (changes 9 and 13) delete both role-derivation tables and the
    // state-updater historical mapping outright. Responsibility now splits by surface:
    // a caller REPORTS the role its framework assigns; State-Manager decides admission.
    for (const body of [historicalStateUpdate, historicalSchema]) {
      expect(body).not.toMatch(/Historical-only mapping:/u);
      expect(body).not.toContain('**Role derivation**');
      expect(body).not.toContain('state-updater');
      expect(body).not.toContain('principal-partner');
    }

    // Caller surface reports the assessed agent's framework role, and carries neither the
    // storage vocabulary (single-homed at /sams-schema) nor any prohibition phrasing.
    expect(historicalStateUpdate).toContain('agent_role: "<role your framework assigns to the assessed agent>"');
    expect(historicalStateUpdate).toContain('Describe the assignment itself in `task_type` and `task_description`.');
    const callerRoleLine = historicalStateUpdate
      .split('\n')
      .find(line => line.includes('agent_role: "<role your framework assigns'))!;
    for (const vocabulary of ['principal', 'associate', 'assistant', 'state-manager', 'acf-explorer']) {
      expect(callerRoleLine).not.toContain(vocabulary);
    }
    for (const prohibition of ['never', 'Never', 'must not', 'MUST NOT', 'do not', 'Do not']) {
      expect(callerRoleLine).not.toContain(prohibition);
    }

    // The bounded vocabulary and its nullability keep their single home in the schema skill.
    expect(historicalSchema).toContain('`principal`, `partner`, `associate`, `assistant`, `state-manager`, `acf-explorer` (nullable)');

    // Pattern 9 is the current home of assessment identity and role handling.
    expect(historicalSchema).toContain('source `agent_id` from the session and delegation record');
    expect(historicalSchema).toContain('set `agent_role` to a framework-established role when the vocabulary in the `session_agents` table above admits it and omit it otherwise');
    for (const ref of fixture.identitySkillAbsence) {
      const parsed = parseQualifiedRef(ref);
      if (parsed.repo === 'nested' || parsed.repo === 'parent') expect(existsSync(localQualifiedPath(ref))).toBe(false);
    }
  });

  test('staging operator documents state the adoption, migration, and fallback authority boundaries', () => {
    const stagingRoot = resolve(PARENT_ROOT, 'sams-opencode-config');
    const installation = read(resolve(stagingRoot, 'installation.md'));
    const initialMigration = read(resolve(stagingRoot, 'initial-migration.md'));
    const rollback = read(resolve(stagingRoot, 'rollback.md'));
    const stateManagement = read(resolve(stagingRoot, 'AGENTS-sections', 'state-management.md'));
    const activeOperatorDocs = [installation, initialMigration, rollback, stateManagement].join('\n');

    for (const content of [installation, initialMigration, rollback, stateManagement]) {
      expect(content).toMatch(/exact `migration_status='adopted'`/iu);
      expect(content).toContain('`state_source` is compatibility metadata only');
      expect(content).toMatch(/state-manager is (?:[^.\n]+ and )?(?:the )?sole markdown-state writer/iu);
    }

    expect(installation).toMatch(/four dynamically delivered system layers/iu);
    for (const layer of ['Base', 'State-update', 'Setup', 'Onboarding']) expect(installation).toContain(layer);
    expect(installation).toContain('skills/sams-backup-restore/SKILL.md');
    expect(installation).toContain('skills/sams-state-update/references/working-model-curation.md');
    expect(installation).toContain('CP-039 write-tool restrictions apply whether `hook_enabled` is `true` or `false`');
    expect(installation).toContain('Do not recreate the retired agent or its permissions');
    expect(installation).toContain('`state_manager_definition: "external"`'); // Still used by native registration.

    expect(initialMigration).toContain('State Transition Hold');
    expect(initialMigration).toContain('PASS — adopted validation succeeds');
    expect(initialMigration).toContain('FAIL — governed status write available');
    expect(initialMigration).toContain('FAIL — governed status write unavailable');
    expect(initialMigration).toContain('Do not create markdown state for a confirmed fresh project with no legacy source');
    expect(initialMigration).toContain('CP-060 Rev12 is complete and `APPLIED`');

    for (const mode of ['`markdown_legacy`', '`markdown_emergency`', '`explicit_dual_write`']) {
      expect(rollback).toContain(mode);
      expect(stateManagement).toContain(mode);
    }
    expect(rollback).toContain('Missing SAMS injection alone is not fallback authority');
    expect(rollback).toContain('Exceptional authority ambiguity fails closed');
    expect(rollback).toContain('CP-039 write-tool restrictions remain enforced when `hook_enabled=false`');

    expect(stateManagement).toMatch(/Adopted projects/iu);
    expect(stateManagement).toMatch(/Unmigrated projects/iu);
    expect(stateManagement).toMatch(/Confirmed fresh projects/iu);
    expect(stateManagement).toContain('## State Management — Pre-SAMS');
    expect(stateManagement).toContain('State updates go through `state-manager` using `markdown_legacy`');
    expect(stateManagement).toContain('Only manifest-listed project paths may be transformed');
    expect(stateManagement).toContain('State Transition Hold');
    expect(stateManagement).toContain('Milestone 3 owns project-cohort transformation');
    expect(activeOperatorDocs).not.toMatch(/staging-only partition|Later authorized retirement|remains discoverable/iu);

    expect(activeOperatorDocs).not.toMatch(/(?:^|\n)\s*(?:[-*]|\d+\.)?\s*(?:task|use|invoke) (?:the )?State-Updater\b|via state-updater/iu);
    expect(activeOperatorDocs).not.toMatch(/fallback activates automatically/iu);
    expect(activeOperatorDocs).not.toMatch(/state_source\s*=\s*['"](?:markdown|sams)['"]/iu);
    expect(activeOperatorDocs).not.toContain('Which system is the source of truth');
    expect(activeOperatorDocs).not.toMatch(/resume using `?project-state\.md`? for state management/iu);
    expect(activeOperatorDocs).not.toMatch(/continue state management via markdown files/iu);
    expect(activeOperatorDocs).not.toMatch(/^\s*git add\s+(?:-A|\.|\*)\s*$/gimu);
  });
});
