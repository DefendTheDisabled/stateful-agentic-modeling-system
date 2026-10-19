/**
 * CP-060 private deterministic semantic executor.
 *
 * This module is deliberately not re-exported by the package or plugin. It has
 * one migration ID, one authority layout, one closed action compiler, and one
 * direct-core call universe. It is not a generic migration framework.
 */

import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  AGENT_IDENTITY_MIGRATION_ID,
  AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION,
  AGENT_IDENTITY_REPRESENTATIVE,
  APPROVED_AGENT_IDENTITY_PROJECTS,
  AgentIdentityValidationError,
  Cp060LogicalInventorySchema,
  RunnerSourceManifestSchema,
  SemanticAttemptEvidenceArtifactSchema,
  SemanticAttemptSchema,
  SemanticActionResultSchema,
  SemanticResultsSchema,
  captureCp060LogicalInventory,
  captureCp060StableFileIdentity,
  captureRunnerSourceManifest,
  cp060UpdateChangedFields,
  cp060AttemptEvidenceBasename,
  compileSemanticExecutionInput,
  cp060ExecutingSourceRoot,
  cp060SemanticAbsenceGuardCount,
  inspectCp060SupersedeRecoveryState,
  parseFrozenMarkdownBaseline,
  parseDocumentaryContractManifest,
  parseRunnerSourceManifest,
  parseSemanticExecutionInput,
  parseSemanticPlan,
  parseSnapshotsManifest,
  parseStructuredPlan,
  parseTargetsManifest,
  preflightSemanticPlanDatabases,
  readCp060SemanticBarrier,
  readCp060SemanticEntry,
  cp060SupersedeRetirementFields,
  historicalCp060Contract,
  Cp060HistoricalContractError,
  readCp060AttemptEvidenceDirectory,
  serializeDeterministicJson,
  serializeSemanticResults,
  sha256ExactBytes,
  verifySemanticDatabase,
  verifyCp060ActionLiveEffect,
  verifyCp060ExactProjectDelta,
  verifyStructuredProject,
  verifyFullStructuredProject,
  writeExactArtifactAtomically,
} from './agent-identity.js';
import type {
  ApprovedAgentIdentityProject,
  CompiledCoreCall,
  CompiledSemanticAction,
  ExactJsonArtifact,
  RunnerSourceManifest,
  DocumentaryContractManifest,
  SemanticAction,
  SemanticActionResult,
  SemanticEntryExpectation,
  SemanticExecutionInput,
  SemanticPlan,
  SemanticResults,
  SemanticAttempt,
  SnapshotsManifest,
  StructuredPlan,
  StructuredProjectPlan,
  TargetsManifest,
} from './agent-identity.js';
import {
  closeExactSnapshotConnection,
  inspectOpenDatabaseForExactSnapshot,
  openExistingDatabaseForExactSnapshot,
  openExistingDatabaseReadOnlyForVerification,
  validateExistingRegularFileRealpath,
} from './exact-snapshot.js';
import type { ExactSnapshotConnection } from './exact-snapshot.js';

const EXECUTOR_KIND = 'cp060-deterministic-migration-runner' as const;

class SupersededMetadataIncompleteError extends AgentIdentityValidationError {
  constructor(message: string, readonly result: SemanticActionResult, options?: ErrorOptions) {
    super(message, options);
  }
}

interface LoadedAuthority {
  runDir: string;
  plan: ExactJsonArtifact<StructuredPlan>;
  semanticPlan: ExactJsonArtifact<SemanticPlan>;
  targets: ExactJsonArtifact<TargetsManifest>;
  snapshotsSha256: string;
  snapshots: ExactJsonArtifact<SnapshotsManifest>;
  packet: ExactJsonArtifact<SemanticExecutionInput>;
  runnerSource: ExactJsonArtifact<RunnerSourceManifest>;
  documentaryContract: ExactJsonArtifact<DocumentaryContractManifest>;
}

export interface ExecuteCp060SemanticOptions {
  runDir: string;
  approvedStructuredPlanSha256: string;
  approvedSemanticPlanSha256: string;
}

export interface ExecuteCp060FreshSemanticOptions extends ExecuteCp060SemanticOptions {
  beforeAction: (actionId: string) => void | Promise<void>;
}

export interface Cp060RepresentativeSemanticReport {
  migration_id: typeof AGENT_IDENTITY_MIGRATION_ID;
  executor_kind: typeof EXECUTOR_KIND;
  project_name: typeof AGENT_IDENTITY_REPRESENTATIVE;
  candidate_source_sha256: string;
  semantic_plan_sha256: string;
  semantic_execution_input_sha256: string;
  structured_plan_sha256: string;
  target_file_identity: StructuredProjectPlan['source_file_identity'];
  started_at: string;
  completed_at: string;
  strict_close_verified: true;
  action_results_sha256: string;
  action_results: SemanticActionResult[];
  status: 'PASS';
}

function readRequiredBytes(path: string, label: string): Uint8Array {
  if (!existsSync(path)) throw new AgentIdentityValidationError(`Missing ${label}: ${path}`);
  return readFileSync(validateExistingRegularFileRealpath(path));
}

