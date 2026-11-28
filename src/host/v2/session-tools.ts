import type { Context, EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import type { Database } from 'bun:sqlite';
import type { SessionOperations } from '../../plugin/tools.js';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { SessionReadParams, SessionMessage, SessionListParams, SessionListResult } from '../../types.js';
import { resolveProjectFilter, buildSessionListScope, type SessionListScope } from '../../session/session-access.js';
import { ProjectLabeler, SessionOwnership, catalogShape, directoryCandidateSql, directoryKey, getOnce, type DirectoryPlatform } from '../../session/session-directory.js';
import { federationTenureExpected } from '../../plugin/federation-selection.js';
import { samsDebug } from '../../core/debug.js';
import { toSqliteUtcBound } from '../../utils/date-bounds.js';
import { refused, record } from './normalize.js';
import { S9Source } from './history.js';
import { sourceFailure } from './source-status.js';
import { indexProgress } from './session-index.js';
import { searchIndexedSessions, IndexNotReady } from './session-index-search.js';

export const unavailable = (error: unknown) => ({ unavailable: true, error: 'session store unavailable', reason: sourceFailure(error) });

// Core stats/revert exclude exactly text-valued copyOf, not merely a truthy marker.
const originalRow = (row: EncodedSessionMessage) => typeof record(row.metadata?.acf)?.copyOf !== 'string';

/** Public coordinates for P7: role filter before paging, part/text filters after. */
export function publicProjection(rows: readonly EncodedSessionMessage[]): SessionMessage[] {
  return rows.flatMap(row => {
    if (!originalRow(row)) return [];
    let role: 'user' | 'assistant', content: string, agent: string | undefined;
    switch (row.type) {
      case 'user': role = 'user'; content = row.text; break;
      case 'synthetic':
        // §5.5's public transcript includes every native synthetic, as v1 did.
        // P3's stimulus/selection reader separately excludes other producers.
        role = 'user'; content = row.text; break;
      case 'assistant':
        role = 'assistant'; agent = row.agent;
        // Keep the assistant coordinate, but never reintroduce refused text via a tool.
        content = refused(row) ? '' : row.content.flatMap(part => part.type === 'text' && part.text ? [part.text] : []).join('\n');
        break;
      case 'compaction':
        if (row.status !== 'completed' || row.native?.messages !== undefined) return [];
        role = 'assistant'; agent = 'compaction'; content = row.summary; break;
      default: return [];
    }
    return [{ message_id: row.id, role,
      timestamp: new Date(row.time.created).toISOString(),
      content,
      ...(agent ? { agent } : {}),
      ...(row.type === 'assistant' ? { model: row.model.id } : {}),
    }];
  });
}

export function readProjection(rows: readonly EncodedSessionMessage[], params: SessionReadParams): SessionMessage[] {
  const synthetic = new Set(rows.filter(row => row.type === 'synthetic' && row.text.length > 0).map(row => row.id));
  const limit = params.limit ?? 100, offset = params.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) throw new Error('limit and offset must be nonnegative integers');
  return publicProjection(rows).filter(row => !params.role || row.role === params.role).slice(offset, offset + limit)
    .map(row => params.exclude_synthetic ? { ...row, content: synthetic.has(row.message_id) ? '' : row.content,
      has_synthetic: synthetic.has(row.message_id) } : row)
    .filter(row => !params.exclude_textless_messages || row.content.length > 0);
}

/** Successful writes, not merely a historical call or an active-vs-completed todo count. */
export function todoStatus(rows: readonly EncodedSessionMessage[], session: SessionInfo) {
  const boundary = session.revert ? rows.findIndex(row => row.id === session.revert!.messageID) : rows.length;
  if (boundary < 0) throw new Error('staged revert boundary unavailable in S9');
  for (const row of rows.slice(0, boundary).reverse()) {
    if (row.type !== 'assistant') continue;
    for (const part of [...row.content].reverse()) {
      if (part.type !== 'tool' || part.name !== 'todowrite' || part.state.status !== 'completed') continue;
      const todos = record(part.state.input)?.todos;
      if (!Array.isArray(todos)) return { has_todos: null, todos_reason: 'Completed todowrite has no readable todos input' };
      return { has_todos: todos.length > 0 };
    }
  }
  // v1 table-only state is not represented in S9; no API fact distinguishes it from
  // never-written state. Absence of a write is not proof of an empty todo list.
  return { has_todos: null, todos_reason: 'No completed todowrite in retained S9 history; legacy-table-only todo state is unavailable' };
}

