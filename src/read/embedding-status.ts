/** CP-stm-106: read-only, content-free currency/service diagnostics. No service establishment. */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { fileURLToPath } from 'node:url';
import type { EmbeddingProvider } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { canStoreInto, meaningUsable, vectorProvenanceAvailable, vectorFamilyPopulation } from '../embedding/vector-space.js';
import { familiesInDatabase, vectorFamilies, vectorFamilySourcesPresent, vectorFamilyStatusCounts } from '../embedding/vector-family.js';
import { getEmbeddingRecovery } from '../lifecycle/embedding-recovery.js';
import { unembeddableCounts } from '../embedding/unembeddable.js';
import { vectorCurrencyJobWork, VECTOR_JOB_CHECKPOINT_PREFIX, VECTOR_JOB_CHECK_SPACE } from '../lifecycle/vector-currency.js';
import { localOffsetTime, providerRecoveryView, providerVectorSpace } from '../embedding/visibility.js';
import { readGpuIncidents, summarizeGpuIncidents } from '../embedding/broker/gpu-incidents.js';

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
/** Explicit check/repair commands; emitted only at the point a currency/backlog problem is reported. */
export function vectorAuditCommands(databasePath: string): { check: string; repair: string; boundary: string } {
  const script = fileURLToPath(new URL('../../scripts/vector-audit.ts', import.meta.url));
  const prefix = `bun --no-env-file ${quote(script)} --db ${quote(databasePath)}`;
  return { check: `${prefix} --check`, repair: `${prefix} --repair`,
    boundary: 'Check is read-only. Repair changes only derived vector provenance, vector rows and embedding status, and re-arms checkpointed legacy checks for the next normal job pass; it does not embed, edit entry bodies/history/FTS or restart the GPU. Obtain authorization before production execution. Pending work alone is not evidence of stale vectors.' };
}

/** Remote projects get data observations, never another process's GPU/service facts. */
export function vectorStatus(db: Database, provider: EmbeddingProvider | null, _meta: ReadonlyMap<string, string>,
  databasePath: string, anomalies: string[]): Record<string, unknown> {
  let opened = false;
  try {
    db.exec('SAVEPOINT vector_status_read'); opened = true;
    const metadata = new Map(all<{ key: string; value: string }>(db,
      "SELECT key,value FROM project_meta WHERE key LIKE 'vector_%' OR key='embedding_drains_parked'")
      .map(row => [row.key, row.value]));
    const result = vectorStatusSnapshot(db, provider, metadata, databasePath, anomalies);
    const runtime = getEmbeddingRecovery(db)?.status();
    if (runtime) result.runtime = { ...runtime,
      observation: 'This process only; claim-eligible work is sampled separately from stored-vector counts.' };
    return result;
  } catch {
    return { state: 'unknown', observation: 'Currency data unreadable; counts and eligibility are unknown, not zero.' };
  } finally { if (opened) db.exec('RELEASE vector_status_read'); }
}