function assertDigest(actual: string, expected: string, label: string): void {
  if (!/^[0-9a-f]{64}$/u.test(expected) || actual !== expected) {
    throw new AgentIdentityValidationError(`${label} digest mismatch`);
  }
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function assertNoForbiddenExecutionKeys(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoForbiddenExecutionKeys(item, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (['target_project', 'federationDb', 'federation_db', 'sessionContext', 'currentProjectId', 'sql', 'recovery_input'].includes(key)) {
      throw new AgentIdentityValidationError(`Forbidden executor field ${path}.${key}`);
    }
    assertNoForbiddenExecutionKeys(child, `${path}.${key}`);
  }
}

function loadAuthority(options: ExecuteCp060SemanticOptions): LoadedAuthority {
  if ((process.env.SAMS_DEBUG ?? '').length > 0) {
    throw new AgentIdentityValidationError('CP-060 semantic execution requires SAMS_DEBUG to be empty');
  }
  const runDir = realpathSync(resolve(options.runDir));
  const plan = parseStructuredPlan(readRequiredBytes(join(runDir, 'plan.json'), 'plan.json'));
  assertDigest(plan.sha256, options.approvedStructuredPlanSha256, 'approved structured plan');
  const semanticPlanBytes = readRequiredBytes(join(runDir, 'semantic-plan.json'), 'semantic-plan.json');
  const runnerSourceBytes = readRequiredBytes(join(runDir, 'runner-source.json'), 'runner-source.json');
  // CP-stm-091 C7.6: a run prepared under an older contract stops here, before strict parsing, with its recorded
  // revision; the two bytes it reads are first bound to the approved structured plan and semantic-plan digests.
  assertDigest(sha256ExactBytes(semanticPlanBytes), plan.value.semantic_plan_sha256, 'plan/semantic plan bytes');
  assertDigest(sha256ExactBytes(semanticPlanBytes), options.approvedSemanticPlanSha256, 'approved semantic plan bytes');
  assertDigest(sha256ExactBytes(runnerSourceBytes), plan.value.runner_source_sha256, 'plan/runner source bytes');
  const historical = historicalCp060Contract(semanticPlanBytes, runnerSourceBytes);
  if (historical) throw new Cp060HistoricalContractError(historical);
  const semanticPlan = parseSemanticPlan(semanticPlanBytes);
  assertDigest(semanticPlan.sha256, options.approvedSemanticPlanSha256, 'approved semantic plan');
  const targets = parseTargetsManifest(readRequiredBytes(join(runDir, 'targets.json'), 'targets.json'));
  const snapshotsBytes = readRequiredBytes(join(runDir, 'snapshots.json'), 'snapshots.json');
  const snapshots = parseSnapshotsManifest(snapshotsBytes);
  const packet = parseSemanticExecutionInput(
    readRequiredBytes(join(runDir, 'semantic-execution-input.json'), 'semantic-execution-input.json'),
  );
  const runnerSource = parseRunnerSourceManifest(readRequiredBytes(join(runDir, 'runner-source.json'), 'runner-source.json'));
  const documentaryContract = parseDocumentaryContractManifest(
    readRequiredBytes(join(runDir, 'documentary-contract.json'), 'documentary-contract.json'),
  );
  parseFrozenMarkdownBaseline(
    readRequiredBytes(join(runDir, 'frozen-markdown-baseline.json'), 'frozen-markdown-baseline.json'),
  );

  const bindings: Array<[string, string, string]> = [
    [plan.value.semantic_plan_sha256, semanticPlan.sha256, 'plan/semantic plan'],
    [plan.value.semantic_execution_input_sha256, packet.sha256, 'plan/semantic packet'],
    [plan.value.runner_source_sha256, runnerSource.sha256, 'plan/runner source'],
    [plan.value.targets_sha256, targets.sha256, 'plan/targets'],
    [plan.value.snapshots_sha256, snapshots.sha256, 'plan/snapshots'],
    [plan.value.documentary_contract_sha256, documentaryContract.sha256, 'plan/documentary contract'],
    [packet.value.semantic_plan_sha256, semanticPlan.sha256, 'packet/semantic plan'],
    [packet.value.targets_sha256, targets.sha256, 'packet/targets'],
    [packet.value.snapshots_sha256, snapshots.sha256, 'packet/snapshots'],
    [packet.value.runner_source_sha256, runnerSource.sha256, 'packet/runner source'],
  ];
  for (const [actual, expected, label] of bindings) assertDigest(actual, expected, label);
  if (plan.value.migration_id !== AGENT_IDENTITY_MIGRATION_ID || packet.value.migration_id !== AGENT_IDENTITY_MIGRATION_ID) {
    throw new AgentIdentityValidationError('CP-060 executor received the wrong migration ID');
  }
  assertNoForbiddenExecutionKeys(packet.value);
  const representativeClonePath = packet.value.ordered_actions.find(
    action => action.project_name === AGENT_IDENTITY_REPRESENTATIVE,
  )?.execution_scope.representative_clone_path ?? undefined;
  if (!representativeClonePath || comparablePath(representativeClonePath) !== comparablePath(packet.value.representative_clone_authority.path)) {
    throw new AgentIdentityValidationError('semantic packet representative clone path authority mismatch');
  }
  const recompiled = compileSemanticExecutionInput({
    semanticPlanBytes: semanticPlan.bytes,
    approvedSemanticPlanSha256: semanticPlan.sha256,
    targetsBytes: targets.bytes,
    snapshotsBytes: snapshots.bytes,
    runnerSourceBytes: runnerSource.bytes,
    preSemanticInventories: packet.value.pre_semantic_inventories,
    representativeClonePath,
    representativeCloneFileIdentity: packet.value.representative_clone_authority.file_identity,
  });
  if (!Buffer.from(recompiled.bytes).equals(Buffer.from(packet.bytes))) {
    throw new AgentIdentityValidationError('semantic packet is not the exact deterministic recompilation of approved authority');
  }
  return {
    runDir,
    plan,
    semanticPlan,
    targets,
    snapshotsSha256: snapshots.sha256,
    snapshots,
    packet,
    runnerSource,
    documentaryContract,
  };
}

function validateCurrentRunnerSource(authority: LoadedAuthority, allowCandidate: boolean): void {
  const manifest = RunnerSourceManifestSchema.parse(authority.runnerSource.value);
  if (!allowCandidate && (manifest.authority_kind !== 'committed' || manifest.dirty)) {
    throw new AgentIdentityValidationError('production semantic execution requires committed clean runner source authority');
  }
  if (comparablePath(manifest.source_root) !== comparablePath(cp060ExecutingSourceRoot())) {
    throw new AgentIdentityValidationError('runner source manifest root differs from the actually executing module root');
  }
  const observed = captureRunnerSourceManifest({
    gitExecutable: manifest.git_executable_path,
    expectedGitExecutableSha256: manifest.git_executable_sha256,
    externalAuthoritySha256: manifest.external_authority_sha256,
    allowCandidate,
  });
  if (JSON.stringify(observed.value) !== JSON.stringify(manifest)) {
    throw new AgentIdentityValidationError('runner source revision or exact file hashes changed after prepare');
  }
}

function queryGet<T>(db: Database, sql: string, ...params: Array<string | number | null>): T | null {
  const statement = db.prepare<T, Array<string | number | null>>(sql);
  try {
    return statement.get(...params);
  } finally {
    statement.finalize();
  }
}

function queryAll<T>(db: Database, sql: string, ...params: Array<string | number | null>): T[] {
  const statement = db.prepare<T, Array<string | number | null>>(sql);
  try {
    return statement.all(...params);
  } finally {
    statement.finalize();
  }
}

function stableSqlValue(value: unknown): unknown {
  if (typeof value === 'bigint') return { bigint: value.toString() };
  if (value instanceof Uint8Array) return { blob_hex: Buffer.from(value).toString('hex') };
  return value;
}

function stableRowsHash(rows: readonly Record<string, unknown>[]): string {
  const hash = createHash('sha256');
  for (const row of rows) {
    const normalized = Object.fromEntries(
      Object.keys(row).sort().map(key => [key, stableSqlValue(row[key])]),
    );
    hash.update(JSON.stringify(normalized));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function tableRowsHash(db: Database, sql: string, ...params: Array<string | number | null>): string {
  return stableRowsHash(queryAll<Record<string, unknown>>(db, sql, ...params));
}

const ACTION_MUTABLE_INVENTORY_NAMES = new Set([
  'state_entries', 'state_entries_fts', 'state_entries_fts_data', 'state_entries_fts_idx',
  'state_entries_fts_docsize', 'state_entries_fts_config', 'state_history',
  'write_audit_log', 'state_lineage', 'project_meta',
  'sqlite_sequence',
  'state_entries_fts_update', 'state_entries_fts_vocab',
]);

interface ImmediateGuard {
  barrier: ReturnType<typeof readCp060SemanticBarrier>;
  unrelated_inventory_sha256: string;
  unrelated_inventory: ReturnType<typeof captureCp060LogicalInventory>['tables'];
  unaffected_state_entries_sha256: string;
  stable_project_meta_sha256: string;
  existing_history_sha256: string;
  existing_audit_sha256: string;
  existing_lineage_sha256: string;
  vec_sha256: string;
  federation_sha256: string;
}

function affectedEntryIds(action: SemanticAction): Set<string> {
  if (action.disposition === 'SUPERSEDE') return new Set([action.expected_before.entry_id, action.expected_successor_entry_id]);
  if (action.disposition === 'BOOTSTRAP') return new Set([action.candidate_key]);
  if (action.expected_before) return new Set([action.expected_before.entry_id]);
  return new Set(action.absence_entry_id ? [action.absence_entry_id] : []);
}

function federationInventorySha256(path: string): string {
  const connection = openExistingDatabaseReadOnlyForVerification({ path, kind: 'federation' });
  try {
    return sha256ExactBytes(serializeDeterministicJson(captureCp060LogicalInventory({
      db: connection.db,
      databaseKind: 'federation',
    })));
  } finally {
    closeExactSnapshotConnection(connection);
  }
}

function captureImmediateGuard(input: {
  db: Database;
  compiled: CompiledSemanticAction;
  plan: SemanticPlan;
  federationPath: string;
}): ImmediateGuard {
  const action = input.compiled.authority;
  const barrier = readCp060SemanticBarrier(input.db, {
    project_name: action.project_name,
    project_uuid: action.project_uuid,
    db_path: input.compiled.canonical_db_path,
  });
  const inventory = captureCp060LogicalInventory({
    db: input.db,
    databaseKind: 'project',
    projectName: action.project_name,
    projectUuid: action.project_uuid,
  });
  const unrelated = inventory.tables.filter(table => !ACTION_MUTABLE_INVENTORY_NAMES.has(table.name));
  const affected = affectedEntryIds(action);
  const unaffectedRows = queryAll<Record<string, unknown>>(input.db, 'SELECT * FROM state_entries ORDER BY id')
    .filter(row => !affected.has(String(row.entry_id)));
  let vecSha = 'absent';
  try { vecSha = tableRowsHash(input.db, 'SELECT * FROM vec_state_entries ORDER BY rowid'); } catch { /* optional vec0 */ }
  return {
    barrier,
    unrelated_inventory_sha256: sha256ExactBytes(serializeDeterministicJson(unrelated)),
    unrelated_inventory: unrelated,
    unaffected_state_entries_sha256: stableRowsHash(unaffectedRows),
    stable_project_meta_sha256: tableRowsHash(
      input.db,
      "SELECT * FROM project_meta WHERE key NOT IN ('entry_sequence','backup_change_counter') ORDER BY key",
    ),
    existing_history_sha256: tableRowsHash(input.db, 'SELECT * FROM state_history WHERE id <= ? ORDER BY id', barrier.state_history_max_id),
    existing_audit_sha256: tableRowsHash(input.db, 'SELECT * FROM write_audit_log WHERE id <= ? ORDER BY id', barrier.write_audit_log_max_id),
    existing_lineage_sha256: tableRowsHash(input.db, 'SELECT * FROM state_lineage WHERE id <= ? ORDER BY id', barrier.state_lineage_max_id),
    vec_sha256: vecSha,
    federation_sha256: federationInventorySha256(input.federationPath),
  };
}

function assertImmediateGuard(input: {
  db: Database;
  compiled: CompiledSemanticAction;
  plan: SemanticPlan;
  before: ImmediateGuard;
  expected: CompiledSemanticAction['expected_stable_effects'];
  federationPath: string;
}): void {
  const after = captureImmediateGuard({
    db: input.db,
    compiled: input.compiled,
    plan: input.plan,
    federationPath: input.federationPath,
  });
  const violations: string[] = [];
  if (after.unrelated_inventory_sha256 !== input.before.unrelated_inventory_sha256) {
    const beforeMap = new Map(input.before.unrelated_inventory.map(item => [item.name, item]));
    const changed = after.unrelated_inventory.filter(item => JSON.stringify(item) !== JSON.stringify(beforeMap.get(item.name))).map(item => item.name);
    violations.push(`unrelated inventory changed: ${changed.join(',')}`);
  }
  for (const key of [
    'unaffected_state_entries_sha256', 'stable_project_meta_sha256',
    'vec_sha256', 'federation_sha256',
  ] as const) {
    if (after[key] !== input.before[key]) violations.push(`${key} changed`);
  }
  const expected = input.expected;
  if (tableRowsHash(input.db, 'SELECT * FROM state_history WHERE id <= ? ORDER BY id', input.before.barrier.state_history_max_id) !== input.before.existing_history_sha256) violations.push('pre-existing state_history changed');
  if (tableRowsHash(input.db, 'SELECT * FROM write_audit_log WHERE id <= ? ORDER BY id', input.before.barrier.write_audit_log_max_id) !== input.before.existing_audit_sha256) violations.push('pre-existing write_audit_log changed');
  if (tableRowsHash(input.db, 'SELECT * FROM state_lineage WHERE id <= ? ORDER BY id', input.before.barrier.state_lineage_max_id) !== input.before.existing_lineage_sha256) violations.push('pre-existing state_lineage changed');
  if (after.barrier.state_entries_max_id - input.before.barrier.state_entries_max_id !== expected.state_entries_delta) violations.push('state_entries delta mismatch');
  if (after.barrier.state_history_max_id - input.before.barrier.state_history_max_id !== expected.state_history_delta) violations.push('state_history delta mismatch');
  if (after.barrier.write_audit_log_max_id - input.before.barrier.write_audit_log_max_id !== expected.write_audit_log_delta) violations.push('write_audit_log delta mismatch');
  if (after.barrier.state_lineage_max_id - input.before.barrier.state_lineage_max_id !== expected.state_lineage_delta) violations.push('state_lineage delta mismatch');
  if (after.barrier.project_entry_sequence - input.before.barrier.project_entry_sequence !== expected.entry_sequence_delta) violations.push('entry_sequence delta mismatch');
  if (after.barrier.project_backup_change_counter - input.before.barrier.project_backup_change_counter !== expected.backup_change_counter_delta) violations.push('backup_change_counter delta mismatch');
  if (violations.length) throw new AgentIdentityValidationError(`${input.compiled.action_id}: immediate effect gate failed: ${violations.join('; ')}`);
}

function cstTimestamp(): string {
  const shifted = new Date(Date.now() - 6 * 60 * 60 * 1_000).toISOString().replace('Z', '');
  return `${shifted}-06:00`;
}

function processStartTimestamp(): string {
  const started = Date.now() - Math.max(0, Math.round(performance.now()));
  const shifted = new Date(started - 6 * 60 * 60 * 1_000).toISOString().replace('Z', '');
  return `${shifted}-06:00`;
}

function exactEntry(entry: SemanticEntryExpectation | null, expected: SemanticEntryExpectation | null): boolean {
  const canonical = (value: unknown): unknown => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => [key, canonical(child)]))
      : value;
  return JSON.stringify(canonical(entry)) === JSON.stringify(canonical(expected));
}

function idsForEntries(
  db: Database,
  table: 'state_history' | 'write_audit_log',
  barrier: number,
  entryIds: readonly string[],
): number[] {
  if (entryIds.length === 0) return [];
  const key = table === 'state_history' ? 'state_entry_id' : 'target_state_entry_id';
  const placeholders = entryIds.map(() => '?').join(', ');
  return queryAll<{ id: number }>(
    db,
    `SELECT evidence.id FROM ${table} evidence
      JOIN state_entries entry ON entry.id = evidence.${key}
      WHERE evidence.id > ? AND entry.entry_id IN (${placeholders})
      ORDER BY evidence.id`,
    barrier,
    ...entryIds,
  ).map(row => Number(row.id));
}

function lineageForEntries(
  db: Database,
  barrier: number,
  predecessorEntryId: string,
  successorEntryId: string,
): { id: number; predecessor_entry_id: string; successor_entry_id: string; exists: true } {
  const rows = queryAll<{ id: number }>(
    db,
    `SELECT lineage.id FROM state_lineage lineage
      JOIN state_entries predecessor ON predecessor.id = lineage.source_state_entry_id
      JOIN state_entries successor ON successor.id = lineage.synthesized_state_entry_id
      WHERE lineage.id > ? AND predecessor.entry_id = ? AND successor.entry_id = ?
      ORDER BY lineage.id`,
    barrier,
    predecessorEntryId,
    successorEntryId,
  );
  if (rows.length !== 1) throw new AgentIdentityValidationError('SUPERSEDE did not produce exactly one plan-bound lineage row');
  return {
    id: Number(rows[0]!.id),
    predecessor_entry_id: predecessorEntryId,
    successor_entry_id: successorEntryId,
    exists: true,
  };
}

export async function closeCp060SemanticConnectionStrict(connection: ExactSnapshotConnection): Promise<void> {
  const failures: string[] = [];
  if (connection.db.inTransaction) failures.push('connection remained in a transaction');
  const db = connection.db as Database & { clearQueryCache?: () => void };
  if (typeof db.clearQueryCache !== 'function') {
    failures.push('Bun query-cache clear adapter is unavailable');
  } else {
    try { db.clearQueryCache(); } catch (error) {
      failures.push(`query-cache clear failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try { Bun.gc(true); } catch (error) {
    failures.push(`forced GC failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try { await Bun.sleep(0); } catch (error) {
    failures.push(`event-loop yield failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Close is unconditional and last. closeExactSnapshotConnection uses
  // Database.close(true), which surfaces unresolved handles.
  try { closeExactSnapshotConnection(connection); } catch (error) {
    failures.push(`close(true) failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (failures.length > 0) {
    throw new AgentIdentityValidationError(`CP-060 strict lifecycle failure: ${failures.join('; ')}`);
  }
}

type GovernedCore = typeof import('../write/tools.js');

function jsonSafeRecord(value: unknown): Record<string, unknown> {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .map(([key, child]) => [key, normalize(child)]));
    }
    return item;
  };
  return normalize(value) as Record<string, unknown>;
}

async function invokeCore(
  db: Database,
  call: CompiledCoreCall,
  core: GovernedCore,
): Promise<Record<string, unknown>> {
  if ('target_project' in call.input) {
    throw new AgentIdentityValidationError('compiled core input contains forbidden target_project');
  }
  if (call.symbol === 'updateEntry') {
    const output = await core.updateEntry(db, call.input, null, undefined, undefined);
    return jsonSafeRecord(output);
  }
  if (call.symbol === 'supersedeEntry') {
    const input = {
      ...call.input,
      title: call.input.title ?? undefined,
    };
    const output = await core.supersedeEntry(db, input, null, undefined, undefined, undefined);
    // CP-stm-084 B3 expands the public core report, not CP-060's frozen receipt format.
    // Preserve the historical verifier and the four original values at this serializer.
    const metadata = output.successor_metadata;
    return jsonSafeRecord({ ...output, successor_metadata: metadata ? {
      type: metadata.type,
      injection_priority: metadata.injection_priority,
      foundational: metadata.foundational,
      preserve_until: metadata.preserve_until,
    } : undefined });
  }
  const input = {
    ...call.input,
    title: call.input.title ?? undefined,
  };
  const output = await core.writeEntry(db, input, null, undefined, undefined, undefined);
  return jsonSafeRecord(output);
}

async function recordCoreCall(
  db: Database,
  call: CompiledCoreCall,
  core: GovernedCore,
): Promise<SemanticActionResult['core_calls'][number]> {
  const startedAt = cstTimestamp();
  const started = performance.now();
  try {
    const output = await invokeCore(db, call, core);
    return {
      ordinal: call.ordinal, symbol: call.symbol, started_at: startedAt,
      completed_at: cstTimestamp(), monotonic_duration_ms: Math.max(0, performance.now() - started),
      output, error: null,
    };
  } catch (error) {
    return {
      ordinal: call.ordinal, symbol: call.symbol, started_at: startedAt,
      completed_at: cstTimestamp(), monotonic_duration_ms: Math.max(0, performance.now() - started),
      output: {}, error: error instanceof Error ? error.message : String(error),
    };
  }
}

function buildSupersededMetadataIncompleteResult(input: {
  db: Database;
  compiled: CompiledSemanticAction;
  plan: SemanticPlan;
  calls: SemanticActionResult['core_calls'];
  startedAt: string;
  started: number;
}): SemanticActionResult {
  const action = input.compiled.authority;
  if (action.disposition !== 'SUPERSEDE') {
    throw new AgentIdentityValidationError('metadata-incomplete result builder requires SUPERSEDE authority');
  }
  const barrier = input.plan.semantic_barriers.find(item => item.project_name === action.project_name)!;
  const inspection = inspectCp060SupersedeRecoveryState(input.db, input.plan, action, barrier);
  if (inspection.state !== 'METADATA_INCOMPLETE') {
    throw new AgentIdentityValidationError(
      `${action.action_id}: post-follow-up state is NOT_RECOVERABLE: ${inspection.violations.join('; ')}`,
    );
  }
  const predecessor = readCp060SemanticEntry(input.db, action.expected_before.entry_id)!;
  const successor = readCp060SemanticEntry(input.db, action.expected_successor_entry_id)!;
  const entryIds = [action.expected_before.entry_id, action.expected_successor_entry_id];
  const result = SemanticActionResultSchema.parse({
    action_id: action.action_id,
    project_name: action.project_name,
    project_uuid: action.project_uuid,
    target_db_path: input.compiled.canonical_db_path,
    disposition: 'SUPERSEDE',
    before: action.expected_before,
    predecessor_after: predecessor,
    successor_after: successor,
    successor_entry_id: action.expected_successor_entry_id,
    lineage: lineageForEntries(input.db, barrier.state_lineage_max_id, action.expected_before.entry_id, action.expected_successor_entry_id),
    follow_up_complete: false,
    history_ids: idsForEntries(input.db, 'state_history', barrier.state_history_max_id, entryIds),
    audit_ids: idsForEntries(input.db, 'write_audit_log', barrier.write_audit_log_max_id, entryIds),
    core_calls: input.calls,
    started_at: input.startedAt,
    completed_at: cstTimestamp(),
    monotonic_duration_ms: Math.max(0, performance.now() - input.started),
    terminal_outcome: 'SUPERSEDED_METADATA_INCOMPLETE',
  });
  const violations = verifyCp060ActionLiveEffect({ db: input.db, plan: input.plan, compiled: input.compiled, result });
  if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
  return result;
}

async function executeAction(input: {
  db: Database;
  compiled: CompiledSemanticAction;
  plan: SemanticPlan;
  core: GovernedCore;
  federationPath: string;
  capturedCalls?: SemanticActionResult['core_calls'];
}): Promise<SemanticActionResult> {
  const { db, compiled, plan, core } = input;
  const action = compiled.authority;
  const barrier = plan.semantic_barriers.find(item => item.project_name === action.project_name)!;
  const startedAt = cstTimestamp();
  const started = performance.now();
  const calls: SemanticActionResult['core_calls'] = input.capturedCalls ?? [];
  let recovered = false;

  if (action.disposition === 'UPDATE') {
    const changedFields = cp060UpdateChangedFields(action);
    const current = readCp060SemanticEntry(db, action.expected_before.entry_id);
    if (exactEntry(current, action.expected_after)) {
      recovered = true;
    } else if (exactEntry(current, action.expected_before)) {
      const guard = captureImmediateGuard({ db, compiled, plan, federationPath: input.federationPath });
      const evidence = await recordCoreCall(db, compiled.core_calls[0]!, core);
      calls.push(evidence);
      if (evidence.error) throw new AgentIdentityValidationError(`${action.action_id}: updateEntry failed: ${evidence.error}`);
      assertImmediateGuard({ db, compiled, plan, before: guard, expected: compiled.expected_stable_effects, federationPath: input.federationPath });
      if (evidence.output.entry_id !== action.expected_before.entry_id ||
          evidence.output.version !== action.expected_after.version ||
          JSON.stringify(evidence.output.fields_changed) !== JSON.stringify(changedFields)) {
        throw new AgentIdentityValidationError(`${action.action_id}: updateEntry core output mismatch`);
      }
    } else {
      throw new AgentIdentityValidationError(`${action.action_id}: UPDATE is neither pending nor recovered-complete`);
    }
    const after = readCp060SemanticEntry(db, action.expected_after.entry_id);
    if (!exactEntry(after, action.expected_after)) throw new AgentIdentityValidationError(`${action.action_id}: UPDATE poststate mismatch`);
    const result = SemanticActionResultSchema.parse({
      action_id: action.action_id,
      project_name: action.project_name,
      project_uuid: action.project_uuid,
      target_db_path: compiled.canonical_db_path,
      disposition: 'UPDATE',
      before: action.expected_before,
      after,
      history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, [action.expected_before.entry_id]),
      audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, [action.expected_before.entry_id]),
      core_calls: calls,
      started_at: startedAt,
      completed_at: cstTimestamp(),
      monotonic_duration_ms: Math.max(0, performance.now() - started),
      terminal_outcome: recovered ? 'RECOVERED_COMMIT' : 'COMPLETED',
    });
    const violations = verifyCp060ActionLiveEffect({ db, plan, compiled, result });
    if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
    return result;
  }

  if (action.disposition === 'SUPERSEDE') {
    let inspection = inspectCp060SupersedeRecoveryState(db, plan, action, barrier);
    if (inspection.state === 'COMPLETE') {
      recovered = true;
    } else if (inspection.state === 'METADATA_INCOMPLETE') {
      recovered = true;
      try {
        const guard = captureImmediateGuard({ db, compiled, plan, federationPath: input.federationPath });
        const followUp = await recordCoreCall(db, compiled.core_calls[1]!, core);
        calls.push(followUp);
        if (followUp.error) throw new AgentIdentityValidationError(`${action.action_id}: recovery follow-up failed: ${followUp.error}`);
        assertImmediateGuard({
          db, compiled, plan, before: guard, federationPath: input.federationPath,
          expected: {
            state_entries_delta: 0, state_history_delta: 1, write_audit_log_delta: 1,
            state_lineage_delta: 0, entry_sequence_delta: 0, backup_change_counter_delta: 1,
            fts_logical_change: true, new_vec_rows: 0,
          },
        });
      } catch (error) {
        const afterFailure = inspectCp060SupersedeRecoveryState(db, plan, action, barrier);
        if (afterFailure.state === 'METADATA_INCOMPLETE') {
          const incomplete = buildSupersededMetadataIncompleteResult({ db, compiled, plan, calls, startedAt, started });
          throw new SupersededMetadataIncompleteError(
            `${action.action_id}: SUPERSEDED_METADATA_INCOMPLETE: ${error instanceof Error ? error.message : String(error)}`,
            incomplete,
            { cause: error },
          );
        }
        throw error;
      }
    } else {
      const predecessor = readCp060SemanticEntry(db, action.expected_before.entry_id);
      const successor = readCp060SemanticEntry(db, action.expected_successor_entry_id);
      if (!exactEntry(predecessor, action.expected_before) || successor !== null) {
        throw new AgentIdentityValidationError(`${action.action_id}: SUPERSEDE is not recoverable and not in exact prestate`);
      }
      const baseGuard = captureImmediateGuard({ db, compiled, plan, federationPath: input.federationPath });
      const supersede = await recordCoreCall(db, compiled.core_calls[0]!, core);
      calls.push(supersede);
      if (supersede.error) throw new AgentIdentityValidationError(`${action.action_id}: supersedeEntry failed: ${supersede.error}`);
      assertImmediateGuard({
        db, compiled, plan, before: baseGuard, federationPath: input.federationPath,
        expected: {
          // CP-stm-091 C7.4: the bound preimage's retirement rows plus the successor's creation row.
          state_entries_delta: 1, state_history_delta: cp060SupersedeRetirementFields(action.expected_before).length + 1, write_audit_log_delta: 2,
          state_lineage_delta: 1, entry_sequence_delta: 1, backup_change_counter_delta: 1,
          fts_logical_change: true, new_vec_rows: 0,
        },
      });
      if (supersede.output.new_entry_id !== action.expected_successor_entry_id) {
        throw new AgentIdentityValidationError(`${action.action_id}: supersedeEntry core output mismatch`);
      }
      inspection = inspectCp060SupersedeRecoveryState(db, plan, action, barrier);
      if (inspection.state !== 'METADATA_INCOMPLETE') {
        throw new AgentIdentityValidationError(`${action.action_id}: supersedeEntry base footprint is not exact METADATA_INCOMPLETE`);
      }
      const basePredecessor = readCp060SemanticEntry(db, action.expected_before.entry_id)!;
      const baseSuccessor = readCp060SemanticEntry(db, action.expected_successor_entry_id)!;
      const baseEntryIds = [action.expected_before.entry_id, action.expected_successor_entry_id];
      const baseResult = SemanticActionResultSchema.parse({
        action_id: action.action_id,
        project_name: action.project_name,
        project_uuid: action.project_uuid,
        target_db_path: compiled.canonical_db_path,
        disposition: 'SUPERSEDE',
        before: action.expected_before,
        predecessor_after: basePredecessor,
        successor_after: baseSuccessor,
        successor_entry_id: action.expected_successor_entry_id,
        lineage: lineageForEntries(db, barrier.state_lineage_max_id, action.expected_before.entry_id, action.expected_successor_entry_id),
        follow_up_complete: false,
        history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, baseEntryIds),
        audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, baseEntryIds),
        core_calls: calls,
        started_at: startedAt,
        completed_at: cstTimestamp(),
        monotonic_duration_ms: Math.max(0, performance.now() - started),
        terminal_outcome: 'SUPERSEDED_METADATA_INCOMPLETE',
      });
      const baseViolations = verifyCp060ActionLiveEffect({ db, plan, compiled, result: baseResult });
      if (baseViolations.length) {
        throw new AgentIdentityValidationError(`${action.action_id}: supersedeEntry base footprint mismatch: ${baseViolations.join('; ')}`);
      }
      try {
        const followUpGuard = captureImmediateGuard({ db, compiled, plan, federationPath: input.federationPath });
        const followUp = await recordCoreCall(db, compiled.core_calls[1]!, core);
        calls.push(followUp);
        if (followUp.error) throw new AgentIdentityValidationError(`${action.action_id}: supersede follow-up failed: ${followUp.error}`);
        assertImmediateGuard({
          db, compiled, plan, before: followUpGuard, federationPath: input.federationPath,
          expected: {
            state_entries_delta: 0, state_history_delta: 1, write_audit_log_delta: 1,
            state_lineage_delta: 0, entry_sequence_delta: 0, backup_change_counter_delta: 1,
            fts_logical_change: true, new_vec_rows: 0,
          },
        });
      } catch (error) {
        const incomplete = buildSupersededMetadataIncompleteResult({ db, compiled, plan, calls, startedAt, started });
        throw new SupersededMetadataIncompleteError(
          `${action.action_id}: SUPERSEDED_METADATA_INCOMPLETE: ${error instanceof Error ? error.message : String(error)}`,
          incomplete,
          { cause: error },
        );
      }
    }
    inspection = inspectCp060SupersedeRecoveryState(db, plan, action, barrier);
    if (inspection.state !== 'COMPLETE') {
      throw new AgentIdentityValidationError(`${action.action_id}: SUPERSEDE did not reach exact COMPLETE state`);
    }
    const predecessor = readCp060SemanticEntry(db, action.expected_before.entry_id)!;
    const successor = readCp060SemanticEntry(db, action.expected_successor_entry_id)!;
    const entryIds = [action.expected_before.entry_id, action.expected_successor_entry_id];
    const result = SemanticActionResultSchema.parse({
      action_id: action.action_id,
      project_name: action.project_name,
      project_uuid: action.project_uuid,
      target_db_path: compiled.canonical_db_path,
      disposition: 'SUPERSEDE',
      before: action.expected_before,
      predecessor_after: predecessor,
      successor_after: successor,
      successor_entry_id: action.expected_successor_entry_id,
      lineage: lineageForEntries(
        db,
        barrier.state_lineage_max_id,
        action.expected_before.entry_id,
        action.expected_successor_entry_id,
      ),
      follow_up_complete: true,
      history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, entryIds),
      audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, entryIds),
      core_calls: calls,
      started_at: startedAt,
      completed_at: cstTimestamp(),
      monotonic_duration_ms: Math.max(0, performance.now() - started),
      terminal_outcome: recovered ? 'RECOVERED_COMMIT' : 'COMPLETED',
    });
    const violations = verifyCp060ActionLiveEffect({ db, plan, compiled, result });
    if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
    return result;
  }

  if (action.disposition === 'BOOTSTRAP') {
    const current = readCp060SemanticEntry(db, action.candidate_key);
    // CP-stm-091 C7.1: a BOOTSTRAP entry is created with confidence_source 'explicit' and no expired_at.
    const approvedAfter = { ...action.approved_entry, entry_id: action.candidate_key, invalid_at: null, expired_at: null, confidence_source: 'explicit' as const };
    if (exactEntry(current, approvedAfter)) {
      recovered = true;
    } else if (current === null && cp060SemanticAbsenceGuardCount(db, action.absence_guard) === 0) {
      const guard = captureImmediateGuard({ db, compiled, plan, federationPath: input.federationPath });
      const call = await recordCoreCall(db, compiled.core_calls[0]!, core);
      calls.push(call);
      if (call.error) throw new AgentIdentityValidationError(`${action.action_id}: writeEntry failed: ${call.error}`);
      assertImmediateGuard({ db, compiled, plan, before: guard, expected: compiled.expected_stable_effects, federationPath: input.federationPath });
      if (call.output.entry_id !== action.candidate_key || call.output.action !== 'CREATE') {
        throw new AgentIdentityValidationError(`${action.action_id}: writeEntry core output mismatch`);
      }
    } else {
      throw new AgentIdentityValidationError(`${action.action_id}: BOOTSTRAP is neither absent nor recovered-complete`);
    }
    const after = readCp060SemanticEntry(db, action.candidate_key);
    if (!exactEntry(after, approvedAfter)) throw new AgentIdentityValidationError(
      `${action.action_id}: BOOTSTRAP poststate mismatch; actual=${JSON.stringify(after)} expected=${JSON.stringify(approvedAfter)}`,
    );
    const result = SemanticActionResultSchema.parse({
      action_id: action.action_id,
      project_name: action.project_name,
      project_uuid: action.project_uuid,
      target_db_path: compiled.canonical_db_path,
      disposition: 'BOOTSTRAP',
      before: null,
      after,
      created_entry_id: action.candidate_key,
      history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, [action.candidate_key]),
      audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, [action.candidate_key]),
      core_calls: calls,
      started_at: startedAt,
      completed_at: cstTimestamp(),
      monotonic_duration_ms: Math.max(0, performance.now() - started),
      terminal_outcome: recovered ? 'RECOVERED_COMMIT' : 'COMPLETED',
    });
    const violations = verifyCp060ActionLiveEffect({ db, plan, compiled, result });
    if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
    return result;
  }

  const expected = action.expected_before;
  const current = expected
    ? readCp060SemanticEntry(db, expected.entry_id)
    : readCp060SemanticEntry(db, action.absence_entry_id!);
  if (
    (expected !== null && !exactEntry(current, expected)) ||
    (expected === null && current !== null) ||
    (action.absence_guard !== null && cp060SemanticAbsenceGuardCount(db, action.absence_guard) !== 0)
  ) {
    throw new AgentIdentityValidationError(`${action.action_id}: NO_ACTION precondition changed`);
  }
  const result = SemanticActionResultSchema.parse({
    action_id: action.action_id,
    project_name: action.project_name,
    project_uuid: action.project_uuid,
    target_db_path: compiled.canonical_db_path,
    disposition: 'NO_ACTION',
    before: expected,
    after: current,
    history_ids: [],
    audit_ids: [],
    core_calls: [],
    started_at: startedAt,
    completed_at: cstTimestamp(),
    monotonic_duration_ms: Math.max(0, performance.now() - started),
    terminal_outcome: 'COMPLETED',
  });
  const violations = verifyCp060ActionLiveEffect({ db, plan, compiled, result });
  if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
  return result;
}