// Preserve the tool's UTC and whole-second bounds while comparing the host's integer ms.
function listBound(value: string, side: 'lower' | 'upper', param: string): number {
  return Date.parse(toSqliteUtcBound(value, side, param).replace(' ', 'T') + 'Z') + (side === 'upper' ? 999 : 0);
}

const LIST_LIMIT_ERROR = 'session_list limit must be an integer from 0 to 200 (default 50)';
function validListLimit(limit: number): boolean {
  return Number.isInteger(limit) && limit >= 0 && limit <= 200;
}

/** The host facts a list decision reads for one candidate session. */
export interface ListCandidate { session_id: string; directory: string; session_created: number }

/**
 * SAMS-02: which sessions one session_list call may return. `sql`, when present, narrows the candidates in SQL to a
 * superset; `admits` decides each candidate before any message work. There is no unscoped list.
 */
export interface ListAdmission {
  readonly sql?: { ownIds: readonly string[]; directories: readonly string[]; platform: DirectoryPlatform };
  admits(row: ListCandidate): boolean;
  /** Whether a listed session's parent may be named: the call's whole scope, which can be wider than `admits`. */
  related?(row: ListCandidate): boolean;
}

/** A current/named project scope: its own certificates or its directory and tenure, optionally also an opt-in folder. */
export function scopeAdmission(scope: SessionListScope, folderAdmitted?: (directory: string) => boolean): ListAdmission {
  const own = new Set(scope.ownIds);
  return {
    sql: { ownIds: scope.ownIds, directories: scope.ownership.candidateDirectoryValues(), platform: scope.ownership.platform },
    admits: row => (own.has(row.session_id) || scope.ownership.attribute(row.directory, row.session_created).kind === 'own')
      && (!folderAdmitted || folderAdmitted(row.directory)),
  };
}

