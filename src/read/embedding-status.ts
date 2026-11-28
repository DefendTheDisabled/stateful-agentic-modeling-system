/** CP-stm-106: read-only, content-free currency/service diagnostics. No service establishment.
 * CP-stm-108 C17/C18: per-consumer families and per-model services once a second space is in play; an unswitched
 * project on a computer selecting nomic reports exactly as before (G-REGRESS). */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { LLAMA_MODELS, llamaModelForSpace } from '../embedding/llama-models.js';
import { LLAMA_SPACES } from '../embedding/vector-space.js';
import { bindingCostKey } from '../embedding/binding-cost.js';
import {
  canStoreInto, familyIntegrityGate, familyRebuildPending, labelFor, meaningUsable, QWEN3_8B_SPACE, VECTOR_REASON_PHRASES,
  vectorProvenanceAvailable, vectorFamilyPopulation, vectorTableChecking, type MeaningSkipReason, type VectorSpace,
} from '../embedding/vector-space.js';
import { familiesInDatabase, vectorFamilies, vectorFamilySourcesPresent, vectorFamilyStatusCounts } from '../embedding/vector-family.js';
import { getEmbeddingRecovery } from '../lifecycle/embedding-recovery.js';
import { unembeddableCounts } from '../embedding/unembeddable.js';
import { vectorCurrencyJobWork, VECTOR_JOB_CHECKPOINT_PREFIX, VECTOR_JOB_CHECK_SPACE } from '../lifecycle/vector-currency.js';
import {
  CONSUMER_NAMES, catchingUpText, checkFailedText, computerWideAction, insufficientGpuMemoryText, listWords, localOffsetTime, modelName,
  modelSetupRefusedText, providerRecoveryView, providerVectorSpace, retryingRowsText, rowNoun, spaceUnavailableText,
  unembeddableText, withheldText, type ConsumerName, type UnavailableHere, type WithheldCause,
} from '../embedding/visibility.js';
import { readGpuIncidents, summarizeGpuIncidents } from '../embedding/broker/gpu-incidents.js';
import { loadGpuRecoverySnapshot } from '../embedding/broker/failure-record.js';
import { getEmbeddingAvailability } from '../core/embedding-health.js';
import { INDEX_TABLES_RECREATED_KEY } from '../core/schema.js';
import { bindingCostFor, type BindingCost } from '../embedding/binding-cost.js';
import type { EmbeddingSpaceSelection } from '../embedding/space-selection.js';
import {
  consumerFamilies, currentPredicateSql, LEGACY_CONSUMER_TABLES, readVectorConsumer, space8, spaceFamilySetForTable, VECTOR_CONSUMERS,
  vectorConsumersAvailable, type VectorConsumer,
} from '../embedding/space-families.js';
import { spaceHealth } from '../embedding/space-health.js';
import { spaceServableHere, spaceProducingBinding } from '../embedding/space-query.js';
import {
  CHECK_SAMPLE_COSINE, CHECK_UNEMBEDDABLE_MAX, CHECK_UNEMBEDDABLE_SHARE, familyCounted, familyUnembeddable, spaceSwitchStatus,
  type ConsumerSwitchStatus, type FamilyCounts, type FamilyStatusData,
} from '../lifecycle/space-switch.js';
import { fileSourceState } from '../files/source-state.js';
import { REQUIRED_FILE_LAYOUT_VERSION } from '../core/file-layout-schema.js';
import { buildHasEngineGpu, buildHasNomicGpu } from '../embedding/mode.js';
import { llamaProducingBinding, spaceRuntimeDirectory } from '../embedding/broker/space-broker.js';
import { resolveRuntimeDirectoryWithBranch } from '../embedding/broker/discovery.js';

const activeTypes = ENTRY_TYPES.map(type => `'${type}'`).join(',');
const names: Record<string, string> = { vec_state_entries: 'entries', vec_project_files: 'files', vec_session_messages: 'sessions' };