function assertTargetIdentity(input: {
  connection: ExactSnapshotConnection;
  compiledActions: readonly CompiledSemanticAction[];
  target: TargetsManifest['projects'][number];
  livePath: string;
  expectedFileIdentity: StructuredProjectPlan['source_file_identity'];
}): StructuredProjectPlan['source_file_identity'] {
  const canonical = validateExistingRegularFileRealpath(input.livePath);
  if (
    comparablePath(canonical) !== comparablePath(input.compiledActions[0]!.canonical_db_path) ||
    comparablePath(canonical) !== comparablePath(input.target.db_path)
  ) {
    throw new AgentIdentityValidationError(`${input.target.project_name}: target path differs from packet/manifest authority`);
  }
  inspectOpenDatabaseForExactSnapshot(input.connection, {
    sourceAgentId: 'principal-partner',
    expectedProjectUuid: input.target.project_uuid,
    expectedSchemaVersion: input.target.expected_schema_version,
  });
  const identity = captureCp060StableFileIdentity(canonical);
  if (JSON.stringify(identity) !== JSON.stringify(input.expectedFileIdentity)) {
    throw new AgentIdentityValidationError(`${input.target.project_name}: target file identity differs from approved plan`);
  }
  return identity;
}

function assertPreSemanticInventory(input: {
  db: Database;
  packet: SemanticExecutionInput;
  project: StructuredProjectPlan;
}): void {
  const expected = input.packet.pre_semantic_inventories.find(item => item.project_name === input.project.project_name);
  if (!expected) throw new AgentIdentityValidationError(`${input.project.project_name}: missing packet pre-inventory`);
  const observed = captureCp060LogicalInventory({
    db: input.db,
    databaseKind: 'project',
    projectName: input.project.project_name as ApprovedAgentIdentityProject,
    projectUuid: input.project.project_uuid,
    structuredProject: input.project,
  });
  if (JSON.stringify(Cp060LogicalInventorySchema.parse(observed)) !== JSON.stringify(expected)) {
    throw new AgentIdentityValidationError(`${input.project.project_name}: complete logical pre-inventory mismatch`);
  }
}