export function listSessions(db: Database, params: SessionListParams, scope: SessionListScope | ListAdmission, names: Map<string, string>,
  options: { projectName?: string; labeler?: ProjectLabeler | null } = {}): SessionListResult[] {
  const limit = params.limit ?? 50;
  if (!validListLimit(limit)) throw new Error(LIST_LIMIT_ERROR);
  if (!scope) throw new Error('session_list needs a target scope');
  const admission = 'ownership' in scope ? scopeAdmission(scope) : scope;
  const conditions: string[] = [], values: (string | number)[] = [];
  if (admission.sql) {
    conditions.push(`(s.id IN (SELECT value FROM json_each(?))
      OR ${directoryCandidateSql('s.directory', admission.sql.platform)} IN (SELECT value FROM json_each(?)))`);
    values.push(JSON.stringify(admission.sql.ownIds), JSON.stringify(admission.sql.directories));
  }
  // Inclusive overlap with the session's activity span, not with its public transcript.
  if (params.from_date) { conditions.push('s.time_updated >= ?'); values.push(listBound(params.from_date, 'lower', 'from_date')); }
  if (params.to_date) { conditions.push('s.time_created <= ?'); values.push(listBound(params.to_date, 'upper', 'to_date')); }
  if (params.origin === 'direct') conditions.push('s.parent_id IS NULL');
  if (params.origin === 'delegated') conditions.push('s.parent_id IS NOT NULL');
  if (limit === 0) return [];
  type ListRow = { session_id: string; title: string; parent_id: string | null; project_id: string; agent: string | null;
    directory: string; session_created: number };
  type Stats = { message_count: number; first_date: string; last_date: string; has_compaction: number };
  const hiddenParents = new Set<string>();
  // Keep the page and its details in one read snapshot. No await or cursor escapes it.
  const page = db.transaction(() => {
    const candidates = db.prepare<ListRow, (string | number)[]>(`
      SELECT s.id session_id, COALESCE(s.title, '') title, s.parent_id, s.project_id, s.agent,
        s.directory, s.time_created session_created
      FROM session_v2 s ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY s.time_updated DESC, s.id DESC`);
    const rows: ListRow[] = [];
    try {
      for (const row of candidates.iterate(...values)) {
        if (!admission.admits(row)) continue;
        rows.push(row);
        if (rows.length === limit) break;
      }
    } finally { candidates.finalize(); }
    if (!rows.length) return [];
    // SAMS-02: a listed session names its parent only when the parent is in the call's scope too; an absent parent is
    // treated as a refused one. Decided before any message work, in the same snapshot.
    const parentIds = [...new Set(rows.flatMap(row => row.parent_id === null ? [] : [row.parent_id]))];
    if (parentIds.length) {
      const related = admission.related ?? admission.admits;
      const parents = db.prepare<ListCandidate, [string]>(`SELECT s.id session_id, s.directory, s.time_created session_created
        FROM session_v2 s WHERE s.id IN (SELECT value FROM json_each(?))`);
      let named: Set<string>;
      try { named = new Set(parents.all(JSON.stringify(parentIds)).filter(parent => related(parent)).map(parent => parent.session_id)); }
      finally { parents.finalize(); }
      for (const row of rows) if (row.parent_id !== null && !named.has(row.parent_id)) hiddenParents.add(row.session_id);
    }

    // The date index has no type column; use two covering endpoint seeks over all rows.
    // Force the covering count plan and the narrow switch lookup, never a body scan.
    const stats = db.query<Stats, [string]>(`
      SELECT (SELECT COUNT(*) FROM session_message INDEXED BY session_message_session_type_seq_idx
                WHERE session_id = ?1 AND type IN ('user', 'assistant', 'synthetic', 'compaction')) AS message_count,
             COALESCE((SELECT datetime(MIN(time_created) / 1000, 'unixepoch')
                FROM session_message INDEXED BY session_message_session_time_created_id_idx WHERE session_id = ?1), '') AS first_date,
             COALESCE((SELECT datetime(MAX(time_created) / 1000, 'unixepoch')
                FROM session_message INDEXED BY session_message_session_time_created_id_idx WHERE session_id = ?1), '') AS last_date,
             EXISTS(SELECT 1 FROM session_message INDEXED BY session_message_session_type_seq_idx
                WHERE session_id = ?1 AND type = 'compaction') AS has_compaction`);
    const switches = db.query<{ agent: unknown; previous: unknown }, [string]>(`
      SELECT DISTINCT json_extract(data, '$.agent') AS agent, json_extract(data, '$.previous') AS previous
      FROM session_message INDEXED BY session_message_session_type_seq_idx
      WHERE session_id = ? AND type = 'agent-switched'`);
    return rows.map(({ agent, ...row }) => {
      const { has_compaction, ...counts } = stats.get(row.session_id)!;
      const agents = new Set(agent ? [agent] : []);
      for (const { agent: next, previous } of switches.all(row.session_id)) {
        if (typeof previous === 'string' && previous) agents.add(previous);
        if (typeof next === 'string' && next) agents.add(next);
      }
      if (has_compaction) agents.add('compaction');
      return { ...row, ...counts, agents: [...agents] };
    });
  })();
  return page.map(({ parent_id, project_id, directory, session_created, ...row }) => ({ ...row,
    message_count_basis: 'Includes handover copies and all compactions',
    project_name: options.projectName ?? (options.labeler ? options.labeler.label(directory, session_created)?.name ?? '' : names.get(project_id) ?? ''),
    origin: parent_id === null ? 'direct' : 'delegated',
    ...(parent_id === null || hiddenParents.has(row.session_id) ? {} : { parent_id }) }));
}

/**
 * The answer for a session that does not exist, lies outside the target scope, or could not be looked up before its
 * scope was checked: the three are not told apart.
 */
export const notInScope = (sessionID: string) =>
  `Session ${sessionID} is not available to the session tools: it does not exist, is outside their scope, or could not be looked up. `
  + "session_list with project 'all' lists from that scope.";

/** A session as the scope reads it: its ID, its own folder and its creation time. */
export interface SessionTarget { id: string; directory: string | null | undefined; created: number | null | undefined }

/**
 * SAMS-02: the one target scope shared by session_list, session_read, session_info and the search hint.
 *
 * A session is in scope only when its recorded folder lies inside this home's opt-in, by the host's
 * `sessionDirectoryAdmits` (project-roots.ts sessionDirectoryAdmission): the rule that gates activation (inside a
 * `projectRoots` entry, outside `projectRootsExclude`, never a home folder or drive root), after a stricter disk-free
 * check of the folder as recorded. Without a workspace it must also be this project's own, by the attribution the
 * project's own listing uses (a valid certificate in this project's index, or its directory and recorded tenure). With a
 * workspace selected, the folder is enough: federation membership neither grants nor is needed for that reach. Without
 * the host's rule nothing is in scope. Each folder's decision is kept for the life of the scope object, which is one call.
 */
