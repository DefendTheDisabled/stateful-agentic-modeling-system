/** CP-stm-084: on-demand integrity/curation observations, with no repair or consumption. */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider, StatusInput, ProjectStatusReport } from '../types.js';
import { ENTRY_TYPES } from '../types.js';
import { MAINTENANCE_INTERVAL } from '../constants.js';
import { startFitStatus } from '../injection/start-fit.js';
import { getEmbeddingAvailability } from '../core/embedding-health.js';
import { resolveRegisteredReadProject, openRegisteredReadDb, type RegisteredReadProject } from '../core/federation.js';
import { getMaintenanceCandidates } from '../lifecycle/maintenance.js';
import { STATE_ENTRY_MISSING_VECTOR_SQL } from '../lifecycle/state-entry-backfill.js';
import type { SessionPipelineState } from '../plugin/liveness.js';
import { readSessionCounter } from '../core/session-clock.js';

export interface StatusDeps {
  readDb: Database;
  federationDb: Database | null;
  federationReadDb?: Database | null;
  projectPath: string;
  embeddingProvider: EmbeddingProvider | null;
  sessionPipeline?: SessionPipelineState;
}
export type { StatusInput, ProjectStatusReport } from '../types.js';

const active = ENTRY_TYPES.map(type => `'${type}'`).join(', ');
// Maintenance records these skip/deferral outcomes in tasks_run, not just tasks_skipped.
const sessionBackfillSkipMarkers = new Set([
  'session_indexing_backfill:skipped_v2_suspected',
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
function sessionIndexLastRun(raw: string | null): ProjectStatusReport['session_index']['last_run'] {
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
    const steps = run.steps === 'full' || run.steps === 'cleanup_only' ? run.steps : 'unknown';
    const observation = steps === 'cleanup_only' ? 'Cleanup-only run; indexing health not established.'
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
      const home = local ? deps.readDb : (remote = openRegisteredReadDb(registration!));
      projects.push(await reportProject(home, deps, local, registration, registryError));
    } catch (error) { projects.push({ project: selector, error: message(error) }); }
    finally { remote?.close(); }
  }
  return { projects };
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
  if (registryError) anomalies.push(`Project registry observation unavailable: ${registryError}`);
  if (registry && registry.id !== uuid) anomalies.push(`Project identity mismatch: registry ${registry.id}, opened ${uuid ?? 'missing'}`);
  function counts(table: string, where = ''): Record<string, number> {
    return Object.fromEntries(db.query<{ embedding_status: string; count: number }, []>(
      `SELECT embedding_status, COUNT(*) AS count FROM ${table} ${where} GROUP BY embedding_status`,
    ).all().map(row => [row.embedding_status, row.count]));
  }
  const stateCounts = counts('state_entries', `WHERE invalid_at IS NULL AND type IN (${active})`);
  const sessionCounts = counts('session_message_embeddings');
  let missing: number | 'unknown';
  let vectorError: string | undefined;
  try {
    missing = db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM state_entries
      WHERE embedding_status = 'complete' AND ${STATE_ENTRY_MISSING_VECTOR_SQL}`).get()!.count;
    if (missing > 0) anomalies.push(`${missing} current entries marked complete lack a stored vector`);
  } catch (error) { missing = 'unknown'; vectorError = message(error); anomalies.push(`Vector table unreadable: ${vectorError}`); }
  if (stateCounts.failed) anomalies.push(`${stateCounts.failed} current state-entry embeddings failed`);
  if (sessionCounts.failed) anomalies.push(`${sessionCounts.failed} session-message embeddings failed`);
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
      ].filter(task => sessionBackfillSkipMarkers.has(task));
      if (skipMarkers.length) anomalies.push(`Last maintenance run skipped or deferred session_indexing_backfill: ${[...new Set(skipMarkers)].join(', ')}`);
      if (result.budget_exceeded) anomalies.push('Last maintenance run exceeded its budget');
    } catch (error) { maintenance = { error: message(error) }; }
  }
  // Reuse the metadata snapshot already loaded above: no extra statement or query-cache slot.
  const lastRunRaw = value('session_index_last_run'), lastRun = sessionIndexLastRun(lastRunRaw);
  if (lastRun === 'unknown') anomalies.push(`Session-index last run unknown: ${lastRunRaw === null ? 'no record' : 'unreadable record'}`);
  else {
    if (lastRun.outcome !== 'complete') anomalies.push(`Last session-index run outcome: ${lastRun.outcome}`);
    if (lastRun.drain.ran) {
      if (lastRun.drain.write_failed) anomalies.push('Last session-index run failed to write embeddings');
      if (lastRun.drain.claims_stranded > 0) anomalies.push(`Last session-index run left ${lastRun.drain.claims_stranded} stranded claims`);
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
    state_entries: { by_embedding_status: stateCounts, complete_without_vector: missing, ...(vectorError ? { vector_error: vectorError } : {}),
      session_numbers_ahead: sessionNumbersAhead, ...(sessionNumbersError ? { session_numbers_error: sessionNumbersError } : {}) },
    maintenance, session_index: { session_embedding_cursor: value('session_embedding_cursor'),
      session_reconciliation_cursor: value('session_reconciliation_cursor'), by_embedding_status: sessionCounts, last_run: lastRun },
    notifications, curation: await getMaintenanceCandidates(db), anomalies,
  };
  if (local) {
    if (!deps.embeddingProvider) report.embedding_service = 'unknown';
    else {
      const health = getEmbeddingAvailability();
      report.embedding_service = health.available
        ? deps.embeddingProvider.localUnavailable ? { available: false, reason: 'broker_composition_refused' } : { available: true }
        : { available: false, reason: health.reason, since: new Date(health.enteredAtMs).toISOString() };
      if (!report.embedding_service.available) anomalies.push(`Local embedding service unavailable: ${report.embedding_service.reason}`);
    }
    report.session_pipeline = deps.sessionPipeline ? {
      ...deps.sessionPipeline, observation: 'Recorded process-local liveness latch, not current indexing health',
    } : 'unknown';
  }
  // CP-stm-088 r3 D1: the start-fit record from the project_meta rows read above, and the current assessment entries;
  // entry IDs in display form when the project has a name.
  report.curation.start_fit = startFitStatus(db, value('start_fit'), value('project_name') ?? registry?.name ?? '');
  return report;
}