type ClassifiedAction =
  | { state: 'PENDING'; result: null }
  | { state: 'COMPLETE' | 'METADATA_INCOMPLETE'; result: SemanticActionResult };

function observedRecoveredResult(
  db: Database,
  compiled: CompiledSemanticAction,
  plan: SemanticPlan,
): ClassifiedAction {
  const action = compiled.authority;
  const barrier = plan.semantic_barriers.find(item => item.project_name === action.project_name)!;
  const startedAt = cstTimestamp();
  const base = {
    action_id: action.action_id,
    project_name: action.project_name,
    project_uuid: action.project_uuid,
    target_db_path: compiled.canonical_db_path,
    core_calls: [],
    started_at: startedAt,
    completed_at: startedAt,
    monotonic_duration_ms: 0,
  };
  let result: SemanticActionResult;
  if (action.disposition === 'UPDATE') {
    const current = readCp060SemanticEntry(db, action.expected_before.entry_id);
    if (exactEntry(current, action.expected_before)) return { state: 'PENDING', result: null };
    if (!exactEntry(current, action.expected_after)) throw new AgentIdentityValidationError(`${action.action_id}: unknown UPDATE live state`);
    result = SemanticActionResultSchema.parse({
      ...base, disposition: 'UPDATE', before: action.expected_before, after: current,
      history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, [action.expected_before.entry_id]),
      audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, [action.expected_before.entry_id]),
      terminal_outcome: 'RECOVERED_COMMIT',
    });
  } else if (action.disposition === 'SUPERSEDE') {
    const predecessor = readCp060SemanticEntry(db, action.expected_before.entry_id);
    const successor = readCp060SemanticEntry(db, action.expected_successor_entry_id);
    if (exactEntry(predecessor, action.expected_before) && successor === null) return { state: 'PENDING', result: null };
    const inspection = inspectCp060SupersedeRecoveryState(db, plan, action, barrier);
    if (inspection.state === 'NOT_RECOVERABLE') {
      throw new AgentIdentityValidationError(`${action.action_id}: non-recoverable SUPERSEDE live state: ${inspection.violations.join('; ')}`);
    }
    const entryIds = [action.expected_before.entry_id, action.expected_successor_entry_id];
    result = SemanticActionResultSchema.parse({
      ...base,
      disposition: 'SUPERSEDE',
      before: action.expected_before,
      predecessor_after: predecessor,
      successor_after: successor,
      successor_entry_id: action.expected_successor_entry_id,
      lineage: lineageForEntries(db, barrier.state_lineage_max_id, action.expected_before.entry_id, action.expected_successor_entry_id),
      follow_up_complete: inspection.state === 'COMPLETE',
      history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, entryIds),
      audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, entryIds),
      terminal_outcome: inspection.state === 'COMPLETE' ? 'RECOVERED_COMMIT' : 'SUPERSEDED_METADATA_INCOMPLETE',
    });
    const violations = verifyCp060ActionLiveEffect({ db, plan, compiled, result });
    if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
    return { state: inspection.state, result };
  } else if (action.disposition === 'BOOTSTRAP') {
    const current = readCp060SemanticEntry(db, action.candidate_key);
    if (current === null && cp060SemanticAbsenceGuardCount(db, action.absence_guard) === 0) return { state: 'PENDING', result: null };
    const expected = { ...action.approved_entry, entry_id: action.candidate_key, invalid_at: null, expired_at: null, confidence_source: 'explicit' as const };
    if (!exactEntry(current, expected)) throw new AgentIdentityValidationError(`${action.action_id}: unknown BOOTSTRAP live state`);
    result = SemanticActionResultSchema.parse({
      ...base, disposition: 'BOOTSTRAP', before: null, after: current, created_entry_id: action.candidate_key,
      history_ids: idsForEntries(db, 'state_history', barrier.state_history_max_id, [action.candidate_key]),
      audit_ids: idsForEntries(db, 'write_audit_log', barrier.write_audit_log_max_id, [action.candidate_key]),
      terminal_outcome: 'RECOVERED_COMMIT',
    });
  } else {
    const expected = action.expected_before;
    const current = expected ? readCp060SemanticEntry(db, expected.entry_id) : readCp060SemanticEntry(db, action.absence_entry_id!);
    if (!exactEntry(current, expected) || (action.absence_guard && cp060SemanticAbsenceGuardCount(db, action.absence_guard) !== 0)) {
      throw new AgentIdentityValidationError(`${action.action_id}: NO_ACTION live state changed`);
    }
    result = SemanticActionResultSchema.parse({
      ...base, disposition: 'NO_ACTION', before: expected, after: current,
      history_ids: [], audit_ids: [], terminal_outcome: 'COMPLETED',
    });
  }
  const violations = verifyCp060ActionLiveEffect({ db, plan, compiled, result });
  if (violations.length) throw new AgentIdentityValidationError(violations.join('; '));
  return { state: 'COMPLETE', result };
}