export function sessionTargetScope(context: Context, state: SAMSPluginState) {
  const federation = state.federationReadDb ?? state.federationDb;
  // One rule with session tenure: a selected federation, even one unavailable now, is a workspace.
  const workspace = state.federation ? federationTenureExpected(state.federation) : federation !== null;
  const policy = state.host?.sessionDirectoryAdmits;
  const uuid = () => getOnce<{ value: string }>(state.readDb!, "SELECT value FROM project_meta WHERE key = 'project_uuid'")?.value ?? null;
  const ownership = state.sessionOwnership ?? new SessionOwnership({ projectPath: context.location.directory, sourceKey: null,
    projectUuid: uuid, federation: () => federation, tenureExpected: () => workspace });
  const decided = new Map<string, boolean>();
  const folderAdmitted = (directory: string | null | undefined): boolean => {
    // A relative, empty or aliased path never reaches the policy, which would resolve it against the service's folder.
    if (typeof policy !== 'function' || typeof directory !== 'string' || directoryKey(directory, ownership.platform) === null) return false;
    let admitted = decided.get(directory);
    if (admitted === undefined) {
      try { admitted = policy(directory) === true; } catch { admitted = false; }
      decided.set(directory, admitted);
    }
    return admitted;
  };
  // A certificate counts only in a catalog of the exact shape the list and search paths accept.
  let catalog: boolean | undefined;
  const certified = (id: string): boolean => {
    try {
      catalog ??= catalogShape(state.readDb!) === 'present';
      return catalog && getOnce(state.readDb!,
        'SELECT 1 AS found FROM session_index_directories WHERE session_id = ? AND directory_key IS NOT NULL', id) !== null;
    } catch { return false; }
  };
  const own = (session: SessionTarget) => ownership.attribute(session.directory, session.created).kind === 'own' || certified(session.id);
  return {
    workspace, folderAdmitted,
    admits: (session: SessionTarget): boolean => folderAdmitted(session.directory) && (workspace || own(session)),
    /** The same decision for a candidate row of the host's session table. */
    admitsRow: (row: ListCandidate): boolean =>
      folderAdmitted(row.directory) && (workspace || own({ id: row.session_id, directory: row.directory, created: row.session_created })),
  };
}