/** Bun 1.3.14's close finalizes only 20 cached query texts. Status must not grow that cache. */
function uncachedReads(db: Database): Database {
  return new Proxy(db, { get(target, key) {
    if (key === 'query') return (sql: string) => {
      const statement = target.prepare(sql);
      return new Proxy(statement, { get(stmt, method) {
        if (method === 'get' || method === 'all' || method === 'values' || method === 'run') return (...bindings: SQLQueryBindings[]) => {
          try { return Reflect.apply(Reflect.get(stmt, method, stmt), stmt, bindings); }
          finally { stmt.finalize(); }
        };
        const value = Reflect.get(stmt, method, stmt);
        return typeof value === 'function' ? value.bind(stmt) : value;
      } });
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

function once<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T | null {
  const statement = db.prepare(sql);
  try { return (statement.get(...params) as T | null) ?? null; } finally { statement.finalize(); }
}
function all<T>(db: Database, sql: string, ...params: SQLQueryBindings[]): T[] {
  const statement = db.prepare(sql);
  try { return statement.all(...params) as T[]; } finally { statement.finalize(); }
}
function count(db: Database, sql: string, ...params: SQLQueryBindings[]): number {
  return once<{ n: number }>(db, sql, ...params)?.n ?? 0;
}
function quote(value: string): string {
  return process.platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
}
const vectorAuditScript = fileURLToPath(new URL('../../scripts/vector-audit.ts', import.meta.url));
/** Explicit check/repair commands; emitted only at the point a currency/backlog problem is reported. */
export function vectorAuditCommands(databasePath: string): { check: string; repair: string; boundary: string } {
  const prefix = `bun --no-env-file ${quote(vectorAuditScript)} --db ${quote(databasePath)}`;
  return { check: `${prefix} --check`, repair: `${prefix} --repair`,
    boundary: 'Check is read-only. Repair changes only derived vector provenance, vector rows and embedding status, and re-arms checkpointed legacy checks for the next normal job pass; it does not embed, edit entry bodies/history/FTS or restart the GPU. Obtain authorization before production execution. Pending work alone is not evidence of stale vectors.' };
}

/** Remote projects get data observations, never another process's GPU/service facts. */
export function vectorStatus(db: Database, provider: EmbeddingProvider | null, _meta: ReadonlyMap<string, string>,
  databasePath: string, anomalies: string[], spaces: SpaceStatusContext = { local: false }): Record<string, unknown> {
  let opened = false;
  try {
    db.exec('SAVEPOINT vector_status_read'); opened = true;
    const metadata = new Map(all<{ key: string; value: string }>(db,
      "SELECT key,value FROM project_meta WHERE key LIKE 'vector_%' OR key='embedding_drains_parked'")
      .map(row => [row.key, row.value]));
    const result = vectorStatusSnapshot(db, provider, metadata, databasePath, anomalies, spaces);
    const runtime = getEmbeddingRecovery(db)?.status();
    if (runtime) result.runtime = { ...runtime,
      observation: 'This process only; claim-eligible work is sampled separately from stored-vector counts.' };
    return result;
  } catch {
    return { state: 'unknown', observation: 'Currency data unreadable; counts and eligibility are unknown, not zero.' };
  } finally { if (opened) db.exec('RELEASE vector_status_read'); }
}

function vectorStatusSnapshot(db: Database, provider: EmbeddingProvider | null, meta: ReadonlyMap<string, string>,
  databasePath: string, anomalies: string[], spaces: SpaceStatusContext): Record<string, unknown> {
  const reader = uncachedReads(db), mode = provider ? provider.embeddingMode ?? 'gpu' : null;
  if (!vectorProvenanceAvailable(reader)) return { state: 'not_migrated', observation: 'Words only until this project is next opened with the current build.' };
  const observed = providerVectorSpace(provider);
  const tables: Record<string, unknown> = {};
  let pending = 0, checking = false, withoutProvenance = 0;
  // CP-stm-108 C17: once a second space is in play, each family is judged against its own space, and only active
  // families feed pending and audit (retained rows are rollback copies; target rows are fill progress, not backlog).
  // At rest every family is active and nothing below differs from CP-106's per-table report.
  const atRest = vectorSpacesAtRest(reader, { ...spaces, provider });
  // 'progress' counts (C-b): a target always, the active family only while it catches up, a retained family never, so
  // a switched project's steady-state status scans no family; `space status` counts every family.
  const switched = atRest ? null : spaceSwitchStatus(reader, spaceEnvironment({ ...spaces, provider }), { counts: 'progress' });
  const roles = switched ? familyRoles(switched) : null;
  const roleOf = (table: string): FamilyStatusData['role'] | 'unused' => roles ? roles.get(table)?.data.role ?? 'unused' : 'active';
  let parked: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(meta.get('embedding_drains_parked') ?? '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, n] of Object.entries(value)) if (Number.isSafeInteger(n) && (n as number) >= 0) parked[name] = n;
    }
  } catch { /* unreadable is reported below, not inferred as no work */ }
  // CP-stm-108: per-space families appear only where they exist (an unswitched project's status is unchanged).
  for (const descriptor of familiesInDatabase(reader)) {
    const family = descriptor.id;
    const label = names[family] ?? family;
    const role = roleOf(family);
    try {
      if (!vectorFamilySourcesPresent(reader, descriptor)) {
        tables[label] = { family, state: 'not_installed', observation: 'Compiled family source tables are absent.' };
        continue;
      }
      if (role === 'unused') {
        // A nomic family no consumer names any longer: purged when the move off its space was finalised (§12.6).
        tables[label] = { family, role, observation: 'No consumer uses this family here; its vectors were removed with its space.' };
        continue;
      }
      // A per-space family is judged against its own compiled space; nomic's against the space this process observed.
      const own = spaceFamilySetForTable(family)?.space ?? null;
      const judge: VectorSpace | null = own ?? observed;
      const declaration = once<{ space_id: string | null; label: string | null; dimensions: number | null; legacy_label: string | null }>(db, `
        SELECT t.space_id,s.label,s.dimensions,t.legacy_label FROM vector_table_spaces t
        LEFT JOIN vector_spaces s ON s.space_id=t.space_id WHERE t.vec_table=?`, family);
      const isChecking = meta.get(`vector_checking:${family}`) === 'true';
      const storing = mode ? canStoreInto(reader, family, mode) : null;
      if (own) {
        // CP-stm-108 C-a: a per-space family reuses the switch status's counts and is judged by its integrity gate and
        // declaration; it is not re-scanned here. Uncounted ('progress', C-b) is not unreadable: `space status` counts it.
        const entry = roles?.get(family) ?? null;
        const counts = entry?.data.counts ?? null;
        const counted = !!entry && familyCounted(entry.data.role, entry.status.catchingUpSince, 'progress');
        const gate = familyGate(reader, family, own, declaration);
        if (role === 'active') { pending += counts?.pending ?? 0; checking ||= isChecking; }
        tables[label] = { family, role, active_space: declaration?.space_id ? { id: declaration.space_id,
          label: declaration.label, dimensions: declaration.dimensions } : null, legacy_label: declaration?.legacy_label ?? null,
          coverage: counts ? { current: counts.current, complete: counts.complete, pending: counts.pending } : counted ? 'unknown' : 'not_counted',
          unembeddable_rows: entry ? unembeddableOf(reader, entry.status.consumer, entry.data) : 'unknown',
          parked: typeof parked[label] === 'number' ? parked[label] : 'unknown', checking: isChecking,
          can_store: storing?.allowed ?? 'unknown', can_compare: gate.usable,
          ...(gate.reason ? { reason: gate.reason } : !storing?.allowed && storing ? { reason: storing.reason } : {}),
          verdicts: all<{ cohort: string; verdict: string }>(db, `SELECT legacy_space_id AS cohort,verdict FROM vector_legacy_verdicts
            WHERE vec_table=? AND space_id=? ORDER BY legacy_space_id`, family, own.spaceId),
          ...(counted ? {} : { observation: 'Coverage is counted here for a target, and for the active family while it catches up; `space status` counts every family.' }) };
        if (role !== 'active') continue;
        if (isChecking) anomalies.push(`${label} provenance triggers were reinstalled; meaning resumes after the currency check (no action needed)`);
        if (gate.reason === 'model_files_differ') anomalies.push(`${label}: meaning search ${VECTOR_REASON_PHRASES.model_files_differ}`);
        continue;
      }
      // Nomic's legacy families: CP-106's per-table report, unchanged.
      const population = vectorFamilyPopulation(reader, family, judge, mode ?? undefined);
      // State drain claims only current active types. Other families define their own semantic statuses.
      const statuses = family === 'vec_state_entries' ? Object.fromEntries(all<{ embedding_status: string; n: number }>(db, `
        SELECT embedding_status,count(*) AS n FROM state_entries WHERE invalid_at IS NULL AND type IN (${activeTypes})
        GROUP BY embedding_status`).map(row => [row.embedding_status, row.n])) : vectorFamilyStatusCounts(reader, family);
      if (role === 'active') pending += statuses?.pending ?? 0;
      const completeWithoutProvenance = count(db, `SELECT count(*) AS n FROM (${descriptor.sourceRowidsSql}) s
        LEFT JOIN vector_provenance p ON p.vec_table=? AND p.vec_rowid=s.rowid WHERE s.status='complete' AND p.pid IS NULL`, family);
      if (role === 'active') withoutProvenance += completeWithoutProvenance;
      if (role === 'active') checking ||= isChecking;
      const usable = judge ? meaningUsable(reader, family, judge) : null;
      const verdicts = judge ? all<{ cohort: string; verdict: string }>(db, `
        SELECT legacy_space_id AS cohort,verdict FROM vector_legacy_verdicts WHERE vec_table=? AND space_id=?
        ORDER BY legacy_space_id`, family, judge.spaceId) : 'not_yet_observed';
      tables[label] = { family, ...(roles ? { role } : {}), active_space: declaration?.space_id ? { id: declaration.space_id,
        label: declaration.label, dimensions: declaration.dimensions } : null,
        legacy_label: declaration?.legacy_label ?? null, stored_vectors: population?.total ?? 'unknown', legacy_vectors: population?.legacy ?? 'unknown',
        produced_vectors: population?.produced ?? 'unknown',
        eligible_vectors: !judge ? 'not_yet_observed' : !population ? 'unknown' : usable?.usable ? population.eligible : 0,
        ineligible_vectors: !judge ? 'not_yet_observed' : !population ? 'unknown' : usable?.usable ? population.ineligible : population.total,
        complete_without_provenance: completeWithoutProvenance,
        by_embedding_status: statuses ?? 'unknown',
        // CP-stm-111 v0.5.1: of the `failed` rows, those refused before inference; found by words only.
        unembeddable: unembeddableCounts(db, family),
        parked: typeof parked[label] === 'number' ? parked[label] : 'unknown', checking: isChecking,
        can_store: storing?.allowed ?? 'unknown', can_compare: usable?.usable ?? 'not_yet_observed',
        ...(usable?.reason ? { reason: usable.reason } : !storing?.allowed && storing ? { reason: storing.reason } : {}),
        verdicts };
      if (role !== 'active') continue; // a retained or target family's condition does not affect this project's searches
      if (isChecking) anomalies.push(`${label} provenance triggers were reinstalled; meaning resumes after the currency check (no action needed)`);
      // CP-106's anomaly text, kept so an unswitched project's status stays byte-identical (G-REGRESS); a per-space family's
      // anomaly above uses C18's phrase. Aligning this one is an owner decision, not made here.
      if (usable?.reason === 'model_files_differ') anomalies.push(`${label}: this computer's model files differ from this project's vector space (stays off until re-made; not provided by this build)`);
      if (usable?.reason === 'legacy_refused') anomalies.push(`${label}: older vectors searched by words until re-made`);
    } catch {
      tables[label] = { family, state: 'unknown', observation: 'Vector/source data unreadable; counts and eligibility are unknown, not zero.' };
    }
  }
  const currentLegacy = count(db, `SELECT count(*) AS n FROM vector_provenance p JOIN state_entries s ON s.id=p.vec_rowid
    WHERE p.vec_table='vec_state_entries' AND p.basis='legacy' AND s.invalid_at IS NULL AND s.type IN (${activeTypes})`);
  const retiredLegacy = count(db, `SELECT count(*) AS n FROM vector_provenance p JOIN state_entries s ON s.id=p.vec_rowid
    WHERE p.vec_table='vec_state_entries' AND p.basis='legacy' AND (s.invalid_at IS NOT NULL OR s.type NOT IN (${activeTypes}))`);
  let completed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(meta.get('vector_job_completed_at') ?? 'null');
    if (raw && typeof raw.at === 'string' && Number.isFinite(Date.parse(raw.at))) {
      completed = { at: localOffsetTime(raw.at) };
      for (const key of ['refreshed', 'checkedCohorts', 'retiredLegacy', 'drawnSampleRows', 'readableSampleRows', 'unreadableSampleRows', 'sampleReadErrors']) if (Number.isSafeInteger(raw[key]) && raw[key] >= 0) completed[key] = raw[key];
    }
  } catch { /* not a completion receipt */ }
  const work = mode ? vectorCurrencyJobWork(reader, mode, observed?.spaceId) : null;
  const progress = Object.fromEntries(['refreshed', 'skipped', 'failed', 'checked_cohorts', 'refused_cohorts'].map(key => {
    const recorded = meta.get(`vector_job_count:${key}`), value = recorded === undefined ? NaN : Number(recorded);
    return [key, Number.isSafeInteger(value) && value >= 0 ? value : 'not_recorded'];
  }));
  const checkpoints: Record<string, unknown>[] = [];
  for (const [key, value] of meta) if (key.startsWith(VECTOR_JOB_CHECKPOINT_PREFIX)) {
    try {
      const raw = JSON.parse(value);
      if (raw?.reason !== 'veto_not_evaluable' || !Object.hasOwn(names, raw.table)
        || typeof raw.cohort !== 'string' || typeof raw.spaceId !== 'string'
        || (observed && raw.spaceId !== observed.spaceId)
        || !['target', 'drawn', 'readable', 'unreadable'].every(field => Number.isSafeInteger(raw[field]) && raw[field] >= 0)) continue;
      if (roleOf(raw.table) !== 'active') continue; // CP-stm-108: a retained family's legacy job does not feed audit
      if (!once(db, "SELECT 1 FROM vector_provenance WHERE vec_table=? AND space_id=? AND basis='legacy' LIMIT 1", raw.table, raw.cohort)
        || once(db, 'SELECT 1 FROM vector_legacy_verdicts WHERE vec_table=? AND legacy_space_id=? AND space_id=?', raw.table, raw.cohort, raw.spaceId)) continue;
      checkpoints.push({ reason: raw.reason, table: raw.table, cohort: raw.cohort, spaceId: raw.spaceId,
        ...(Number.isSafeInteger(raw.poolSize) && raw.poolSize >= 0 ? { poolSize: raw.poolSize } : {}),
        target: raw.target, drawn: raw.drawn, readable: raw.readable, unreadable: raw.unreadable });
      anomalies.push(`${names[raw.table]}: known-binding integrity veto not evaluable; investigate the missing source text, then re-run the audit with --repair to retry on the next job pass`);
    } catch { /* no valid checkpoint inferred from unreadable metadata */ }
  }
  let lastAudit: Record<string, unknown> | undefined, unresolvedAudit = false;
  try {
    const raw = JSON.parse(meta.get('vector_audit_last_result') ?? 'null');
    if (raw && (raw.mode === 'check' || raw.mode === 'repair') && typeof raw.observed_at === 'string'
      && Number.isFinite(Date.parse(raw.observed_at))) {
      const summaries: Record<string, Record<string, number>> = {};
      for (const family of vectorFamilies()) {
        const assessment = raw.tables?.[family.id]; if (!assessment || typeof assessment !== 'object') continue;
        const values: Record<string, number> = {};
        for (const key of ['assessed', 'findings', 'quarantined', 'missingProvenance', 'queuedMissingProvenance']) {
          if (Number.isSafeInteger(assessment[key]) && assessment[key] >= 0) values[key] = assessment[key];
        }
        summaries[family.id] = values;
        unresolvedAudit ||= (values.findings ?? 0) > (values.quarantined ?? 0)
          || (values.missingProvenance ?? 0) > (values.queuedMissingProvenance ?? 0);
      }
      lastAudit = { observed_at: localOffsetTime(raw.observed_at), mode: raw.mode,
        interrupted: raw.interrupted === true, tables: summaries, observation: 'Historical counts, not a new audit.' };
      unresolvedAudit ||= raw.interrupted === true;
    }
  } catch { /* malformed receipts are not evidence of a clean audit */ }
  const result: Record<string, unknown> = { state: checking ? 'checking' : 'ready',
    comparison_space: observed ? { id: observed.spaceId, label: observed.label } : 'not_yet_observed',
    observation: 'Store compatibility is policy, not proof of service. Eligibility is against a space observed from an actual successful vector in this process; stored declarations never stand in for it.',
    tables, job: { state: completed ? 'complete' : 'not_completed', current_legacy_entries: currentLegacy,
      retired_legacy_entries: retiredLegacy, remaining_cohorts: work?.remainingCohorts ?? 'unknown',
      eligible_work: work?.eligible ?? 'unknown', progress, checkpoints,
      counts_space: observed ? 'observed_in_this_process' : meta.has(VECTOR_JOB_CHECK_SPACE) ? 'last_checked_job' : meta.has('vector_job_completed_space') ? 'last_completed_job' : 'not_yet_observed',
      ...(completed ? { completion: completed } : {}) }, ...(lastAudit ? { last_audit: lastAudit } : {}) };
  const legacyStateActive = roleOf('vec_state_entries') === 'active';
  if ((checking || checkpoints.length || pending > 0 || (legacyStateActive && currentLegacy > 0) || withoutProvenance > 0 || unresolvedAudit)
    && existsSync(vectorAuditScript)) {
    result.audit = vectorAuditCommands(databasePath);
  }
  if (switched) {
    const report = renderConsumers(reader, { ...spaces, provider }, switched, anomalies);
    result.consumers = report.consumers;
  }
  return result;
}

/** `model`: name the service in its anomaly once a second model is in play (CP-stm-108 2.14); absent, CP-106's wording. */
export function gpuStatus(provider: EmbeddingProvider, anomalies: string[], model?: string): Record<string, unknown> {
  const view = providerRecoveryView(provider);
  const state = view.modeConflict ? 'not_started' : view.state;
  return realmGpuRecord(state, view.snapshot, !!view.observedSpace, provider.brokerRuntimeDirectory, anomalies, model);
}

type RecoverySnapshot = ReturnType<typeof loadGpuRecoverySnapshot>;
/** One realm's recovery record, incident log and anomaly (nomic's realm R, or a space's realm R/spaces/<space8>). */
function realmGpuRecord(state: string, snapshot: RecoverySnapshot | null | undefined, observedSpace: boolean,
  root: string | undefined, anomalies: string[], model?: string): Record<string, unknown> {
  const down = state === 'recovering' || state === 'needs_attention';
  const record = down ? snapshot?.record : null;
  const incidentStartedAtMs = record?.incidentStartedAtMs ?? null;
  const result: Record<string, unknown> = { state };
  if (snapshot?.recordsUnusable) result.record_condition = 'unreadable_or_unusable';
  if (down && !observedSpace) result.observation = 'Recovery record observed; this process has not yet observed a successful vector.';
  if (record) Object.assign(result, { ...(incidentStartedAtMs === null ? {} : { since: localOffsetTime(incidentStartedAtMs) }),
    earliest_retry_at: localOffsetTime(snapshot!.earliestRetryAtMs), consecutive_failures: record.consecutiveFailures,
    retry_observation: 'Earliest permitted election, not an event scheduled while no eligible work waits.' });
  else if (down && snapshot?.pendingFailure && !snapshot.pendingFailure.beforeCurrentBoot) Object.assign(result, {
    since: localOffsetTime(snapshot.pendingFailure.markedAtMs), consecutive_failures: 'not_yet_counted',
    earliest_retry_at: localOffsetTime(Math.max(Date.now(), snapshot.earliestRetryAtMs)),
    retry_observation: 'The next elector reconciles this marked failure; no failure count is inferred from the open generation.' });
  if (root) {
    const summary = summarizeGpuIncidents(root), read = readGpuIncidents(root);
    result.incidents = { log_path: summary.logPath, covered_from: summary.coveredFromMs === null ? null : localOffsetTime(summary.coveredFromMs),
      covered_through: summary.coveredThroughMs === null ? null : localOffsetTime(summary.coveredThroughMs),
      earlier_history: 'not_retained', readable: !summary.unreadable, invalid_lines: summary.invalidLines,
      counts_complete_within_retained_log: summary.countsComplete, last_24_hours: summary.last24Hours, last_7_days: summary.last7Days,
      observation: 'Counts cover only the retained log and interval, not every failure during these windows.' };
    const current = incidentStartedAtMs === null ? [] : read.incidents.filter(line => line.at >= incidentStartedAtMs);
    result.last_failure_cause = current.at(-1)?.cause ?? (record ? 'not_retained' : 'not_applicable');
    if (record) result.failures = current.slice(-10).map(line => ({ at: localOffsetTime(line.at), cause: line.cause }));
  }
  if (down) anomalies.push(`${model ? `${model} embedding service` : 'GPU embedding service'} ${state === 'needs_attention' ? 'needs attention (lead agent: see setup action)' : 'recovering (retries by itself)'}`);
  return result;
}

/** The GPU-incident procedure, resolved at run time so agents in any project can open it (as vectorAuditCommands). */
export function gpuIncidentDiagnosisPath(): string {
  return fileURLToPath(new URL('../../docs/gpu-incident-diagnosis.md', import.meta.url));
}
/** Status-only form may carry recorded incident times; search uses a separate time-free action.
 * CP-stm-108 2.14, in every form: the procedure's path resolved at run time and 2.14's harm guard (for an unswitched
 * project this is the one deliberate change to its status, and it shows only under a GPU incident). With a model named (a
 * second model is in play here) the text names it and, the incident being computer-wide, wraps the lead agent's
 * instruction in computerWideAction; `other` (the other embedding service on this computer) adds the discriminator and the
 * rollback item of the harm guard; `othersNote` replaces the other agents' words-only note when the project's searches use
 * another family meanwhile. With no model named (nomic only, at rest), the lead agent's instruction is CP-106's. */
export function gpuStatusSetupAction(gpu: Record<string, unknown>,
  models: { readonly model?: string; readonly other?: string; readonly othersNote?: string } = {}): string {
  const { model, other } = models;
  const start = `${gpu.since ?? 'see incident log'}`;
  const guide = gpuIncidentDiagnosisPath();
  const find = (process.platform === 'linux'
    ? 'find the cause read-only: compare the failure times listed here with the kernel journal and NVIDIA driver events'
    : 'find the cause read-only: compare the failure times listed here with the Windows System log')
    + (existsSync(guide) ? `, following ${guide}` : '') + ', then tell the user the likely cause once';
  const lead = model === undefined
    ? `Lead agent: first search the current project's SAMS state for an observation of this incident (start time ${start}); if one exists, it has been `
      + `reported, so record only a changed cause. Otherwise ${find} and have state-manager record the observation in the current project.`
    : computerWideAction(find, `this incident on this computer (start time ${start})`);
  const harm = listWords(['stop broker processes', 'change SAMS configuration', 'switch to CPU-only', 'set `embedding_gpu_space`',
    'disable the broker', ...(other ? ['roll a project back'] : [])], 'or');
  return `${model === undefined ? 'GPU embedding' : `The ${model} embedding service`} has failed `
    + `${gpu.consecutive_failures ?? 'an unknown number of'} times since ${gpu.since ?? 'the recorded incident'}; `
    + `last cause: ${gpu.last_failure_cause ?? 'not retained'}. SAMS keeps retrying every 10 minutes while work waits, and at once after a reboot; `
    + `nothing is lost meanwhile. ${lead}`
    + (other ? ` If the other embedding service on this computer (${other}) is serving (its line in embedding_service.models), the GPU `
      + "and driver are probably not the cause; start from this service's last cause." : '')
    + ` A reboot or driver change is the user's to do. Other agents: ${models.othersNote ?? 'continue, and note words-only search in your reports'}. `
    + `Do not ${harm} to work around an outage: it recovers by itself, and each of these is the user's decision. CPU-only mode is not `
    + 'a remedy for a failing GPU: it puts this computer in a different vector space, so this project\'s GPU-made vectors cannot be used here.';
}

// ─── CP-stm-108 C17: per-consumer families and per-model services ─────────────

export interface SpaceStatusContext {
  /** This computer's selection, from computer configuration only (space-selection.ts); absent, only a pin names the
   * space a consumer wants. */
  readonly selection?: EmbeddingSpaceSelection;
  /** This computer's embedding mode; absent, the provider's. */
  readonly mode?: 'gpu' | 'cpu_only';
  /** This window's effective transport (`embedding_broker_enabled`); local reports only. */
  readonly brokerEnabled?: boolean;
  /** This window's provider: its service facts are reported for the local project only. */
  readonly provider?: EmbeddingProvider | null;
  /** The project open in this window (service facts apply), or another project or a script (data only). */
  readonly local: boolean;
  /** Design audit SAMS-03: a file this home does not name (under its projectRootsExclude folders, or in a project whose
   * folder it refuses) is listed by row number only. Absent: every file is named. */
  readonly filePathWithheld?: (path: string) => boolean;
}
const NOMIC_LABELS: readonly string[] = [labelFor('webgpu/fp16')!, labelFor('cpu/q8')!];
const isNomic = (space: string | null | undefined) => !space || NOMIC_LABELS.includes(space.split('@')[0] ?? '');
const modeOf = (ctx: SpaceStatusContext): 'gpu' | 'cpu_only' => ctx.mode ?? ctx.provider?.embeddingMode ?? 'gpu';

/** G-REGRESS: every consumer on its nomic family with no target, rollback copy, pin or catch-up, on a computer whose
 * selection is nomic (or which runs CPU-only and so moves nothing). Status then reports exactly as CP-106 did. */
export function vectorSpacesAtRest(db: Database, ctx: SpaceStatusContext): boolean {
  if (!vectorConsumersAvailable(db)) return true;
  for (const consumer of VECTOR_CONSUMERS) {
    const row = readVectorConsumer(db, consumer);
    if (row && (row.active_table !== LEGACY_CONSUMER_TABLES[consumer] || row.target_table || row.retained_table
      || row.pinned_space || row.catching_up_since)) return false;
  }
  return !(ctx.selection && modeOf(ctx) === 'gpu' && !isNomic(ctx.selection.gpuSpace));
}
/** The role nomic's legacy family plays for `consumer`: what the nomic embedding_status counts in status describe.
 * 'active' before migration 21; 'unused' once its space was purged here. Uncached reads (remote status). */
export function legacyFamilyRole(db: Database, consumer: VectorConsumer): 'active' | 'target' | 'retained' | 'unused' {
  const reader = uncachedReads(db);
  const row = vectorConsumersAvailable(reader) ? readVectorConsumer(reader, consumer) : null;
  if (!row) return 'active';
  const table = LEGACY_CONSUMER_TABLES[consumer];
  return row.active_table === table ? 'active' : row.target_table === table ? 'target' : row.retained_table === table ? 'retained' : 'unused';
}
function spaceEnvironment(ctx: SpaceStatusContext) {
  return ctx.selection ? { selection: ctx.selection, mode: modeOf(ctx) } : undefined;
}
function familyRoles(statuses: readonly ConsumerSwitchStatus[]): Map<string, { readonly data: FamilyStatusData; readonly status: ConsumerSwitchStatus }> {
  const roles = new Map<string, { data: FamilyStatusData; status: ConsumerSwitchStatus }>();
  for (const status of statuses) for (const data of [status.active, status.target, status.retained]) {
    if (!data) continue;
    roles.set(data.table, { data, status });
    const pieces = spaceFamilySetForTable(data.table)?.pieces;
    if (pieces) roles.set(pieces, { data, status });
  }
  return roles;
}
/** A per-space family's refusals: from its counts where status counted it, else from the work table alone (cheap). */
function unembeddableOf(db: Database, consumer: VectorConsumer, data: FamilyStatusData): number {
  return data.counts?.unembeddable ?? familyUnembeddable(db, consumer, { legacy: data.legacy, set: spaceFamilySetForTable(data.table) });
}
/** C-a: a per-space family's comparability from its integrity gate and declaration (meaningUsable's checks without its
 * population count; the consumer lines report coverage). */
function familyGate(db: Database, table: string, own: VectorSpace,
  declaration: { space_id: string | null; label: string | null; legacy_label: string | null } | null): { usable: boolean; reason?: MeaningSkipReason } {
  if (familyIntegrityGate(db, table)) return { usable: false, reason: 'checking' };
  if (declaration?.space_id && declaration.space_id !== own.spaceId) {
    return { usable: false, reason: declaration.label === own.label ? 'model_files_differ' : 'space_mismatch' };
  }
  if (!declaration?.space_id && declaration?.legacy_label && declaration.legacy_label !== own.label) return { usable: false, reason: 'space_mismatch' };
  return { usable: true };
}

const sqlTime = (at: string) => localOffsetTime(/(?:Z|[+-]\d\d:\d\d)$/.test(at) ? at : `${at.replace(' ', 'T')}Z`);
const spaceText = (family: FamilyStatusData) => family.spaceId ?? 'nomic (its space is recorded with its first vector)';

/** Whether this window can serve `space`, from its own facts only (no composition, no probe). */
type Service =
  | { readonly kind: 'serving' | 'not_started' }
  | { readonly kind: 'recovering' | 'needs_attention'; readonly gpu: Record<string, unknown> }
  | { readonly kind: 'refused'; readonly reason: 'model_setup_refused' | 'insufficient_gpu_memory' | string;
      readonly refusal?: { readonly cause: string; readonly totalMiB: number | null; readonly needMiB: number | null } }
  | { readonly kind: 'unavailable_here'; readonly variant: UnavailableHere }
  | { readonly kind: 'other_mode' }
  | { readonly kind: 'unknown' };
function llamaRealmDirectory(provider: EmbeddingProvider | null | undefined, space: VectorSpace): string | undefined {
  if (provider?.platformUnavailable) {
    try { return spaceRuntimeDirectory(resolveRuntimeDirectoryWithBranch().path, space); }
    catch { return undefined; } // unavailable private runtime is not a readable recovery snapshot
  }
  return provider?.brokerRuntimeDirectory ? join(provider.brokerRuntimeDirectory, 'spaces', space8(space)) : undefined;
}
function serviceFor(space: string | null, ctx: SpaceStatusContext, scratch: string[]): Service {
  const provider = ctx.provider;
  if (!ctx.local || !provider) return { kind: 'unknown' };
  const mode = modeOf(ctx);
  if (isNomic(space)) {
    if (provider.platformUnavailable || mode === 'gpu' && !buildHasNomicGpu()) return { kind: 'unavailable_here', variant: 'platform' };
    const label = (space ?? '').split('@')[0];
    if (label && (label === NOMIC_LABELS[0]) !== (mode === 'gpu')) return label === NOMIC_LABELS[0]
      ? { kind: 'unavailable_here', variant: 'cpu_only' } : { kind: 'other_mode' };
    const view = providerRecoveryView(provider);
    if (view.state === 'recovering' || view.state === 'needs_attention') {
      return { kind: view.state, gpu: realmGpuRecord(view.state, view.snapshot, !!view.observedSpace, provider.brokerRuntimeDirectory, scratch) };
    }
    if (!getEmbeddingAvailability().available || provider.startRefusal || provider.localUnavailable) return { kind: 'refused', reason: 'nomic_unavailable' };
    return { kind: view.state === 'serving' ? 'serving' : 'not_started' };
  }
  const llamaSpace = LLAMA_SPACES.find(item => item.spaceId === space);
  if (!llamaSpace) return { kind: 'unavailable_here', variant: 'platform' };
  if (mode !== 'gpu') return { kind: 'unavailable_here', variant: 'cpu_only' };
  if (!buildHasEngineGpu() || process.arch !== 'x64') return { kind: 'unavailable_here', variant: 'platform' };
  if (ctx.brokerEnabled === false) return { kind: 'unavailable_here', variant: 'broker_disabled' };
  // Stream A's servability verdict (the facts providerForSpace uses; composes and starts nothing). During a declared
  // outage it reads the realm's refusal record, so a setup or capacity refusal shows here with its cause and figures.
  const servable = spaceServableHere(provider, llamaSpace.spaceId);
  const health = spaceHealth(llamaSpace.spaceId);
  if (!servable.servable) {
    if (servable.reason === 'model_setup_refused' || servable.reason === 'insufficient_gpu_memory') {
      return { kind: 'refused', reason: servable.reason, ...(health.refusal ? { refusal: health.refusal } : {}) };
    }
    // Mode and platform were ruled out above, so the remaining space_unavailable_here is this window's provider.
    return { kind: 'unavailable_here', variant: servable.reason === 'space_unavailable_here' ? 'window' : 'platform' };
  }
  const dir = llamaRealmDirectory(provider, llamaSpace);
  let snapshot: RecoverySnapshot | null = null;
  try { snapshot = dir ? loadGpuRecoverySnapshot(dir) : null; } catch { snapshot = null; }
  const recorded = snapshot?.state === 'recovering' || snapshot?.state === 'needs_attention' ? snapshot.state : null;
  if (recorded || health.state === 'outage') {
    const state = recorded ?? 'recovering';
    return { kind: state, gpu: realmGpuRecord(state, snapshot, health.state === 'ready', dir, scratch) };
  }
  return { kind: health.state === 'ready' ? 'serving' : 'not_started' };
}

/** The nomic family this project keeps for `consumer` and that this computer can read: its searches use it whenever the
 * newer model cannot serve them (§12.7). */
function nomicFallback(status: ConsumerSwitchStatus, ctx: SpaceStatusContext): boolean {
  if (ctx.provider?.platformUnavailable || modeOf(ctx) === 'gpu' && !buildHasNomicGpu()) return false;
  const legacy = [status.active, status.retained].find(f => f?.legacy && f.present);
  if (!legacy) return false;
  const label = (legacy.spaceId ?? '').split('@')[0];
  return !label || (label === NOMIC_LABELS[0]) === (modeOf(ctx) === 'gpu');
}

function rowLabels(db: Database, consumer: VectorConsumer, rowids: readonly number[], ctx?: SpaceStatusContext): Map<number, string> {
  const ids = JSON.stringify([...new Set(rowids)]);
  const rows = consumer === 'state' ? all<{ id: number; label: string; file_path?: string }>(db,
    'SELECT id, entry_id AS label FROM state_entries WHERE id IN (SELECT value FROM json_each(?))', ids)
    : consumer === 'files' ? all<{ id: number; label: string; file_path?: string }>(db, `SELECT f.id, m.file_path, m.file_path || ':' || coalesce(f.line_start,'?') || '-'
      || coalesce(f.line_end,'?') AS label FROM project_files f JOIN project_file_manifest m ON m.id=f.file_id
      WHERE f.id IN (SELECT value FROM json_each(?))`, ids)
      : all<{ id: number; label: string; file_path?: string }>(db, `SELECT id, session_id || ' message ' || message_index AS label
      FROM session_message_embeddings WHERE id IN (SELECT value FROM json_each(?))`, ids);
  // SAMS-03: a withheld file keeps the fallback label below, `row <id>`.
  const withheld = ctx?.filePathWithheld;
  const out = new Map(rows.filter(row => !(withheld && row.file_path !== undefined && withheld(row.file_path)))
    .map(row => [row.id, row.label]));
  for (const id of rowids) if (!out.has(id)) out.set(id, `row ${id}`);
  return out;
}
const LISTED_ROWS = 20;
function unembeddableRows(db: Database, consumer: VectorConsumer, family: FamilyStatusData): { ids: number[]; limit?: number } {
  const set = spaceFamilySetForTable(family.table);
  if (!set) return { ids: [] };
  // The rows familyUnembeddable counts: marks on rows in the consumer's population.
  const rows = all<{ rowid: number; reason: string | null }>(db, `SELECT w.vec_rowid AS rowid, max(w.reason) AS reason FROM vector_family_work w
    WHERE w.vec_table IN (?,?) AND w.state='unembeddable' AND ${currentPredicateSql(consumer, 'w.vec_rowid')}
    GROUP BY w.vec_rowid ORDER BY w.vec_rowid LIMIT ${LISTED_ROWS}`, set.lead, set.pieces ?? set.lead);
  let limit: number | undefined;
  for (const row of rows) {
    try { const parsed = JSON.parse(row.reason ?? 'null'); if (Number.isSafeInteger(parsed?.limit)) limit = parsed.limit; } catch { /* reason unreadable */ }
  }
  return { ids: rows.map(row => row.rowid), ...(limit ? { limit } : {}) };
}

/** A recorded pre-switch check result (space-switch.ts recordCheck) in the user's terms. */
function checkCause(result: string, consumer: ConsumerName, model: string): string {
  const [, kind = '', detail = ''] = /^(?:fail|deferred):([a-z_]+)(?::(.*))?$/.exec(result) ?? [];
  if (kind === 'unembeddable') {
    const [n, of] = detail.split('/');
    return `${n} of ${of} ${rowNoun(consumer, Number(of))} cannot be embedded, more than the switch allows (at most `
      + `${CHECK_UNEMBEDDABLE_MAX}, and no more than ${CHECK_UNEMBEDDABLE_SHARE * 100}%)`;
  }
  if (kind === 'calibration_missing') return `this build has no calibration record for the ${model} model`;
  if (kind === 'integrity_sample') return `a stored vector re-embedded for the check differed from the original (cosine ${detail}; the check needs ${CHECK_SAMPLE_COSINE})`;
  if (kind === 'integrity_sample_refused') return 'the model refused a sample row it had embedded before';
  if (kind.startsWith('file_source_')) return `the file layout is not ready (CP-111: ${kind.slice('file_source_'.length).replace(/_bound$/, ', more failed files than its bound')})`;
  if (kind === 'realm_not_serving') return `the ${model} service is not serving (${detail || 'unavailable'})`;
  if (kind === 'interrupted') return 'the check was interrupted';
  if (kind === 'space_undeclared') return 'its space is not yet recorded';
  return result;
}
/**
 * CP 2.5.3's remaining work, counted in TEXTS (each embedding input), not rows: a long state row's piece set is
 * ceil(units / 2048) texts (the balanced chunker's starting k, which it keeps unless no cut fits a window; 1,200 of 1,200
 * synthetic rows agreed, evidence/cp108/impl/status). Stream F measured that a row-based estimate missed by -60% at
 * half-way and a text-based one by -4.4%. The piece texts are familyCounts' piecesPendingTexts (its long-row loop; no
 * second read). Time comes only from the binding's measured fill rate (BindingCost.fillRate; never perItemMs, which is the
 * worst-input cost batch deadlines are built from); without one the text says so rather than guess.
 */
const figure = (n: number) => n.toLocaleString('en-US');
/** Stream A's measured fill rate for a binding (BindingCost.fillRate, ISC 14185), or null where none has been measured. */
export function fillRateFor(binding: string): NonNullable<BindingCost['fillRate']> | null {
  const rate = bindingCostFor(binding)?.fillRate ?? null;
  return rate && Number.isFinite(rate.msPerText) && rate.msPerText > 0 ? rate : null;
}
function remainingWork(family: FamilyStatusData, counts: FamilyCounts, ctx: SpaceStatusContext): string {
  const pieceTexts = counts.piecesPendingTexts;
  const texts = counts.pending - counts.piecesPending + pieceTexts;
  const textsLeft = `${figure(texts)} ${texts === 1 ? 'text' : 'texts'} left to embed${pieceTexts ? ` (${figure(pieceTexts)} of them pieces of long entries)` : ''}`;
  const rate = fillRateFor(bindingOf(family, ctx));
  const model = modelName(family.spaceId);
  if (!rate) {
    return `${textsLeft}; no time is estimated, because no fill rate has been measured for the ${model} model yet; it fills only while a window on this project is open`;
  }
  const hours = texts * rate.msPerText / 3_600_000;
  const time = hours < 0.1 ? 'under 6 minutes' : `about ${hours < 10 ? hours.toFixed(1) : Math.round(hours)} hours`;
  // The rate was measured on one computer (fillRate's provenance); the text says so rather than imply it is this one's.
  return `${textsLeft}: ${time}, counting only time a window on this project is open (at the ${model} model's fill rate measured `
    + `on one computer, ${figure(rate.msPerText)} ms per text)`
    + (bindingCostFor(bindingOf(family, ctx))?.provisional ? '; provisional transfer from Windows, not a Linux measurement' : '');
}
/** The binding whose cost record times a family's texts: its space's label (nomic by this computer's mode when unrecorded). */
function bindingOf(family: FamilyStatusData, ctx: SpaceStatusContext): string {
  const label = (family.spaceId ?? '').split('@')[0];
  const model = llamaModelForSpace(family.spaceId ?? '');
  if (model) return bindingCostKey(spaceProducingBinding(ctx.provider) ?? llamaProducingBinding(), model.artifact.sha256);
  if (label === NOMIC_LABELS[1] || (!label && modeOf(ctx) === 'cpu_only')) return 'cpu/q8';
  return 'webgpu/fp16';
}

export interface ConsumerSpaceReport {
  readonly consumers: Readonly<Record<ConsumerName, readonly string[]>>;
  readonly anomalies: readonly string[];
}
/** The per-consumer layout (2.14 as amended by §12) for any project at migration 21, at rest or not: the script's
 * `space status` and, once a second space is in play, sams_status. Read-only; null before migration 21. */
export function consumerSpaceReport(db: Database, ctx: SpaceStatusContext): ConsumerSpaceReport | null {
  const reader = uncachedReads(db);
  if (!vectorConsumersAvailable(reader) || !vectorProvenanceAvailable(reader)) return null;
  const statuses = spaceSwitchStatus(reader, spaceEnvironment(ctx));
  if (!statuses) return null;
  const anomalies: string[] = [];
  return { consumers: renderConsumers(reader, ctx, statuses, anomalies).consumers, anomalies };
}

function renderConsumers(db: Database, ctx: SpaceStatusContext, statuses: readonly ConsumerSwitchStatus[], anomalies: string[]):
  { consumers: Record<ConsumerName, string[]> } {
  const consumers = {} as Record<ConsumerName, string[]>;
  for (const s of statuses) {
    const name = CONSUMER_NAMES[s.consumer], lines: string[] = [];
    const active = s.active, activeModel = modelName(active.spaceId);
    // 1. The active family and whether meaning search works on it here.
    const since = s.activeSince ? ` since ${sqlTime(s.activeSince)}` : '';
    const withheld = withheldCause(db, active);
    const scratch: string[] = [];
    const service = withheld ? null : serviceFor(active.spaceId, ctx, scratch);
    const fallback = nomicFallback(s, ctx) && !active.legacy;
    let meaning = '';
    if (withheld) {
      meaning = '; meaning search: withheld';
      lines.push(`active ${spaceText(active)}${since}${meaning}`, withheldText(name, withheld.cause, withheld.since));
      anomalies.push(`${name}: meaning search withheld (${withheld.cause}); see vector_provenance.consumers`);
    } else {
      meaning = service ? meaningClause(service, activeModel, fallback) : '';
      lines.push(`active ${spaceText(active)}${since}${meaning}`);
      if (service?.kind === 'unavailable_here') lines.push(spaceUnavailableText(service.variant, activeModel, [name], fallback));
    }
    // 2. Catching up: every words-only row of the active family, whatever its share (2.14).
    const counts = active.counts;
    if (s.catchingUpSince && counts) {
      const leads = counts.pending - counts.piecesPending;
      if (leads > 0) lines.push(catchingUpText(name, leads, counts.current, activeModel));
      if (counts.piecesPending > 0) lines.push(`${counts.piecesPending} long ${rowNoun(name, counts.piecesPending)} still lack their whole-entry pieces in the ${activeModel} model; they are made automatically, no action needed.`);
    }
    // 3. Rows the active family cannot embed (counted or not, from the work table), and rows that keep failing (S2).
    const refused = active.legacy ? 0 : unembeddableOf(db, s.consumer, active);
    if (refused > 0) {
      const listed = unembeddableRows(db, s.consumer, active), labels = rowLabels(db, s.consumer, listed.ids, ctx);
      lines.push(unembeddableText(name, activeModel, refused, listed.ids.map(id => labels.get(id)!), listed.limit));
      anomalies.push(`${name}: ${refused} ${rowNoun(name, refused)} cannot be embedded by ${activeModel}; found by words only`);
    }
    // 4. The target being filled, or parked.
    if (s.target) lines.push(...targetLines(db, s, ctx, anomalies));
    // 5. The rollback copy.
    if (s.retained) {
      const r = s.retained, model = modelName(r.spaceId);
      const retired = !!r.spaceId && !!ctx.selection?.retiredSpaces.includes(r.spaceId);
      const left = r.counts && r.counts.pending > 0 ? `; ${r.counts.pending} ${rowNoun(name, r.counts.pending)} still to make in it` : '';
      lines.push(retired
        ? `retained ${spaceText(r)}: the move off the ${model} model is finalised on this computer, so this copy is removed at this project's next open`
        : `retained ${spaceText(r)} for rollback, ${r.legacy && (ctx.provider?.platformUnavailable || modeOf(ctx) === 'gpu' && !buildHasNomicGpu()) ? 'not filled here (nomic has no GPU build on this platform)' : 'kept current'}${left}; removed when the user finalises the move off the ${model} model on `
          + `this computer, otherwise at this project's first open on or after ${s.retainedUntil ? localOffsetTime(s.retainedUntil) : 'its 90-day backstop'}`
          + (r.legacy ? ' (later while another registered project still searches with nomic)' : ''));
    } else if (!active.legacy && !s.target) { // with a target, the return is already under way (its line above)
      lines.push('no rollback copy is kept (its nomic family was removed); returning to nomic is `space pin`, which makes its vectors again '
        + '(minutes for entries, hours for files and sessions): a model decision, not an outage remedy');
    }
    // 6. Rows failing three or more times (S2), by family.
    const byTable = new Map<string, { rowids: number[]; family: FamilyStatusData }>();
    for (const row of s.attemptRows) {
      const family = [s.active, s.target, s.retained].find(f => f && (f.table === row.table || spaceFamilySetForTable(f.table)?.pieces === row.table));
      if (!family) continue;
      const entry = byTable.get(family.table) ?? { rowids: [], family };
      entry.rowids.push(row.rowid); byTable.set(family.table, entry);
    }
    for (const { rowids, family } of byTable.values()) {
      const labels = rowLabels(db, s.consumer, rowids, ctx), model = modelName(family.spaceId);
      const total = family.rowsWithThreeOrMoreAttempts || rowids.length;
      lines.push(retryingRowsText(name, model, total, [...new Set(rowids)].map(id => labels.get(id)!), family.role));
      anomalies.push(`${name}: ${total} ${rowNoun(name, total)} failed to embed in ${model} three or more times; see vector_provenance.consumers`);
    }
    // The first failure can strand a row too; this observation is independent of S2's three-attempt warning and of
    // full source coverage counts. No extra line (or output field) when the family has no work rows.
    for (const family of [s.active, s.target, s.retained]) {
      const work = family?.retryWork;
      if (!family || !work) continue;
      lines.push(`retry work in ${family.spaceId ?? family.table} (${family.role}): ${work.waiting} waiting family-work rows; `
        + `${work.overdue} overdue${work.oldestDueAt === null ? '' : `; oldest due ${localOffsetTime(work.oldestDueAt)}`}`
        + '; deadlines only, not proof that source and service gates admit these rows');
    }
    // 7. Pin, or what this computer selects.
    lines.push(...selectionLines(s, ctx));
    consumers[name] = lines;
  }
  return { consumers };
}

/** Whether meaning search works on the active family here; empty when this report carries no window's service facts. */
function meaningClause(service: Service, model: string, fallback: boolean): string {
  const words = fallback ? `through this project's nomic vectors while the ${model} model is unavailable` : 'words only';
  const unavailable = model === 'nomic' ? 'words only' : words;
  switch (service.kind) {
    case 'unknown': return '';
    case 'serving': return '; meaning search: available';
    case 'not_started': return `; meaning search: available (the ${model} service starts on first use)`;
    case 'recovering': return `; meaning search: ${unavailable} (the ${model} service is down and retrying by itself)`;
    case 'needs_attention': return `; meaning search: ${unavailable} (the ${model} service needs attention; see embedding_service.models)`;
    case 'refused': return `; meaning search: ${unavailable} (the ${model} service cannot start here; see ${model === 'nomic' ? 'embedding_service' : 'embedding_service.models'})`;
    case 'other_mode': return `; meaning search: words only (${VECTOR_REASON_PHRASES.space_mismatch})`;
    case 'unavailable_here': return `; meaning search: ${service.variant === 'cpu_only' ? 'words only' : unavailable}`;
  }
}

function withheldCause(db: Database, family: FamilyStatusData): { cause: WithheldCause; since?: string } | null {
  if (!family.present) return family.legacy && !family.spaceId ? null : { cause: 'table_missing' };
  if (!familyIntegrityGate(db, family.table)) return null;
  if (vectorTableChecking(db, family.table)) return { cause: 'audit' };
  if (familyRebuildPending(db, family.table)) {
    let since: string | undefined;
    try { const at = JSON.parse(once<{ value: string }>(db, 'SELECT value FROM project_meta WHERE key=?', INDEX_TABLES_RECREATED_KEY)?.value ?? 'null')?.at;
      if (typeof at === 'string') since = sqlTime(at); } catch { /* the date is optional */ }
    return { cause: 'rebuilt', ...(since ? { since } : {}) };
  }
  return { cause: 'triggers' };
}

function targetLines(db: Database, s: ConsumerSwitchStatus, ctx: SpaceStatusContext, anomalies: string[]): string[] {
  const t = s.target!, name = CONSUMER_NAMES[s.consumer], model = modelName(t.spaceId), c = t.counts;
  const lines: string[] = [];
  const longRows = c ? c.piecesComplete + c.piecesPending : 0;
  const pieces = longRows > 0 ? ` (and ${c!.piecesComplete} of ${longRows} long ${longRows === 1 ? "entry's" : "entries'"} pieces)` : '';
  const progress = c ? `${c.complete} of ${c.current} ${rowNoun(name, c.current)} made${pieces}${c.unembeddable ? `; ${c.unembeddable} cannot be embedded (searched by words)` : ''}`
    : 'progress unreadable here';
  if (t.parked) {
    lines.push(`parked ${spaceText(t)}: ${progress}; not filled while ${s.pin ? 'the pin names another model' : 'this computer does not select it or cannot serve it'}; `
      + `dropped at this project's first open on or after ${s.parkedUntil ? localOffsetTime(s.parkedUntil) : 'its 90-day backstop'} unless filling resumes`);
    return lines;
  }
  let phase: string;
  if (s.consumer === 'files' && c && c.pending > 0) {
    const source = fileSourceState(db, { verifySpans: false });
    const ready = source.schema_available && source.state === 'ready' && source.layout_version === REQUIRED_FILE_LAYOUT_VERSION && source.exception_bound_ok;
    phase = ready ? 'filling' : `waiting for the file layout to be re-cut (CP-111: ${source.state}${source.exception_bound_ok ? '' : ', more failed files than its bound'})`;
  } else phase = c && c.pending === 0 ? 'filled; its pre-switch check runs next' : 'filling';
  const left = c && c.pending > 0 ? `; ${remainingWork(t, c, ctx)}` : '';
  const check = s.lastCheck;
  const checkText = !check ? 'not yet' : check.result === 'pass' ? 'passed'
    : check.result.startsWith('fail:') ? `failed (${checkCause(check.result, name, model)})`
      : `deferred (${checkCause(check.result, name, model)}); it re-runs by itself`;
  lines.push(`moving to ${spaceText(t)}: ${progress}${left}; ${phase}; last check: ${checkText}`);
  if (check?.result.startsWith('fail:')) {
    lines.push(checkFailedText(name, model, modelName(s.active.spaceId), checkCause(check.result, name, model), check.at ? sqlTime(check.at) : undefined));
    anomalies.push(`${name}: the switch to ${model} is waiting on a failed pre-switch check; lead agent: see vector_provenance.consumers`);
  }
  return lines;
}

function selectionLines(s: ConsumerSwitchStatus, ctx: SpaceStatusContext): string[] {
  if (s.pin) {
    return [`pinned to ${s.pin.space} since ${sqlTime(s.pin.at)} (${JSON.stringify(s.pin.reason)}); this computer's selection does not `
      + 'apply until `space follow` clears the pin'];
  }
  if (!ctx.selection) return [];
  if (modeOf(ctx) !== 'gpu') return ['pinned: no; this computer runs CPU-only and moves no project by itself'];
  const selected = ctx.selection.gpuSpace;
  const lines = [`pinned: no (follows this computer's selection: ${selected})`];
  if (s.wantedRole === 'retained') {
    lines.push(`this computer selects the ${modelName(selected)} model, which this project keeps as its rollback copy; returning to it is `
      + '`space rollback`, a model decision, not an outage remedy');
  } else if (s.wantedRole === 'other') {
    // Why it has not started, when this window knows (stream A's verdict; the script's data-only report has no window).
    const llama = llamaModelForSpace(selected);
    const verdict = llama && ctx.local && ctx.provider ? spaceServableHere(ctx.provider, llama.spaceId) : null;
    const why = verdict && !verdict.servable ? `; it cannot run here (${verdict.reason}; see embedding_service.models)` : '';
    lines.push(`this computer selects the ${modelName(selected)} model; no move to it has started for these ${CONSUMER_NAMES[s.consumer]}${why}`);
  }
  return lines;
}

/** The per-model service lines of 2.14 (local project only), with their setup actions; null when only nomic is in play. */
export function spaceModelLines(db: Database, ctx: SpaceStatusContext, anomalies: string[]): string[] | null {
  if (!ctx.local || !ctx.provider) return null;
  // Roles only (metadata reads): the counted switch status was already read once for vector_provenance.
  const reader = uncachedReads(db);
  const uses = new Map<string, string[]>();
  const use = (model: string, text: string) => { const list = uses.get(model) ?? []; list.push(text); uses.set(model, list); };
  if (vectorConsumersAvailable(reader)) for (const consumer of VECTOR_CONSUMERS) {
    const name = CONSUMER_NAMES[consumer];
    for (const family of consumerFamilies(reader, consumer)) {
      use(modelName(family.spaceId), family.role === 'active' ? `active for ${name}` : family.role === 'retained'
        ? `kept for rollback for ${name}` : `${family.parked ? 'parked' : 'filling'} for ${name}`);
    }
  }
  const selectionOnly = new Set<string>();
  if (ctx.selection && modeOf(ctx) === 'gpu' && !uses.has(modelName(ctx.selection.gpuSpace))) {
    use(modelName(ctx.selection.gpuSpace), "this computer's selection"); selectionOnly.add(modelName(ctx.selection.gpuSpace));
  }
  if (![...uses.keys()].some(model => model !== 'nomic')) return null;
  const lines: string[] = [];
  for (const [model, roles] of uses) {
    const space = model === 'nomic' ? null : Object.values(LLAMA_MODELS).find(item => item.friendlyName === model)?.spaceId ?? model;
    const other = [...uses.keys()].find(name => name !== model && !(name === 'nomic' && (ctx.provider?.platformUnavailable || modeOf(ctx) === 'gpu' && !buildHasNomicGpu())));
    const service = serviceFor(space, ctx, []);
    const who = `${model} (${roles.join('; ')})`;
    const othersNote = process.platform === 'linux' ? 'continue, and note words-only search while this model is unavailable; no nomic GPU fallback exists here'
      : model === 'nomic' ? undefined
      : "continue: this project's searches use its nomic vectors meanwhile, or words only where it keeps none; say which in your reports";
    switch (service.kind) {
      case 'serving': lines.push(`${who}: serving`); break;
      case 'not_started': lines.push(`${who}: not running in this window; ${selectionOnly.has(model) ? 'no family of this project uses it yet' : 'it starts on first use'}`); break;
      case 'recovering': {
        lines.push(`${who}: down since ${service.gpu.since ?? 'the recorded incident'}; SAMS retries by itself`);
        if (model !== 'nomic') anomalies.push(`${model} embedding service recovering (retries by itself)`);
        break;
      }
      case 'needs_attention': {
        lines.push(`${who}: needs attention. ${gpuStatusSetupAction(service.gpu, { model, ...(other ? { other } : {}), ...(othersNote ? { othersNote } : {}) })}`);
        if (model !== 'nomic') anomalies.push(`${model} embedding service needs attention (lead agent: see embedding_service.models)`);
        break;
      }
      case 'refused': {
        if (service.reason === 'nomic_unavailable') { lines.push(`${who}: unavailable in this window (see embedding_service.reason)`); break; }
        const r = service.refusal;
        lines.push(`${who}: refused. ${service.reason === 'insufficient_gpu_memory'
          ? insufficientGpuMemoryText(model, r?.totalMiB ?? undefined, r?.needMiB ?? undefined) : modelSetupRefusedText(model, r?.cause)}`);
        anomalies.push(`${model} embedding service ${service.reason === 'insufficient_gpu_memory' ? 'cannot fit on this GPU' : 'refused to start'} (lead agent: see embedding_service.models)`);
        break;
      }
      case 'unavailable_here': lines.push(`${who}: unavailable in this ${service.variant === 'broker_disabled' ? 'window (the embedding broker is off)'
        : service.variant === 'window' ? "window (its embedding service was not set up to run it)" : service.variant === 'cpu_only' ? 'computer (CPU-only)' : 'computer'}`); break;
      case 'other_mode': lines.push(`${who}: CPU-only space; this computer runs in GPU mode`); break;
      case 'unknown': lines.push(`${who}: unknown`); break;
    }
  }
  // 2.14's finalisation line: spaces whose move-off the user has finalised on this computer (embedding_retired_spaces).
  for (const retired of ctx.selection?.retiredSpaces ?? []) {
    lines.push(`${modelName(retired)} (${retired}): the move off it is finalised on this computer. Its rollback copies are removed at `
      + "each project's next open; a project still active on it keeps using it until it moves, which it does when opened if this "
      + 'computer selects and can serve another model and nothing pins it; returning a project to it makes its vectors again');
  }
  return lines;
}

/** The placeholder is not a global outage; the actual engine service still supplies its own verdict. */
export function engineServiceAvailability(ctx: SpaceStatusContext): { available: boolean; reason?: string } {
  const service = serviceFor(llamaModelForSpace(ctx.selection?.gpuSpace ?? '')?.spaceId ?? QWEN3_8B_SPACE.spaceId, ctx, []);
  return service.kind === 'serving' || service.kind === 'not_started' ? { available: true }
    : { available: false, reason: service.kind === 'refused' ? service.reason
      : service.kind === 'unavailable_here' ? 'space_unavailable_here' : 'broker_unavailable' };
}