interface PrefixClassification {
  recoveredByActionId: Map<string, SemanticActionResult>;
  metadataIncompleteActionId: string | null;
  initialRun: boolean;
}

function classifyExactExecutionPrefix(authority: LoadedAuthority): PrefixClassification {
  const recoveredByActionId = new Map<string, SemanticActionResult>();
  let frontierSeen = false;
  let metadataIncompleteActionId: string | null = null;
  const connections = new Map<ApprovedAgentIdentityProject, ExactSnapshotConnection>();
  const targets = new Map(authority.targets.value.projects.map(target => [target.project_name, target]));
  const projects = new Map(authority.plan.value.projects.map(project => [project.project_name, project]));
  try {
    for (const compiled of authority.packet.value.ordered_actions) {
      let connection = connections.get(compiled.project_name);
      if (!connection) {
        connection = openExistingDatabaseReadOnlyForVerification({ path: compiled.canonical_db_path, kind: 'project' });
        const target = targets.get(compiled.project_name)!;
        const project = projects.get(compiled.project_name)!;
        assertTargetIdentity({
          connection, compiledActions: [compiled], target, livePath: target.db_path,
          expectedFileIdentity: project.source_file_identity,
        });
        connections.set(compiled.project_name, connection);
      }
      const classified = observedRecoveredResult(connection.db, compiled, authority.semanticPlan.value);
      if (compiled.disposition === 'NO_ACTION') {
        continue;
      }
      if (classified.state === 'PENDING') {
        frontierSeen = true;
        continue;
      }
      if (frontierSeen) throw new AgentIdentityValidationError(`${compiled.action_id}: completed action is outside the exact execution prefix`);
      recoveredByActionId.set(compiled.action_id, classified.result);
      if (classified.state === 'METADATA_INCOMPLETE') {
        metadataIncompleteActionId = compiled.action_id;
        frontierSeen = true;
      }
    }

    // Reconstruct each live DB from the snapshot using only classified prefix
    // results. This rejects unrelated/unknown deltas before any writable open.
    for (const project of authority.plan.value.projects) {
      const live = connections.get(project.project_name as ApprovedAgentIdentityProject)!;
      const snapshot = openExistingDatabaseReadOnlyForVerification({ path: project.snapshot_path, kind: 'project' });
      try {
        verifyCp060ExactProjectDelta({
          snapshotDb: snapshot.db,
          liveDb: live.db,
          project,
          semanticPlan: authority.semanticPlan.value,
          semanticResults: [...recoveredByActionId.values()].filter(result => result.project_name === project.project_name),
        });
      } finally { closeExactSnapshotConnection(snapshot); }
    }
  } finally {
    for (const connection of connections.values()) closeExactSnapshotConnection(connection);
  }
  const recoveredWrites = [...recoveredByActionId.values()].filter(result => result.disposition !== 'NO_ACTION').length;
  return { recoveredByActionId, metadataIncompleteActionId, initialRun: recoveredWrites === 0 };
}