export function sessionOperations(context: Context, state: SAMSPluginState, getDatabase: () => Database,
  admitting?: () => boolean, reader?: import('./search-reader.js').SearchReaderBinding): SessionOperations {
  const source = new S9Source(context.session);
  const meta = () => {
    const rows = state.readDb!.query<{ key: string; value: string }, []>("SELECT key, value FROM project_meta WHERE key IN ('project_name', 'project_uuid')").all();
    const values = new Map(rows.map(row => [row.key, row.value]));
    return { projectName: values.get('project_name') ?? '', samsProjectUuid: values.get('project_uuid') ?? '', projectPath: state.projectPath };
  };
  const guarded = async (work: () => object | Promise<object>) => { try { return await work(); } catch (error) { return unavailable(error); } };
  /**
   * The session when it exists and is in scope; otherwise null. Any failure before the scope is decided (absent, a
   * store fault, a row the host cannot decode) is null too: its text could carry the stored row, and a distinct answer
   * would tell a refused session from an absent one. The failure goes to the debug log when debug logging is on;
   * failures after admission are reported to the caller.
   */
  const scoped = async (sessionID: string): Promise<SessionInfo | null> => {
    let session: SessionInfo;
    try {
      session = await context.session.get({ sessionID });
      if (session.id !== sessionID) throw new Error('session.get identity mismatch');
    } catch (error) {
      samsDebug.warn('session-tools', 'session lookup failed before its scope was checked', { error: sourceFailure(error) });
      return null;
    }
    return sessionTargetScope(context, state).admits({ id: session.id, directory: session.location?.directory, created: session.time?.created })
      ? session : null;
  };
  return {
    list: params => !validListLimit(params.limit ?? 50) ? { error: LIST_LIMIT_ERROR } : guarded(() => {
      const db = getDatabase(), current = { ...meta(), projectPath: context.location.directory };
      const federation = state.federationReadDb ?? state.federationDb;
      const resolved = resolveProjectFilter(params.project, current, federation, null);
      if ('error' in resolved) throw new Error(resolved.error);
      const targets = sessionTargetScope(context, state), related = targets.admitsRow;
      // With a workspace, 'all' is every session in an opt-in folder, labelled by its own directory and recorded tenure
      // (unknown history stays unlabelled). It needs no project's catalog.
      if (resolved.scope === 'all' && targets.workspace) return listSessions(db, params, { admits: related, related }, new Map(),
        { labeler: federation ? new ProjectLabeler(federation) : null });
      // Otherwise a project's own sessions that are also in an opt-in folder: without a workspace 'all' is this project.
      const own = resolved.scope === 'all' ? resolveProjectFilter(undefined, current, federation, null) : resolved;
      const scope = buildSessionListScope(own, db, state.readDb!, federation, { current: state.sessionOwnership,
        tenureExpected: () => state.federation ? federationTenureExpected(state.federation) : federation !== null });
      if ('error' in scope) throw new Error(scope.error);
      return listSessions(db, params, { ...scopeAdmission(scope, targets.folderAdmitted), related }, new Map(),
        { projectName: 'projectName' in own ? own.projectName : current.projectName });
    }),
    read: params => guarded(async () => {
      if (!await scoped(params.session_id)) return { error: notInScope(params.session_id) };
      return readProjection(await source.read(params.session_id), params);
    }),
    info: params => guarded(async () => {
      const session = await scoped(params.session_id);
      if (!session) return { error: notInScope(params.session_id) };
      // History first, straight after the scope check, so no other lookup waits between the two.
      const rows = (await source.read(params.session_id)).filter(originalRow), projected = publicProjection(rows);
      // The parent is named only when it is in scope too; an absent parent is treated as a refused one.
      const parent = session.parentID === undefined ? undefined : (await scoped(session.parentID)) ? session.parentID : null;
      const agents = new Set([...projected.flatMap(row => row.agent ? [row.agent] : []), ...rows.flatMap(row => row.type === 'agent-switched' ? [row.agent] : [])]);
      if (session.agent) agents.add(session.agent);
      const project = session.location.directory === context.location.directory ? meta() : undefined;
      const progress=project?indexProgress(state.readDb!):null;
      return { session_id: session.id, title: session.title ?? '', message_count: projected.length,
        date_range: { first: projected[0]?.timestamp ?? '', last: projected.at(-1)?.timestamp ?? '' }, agents_used: [...agents],
        ...todoStatus(rows, session), project_name: project?.projectName ?? '', project_path: session.location.directory,
        sams_project_uuid: project?.samsProjectUuid ?? '', opencode_project_id: session.projectID,
        origin: session.parentID === undefined ? 'direct' : 'delegated', parent_id: parent ?? undefined,
        indexed: project ? progress?.state === 'reconciled' && !progress?.excluded?.[session.id]
          && !!state.readDb!.query('SELECT 1 FROM session_message_embeddings WHERE session_id=? LIMIT 1').get(session.id) : null,
        indexing_reason: project ? (progress?.excluded?.[session.id] ?? (progress?.state === 'reconciled' ? 'Native v2 text-only index' : 'not yet reconciled on v2')) : 'Index state unknown for this session home',
        synthetic_marking: 'Native synthetics are marked; v1-migrated assistant text has no recoverable part-level synthetic flag (SAMS-11)' };
    }),
    search: (params, signal) => guarded(async () => {
      try {
        if (reader && !signal) return { unavailable: true, error: 'session search reader unavailable',
          reason: 'SEARCH_READER_UNAVAILABLE: native search call signal is missing' };
        return await searchIndexedSessions(state, getDatabase, params, admitting, reader && signal ? { reader, signal } : undefined);
      }
      catch (error) {
        if (error instanceof IndexNotReady) return { unavailable: true, error: 'session index unavailable', reason: error.message };
        const code = (error as { code?: unknown })?.code;
        if (error instanceof Error && code === 'SEARCH_REQUEST_UNSUPPORTED') return { error: error.message };
        if (error instanceof Error && typeof code === 'string' && code.startsWith('SEARCH_READER_'))
          return { unavailable: true, error: 'session search reader unavailable', reason: error.message };
        throw error;
      }
    }),
    async homeHint(sessionID) {
      try {
        const session = await scoped(sessionID);
        return session ? `Session home: ${session.location.directory}.` : notInScope(sessionID);
      } catch (error) { return `Session home unavailable: ${sourceFailure(error)}`; }
    },
  };
}
