/** CP-stm-084: on-demand integrity/curation observations, with no repair or consumption. */
import { Database as SqliteDatabase, type Database } from 'bun:sqlite';
import type { EmbeddingProvider, StatusInput, ProjectStatusReport, StatusHostView, SessionIndexRunHealth, SessionScopeStatus } from '../types.js';
import { catalogShape, getOnce } from '../session/session-directory.js';
import { countUnclassifiedSessions } from '../session/session-classification.js';
import { readScopeProgress } from '../session/session-directory.js';
import { ENTRY_TYPES } from '../types.js';
import { MAINTENANCE_INTERVAL } from '../constants.js';
import { startFitStatus } from '../injection/start-fit.js';
import { getEmbeddingAvailability } from '../core/embedding-health.js';
import {
  resolveRegisteredReadProject, openRegisteredReadDb, ownFederationBinding, federationLedgerSummary, type RegisteredReadProject,
} from '../core/federation.js';
import { describeFederationRuntime, type FederationRuntime } from '../plugin/federation-selection.js';
import { getMaintenanceCandidates } from '../lifecycle/maintenance.js';
import { STATE_ENTRY_MISSING_VECTOR_SQL } from '../lifecycle/state-entry-backfill.js';
import type { SessionPipelineState } from '../plugin/liveness.js';
import { readSessionCounter } from '../core/session-clock.js';
import { SEARCH_RANKING_FAMILY, SEARCH_COVERAGE_BACKLOG_WARNING_ROWS, SEARCH_OBSERVATION_REVIEW_BYTES } from '../constants.js';
import {
  SEARCH_COVERAGE_FORMAT, SEARCH_COVERAGE_TOKENIZER, SEARCH_COVERAGE_TABLES, SEARCH_COVERAGE_TRIGGERS,
} from '../core/search-coverage-schema.js';
import { searchObservationProcessCounters } from '../plugin/search-observations.js';
import { owlCorpusStatus } from './search-owl-corpus.js';
import { fileSearchObservationProcessCounters } from '../plugin/search-observations.js';
import { fileSearchObservationAge, fileSearchRetentionLimits } from '../plugin/file-search-retention.js';
import { FILE_SEARCH_OBSERVATION_REVIEW_BYTES } from '../constants.js';
import type { SamsConfig } from '../plugin/config.js';
import { projectConsole, fitBody, clip, CONSOLE_MAX_DAYS, CONSOLE_FULL_PROJECTS, CONSOLE_PROJECT_MAX_BYTES } from '../console/console.js';
import { engineServiceAvailability, gpuStatus, gpuStatusSetupAction, legacyFamilyRole, spaceModelLines, vectorStatus, type SpaceStatusContext } from './embedding-status.js';
import { defaultSelectionStatusText, modelName } from '../embedding/visibility.js';
import { readDefaultSelectionFacts } from '../embedding/default-selection.js';
import { dirname } from 'node:path';
import { fileIndexStatus } from './file-index-status.js';
import { unembeddableCounts } from '../embedding/unembeddable.js';
import { readVectorConsumer } from '../embedding/space-families.js';
import { llamaRequestSpace } from '../embedding/space-readers.js';
import { owlParamsForSpace } from './search-owl-production.js';
import { majorityQualifiedSpace } from '../core/scope-space.js';
import { normaliseFilePath, normaliseRootExclusions, underRootExclusion, type FileScopeConfig } from '../files/scope.js';
import { rootExclusionsFrom } from '../core/root-exclusions.js';

export interface StatusDeps {
  statusHostView?: StatusHostView;
  readDb: Database;
  federationDb: Database | null;
  federationReadDb?: Database | null;
  /** CP-stm-094 A: live federation facts, held by reference (never a copied snapshot). */
  federation?: FederationRuntime;
  projectPath: string;
  embeddingProvider: EmbeddingProvider | null;
  sessionPipeline?: SessionPipelineState;
  /** CP-stm-104: the host's stored sessions, read by the console's SAMS check funnel; absent → funnel unknown. */
  sessionDb?: Database | null;
  /** CP-stm-097 B: present on the v2 host, which registers sams_model_setup; enables embedding_service.model_setup. */
  modelSetup?: { readonly environment: NodeJS.ProcessEnv };
  /** Native host-store reads for the console only; never used by v1 session consumers. */
  funnelHost?: import('../console/funnel.js').FunnelInput['funnelHost'];
  /** CP-stm-104: the console honours the resolved read-output budget and reports the repair_offers switch; CP-stm-119
   *  curation reports the maintenance_notice switch. */
  resolvedConfig?: { read_output_max_bytes?: number; repair_offers?: boolean; maintenance_notice?: boolean } & Partial<FileScopeConfig>
    & Partial<Pick<SamsConfig, 'file_search_observation_active_days' | 'file_search_observation_min_rows'>>
    // CP-stm-108 C17: this computer's space selection and mode, and this window's transport.
    & Partial<Pick<SamsConfig, 'embedding_gpu_space' | 'embedding_retired_spaces' | 'embedding_mode' | 'embedding_mode_key' | 'embedding_broker_enabled' | 'embedding_gpu_space_explicit'>>;
}

/** CP-stm-108: what the per-consumer report needs from the resolved configuration; service facts for the local project only. */
function spaceStatusContext(deps: StatusDeps, local: boolean): SpaceStatusContext {
  const config = deps.resolvedConfig;
  return {
    ...(typeof config?.embedding_gpu_space === 'string'
      ? { selection: { gpuSpace: config.embedding_gpu_space, retiredSpaces: config.embedding_retired_spaces ?? [] } } : {}),
    ...(config?.embedding_mode ? { mode: config.embedding_mode } : {}),
    ...(typeof config?.embedding_broker_enabled === 'boolean' ? { brokerEnabled: config.embedding_broker_enabled } : {}),
    provider: local ? deps.embeddingProvider : null, local,
  };
}
export type { StatusInput, ProjectStatusReport } from '../types.js';