function writeAttemptEvidence(runDir: string, attemptInput: SemanticAttempt): string {
  const attempt = SemanticAttemptSchema.parse(attemptInput);
  const directory = join(runDir, 'results', 'semantic');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, cp060AttemptEvidenceBasename(attempt));
  const artifact = SemanticAttemptEvidenceArtifactSchema.parse({
    format_version: AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    executor_kind: EXECUTOR_KIND,
    ...attempt,
  });
  writeExactArtifactAtomically(
    path,
    serializeDeterministicJson(artifact),
  );
  return path;
}

function assertAttemptAuthority(authority: LoadedAuthority, attempts: readonly SemanticAttempt[]): void {
  const actions = new Map(authority.packet.value.ordered_actions.map(action => [action.action_id, action]));
  const projects = new Map(authority.plan.value.projects.map(project => [project.project_name, project]));
  for (const attempt of attempts) {
    const action = actions.get(attempt.action_id);
    const project = projects.get(attempt.project_name);
    if (!action || !project ||
        attempt.disposition !== action.disposition || attempt.project_uuid !== action.project_uuid ||
        comparablePath(attempt.target_db_path) !== comparablePath(action.canonical_db_path) ||
        JSON.stringify(attempt.target_file_identity) !== JSON.stringify(project.source_file_identity) ||
        attempt.packet_action_sha256 !== sha256ExactBytes(serializeDeterministicJson(action)) ||
        JSON.stringify(attempt.expected_effects) !== JSON.stringify(action.expected_stable_effects) ||
        attempt.semantic_plan_sha256 !== authority.semanticPlan.sha256 ||
        attempt.structured_plan_sha256 !== authority.plan.sha256 ||
        attempt.targets_sha256 !== authority.targets.sha256 ||
        attempt.snapshots_sha256 !== authority.snapshotsSha256 ||
        attempt.semantic_execution_input_sha256 !== authority.packet.sha256 ||
        attempt.runner_source_sha256 !== authority.runnerSource.sha256 ||
        attempt.frozen_markdown_baseline_sha256 !== authority.plan.value.frozen_markdown_baseline_sha256 ||
        attempt.documentary_contract_sha256 !== authority.documentaryContract.sha256 ||
        attempt.action_ids.length !== 1 || attempt.action_ids[0] !== action.action_id) {
      throw new AgentIdentityValidationError(`${attempt.action_id}: prior semantic attempt artifact is misbound`);
    }
    if (attempt.action_result) {
      if (attempt.action_result_sha256 !== sha256ExactBytes(serializeDeterministicJson(attempt.action_result)) ||
          attempt.action_result.action_id !== attempt.action_id ||
          attempt.action_result.disposition !== attempt.disposition ||
          attempt.action_result.project_name !== action.project_name ||
          attempt.action_result.project_uuid !== action.project_uuid ||
          comparablePath(attempt.action_result.target_db_path) !== comparablePath(action.canonical_db_path) ||
          JSON.stringify(attempt.action_result.core_calls) !== JSON.stringify(attempt.core_calls)) {
        throw new AgentIdentityValidationError(`${attempt.action_id}: prior semantic attempt result evidence is misbound`);
      }
    }
    const ordinals = new Set<number>();
    if (attempt.core_calls.some(call => {
      const expected = action.core_calls.find(candidate => candidate.ordinal === call.ordinal);
      const duplicate = ordinals.has(call.ordinal);
      ordinals.add(call.ordinal);
      return duplicate || !expected || call.symbol !== expected.symbol;
    })) {
      throw new AgentIdentityValidationError(`${attempt.action_id}: prior semantic attempt core-call evidence is misbound`);
    }
  }
}

function classifyPostCallState(input: {
  db: Database;
  compiled: CompiledSemanticAction;
  plan: SemanticPlan;
  calls: SemanticActionResult['core_calls'];
  startedAt: string;
  started: number;
}): {
  classification: SemanticAttempt['post_call_classification'];
  failureResult: SemanticActionResult | null;
} {
  let classified: ClassifiedAction;
  try {
    classified = observedRecoveredResult(input.db, input.compiled, input.plan);
  } catch {
    return { classification: 'NOT_RECOVERABLE', failureResult: null };
  }
  if (classified.state === 'PENDING') return { classification: 'PENDING', failureResult: null };
  const terminalOutcome = classified.state === 'METADATA_INCOMPLETE'
    ? 'SUPERSEDED_METADATA_INCOMPLETE'
    : 'STOPPED_MISMATCH';
  const failureResult = SemanticActionResultSchema.parse({
    ...classified.result,
    core_calls: input.calls,
    started_at: input.startedAt,
    completed_at: cstTimestamp(),
    monotonic_duration_ms: Math.max(0, performance.now() - input.started),
    terminal_outcome: terminalOutcome,
  });
  return { classification: classified.state, failureResult };
}