function vectorStatusSnapshot(db: Database, provider: EmbeddingProvider | null, meta: ReadonlyMap<string, string>,
  databasePath: string, anomalies: string[]): Record<string, unknown> {
  const reader = uncachedReads(db), mode = provider ? provider.embeddingMode ?? 'gpu' : null;
  if (!vectorProvenanceAvailable(reader)) return { state: 'not_migrated', observation: 'Words only until this project is next opened with the current build.' };
  const observed = providerVectorSpace(provider);
  const tables: Record<string, unknown> = {};
  let pending = 0, checking = false, withoutProvenance = 0;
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
    try {
      if (!vectorFamilySourcesPresent(reader, descriptor)) {
        tables[label] = { family, state: 'not_installed', observation: 'Compiled family source tables are absent.' };
        continue;
      }
      const declaration = once<{ space_id: string | null; label: string | null; dimensions: number | null; legacy_label: string | null }>(db, `
        SELECT t.space_id,s.label,s.dimensions,t.legacy_label FROM vector_table_spaces t
        LEFT JOIN vector_spaces s ON s.space_id=t.space_id WHERE t.vec_table=?`, family);
      const population = vectorFamilyPopulation(reader, family, observed, mode ?? undefined);
      // State drain claims only current active types. Other families define their own semantic statuses.
      const statuses = family === 'vec_state_entries' ? Object.fromEntries(all<{ embedding_status: string; n: number }>(db, `
        SELECT embedding_status,count(*) AS n FROM state_entries WHERE invalid_at IS NULL AND type IN (${activeTypes})
        GROUP BY embedding_status`).map(row => [row.embedding_status, row.n])) : vectorFamilyStatusCounts(reader, family);
      pending += statuses?.pending ?? 0;
      const completeWithoutProvenance = count(db, `SELECT count(*) AS n FROM (${descriptor.sourceRowidsSql}) s
        LEFT JOIN vector_provenance p ON p.vec_table=? AND p.vec_rowid=s.rowid WHERE s.status='complete' AND p.pid IS NULL`, family);
      withoutProvenance += completeWithoutProvenance;
      const isChecking = meta.get(`vector_checking:${family}`) === 'true'; checking ||= isChecking;
      const usable = observed ? meaningUsable(reader, family, observed) : null;
      const storing = mode ? canStoreInto(reader, family, mode) : null;
      const verdicts = observed ? all<{ cohort: string; verdict: string }>(db, `
        SELECT legacy_space_id AS cohort,verdict FROM vector_legacy_verdicts WHERE vec_table=? AND space_id=?
        ORDER BY legacy_space_id`, family, observed.spaceId) : 'not_yet_observed';
      tables[label] = { family, active_space: declaration?.space_id ? { id: declaration.space_id,
        label: declaration.label, dimensions: declaration.dimensions } : null,
        legacy_label: declaration?.legacy_label ?? null, stored_vectors: population?.total ?? 'unknown', legacy_vectors: population?.legacy ?? 'unknown',
        produced_vectors: population?.produced ?? 'unknown',
        eligible_vectors: !observed ? 'not_yet_observed' : !population ? 'unknown' : usable?.usable ? population.eligible : 0,
        ineligible_vectors: !observed ? 'not_yet_observed' : !population ? 'unknown' : usable?.usable ? population.ineligible : population.total,
        complete_without_provenance: completeWithoutProvenance, by_embedding_status: statuses ?? 'unknown',
        // CP-stm-111 v0.5.1: of the `failed` rows, those refused before inference; found by words only.
        unembeddable: unembeddableCounts(db, family),
        parked: typeof parked[label] === 'number' ? parked[label] : 'unknown', checking: isChecking,
        can_store: storing?.allowed ?? 'unknown', can_compare: usable?.usable ?? 'not_yet_observed',
        ...(usable?.reason ? { reason: usable.reason } : !storing?.allowed && storing ? { reason: storing.reason } : {}),
        verdicts };
      if (isChecking) anomalies.push(`${label} provenance triggers were reinstalled; meaning resumes after the currency check (no action needed)`);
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
  if (checking || checkpoints.length || pending > 0 || currentLegacy > 0 || withoutProvenance > 0 || unresolvedAudit) result.audit = vectorAuditCommands(databasePath);
  return result;
}

export function gpuStatus(provider: EmbeddingProvider, anomalies: string[]): Record<string, unknown> {
  const view = providerRecoveryView(provider);
  const state = view.modeConflict ? 'not_started' : view.state;
  const down = state === 'recovering' || state === 'needs_attention';
  const record = down ? view.snapshot?.record : null;
  const incidentStartedAtMs = record?.incidentStartedAtMs ?? null;
  const result: Record<string, unknown> = { state };
  if (view.snapshot?.recordsUnusable) result.record_condition = 'unreadable_or_unusable';
  if (down && !view.observedSpace) result.observation = 'Recovery record observed; this process has not yet observed a successful vector.';
  if (record) Object.assign(result, { ...(incidentStartedAtMs === null ? {} : { since: localOffsetTime(incidentStartedAtMs) }),
    earliest_retry_at: localOffsetTime(view.snapshot!.earliestRetryAtMs), consecutive_failures: record.consecutiveFailures,
    retry_observation: 'Earliest permitted election, not an event scheduled while no eligible work waits.' });
  else if (down && view.snapshot?.pendingFailure && !view.snapshot.pendingFailure.beforeCurrentBoot) Object.assign(result, {
    since: localOffsetTime(view.snapshot.pendingFailure.markedAtMs), consecutive_failures: 'not_yet_counted',
    earliest_retry_at: localOffsetTime(Math.max(Date.now(), view.snapshot.earliestRetryAtMs)),
    retry_observation: 'The next elector reconciles this marked failure; no failure count is inferred from the open generation.' });
  const root = provider.brokerRuntimeDirectory;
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
  if (down) anomalies.push(`GPU embedding service ${state === 'needs_attention' ? 'needs attention (lead agent: see setup action)' : 'recovering (retries by itself)'}`);
  return result;
}

/** Status-only form may carry recorded incident times; search uses a separate time-free action. */
export function gpuStatusSetupAction(gpu: Record<string, unknown>): string {
  return `GPU embedding has failed ${gpu.consecutive_failures ?? 'an unknown number of'} times since ${gpu.since ?? 'the recorded incident'}; last cause: ${gpu.last_failure_cause ?? 'not retained'}. SAMS keeps retrying every 10 minutes while work waits, and at once after a reboot; nothing is lost meanwhile. Lead agent: first search SAMS for an observation of this incident (start time ${gpu.since ?? 'see incident log'}); if one exists, it has been reported, so add only a changed cause. Otherwise find the cause read-only: compare the failure times listed here with the Windows System log, following sams/docs/gpu-incident-diagnosis.md, then tell the user the likely cause once and have state-manager record the observation. A reboot or driver change is the user's to do. Other agents: continue, and note words-only search in your reports. Do not stop broker processes or change SAMS configuration. CPU-only mode is not a remedy for a failing GPU: entries with GPU-space vectors are searched by words only in CPU-only mode.`;
}
