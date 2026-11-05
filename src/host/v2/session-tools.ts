import type { Context, EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import type { Database } from 'bun:sqlite';
import type { SessionOperations } from '../../plugin/tools.js';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { SessionReadParams, SessionMessage, SessionListParams } from '../../types.js';
import { resolveProjectFilter, buildProjectNameMap, buildSessionListScope, sessionSearchWithProject, type SessionListScope } from '../../session/session-access.js';
import { ProjectLabeler, directoryCandidateSql } from '../../session/session-directory.js';
import { federationTenureExpected } from '../../plugin/federation-selection.js';
import { toSqliteUtcBound } from '../../utils/date-bounds.js';
import { refused, record } from './normalize.js';
import { S9Source } from './history.js';
import { sourceFailure } from './source-status.js';

export const UNINDEXED = 'OpenCode v2 sessions are not indexed by SAMS until P7. Retained v1 index results are historical, not a complete current v2 transcript search; their message_index coordinates need not equal v2 session_read offsets after migration.';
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

/** SQL list's public-message eligibility mirrors publicProjection without loading payloads. */
const originalRowSql = `json_type(m.data, '$.metadata.acf.copyOf') IS NOT 'text'`;
const publicRows = `${originalRowSql} AND m.type IN ('user', 'assistant', 'synthetic', 'compaction')
  AND (m.type != 'compaction' OR (json_extract(m.data, '$.status') = 'completed'
    AND (CASE WHEN json_type(m.data, '$.providerContext') = 'object'
      THEN json_type(m.data, '$.providerContext.messages') ELSE json_type(m.data, '$.native.messages') END) IS NULL))`;

export function listSessions(db: Database, params: SessionListParams, scope: SessionListScope | null, names: Map<string, string>,
  options: { projectName?: string; labeler?: ProjectLabeler | null } = {}) {
  const conditions: string[] = [], values: (string | number)[] = [];
  if (scope) values.push(JSON.stringify(scope.ownIds), JSON.stringify(scope.ownership.candidateDirectoryValues()));
  if (params.from_date) { conditions.push("datetime(a.first_ts / 1000, 'unixepoch') >= ?"); values.push(toSqliteUtcBound(params.from_date, 'lower', 'from_date')); }
  if (params.to_date) { conditions.push("datetime(a.last_ts / 1000, 'unixepoch') <= ?"); values.push(toSqliteUtcBound(params.to_date, 'upper', 'to_date')); }
  if (params.origin === 'direct') conditions.push('s.parent_id IS NULL');
  if (params.origin === 'delegated') conditions.push('s.parent_id IS NOT NULL');
  const limit = params.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 0) throw new Error('limit must be a nonnegative integer');
  if (limit === 0) return [];
  if (!scope) values.push(limit);
  // One aggregate statement: no per-session S9 or N+1 agent query. Finalize before
  // any async caller can yield, including an early scoped break; no iterator escapes.
  type ListRow = { session_id: string; title: string; parent_id: string | null; project_id: string; agent: string | null;
    directory: string; session_created: number; message_count: number; first_date: string; last_date: string; agents_json: string };
  const statement = db.prepare<ListRow, (string | number)[]>(`
    WITH selected AS (SELECT * FROM session_v2 s ${scope ? `WHERE s.id IN (SELECT value FROM json_each(?))
      OR ${directoryCandidateSql('s.directory', scope.ownership.platform)} IN (SELECT value FROM json_each(?))` : ''}),
    a AS (SELECT m.session_id, COUNT(*) FILTER (WHERE ${publicRows}) AS message_count,
      MIN(CASE WHEN ${publicRows} THEN m.time_created END) first_ts, MAX(CASE WHEN ${publicRows} THEN m.time_created END) last_ts,
      json_group_array(DISTINCT CASE WHEN m.type = 'compaction' THEN 'compaction' ELSE json_extract(m.data, '$.agent') END)
        FILTER (WHERE ${originalRowSql} AND (m.type = 'compaction' AND ${publicRows}
          OR m.type IN ('assistant','agent-switched') AND json_extract(m.data, '$.agent') IS NOT NULL)) agents_json
      FROM session_message m JOIN selected ON selected.id = m.session_id GROUP BY m.session_id)
    SELECT s.id session_id, COALESCE(s.title, '') title, s.parent_id, s.project_id, s.agent, s.directory, s.time_created session_created,
      COALESCE(a.message_count, 0) message_count, COALESCE(datetime(a.first_ts / 1000, 'unixepoch'), '') first_date,
      COALESCE(datetime(a.last_ts / 1000, 'unixepoch'), '') last_date, COALESCE(a.agents_json, '[]') agents_json
    FROM selected s LEFT JOIN a ON a.session_id = s.id
    ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    ORDER BY a.last_ts DESC, s.id DESC ${scope ? '' : 'LIMIT ?'}`);
  let rows: ListRow[] = [];
  try {
    if (!scope) rows = statement.all(...values);
    else {
      const own = new Set(scope.ownIds);
      for (const row of statement.iterate(...values)) {
        if (!own.has(row.session_id) && scope.ownership.attribute(row.directory, row.session_created).kind !== 'own') continue;
        rows.push(row);
        if (rows.length >= limit) break;
      }
    }
  } finally { statement.finalize(); }
  return rows.map(({ parent_id, project_id, agents_json, agent, directory, session_created, ...row }) => ({ ...row,
    agents: [...new Set([...(JSON.parse(agents_json) as string[]), ...(agent ? [agent] : [])])],
    project_name: options.projectName ?? (options.labeler ? options.labeler.label(directory, session_created)?.name ?? '' : names.get(project_id) ?? ''),
    origin: parent_id === null ? 'direct' : 'delegated', ...(parent_id === null ? {} : { parent_id }) }));
}