async function executeProduction(
  authority: LoadedAuthority,
  policy: {
    freshOnly: boolean;
    beforeAction?: (actionId: string) => void | Promise<void>;
  },
): Promise<SemanticResults> {
  const databasePaths = Object.fromEntries(
    authority.targets.value.projects.map(project => [project.project_name, project.db_path]),
  ) as Record<ApprovedAgentIdentityProject, string>;
  for (const project of authority.plan.value.projects) {
    const verification = await verifyFullStructuredProject({
      planBytes: authority.plan.bytes,
      approvedPlanSha256: authority.plan.sha256,
      targetsBytes: authority.targets.bytes,
      snapshotsBytes: readRequiredBytes(join(authority.runDir, 'snapshots.json'), 'snapshots.json'),
      projectName: project.project_name,
      resultDirectory: join(authority.runDir, 'results', 'structured'),
      rollbackResultDirectory: join(authority.runDir, 'rollback-results'),
    });
    if (!verification.passed) {
      throw new AgentIdentityValidationError(`${project.project_name}: structured stage is not exact APPLIED authority`);
    }
  }

  if (
    JSON.stringify(captureCp060StableFileIdentity(authority.plan.value.federation_snapshot.source_path)) !==
    JSON.stringify(authority.plan.value.federation_snapshot.source_file_identity)
  ) throw new AgentIdentityValidationError('federation file identity differs from approved plan');

  // Recovery classification is deliberately before initial-only preflight and
  // before importing any governed-write module.
  const prefix = classifyExactExecutionPrefix(authority);
  if (policy.freshOnly && (
    !prefix.initialRun ||
    prefix.recoveredByActionId.size !== 0 ||
    prefix.metadataIncompleteActionId !== null
  )) {
    throw new AgentIdentityValidationError('production semantic stage requires a fresh exact pre-semantic state; replay/recovery is forbidden');
  }
  if (prefix.initialRun) {
    const preflight = preflightSemanticPlanDatabases({
      semanticPlanBytes: authority.semanticPlan.bytes,
      approvedSemanticPlanSha256: authority.semanticPlan.sha256,
      targetsBytes: authority.targets.bytes,
      databasePaths,
    });
    if (!preflight.passed) throw new AgentIdentityValidationError(`semantic preflight failed: ${preflight.violations.join('; ')}`);
    for (const project of authority.plan.value.projects) {
      const connection = openExistingDatabaseReadOnlyForVerification({ path: project.db_path, kind: 'project' });
      try { assertPreSemanticInventory({ db: connection.db, packet: authority.packet.value, project }); }
      finally { closeExactSnapshotConnection(connection); }
    }
  }

  const attemptDirectory = join(authority.runDir, 'results', 'semantic');
  mkdirSync(attemptDirectory, { recursive: true });
  if (policy.freshOnly) {
    if (existsSync(join(authority.runDir, 'semantic-results.json'))) {
      throw new AgentIdentityValidationError('production semantic stage rejects an existing semantic-results.json');
    }
    if (readdirSync(attemptDirectory).length !== 0) {
      throw new AgentIdentityValidationError('production semantic stage rejects prior semantic attempt evidence');
    }
  }
  const priorEvidence = readCp060AttemptEvidenceDirectory({ directory: attemptDirectory, allowEmpty: true });
  assertAttemptAuthority(authority, priorEvidence.attempts);
  const priorRunIds = new Set(priorEvidence.attempts.map(attempt => attempt.run_id));
  if (priorRunIds.size > 1) throw new AgentIdentityValidationError('prior semantic attempts bind multiple run IDs');

  // The governed-write module is intentionally loaded only after every
  // environment, source, digest, target, prior-evidence, and structured gate
  // above has passed.
  const core = await import('../write/tools.js');
  const runId = policy.freshOnly ? crypto.randomUUID() : priorEvidence.attempts[0]?.run_id ?? crypto.randomUUID();
  const executionId = crypto.randomUUID();
  const processEvidence = { pid: process.pid, process_started_at: processStartTimestamp() };
  const afterBarriers: SemanticResults['barrier_after'] = [];
  const targetsByName = new Map(authority.targets.value.projects.map(project => [project.project_name, project]));
  const projectsByName = new Map(authority.plan.value.projects.map(project => [project.project_name, project]));
  let attemptOrder = priorEvidence.attempts.length;

  for (const compiled of authority.packet.value.ordered_actions) {
    await policy.beforeAction?.(compiled.action_id);
    const projectName = compiled.project_name;
    const target = targetsByName.get(projectName)!;
    const project = projectsByName.get(projectName)!;
    const recovered = prefix.recoveredByActionId.get(compiled.action_id);
    const needsWrite = !recovered || prefix.metadataIncompleteActionId === compiled.action_id;
    const attemptId = crypto.randomUUID();
    const startedAt = cstTimestamp();
    const started = performance.now();
    const connection = needsWrite
      ? openExistingDatabaseForExactSnapshot({ path: target.db_path, kind: 'project' })
      : openExistingDatabaseReadOnlyForVerification({ path: target.db_path, kind: 'project' });
    let fileIdentity = project.source_file_identity;
    let result: SemanticActionResult | null = null;
    let bodyError: string | null = null;
    let lifecycleError: string | null = null;
    let incompleteError: SupersededMetadataIncompleteError | null = null;
    const capturedCalls: SemanticActionResult['core_calls'] = [];
    let postCallClassification: SemanticAttempt['post_call_classification'] = 'NOT_RECOVERABLE';
    try {
      fileIdentity = assertTargetIdentity({
        connection, compiledActions: [compiled], target, livePath: target.db_path,
        expectedFileIdentity: project.source_file_identity,
      });
      if (recovered && prefix.metadataIncompleteActionId !== compiled.action_id) {
        result = SemanticActionResultSchema.parse({
          ...recovered,
          started_at: startedAt,
          completed_at: cstTimestamp(),
          monotonic_duration_ms: 0,
        });
      } else {
        result = await executeAction({
          db: connection.db,
          compiled,
          plan: authority.semanticPlan.value,
          core,
          federationPath: authority.plan.value.federation_snapshot.source_path,
          capturedCalls,
        });
      }
    } catch (error) {
      bodyError = error instanceof Error ? error.message : String(error);
      if (error instanceof SupersededMetadataIncompleteError) {
        incompleteError = error;
        result = error.result;
      }
    }
    try {
      if (bodyError === null && result !== null) {
        const classified = observedRecoveredResult(connection.db, compiled, authority.semanticPlan.value);
        postCallClassification = classified.state === 'PENDING' ? 'NOT_RECOVERABLE' : classified.state;
        if (postCallClassification !== 'COMPLETE') {
          bodyError = `${compiled.action_id}: successful action did not classify exact COMPLETE`;
        }
      } else {
        const post = classifyPostCallState({
          db: connection.db,
          compiled,
          plan: authority.semanticPlan.value,
          calls: capturedCalls,
          startedAt,
          started,
        });
        postCallClassification = post.classification;
        if (result === null) result = post.failureResult;
      }
    } catch (error) {
      const classificationError = error instanceof Error ? error.message : String(error);
      bodyError = bodyError === null ? classificationError : `${bodyError}; post-call classification=${classificationError}`;
      // Classification failure itself is evidence, never a reason to skip the
      // unconditional strict-close and immutable FAILURE artifact below.
      postCallClassification = 'NOT_RECOVERABLE';
    }
    try { await closeCp060SemanticConnectionStrict(connection); }
    catch (error) { lifecycleError = error instanceof Error ? error.message : String(error); }

    const failed = bodyError !== null || lifecycleError !== null;
    const resultSha = result === null ? null : sha256ExactBytes(serializeDeterministicJson(result));
    const commonAttempt = {
      attempt_id: attemptId,
      attempt_order: attemptOrder++,
      run_id: runId,
      execution_id: executionId,
      process: processEvidence,
      semantic_plan_sha256: authority.semanticPlan.sha256,
      structured_plan_sha256: authority.plan.sha256,
      targets_sha256: authority.targets.sha256,
      snapshots_sha256: authority.snapshotsSha256,
      semantic_execution_input_sha256: authority.packet.sha256,
      runner_source_sha256: authority.runnerSource.sha256,
      frozen_markdown_baseline_sha256: authority.plan.value.frozen_markdown_baseline_sha256,
      documentary_contract_sha256: authority.documentaryContract.sha256,
      project_name: projectName,
      project_uuid: target.project_uuid,
      target_db_path: target.db_path,
      target_file_identity: fileIdentity,
      action_id: compiled.action_id,
      disposition: compiled.disposition,
      packet_action_sha256: sha256ExactBytes(serializeDeterministicJson(compiled)),
      expected_effects: compiled.expected_stable_effects,
      core_calls: capturedCalls,
      post_call_classification: postCallClassification,
      started_at: startedAt,
      completed_at: cstTimestamp(),
      monotonic_duration_ms: Math.max(0, performance.now() - started),
      action_ids: [compiled.action_id],
    } as const;
    const attempt = SemanticAttemptSchema.parse(failed ? {
      ...commonAttempt,
      artifact_status: 'FAILURE',
      terminal_outcome: result?.terminal_outcome === 'SUPERSEDED_METADATA_INCOMPLETE'
        ? 'SUPERSEDED_METADATA_INCOMPLETE'
        : 'STOPPED_MISMATCH',
      body_error: bodyError,
      lifecycle_error: lifecycleError,
      action_result_sha256: resultSha,
      action_result: result,
    } : {
      ...commonAttempt,
      artifact_status: 'SUCCESS',
      terminal_outcome: result!.terminal_outcome,
      body_error: null,
      lifecycle_error: null,
      action_result_sha256: resultSha!,
      action_result: result!,
    });
    writeAttemptEvidence(authority.runDir, attempt);
    if (failed) {
      if (incompleteError && lifecycleError === null) throw incompleteError;
      throw new AgentIdentityValidationError(
        `${compiled.action_id}: execution stopped; body=${bodyError ?? 'none'}; lifecycle=${lifecycleError ?? 'none'}`,
        { cause: incompleteError ?? undefined },
      );
    }
  }

  for (const barrier of authority.semanticPlan.value.semantic_barriers) {
    const connection = openExistingDatabaseReadOnlyForVerification({ path: barrier.db_path, kind: 'project' });
    try { afterBarriers.push(readCp060SemanticBarrier(connection.db, barrier)); }
    finally { closeExactSnapshotConnection(connection); }
  }

  const source = authority.runnerSource.value;
  const persisted = readCp060AttemptEvidenceDirectory({ directory: attemptDirectory });
  assertAttemptAuthority(authority, persisted.attempts);
  const latestSuccess = new Map<string, SemanticAttempt>();
  for (const attempt of persisted.attempts) {
    if (attempt.artifact_status === 'SUCCESS') latestSuccess.set(attempt.action_id, attempt);
  }
  const results = authority.packet.value.ordered_actions.map(compiled => {
    const success = latestSuccess.get(compiled.action_id);
    if (!success || success.execution_id !== executionId || success.action_result === null) {
      throw new AgentIdentityValidationError(`${compiled.action_id}: final aggregate lacks current-execution SUCCESS evidence`);
    }
    return success.action_result;
  });
  const assembled = SemanticResultsSchema.parse({
    format_version: AGENT_IDENTITY_SEMANTIC_RESULTS_FORMAT_VERSION,
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    executor_kind: EXECUTOR_KIND,
    run_id: runId,
    execution_id: executionId,
    semantic_plan_sha256: authority.semanticPlan.sha256,
    structured_plan_sha256: authority.plan.sha256,
    targets_sha256: authority.targets.sha256,
    snapshots_sha256: authority.snapshotsSha256,
    semantic_execution_input_sha256: authority.packet.sha256,
    runner_source_sha256: authority.runnerSource.sha256,
    generated_at: cstTimestamp(),
    process: processEvidence,
    runner_source: {
      git_revision: source.git_revision,
      git_tree_id: source.git_tree_id,
      tracked_files_index_sha256: source.tracked_files_index_sha256,
      files: source.files,
    },
    director_attribution: authority.semanticPlan.value.director_attribution,
    attempts: persisted.attempts,
    attempt_manifest: persisted.manifest,
    barrier_after: afterBarriers,
    results,
  });
  const bytes = serializeSemanticResults(assembled);
  const strict = verifySemanticDatabase({
    structuredPlanBytes: authority.plan.bytes,
    semanticPlanBytes: authority.semanticPlan.bytes,
    approvedSemanticPlanSha256: authority.semanticPlan.sha256,
    semanticResultsBytes: bytes,
    targetsBytes: authority.targets.bytes,
    snapshotsBytes: authority.snapshots.bytes,
    semanticExecutionInputBytes: authority.packet.bytes,
    runnerSourceBytes: authority.runnerSource.bytes,
    documentaryContractBytes: authority.documentaryContract.bytes,
    frozenMarkdownBaselineBytes: readRequiredBytes(join(authority.runDir, 'frozen-markdown-baseline.json'), 'frozen baseline'),
    attemptDirectory,
  });
  if (!strict.passed) throw new AgentIdentityValidationError(`post-execution semantic verification failed: ${strict.violations.join('; ')}`);
  writeExactArtifactAtomically(join(authority.runDir, 'semantic-results.json'), bytes);
  return assembled;
}