const active = ENTRY_TYPES.map(type => `'${type}'`).join(', ');
// Maintenance records these skip/deferral outcomes in tasks_run, not just tasks_skipped.
const sessionBackfillSkipMarkers = new Set([
  'session_indexing_backfill:skipped_v2_suspected',
  'session_indexing_backfill:skipped_no_session_scope',
  // Recorded by pre-CP-stm-094 windows sharing this database; still a skip.
  'session_indexing_backfill:skipped_no_project_id',
  'session_indexing_backfill:deferred_state_queue',
  'session_indexing_backfill:skipped_no_session_db',
  'session_indexing_backfill:skipped_disposed',
  'session_indexing_backfill:skipped_no_run_starter',
]);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const iso = (time: string | null | undefined): string | null => {
  if (!time) return null;
  const normalized = /(?:Z|[+-]\d\d:\d\d)$/.test(time) ? time : `${time.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** The health projection stays small even when the durable summary lists oversized reads. */
function sessionIndexLastRun(raw: string | null): SessionIndexRunHealth {
  if (raw === null) return 'unknown';
  try {
    const result: unknown = JSON.parse(raw);
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return 'unknown';
    const run = result as Record<string, unknown>, drain = run.drain;
    if (!['complete', 'error', 'deferred_busy'].includes(run.outcome as string)
      || drain === null || typeof drain !== 'object' || Array.isArray(drain)) return 'unknown';
    const health = drain as Record<string, unknown>;
    if (typeof health.ran !== 'boolean' || typeof health.write_failed !== 'boolean' || !Number.isSafeInteger(health.claims_stranded)
      || (health.claims_stranded as number) < 0) return 'unknown';
    const steps = run.steps === 'full' || run.steps === 'cleanup_only' || run.steps === 'pending_only' ? run.steps : 'unknown';
    const observation = steps === 'cleanup_only' ? 'Cleanup-only run; indexing health not established.'
      : steps === 'pending_only' ? 'Pending-only drain; indexing health not established.'
      : !health.ran ? 'Embedding drain not run; indexing health not established.' : null;
    return {
      trigger: run.trigger === 'startup' || run.trigger === 'maintenance' || run.trigger === 'on_demand' ? run.trigger : 'unknown',
      steps,
      finished_at: typeof run.finished_at === 'string' ? iso(run.finished_at) ?? 'unknown' : 'unknown',
      outcome: run.outcome as 'complete' | 'error' | 'deferred_busy',
      drain: health.ran ? { ran: true, write_failed: health.write_failed, claims_stranded: health.claims_stranded as number }
        : { ran: false, write_failed: 'not run', claims_stranded: 'not run' },
      ...(observation ? { observation } : {}),
    };
  } catch { return 'unknown'; }
}

/** A recorded run's failures as anomalies; a drain that did not run establishes nothing either way. */
function runHealthAnomalies(run: Exclude<SessionIndexRunHealth, 'unknown'>, label: string, anomalies: string[]): void {
  if (run.outcome !== 'complete') anomalies.push(`${label} outcome: ${run.outcome}`);
  if (run.drain.ran) {
    if (run.drain.write_failed) anomalies.push(`${label} failed to write embeddings`);
    if (run.drain.claims_stranded > 0) anomalies.push(`${label} left ${run.drain.claims_stranded} stranded claims`);
  }
}

/**
 * CP-stm-086 B1: the last index-table re-creation (or deferral). An event record: the session
 * rebuild counts as completed only once a full run has completed after it (the batch catch-up
 * runs until no message is left after the cursor) - read from the last FULL run (B3), which a
 * later cleanup-only run cannot replace.
 */
function indexTablesRecreated(
  raw: string | null, lastFullRun: SessionIndexRunHealth,
): ProjectStatusReport['index_tables_recreated'] {
  if (raw === null) return 'none';
  try {
    const record: unknown = JSON.parse(raw);
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return 'unknown';
    const { at, created, deferred, session_index_reset: reset } = record as Record<string, unknown>;
    const when = typeof at === 'string' ? iso(at) : null;
    if (!when || !Array.isArray(created) || !Array.isArray(deferred) || typeof reset !== 'boolean') return 'unknown';
    const names = (list: unknown[]) => list.filter((table): table is string => typeof table === 'string');
    const completed = lastFullRun !== 'unknown' && lastFullRun.steps === 'full' && lastFullRun.outcome === 'complete'
      && lastFullRun.finished_at !== 'unknown' && lastFullRun.finished_at >= when;
    return {
      at: when,
      created: names(created),
      deferred: names(deferred),
      session_index_reset: reset,
      session_rebuild: !reset ? 'not_reset' : completed ? 'completed' : 'in_progress',
    };
  } catch { return 'unknown'; }
}

/**
 * CP-stm-087: observed word-match-index mode and search/fetch observation size. Statements are prepared and finalized
 * here (not query-cached) so remote status stays within Bun's close-time finalization of cached statements.
 * Never builds, repairs or migrates anything; unavailable figures are 'unknown', not zero.
 */
function searchStatus(db: Database, local: boolean, anomalies: string[]): Record<string, unknown> {
  const once = <T>(sql: string): T | null => {
    const statement = db.prepare(sql);
    try { return (statement.get() as T | null) ?? null; } finally { statement.finalize(); }
  };
  let index: Record<string, unknown>;
  if (SEARCH_RANKING_FAMILY !== 'b2c') index = { mode: 'not-used-by-this-release' };
  else {
    const condition = inspectCoverageStore(once);
    if (condition.state === 'usable') {
      const pending = condition.pending;
      index = pending === 0 ? { mode: 'ready', pending_rows: 0 }
        : { mode: 'degraded', pending_rows: pending, observation: 'Searches stay exact; pending rows are tokenized per query until the external build drains them.',
          ...(pending > SEARCH_COVERAGE_BACKLOG_WARNING_ROWS ? { backlog_warning: `More than ${SEARCH_COVERAGE_BACKLOG_WARNING_ROWS} pending rows (a labelled heuristic, not a latency budget)` } : {}) };
      if (pending > SEARCH_COVERAGE_BACKLOG_WARNING_ROWS) anomalies.push(`Word-match index has ${pending} pending rows; run the external build`);
    } else if (condition.state === 'disabled') index = { mode: 'disabled' };
    else if (condition.state === 'absent') {
      index = { mode: 'needs-build', reason: 'not installed in this database' };
      anomalies.push('Word-match index not installed; searches use exact uncached coverage');
    } else if (condition.state === 'needs_build' || condition.state === 'unknown') {
      index = { mode: condition.state === 'needs_build' ? 'needs-build' : 'unknown', reason: condition.reason };
      anomalies.push(`Word-match index ${condition.state === 'needs_build' ? 'needs reinstall' : 'unreadable'}: ${condition.reason}`);
    } else index = { mode: 'unknown' };
  }
  let observations: Record<string, unknown> | 'unknown';
  try {
    const row = once<{ events: number; searches: number; fetches: number; payload_bytes: number }>(
      'SELECT events, searches, fetches, payload_bytes FROM search_observation_meta WHERE id = 1');
    observations = row ? { ...row, review_bytes: SEARCH_OBSERVATION_REVIEW_BYTES, review_reached: row.payload_bytes >= SEARCH_OBSERVATION_REVIEW_BYTES,
      observation: 'Logical payload bytes only; SQLite page/index overhead and backup copies are not counted.' } : 'unknown';
    if (row && row.payload_bytes >= SEARCH_OBSERVATION_REVIEW_BYTES) anomalies.push('Search/fetch observations reached their 1 GB review point');
  } catch { observations = 'unknown'; }
  return {
    ranking_family: SEARCH_RANKING_FAMILY,
    word_match_index: index,
    observations,
    ...(local ? { this_process: { ...searchObservationProcessCounters,
      // CP-stm-120 M2: OWL's retained corpora in this process (resident estimates, not measured memory).
      owl_corpus: owlCorpusStatus(db),
      observation: 'Known to this process since it started; other windows are not counted.' } } : {}),
  };
}

/** Independent population, review point and process counters; never added to A2 or its console. */
function fileObservationStatus(db: Database, local: boolean, deps: StatusDeps): Record<string, unknown> {
  let retained: Record<string, unknown> | 'unknown' = 'unknown';
  const stmt = db.prepare(`SELECT events AS rows,payload_bytes,rows_removed,
    (SELECT MIN(started_at_ms) FROM file_search_observations) AS oldest FROM file_search_observation_meta WHERE id=1`);
  try {
    const row = stmt.get() as { rows: number; payload_bytes: number; rows_removed: number; oldest: number | null } | null;
    if (row) {
      let age: number | null | 'unknown';
      try { age = fileSearchObservationAge(db, row.oldest); } catch { age = 'unknown'; }
      retained = { rows: row.rows, payload_bytes: row.payload_bytes, rows_removed: row.rows_removed,
        oldest_row_active_days: age, rows_per_active_day: row.rows === 0 ? 0 : typeof age === 'number' ? row.rows / (age + 1) : 'unknown',
        review_bytes: FILE_SEARCH_OBSERVATION_REVIEW_BYTES, review_reached: row.payload_bytes >= FILE_SEARCH_OBSERVATION_REVIEW_BYTES };
    }
  } finally { stmt.finalize(); }
  return { retained, ...(local ? { limits: fileSearchRetentionLimits(deps.resolvedConfig), this_process: { ...fileSearchObservationProcessCounters } } : {}),
    observation: 'Logical payload bytes only. Active days are UTC dates with a SAMS session; rows/day spans the oldest retained row through now. Process counts cover only this process. Raising a retention limit does not restore deleted rows.' };
}

/** CP-stm-132: the busy wait for one federation project's metadata read in the space inventory (ms). */
export const SPACE_INVENTORY_BUSY_MS = 100;
/** Registry admission and existence (resolveRegisteredReadProject), then a plain read-only open: the inventory reads one
 * ordinary table, so no extension is loaded. Throws when the project cannot be opened. */
function openInventoryMember(fed: Database, id: string): Database {
  const project = resolveRegisteredReadProject(fed, id);
  const member = new SqliteDatabase(project.dbPath, { readonly: true });
  try { member.exec('PRAGMA query_only = ON'); member.exec(`PRAGMA busy_timeout = ${SPACE_INVENTORY_BUSY_MS}`); return member; }
  catch (error) { member.close(); throw error; }
}
type InventoryMember = { id: string; name: string; state: string | null; files: string | null } | { id: string; name: string; unreadable: string };
/**
 * CP-stm-132 minimum Part A: per searched consumer (entries, files), the qualified space most active federation projects
 * are active in and the projects that are not; and the projects whose space metadata could not be read. Report-only: a
 * snapshot at this status call from each project's vector_consumers row; a project that cannot be read is listed and never
 * fails the report. Sessions are not compared: no multi-project session search reads another project's vectors.
 */
export function federationSearchSpaces(fed: Database, own: { uuid: string | null; db: Database }, anomalies: string[],
  open: (fed: Database, id: string) => Database = openInventoryMember): Record<string, unknown> | 'unknown' {
  let projects: Array<{ id: string; name: string }>;
  try { projects = fed.query<{ id: string; name: string }, []>('SELECT id, name FROM projects WHERE active = 1 ORDER BY name, id').all(); }
  catch { return 'unknown'; }
  const members: InventoryMember[] = projects.map(project => {
    let remote: Database | undefined;
    try {
      const db = project.id === own.uuid ? own.db : (remote = open(fed, project.id));
      return { ...project, state: readVectorConsumer(db, 'state')?.active_space ?? null, files: readVectorConsumer(db, 'files')?.active_space ?? null };
    } catch (error) { return { ...project, unreadable: message(error).replace(/^Validation error on field '[^']*': /, '') }; }
    finally { remote?.close(); }
  });
  const readable = members.filter((member): member is Extract<InventoryMember, { state: string | null }> => !('unreadable' in member));
  const unreadable = members.filter((member): member is Extract<InventoryMember, { unreadable: string }> => 'unreadable' in member);
  const consumer = (key: 'state' | 'files', qualified: (id: string) => boolean) => {
    const counted = (member: (typeof readable)[number]) => member[key] !== null && qualified(member[key]!);
    const space = majorityQualifiedSpace(readable.map(member => ({ projectId: member.id, active: member[key], qualified: counted(member) })));
    const off = space === null ? [] : readable.filter(member => !(counted(member) && member[key] === space));
    return { space, on_space: space === null ? 0 : readable.length - off.length,
      off_space: off.map(member => ({ project: member.name, project_id: member.id, active_space: member[key] })) };
  };
  const entries = consumer('state', id => owlParamsForSpace(id) !== null), files = consumer('files', llamaRequestSpace);
  // Entries: every home in a sams_search's scope sets its space. Files: only homes whose files match the call's filters do
  // (files/search.ts), so the files sentence names that condition (audit S3).
  for (const [noun, call, part] of [['Entries', 'sams_search that includes any of them', entries],
    ['Files', 'file_search in which any of them has files matching its filters', files]] as const) {
    if (!part.off_space.length || part.space === null) continue;
    const model = modelName(part.space);
    anomalies.push(`${noun} of ${part.off_space.length} federation project${part.off_space.length === 1 ? ' are' : 's are'} not on ${model}, `
      + `which ${part.on_space} of ${readable.length} readable projects use: `
      + `${part.off_space.map(member => `${member.project} (${modelName(member.active_space)})`).join(', ')}. A multi-project ${call} `
      + `uses no ${model} meaning for any project it searches: nomic meaning where available, otherwise words only.`);
  }
  if (unreadable.length) anomalies.push(`Space metadata of ${unreadable.length} federation project${unreadable.length === 1 ? '' : 's'} `
    + `could not be read for this status: ${unreadable.map(member => `${member.name} (${member.unreadable})`).join('; ')}.`
    + (entries.space !== null ? ` A multi-project sams_search that cannot open one of them uses no ${modelName(entries.space)} meaning for any project.` : ''));
  return { entries, files, unreadable: unreadable.map(member => ({ project: member.name, project_id: member.id, reason: member.unreadable })) };
}

/** coverageStoreCondition's checks through prepared/finalized statements (see searchStatus). */
function inspectCoverageStore(once: <T>(sql: string) => T | null):
  { state: 'usable'; pending: number } | { state: 'disabled' | 'absent' } | { state: 'needs_build' | 'unknown'; reason: string } {
  try {
    const objects = once<{ objects: string | null }>(`SELECT json_group_array(json_object('type', type, 'name', name, 'sql', sql)) AS objects
      FROM sqlite_master WHERE name IN ('search_cov_state', 'search_cov_dirty', 'search_cov_term', 'search_cov_posting',
        'search_cov_mark_insert', 'search_cov_mark_delete', 'search_cov_mark_update')`);
    const list = JSON.parse(objects?.objects ?? '[]') as Array<{ type: string; name: string; sql: string | null }>;
    if (list.length === 0) return { state: 'absent' };
    const byName = new Map(list.map(o => [o.name, o]));
    for (const table of SEARCH_COVERAGE_TABLES) if (byName.get(table)?.type !== 'table') return { state: 'needs_build', reason: `table ${table} missing` };
    for (const [name, sql] of Object.entries(SEARCH_COVERAGE_TRIGGERS)) {
      const hook = byName.get(name);
      if (hook?.type !== 'trigger') return { state: 'needs_build', reason: `hook ${name} missing` };
      if (hook.sql !== sql) return { state: 'needs_build', reason: `hook ${name} differs` };
    }
    const row = once<{ format: string; tokenizer: string; intent: string; pending: number }>(
      'SELECT format, tokenizer, intent, (SELECT COUNT(*) FROM search_cov_dirty) AS pending FROM search_cov_state WHERE id = 1');
    if (!row) return { state: 'needs_build', reason: 'state row missing' };
    if (row.format !== SEARCH_COVERAGE_FORMAT || row.tokenizer !== SEARCH_COVERAGE_TOKENIZER) return { state: 'needs_build', reason: 'incompatible format or tokenizer' };
    if (row.intent === 'disabled') return { state: 'disabled' };
    if (row.intent !== 'enabled') return { state: 'needs_build', reason: `unknown intent ${String(row.intent)}` };
    return { state: 'usable', pending: row.pending };
  } catch (error) { return { state: 'unknown', reason: message(error) }; }
}

export async function getStatus(deps: StatusDeps, input: StatusInput): Promise<{ projects: Array<ProjectStatusReport | { project: string; error: string }> }> {
  const localMeta = deps.readDb.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_name', 'project_id')",
  ).all();
  const uuid = localMeta.find(row => row.key === 'project_uuid')?.value;
  const names = localMeta.map(row => row.value);
  const projects: Array<ProjectStatusReport | { project: string; error: string }> = [];
  for (const selector of input.projects ?? [uuid ?? names[0] ?? 'local']) {
    let remote: Database | undefined;
    try {
      const local = names.includes(selector) || (selector === 'local' && !names.length);
      let registration: RegisteredReadProject | undefined;
      let registryError: string | undefined;
      if (local && input.projects === undefined) {
        // Omitted selectors report the already-open project even when registry observation
        // is unavailable. Explicit selectors still obey the exact active-registry contract.
        try { registration = resolveRegisteredReadProject(deps.federationDb, selector); }
        catch (error) { registryError = message(error); }
      } else registration = resolveRegisteredReadProject(deps.federationDb, selector);
      const home = local ? deps.readDb : (remote = openRegisteredReadDb(registration!, deps.federationDb));
      projects.push(await reportProject(home, deps, local, registration, registryError));
    } catch (error) { projects.push({ project: selector, error: message(error) }); }
    finally { remote?.close(); }
  }
  return { projects };
}

export interface ConsoleReport {
  console: { window_days: number; pooled?: Record<string, unknown>; projects: Array<Record<string, unknown>> };
}

/**
 * CP-stm-104 §3.2: the console mode — only the console, for this project or the named ones: the first three in full,
 * any more as headlines, a pooled headline first when several. The serialized whole honours the resolved
 * read_output_max_bytes: each project body gets an equal share, at most 8 KB, trimmed examples last-first.
 */
export async function getConsole(deps: StatusDeps, input: StatusInput): Promise<ConsoleReport> {
  const days = input.console_days!;
  if (!Number.isInteger(days) || days < 1 || days > CONSOLE_MAX_DAYS) throw new Error(`console_days must be a whole number from 1 to ${CONSOLE_MAX_DAYS}`);
  const localMeta = deps.readDb.query<{ key: string; value: string }, []>(
    "SELECT key, value FROM project_meta WHERE key IN ('project_uuid', 'project_name', 'project_id')").all();
  const names = localMeta.map(row => row.value);
  // Audit F12: one console per distinct selector.
  const selectors = [...new Set(input.projects ?? [localMeta.find(row => row.key === 'project_uuid')?.value ?? names[0] ?? 'local'])];
  const budget = deps.resolvedConfig?.read_output_max_bytes ?? 49152;
  const full = Math.min(selectors.length, CONSOLE_FULL_PROJECTS);
  const share = Math.min(CONSOLE_PROJECT_MAX_BYTES, Math.floor((budget - 512 * (selectors.length > 1 ? 2 : 1)) / Math.max(1, full)) - 64);
  const projects: Array<Record<string, unknown>> = [];
  for (const [index, selector] of selectors.entries()) {
    let remote: Database | undefined;
    try {
      const local = names.includes(selector) || (selector === 'local' && !names.length);
      const home = local ? deps.readDb : (remote = openRegisteredReadDb(resolveRegisteredReadProject(deps.federationDb, selector)));
      const body = projectConsole(home, { sessionDb: deps.sessionDb ?? null, funnelHost: deps.funnelHost,
        repairOffers: local ? deps.resolvedConfig?.repair_offers ?? 'unknown' : 'unknown' }, days);
      projects.push(index < CONSOLE_FULL_PROJECTS ? fitBody(body, share)
        : { project: clip(String(body.project), 200), headline: (body.headline as string[]).map(line => clip(line, 300)) });
    } catch (error) { projects.push({ project: clip(selector, 200), error: clip(message(error), 300) }); }
    finally { remote?.close(); }
  }
  const pooled = projects.length > 1 ? {
    projects: projects.length,
    headlines: projects.flatMap(p => (Array.isArray(p.headline) ? [`${p.project}: ${(p.headline as string[])[4] ?? ''}`] : [])),
  } : undefined;
  return fitConsole({ console: { window_days: days, ...(pooled ? { pooled } : {}), projects } }, budget);
}

/**
 * Audit F12: the whole serialized console within the budget. In order: the pooled headlines become a count; full
 * bodies after the first become headlines; headline-only projects are dropped from the end with their number stated;
 * finally only the window, the counts and a note remain.
 */
function fitConsole(report: ConsoleReport, budget: number): ConsoleReport {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (size(report) <= budget) return report;
  const c = report.console;
  if (c.pooled) c.pooled = { projects: c.pooled.projects };
  for (let i = c.projects.length - 1; i >= 1 && size(report) > budget; i--) {
    const p = c.projects[i];
    if (!('detail' in p) && Array.isArray(p.headline) && Object.keys(p).length > 2) c.projects[i] = { project: p.project, headline: p.headline };
  }
  let omitted = 0;
  while (size(report) > budget && c.projects.length > 1) { c.projects.pop(); omitted++; (c as Record<string, unknown>).projects_omitted = omitted; }
  if (size(report) <= budget) return report;
  return { console: { window_days: c.window_days, projects: [], ...({ projects_requested: (c.pooled?.projects as number | undefined) ?? c.projects.length + omitted,
    detail: 'omitted: over the output budget; call once per project' } as Record<string, unknown>) } } as ConsoleReport;
}

/**
 * CP-stm-094 E3/E5: the session-history scope of this database - own (certified), withheld
 * (classified, not admitted), source-absent legacy (awaiting the one-time census-bound plan) and
 * unclassified indexed sessions, plus the recorded classification progress. Counts only: no
 * store addresses. A read failure is `unknown`, never zero.
 */
function sessionScopeStatus(db: Database, anomalies: string[]): SessionScopeStatus {
  try {
    const shape = catalogShape(db);
    if (shape !== 'present') {
      anomalies.push(`Session ownership catalog ${shape}: session list/search scope unavailable for this project`);
      return { catalog: shape };
    }
    const counts = getOnce<{ own: number; withheld: number; source_absent: number }>(db, `
      SELECT
        (SELECT COUNT(*) FROM session_index_directories WHERE directory_key IS NOT NULL) AS own,
        (SELECT COUNT(*) FROM session_index_directories WHERE directory_key IS NULL AND source_key IS NOT NULL) AS withheld,
        (SELECT COUNT(*) FROM session_index_directories WHERE directory_key IS NULL AND source_key IS NULL) AS source_absent`)!;
    const unclassified = countUnclassifiedSessions(db);
    let progress: Record<string, unknown> | 'no record' | 'unknown';
    try {
      const recorded = readScopeProgress(db);
      progress = recorded ? { ...recorded } : 'no record';
    } catch {
      progress = 'unknown';
      anomalies.push('Session scope classification record unreadable');
    }
    return {
      catalog: 'present', own_sessions: counts.own, withheld_sessions: counts.withheld,
      source_absent_legacy_sessions: counts.source_absent, unclassified_sessions: unclassified, progress,
    };
  } catch (error) {
    return { catalog: 'unknown', error: message(error) };
  }
}

async function reportProject(db: Database, deps: StatusDeps, local: boolean, registry?: RegisteredReadProject, registryError?: string): Promise<ProjectStatusReport> {
  // Bun 1.3.14 close() finalizes only 20 cached query texts (remote status uses 17); growth past 20 needs explicit finalization.
  const rows = db.query<{ key: string; value: string; modified_at: string }, []>('SELECT key, value, modified_at FROM project_meta').all();
  const meta = new Map(rows.map(row => [row.key, row]));
  const value = (key: string) => meta.get(key)?.value ?? null;
  const uuid = value('project_uuid');
  const name = value('project_name') ?? value('project_id') ?? registry?.name ?? 'local';
  const path = local ? deps.projectPath : registry!.path;
  const anomalies: string[] = [];
  const native = local ? deps.statusHostView : undefined;
  if (registryError) anomalies.push(`Project registry observation unavailable: ${registryError}`);
  if (registry && registry.id !== uuid) anomalies.push(`Project identity mismatch: registry ${registry.id}, opened ${uuid ?? 'missing'}`);
  function counts(table: string, where = ''): Record<string, number> {
    return Object.fromEntries(db.query<{ embedding_status: string; count: number }, []>(
      `SELECT embedding_status, COUNT(*) AS count FROM ${table} ${where} GROUP BY embedding_status`,
    ).all().map(row => [row.embedding_status, row.count]));
  }
  const stateCounts = counts('state_entries', `WHERE invalid_at IS NULL AND type IN (${active})`);
  // CP-stm-086 B1: a restored database whose index re-creation is deferred has no session table;
  // report that instead of failing the whole status.
  let sessionCounts: Record<string, number> = {};
  try { sessionCounts = counts('session_message_embeddings'); }
  catch (error) { anomalies.push(`Session index unreadable: ${message(error)}`); }
  // CP-stm-108: these embedding_status counts are nomic's family. Once another family is active they describe a
  // rollback copy (or, after its purge, nothing maintained), so they no longer raise anomalies about this project's search.
  const stateLegacy = legacyFamilyRole(db, 'state'), sessionLegacy = legacyFamilyRole(db, 'sessions');
  let missing: number | 'unknown' | 'not_applicable';
  let vectorError: string | undefined;
  if (stateLegacy === 'unused') missing = 'not_applicable';
  else try {
    missing = db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM state_entries
      WHERE embedding_status = 'complete' AND ${STATE_ENTRY_MISSING_VECTOR_SQL}`).get()!.count;
    if (missing > 0 && stateLegacy === 'active') anomalies.push(`${missing} current entries marked complete lack a stored vector`);
  } catch (error) { missing = 'unknown'; vectorError = message(error); anomalies.push(`Vector table unreadable: ${vectorError}`); }
  // CP-stm-111 v0.5.1: name the refused share of `failed`; those rows are found by words only.
  const refusedNote = (table: string) => {
    const counts = unembeddableCounts(db, table);
    if (counts === 'unknown') return ' (refusal record unreadable: how many were refused as input_too_long is unknown)';
    return counts.input_too_long
      ? ` (${counts.input_too_long} refused as input_too_long: text too dense for the model; found by words only)` : '';
  };
  if (stateCounts.failed && stateLegacy === 'active') anomalies.push(`${stateCounts.failed} current state-entry embeddings failed${refusedNote('vec_state_entries')}`);
  if (sessionCounts.failed && sessionLegacy === 'active') anomalies.push(`${sessionCounts.failed} session-message embeddings failed${refusedNote('vec_session_messages')}`);
  const current = readSessionCounter(db);
  let sessionNumbersAhead: number | 'unknown' = 'unknown';
  let sessionNumbersError: string | undefined;
  if (current !== null) {
    try {
      sessionNumbersAhead = db.query<{ count: number }, [number, number, number]>(`SELECT COUNT(*) AS count FROM state_entries
        WHERE invalid_at IS NULL AND type IN (${active})
          AND (created_session_index > ? OR last_useful_accessed_session_index > ? OR last_twu_session_index > ?)`)
        .get(current, current, current)!.count;
      if (sessionNumbersAhead > 0) anomalies.push(`${sessionNumbersAhead} current entries carry a session number above this project's session count (${current})`);
    } catch (error) {
      sessionNumbersError = message(error);
      anomalies.push(`Session-number count unreadable: ${sessionNumbersError}`);
    }
  }
  let maintenance: ProjectStatusReport['maintenance'] = 'no record';
  if (value('last_maintenance_session_index') === null || value('last_maintenance_result') === null) {
    anomalies.push('No maintenance record (absence does not establish that maintenance never ran)');
  } else {
    try {
      const result = JSON.parse(value('last_maintenance_result')!);
      const previous = Number(value('last_maintenance_session_index'));
      const since = current === null ? null : current - previous;
      maintenance = { last_maintenance_session_index: previous,
        recorded_at: iso(meta.get('last_maintenance_session_index')?.modified_at), current_session_index: current,
        sessions_since: since, tasks_run: result.tasks_run, tasks_skipped: result.tasks_skipped,
        budget_exceeded: result.budget_exceeded, duration_ms: result.duration_ms };
      if (since !== null && since >= 2 * MAINTENANCE_INTERVAL) anomalies.push(`${since} sessions since last recorded maintenance`);
      if (since !== null && since < 0) anomalies.push(`The last maintenance record (session ${previous}) is ahead of this project's session count (${current})`);
      if (result.tasks_skipped?.includes('session_indexing_backfill')) anomalies.push('Last maintenance run skipped session_indexing_backfill');
      const skipMarkers = [
        ...(Array.isArray(result.tasks_run) ? result.tasks_run : []),
        ...(Array.isArray(result.tasks_skipped) ? result.tasks_skipped : []),
      ].filter(task => sessionBackfillSkipMarkers.has(task)
        && !(native && task === 'session_indexing_backfill:skipped_no_session_db'));
      if (skipMarkers.length) anomalies.push(`Last maintenance run skipped or deferred session_indexing_backfill: ${[...new Set(skipMarkers)].join(', ')}`);
      if (result.budget_exceeded) anomalies.push('Last maintenance run exceeded its budget');
    } catch (error) { maintenance = { error: message(error) }; }
  }
  // Reuse the metadata snapshot already loaded above: no extra statement or query-cache slot.
  const lastRunRaw = value('session_index_last_run'), lastRun = sessionIndexLastRun(lastRunRaw);
  if (lastRun === 'unknown') {
    if (!native || lastRunRaw !== null) anomalies.push(`Session-index last run unknown: ${lastRunRaw === null ? 'no record' : 'unreadable record'}`);
  }
  else runHealthAnomalies(lastRun, 'Last session-index run', anomalies);
  // CP-stm-086 B3: the last FULL run, which only full runs write. A full run writes both keys in one
  // statement, so equal records are the same run (reported once, above). A different record is
  // a full run a cleanup-only run has since followed: its failure stays visible. An absent record
  // (no full run since B3 was deployed, or since a restore) is reported as unknown without an anomaly.
  const lastFullRunRaw = value('session_index_last_full_run'), lastFullRun = sessionIndexLastRun(lastFullRunRaw);
  if (lastFullRunRaw !== null && lastFullRun === 'unknown') anomalies.push('Session-index last full run unknown: unreadable record');
  else if (lastFullRun !== 'unknown' && lastFullRunRaw !== lastRunRaw) runHealthAnomalies(lastFullRun, 'Last full session-index run', anomalies);
  const recreated = indexTablesRecreated(value('index_tables_recreated'), lastFullRun);
  if (recreated === 'unknown') anomalies.push('Index-table re-creation record unreadable');
  else if (recreated !== 'none') {
    if (recreated.deferred.length > 0) {
      anomalies.push(`Index tables not re-created at ${recreated.at}: ${recreated.deferred.join(', ')} wait for a window with sqlite-vec (their retained vector table must be replaced first)`);
    }
    if (recreated.session_rebuild === 'in_progress') {
      anomalies.push(`Index tables re-created at ${recreated.at} (a restored database?): the session index is rebuilding from all history and no full run has completed since`);
    }
  }
  let notifications: Record<string, unknown>;
  if (!deps.federationReadDb) notifications = { error: 'Read-only federation connection unavailable' };
  else {
    try {
      const unread = deps.federationReadDb.query<{ count: number; oldest: string | null }, [string | null]>(
        'SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM cross_project_notifications WHERE to_project_id = ? AND read = 0',
      ).get(uuid)!;
      const sent = deps.federationReadDb.query<{ newest: string | null }, [string | null]>(
        'SELECT MAX(created_at) AS newest FROM cross_project_notifications WHERE from_project_id = ?',
      ).get(uuid)!;
      notifications = { unread: unread.count, oldest_unread_at: iso(unread.oldest), newest_sent_at: iso(sent.newest) };
    } catch (error) { notifications = { error: message(error) }; }
  }
  const report: ProjectStatusReport = {
    identity: { name, uuid, path, registry_match: registry ? {
      uuid: registry.id === uuid, name: registry.name === name, path: registry.path === path, opened_uuid: uuid,
    } : 'unavailable' },
    state_entries: { by_embedding_status: stateCounts, complete_without_vector: missing,
      ...(stateLegacy === 'active' ? {} : { embedding_status_of: stateLegacy === 'unused'
        ? "nomic's family, removed here when the move off nomic was finalised; these statuses are no longer maintained"
        : `nomic's family, ${stateLegacy === 'retained' ? 'kept for rollback' : 'being made again'}; the active family is in vector_provenance.consumers` }),
      ...(vectorError ? { vector_error: vectorError } : {}),
      session_numbers_ahead: sessionNumbersAhead, ...(sessionNumbersError ? { session_numbers_error: sessionNumbersError } : {}) },
    maintenance, session_index: { session_embedding_cursor: value('session_embedding_cursor'),
      by_embedding_status: sessionCounts,
      ...(sessionLegacy === 'active' ? {} : { embedding_status_of: sessionLegacy === 'unused'
        ? "nomic's legacy family; these statuses are no longer maintained for embedding progress. See vector_provenance.consumers for the active family."
        : `nomic's family, ${sessionLegacy === 'retained' ? 'kept for rollback' : 'being made again'}; the active family is in vector_provenance.consumers` }),
      last_run: lastRun,
      last_full_run: lastFullRun, scope: sessionScopeStatus(db, anomalies),
      ...(native ? { indexing: native.sessionIndexing } : {}),
      ...(deps.statusHostView?.sessionReconciliation ? { v2_reconciliation: deps.statusHostView.sessionReconciliation(db) } : {}) },
    index_tables_recreated: recreated,
    // CP-stm-119 C3: the notice switch is this process's resolved config, known for the own project only.
    notifications, curation: await getMaintenanceCandidates(db, {
      maintenanceNotice: local ? deps.resolvedConfig?.maintenance_notice ?? 'unknown' : 'unknown' }), anomalies,
    search: searchStatus(db, local, anomalies),
  };
  // Design audit SAMS-03 (review round 1): this home's excluded folders inside the project, or 'refused' when it does not
  // admit the project's folder; a file there is never named in this report.
  let rootExclusions: string[] | 'refused';
  try { rootExclusions = rootExclusionsFrom(deps.readDb, path); } catch { rootExclusions = 'refused'; }
  const folders = rootExclusions === 'refused' ? [] : normaliseRootExclusions(rootExclusions);
  const filePathWithheld = rootExclusions === 'refused' ? () => true
    : folders.length ? (file: string) => underRootExclusion(normaliseFilePath(file) ?? '', folders) : undefined;
  Object.assign(report, { file_index: fileIndexStatus(db, local ? deps.resolvedConfig : undefined, rootExclusions) });
  try { Object.assign(report, { file_search_observations: fileObservationStatus(db, local, deps) }); }
  catch { Object.assign(report, { file_search_observations: { retained: 'unknown', ...(local ? { this_process: { ...fileSearchObservationProcessCounters } } : {}) } }); }
  const spaces: SpaceStatusContext = { ...spaceStatusContext(deps, local), ...(filePathWithheld ? { filePathWithheld } : {}) };
  report.vector_provenance = vectorStatus(db, deps.embeddingProvider,
    new Map(rows.map(row => [row.key, row.value])), db.filename || `${path}/.state/sams.db`, anomalies, spaces);
  // CP-stm-108 C17: present only once a second space is in play; an unswitched project's report is unchanged.
  const inPlay = 'consumers' in report.vector_provenance;
  if (local) {
    if (!deps.embeddingProvider) report.embedding_service = 'unknown';
    else {
      // CP-stm-092 P7, inside the existing guards (local report, provider present): this
      // provider's start refusal (known at construction), then the realm condition, then a local
      // composition conflict, then available. One provider's cause is never reported as another's.
      const health = getEmbeddingAvailability();
      const refusal = deps.embeddingProvider.startRefusal;
      const startup = deps.embeddingProvider.startup_detail;
      const localUnavailable = deps.embeddingProvider.localUnavailable;
      const configured = localUnavailable?.reason === 'broker_composition_refused' && localUnavailable.detail === 'model_artifacts_missing'
        ? localUnavailable : null;
      report.embedding_service = health.available && configured
        ? { available: false, ...configured, model_id: deps.embeddingProvider.modelId, dimensions: deps.embeddingProvider.dimensions }
        : deps.embeddingProvider.platformUnavailable ? engineServiceAvailability(spaces) : refusal
        ? { available: false, reason: refusal.reason, detail: refusal.cause, source: 'this_provider' }
        : !health.available
          ? {
            available: false, reason: health.reason, since: new Date(health.enteredAtMs).toISOString(), source: 'realm',
            ...(health.reason === 'broker_cannot_start' ? { detail_unknown: 'entered by another provider in this process' } : {}),
          }
          : startup ? { available: false, reason: 'broker_unavailable', source: 'this_provider' }
            : localUnavailable ? { available: false, reason: localUnavailable.reason,
              ...(localUnavailable.reason === 'broker_unavailable' ? { source: 'this_provider' as const } : {}) } : { available: true };
      if (startup) report.embedding_service.startup_detail = startup;
      const action = deps.embeddingProvider.setup_action ?? startup?.setup_action;
      if (action) report.embedding_service.setup_action = action;
      const gpu = gpuStatus(deps.embeddingProvider, anomalies, inPlay ? 'nomic' : undefined);
      // CP-stm-108 2.14: one line per model once a second model is in play, with that model's own setup action.
      const models = inPlay ? spaceModelLines(db, spaces, anomalies) : null;
      if (models) report.embedding_service.models = models;
      report.embedding_service.mode = deps.embeddingProvider.embeddingMode ?? 'gpu';
      report.embedding_service.mode_source = deps.embeddingProvider.embeddingModeSource ?? 'default';
      const selected = deps.embeddingProvider.embeddingDefaultSelection;
      if (selected) {
        const current = readDefaultSelectionFacts(selected.facts.platform ?? process.platform, { runtimeRoot: dirname(selected.facts.recordPath) });
        report.embedding_service.default_selection = defaultSelectionStatusText(selected, current, {
          mode: deps.embeddingProvider.embeddingMode, modeSource: deps.embeddingProvider.embeddingModeSource,
          modeKey: deps.resolvedConfig?.embedding_mode_key, gpuSpace: spaces.selection?.gpuSpace,
          gpuSpaceExplicit: deps.resolvedConfig?.embedding_gpu_space_explicit === true });
      }
      report.embedding_service.gpu = gpu;
      if (deps.embeddingProvider.embeddingModeAnomaly) {
        report.embedding_service.mode_anomaly = deps.embeddingProvider.embeddingModeAnomaly;
        anomalies.push(deps.embeddingProvider.embeddingModeAnomaly);
      }
      if (deps.embeddingProvider.embeddingModeConflict) {
        report.embedding_service.mode_conflict = true;
        report.embedding_service.available = false;
        report.embedding_service.reason = 'broker_unavailable';
        report.embedding_service.setup_action = 'Close the windows running the other embedding mode, then retry.';
        anomalies.push('A broker of the other device class serves this realm (close the windows running the other mode)');
      } else if (gpu.state === 'needs_attention') {
        // Fresh windows may have read a recovery record before making any call that
        // changes realm health. The needs-attention anomaly still needs its action.
        report.embedding_service.setup_action = !health.available && health.reason === 'terminal_device_loss'
          ? 'Replace the affected OpenCode process; this in-process fault does not recover automatically.'
          : gpuStatusSetupAction(gpu, models ? { model: 'nomic', other: 'Qwen3-8B' } : {});
      }
      if (!report.embedding_service.available && !(health.available && configured)) anomalies.push(`Local embedding service unavailable: ${report.embedding_service.reason}`);
      // CP-stm-097 B §5.10: on the v2 host, which registers sams_model_setup; loaded here, never at plugin start.
      if (deps.modelSetup) {
        const { modelSetupStatus } = await import('../embedding/setup/status.js');
        report.embedding_service.model_setup = await modelSetupStatus({ platform: process.platform, arch: process.arch,
          environment: deps.modelSetup.environment, mode: deps.resolvedConfig?.embedding_mode, gpuSpace: deps.resolvedConfig?.embedding_gpu_space,
          // This activation's captured selection, never one refreshed at read time (audit R2-12).
          ...(() => { const captured = deps.embeddingProvider.embeddingDefaultSelection
              ?? (deps.resolvedConfig as { embedding_default_selection?: { selection: { launchSelection?: { provider?: 'llamacpp-cuda' | 'llamacpp-vulkan' } } } } | undefined)?.embedding_default_selection;
            return { provider: captured?.selection.launchSelection?.provider, selectionCaptured: !!captured }; })(),
          brokerEnabled: deps.resolvedConfig?.embedding_broker_enabled });
      }
    }
    if (native) report.configuration = native.configuration;
    if (native?.searchReader) report.search_reader = native.searchReader();
    report.session_pipeline = native?.sessionPipeline ?? (deps.sessionPipeline ? {
      ...deps.sessionPipeline, observation: 'Recorded process-local liveness latch, not current indexing health',
    } : 'unknown');
    // CP-stm-094 A: the selected federation and this project's registration, with a live binding
    // recheck first so a recovered or newly lost binding is reported as it is now.
    if (deps.federation) {
      ownFederationBinding(deps.federationDb);
      report.federation = describeFederationRuntime(deps.federation);
      const fed = deps.federation.current;
      if (fed.state === 'unavailable') anomalies.push(`Federation connection unavailable: ${fed.reason}`);
      else if (fed.state === 'selected' && fed.registration.binding !== 'active') {
        anomalies.push(`Federation registration not confirmed (${fed.registration.binding}); own-registration-dependent mutations and federation-target SQL writes are refused`);
      }
      // CP-stm-094 D9: retained inactive registrations and legacy orphan associations, report-only.
      if (fed.state === 'selected') {
        const ledgerDb = deps.federationReadDb ?? deps.federationDb;
        let ledger: ReturnType<typeof federationLedgerSummary> | 'unknown' = 'unknown';
        try { if (ledgerDb) ledger = federationLedgerSummary(ledgerDb); } catch { ledger = 'unknown'; }
        (report.federation as Record<string, unknown>).ledger = ledger;
        // CP-stm-132 minimum Part A: report-only inventory of the federation's search spaces.
        (report.federation as Record<string, unknown>).search_spaces = ledgerDb
          ? federationSearchSpaces(ledgerDb, { uuid, db }, anomalies) : 'unknown';
      }
    } else report.federation = 'unknown';
  }
  // CP-stm-088 r3 D1: the start-fit record from the project_meta rows read above, and the current assessment entries;
  // entry IDs in display form when the project has a name.
  report.curation.start_fit = startFitStatus(db, value('start_fit'), value('project_name') ?? registry?.name ?? '');
  return report;
}