export function sessionOperations(context: Context, state: SAMSPluginState, getDatabase: () => Database): SessionOperations {
  const source = new S9Source(context.session);
  const meta = () => {
    const rows = state.readDb!.query<{ key: string; value: string }, []>("SELECT key, value FROM project_meta WHERE key IN ('project_name', 'project_uuid')").all();
    const values = new Map(rows.map(row => [row.key, row.value]));
    return { projectName: values.get('project_name') ?? '', samsProjectUuid: values.get('project_uuid') ?? '', projectPath: state.projectPath };
  };
  const guarded = async (work: () => object | Promise<object>) => { try { return await work(); } catch (error) { return unavailable(error); } };
  return {
    list: params => guarded(() => {
      const db = getDatabase(), current = { ...meta(), projectPath: context.location.directory };
      const federation = state.federationReadDb ?? state.federationDb;
      const resolved = resolveProjectFilter(params.project, current, federation, null);
      if ('error' in resolved) throw new Error(resolved.error);
      if (resolved.scope === 'all') return listSessions(db, params, null, buildProjectNameMap(federation, db),
        { labeler: federation ? new ProjectLabeler(federation) : null });
      const scope = buildSessionListScope(resolved, db, state.readDb!, federation, {
        current: state.sessionOwnership,
        tenureExpected: () => state.federation ? federationTenureExpected(state.federation) : federation !== null,
      });
      if ('error' in scope) throw new Error(scope.error);
      return listSessions(db, params, scope, new Map(), { projectName: resolved.projectName });
    }),
    read: params => guarded(async () => readProjection(await source.read(params.session_id), params)),
    info: params => guarded(async () => {
      const session = await context.session.get({ sessionID: params.session_id });
      if (session.id !== params.session_id) throw new Error('session.get identity mismatch');
      const rows = (await source.read(params.session_id)).filter(originalRow), projected = publicProjection(rows);
      const agents = new Set([...projected.flatMap(row => row.agent ? [row.agent] : []), ...rows.flatMap(row => row.type === 'agent-switched' ? [row.agent] : [])]);
      if (session.agent) agents.add(session.agent);
      const project = session.location.directory === context.location.directory ? meta() : undefined;
      return { session_id: session.id, title: session.title ?? '', message_count: projected.length,
        date_range: { first: projected[0]?.timestamp ?? '', last: projected.at(-1)?.timestamp ?? '' }, agents_used: [...agents],
        ...todoStatus(rows, session), project_name: project?.projectName ?? '', project_path: session.location.directory,
        sams_project_uuid: project?.samsProjectUuid ?? '', opencode_project_id: session.projectID,
        origin: session.parentID === undefined ? 'direct' : 'delegated', parent_id: session.parentID,
        indexed: false, indexing_reason: UNINDEXED,
        synthetic_marking: 'Native synthetics are marked; v1-migrated assistant text has no recoverable part-level synthetic flag (SAMS-11)' };
    }),
    search: params => guarded(async () => {
      const scope = resolveProjectFilter(params.project, meta(), state.federationReadDb ?? state.federationDb, null);
      if ('error' in scope) throw new Error(scope.error);
      // Existing search never reads its sessionDb argument: it searches SAMS-owned
      // indexes exclusively. No bulk-host dependency is introduced for this call.
      const result = await sessionSearchWithProject(state.readDb!, state.readDb!, state.embeddingProvider,
        params, scope, state.federationReadDb ?? state.federationDb, state.resolvedConfig);
      return { ...(Array.isArray(result) ? { results: result } : result), notice: UNINDEXED };
    }),
    async homeHint(sessionID) {
      try {
        const session = await context.session.get({ sessionID });
        return `${UNINDEXED} Session home: ${session.location.directory}.`;
      } catch (error) { return `${UNINDEXED} Session home unavailable: ${sourceFailure(error)}`; }
    },
  };
}