/** Recovery-capable entry retained only behind the CLI's fixture-only guard. */
export async function executeCp060SemanticMigration(
  options: ExecuteCp060SemanticOptions,
): Promise<SemanticResults> {
  const authority = loadAuthority(options);
  validateCurrentRunnerSource(authority, false);
  return executeProduction(authority, { freshOnly: false });
}

/** Fresh-only production entry used by the one-shot CLI production stage. */
export async function executeCp060FreshSemanticMigration(
  options: ExecuteCp060FreshSemanticOptions,
): Promise<SemanticResults> {
  const authority = loadAuthority(options);
  validateCurrentRunnerSource(authority, false);
  return executeProduction(authority, {
    freshOnly: true,
    beforeAction: options.beforeAction,
  });
}

/**
 * Prepare-owned candidate-source path. It is deliberately incapable of
 * selecting a production DB: the clone path is read only from the compiled
 * packet and must differ from every approved live target.
 */
export async function executeCp060RepresentativeSemanticRehearsal(
  options: ExecuteCp060SemanticOptions,
): Promise<Cp060RepresentativeSemanticReport> {
  const authority = loadAuthority(options);
  validateCurrentRunnerSource(authority, true);
  const actions = authority.packet.value.ordered_actions.filter(action => action.project_name === AGENT_IDENTITY_REPRESENTATIVE);
  const clonePath = actions[0]?.execution_scope.representative_clone_path;
  if (!clonePath || actions.some(action => comparablePath(action.execution_scope.representative_clone_path ?? '') !== comparablePath(clonePath))) {
    throw new AgentIdentityValidationError('representative rehearsal clone is not exactly packet-bound');
  }
  if (authority.targets.value.projects.some(project => comparablePath(project.db_path) === comparablePath(clonePath))) {
    throw new AgentIdentityValidationError('representative candidate authority cannot reach a live target path');
  }
  const target = authority.targets.value.projects.find(project => project.project_name === AGENT_IDENTITY_REPRESENTATIVE)!;
  const project = authority.plan.value.projects.find(item => item.project_name === AGENT_IDENTITY_REPRESENTATIVE)!;
  const targetFileIdentity = captureCp060StableFileIdentity(clonePath);
  if (JSON.stringify(targetFileIdentity) !== JSON.stringify(authority.packet.value.representative_clone_authority.file_identity)) {
    throw new AgentIdentityValidationError('representative clone file identity differs from packet authority');
  }
  const core = await import('../write/tools.js');
  const connection = openExistingDatabaseForExactSnapshot({ path: clonePath, kind: 'project' });
  const actionResults: SemanticActionResult[] = [];
  const startedAt = cstTimestamp();
  let bodyError: unknown;
  try {
    inspectOpenDatabaseForExactSnapshot(connection, {
      sourceAgentId: 'principal-partner',
      expectedProjectUuid: target.project_uuid,
      expectedSchemaVersion: target.expected_schema_version,
    });
    assertPreSemanticInventory({ db: connection.db, packet: authority.packet.value, project: { ...project, db_path: clonePath } });
    for (const compiled of actions) {
      actionResults.push(await executeAction({
        db: connection.db,
        compiled: {
          ...compiled,
          canonical_db_path: clonePath,
          authority: { ...compiled.authority, db_path: clonePath } as SemanticAction,
        },
        plan: {
          ...authority.semanticPlan.value,
          semantic_barriers: authority.semanticPlan.value.semantic_barriers.map(barrier =>
            barrier.project_name === AGENT_IDENTITY_REPRESENTATIVE ? { ...barrier, db_path: clonePath } : barrier
          ),
        },
        core,
        federationPath: authority.plan.value.federation_snapshot.source_path,
      }));
    }
  } catch (error) { bodyError = error; }
  let lifecycleError: unknown;
  try { await closeCp060SemanticConnectionStrict(connection); } catch (error) { lifecycleError = error; }
  if (bodyError || lifecycleError) {
    throw new AgentIdentityValidationError(
      `representative semantic rehearsal failed; body=${bodyError instanceof Error ? bodyError.message : String(bodyError ?? 'none')}; lifecycle=${lifecycleError instanceof Error ? lifecycleError.message : String(lifecycleError ?? 'none')}`,
    );
  }
  const actionResultsSha256 = sha256ExactBytes(serializeDeterministicJson(actionResults));
  return {
    migration_id: AGENT_IDENTITY_MIGRATION_ID,
    executor_kind: EXECUTOR_KIND,
    project_name: AGENT_IDENTITY_REPRESENTATIVE,
    candidate_source_sha256: authority.runnerSource.sha256,
    semantic_plan_sha256: authority.semanticPlan.sha256,
    semantic_execution_input_sha256: authority.packet.sha256,
    structured_plan_sha256: authority.plan.sha256,
    target_file_identity: targetFileIdentity,
    started_at: startedAt,
    completed_at: cstTimestamp(),
    strict_close_verified: true,
    action_results_sha256: actionResultsSha256,
    action_results: actionResults,
    status: 'PASS',
  };
}
