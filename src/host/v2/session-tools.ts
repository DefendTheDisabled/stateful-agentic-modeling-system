import type { Context, EncodedSessionMessage, SessionInfo } from '@sams/opencode-v2';
import type { Database } from 'bun:sqlite';
import type { SessionOperations } from '../../plugin/tools.js';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { SessionReadParams, SessionMessage, SessionListParams, SessionListResult } from '../../types.js';
import { resolveProjectFilter, buildSessionListScope, type SessionListScope } from '../../session/session-access.js';
import { ProjectLabeler, directoryCandidateSql } from '../../session/session-directory.js';
import { federationTenureExpected } from '../../plugin/federation-selection.js';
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

export function listSessions(db: Database, params: SessionListParams, scope: SessionListScope | null, names: Map<string, string>,
  options: { projectName?: string; labeler?: ProjectLabeler | null } = {}): SessionListResult[] {
  const limit = params.limit ?? 50;
  if (!validListLimit(limit)) throw new Error(LIST_LIMIT_ERROR);
  const conditions: string[] = [], values: (string | number)[] = [];
  if (scope) {
    conditions.push(`(s.id IN (SELECT value FROM json_each(?))
      OR ${directoryCandidateSql('s.directory', scope.ownership.platform)} IN (SELECT value FROM json_each(?)))`);
    values.push(JSON.stringify(scope.ownIds), JSON.stringify(scope.ownership.candidateDirectoryValues()));
  }
  // Inclusive overlap with the session's activity span, not with its public transcript.
  if (params.from_date) { conditions.push('s.time_updated >= ?'); values.push(listBound(params.from_date, 'lower', 'from_date')); }
  if (params.to_date) { conditions.push('s.time_created <= ?'); values.push(listBound(params.to_date, 'upper', 'to_date')); }
  if (params.origin === 'direct') conditions.push('s.parent_id IS NULL');
  if (params.origin === 'delegated') conditions.push('s.parent_id IS NOT NULL');
  if (limit === 0) return [];
  if (!scope) values.push(limit);
  type ListRow = { session_id: string; title: string; parent_id: string | null; project_id: string; agent: string | null;
    directory: string; session_created: number };
  type Stats = { message_count: number; first_date: string; last_date: string; has_compaction: number };
  // Keep the page and its details in one read snapshot. No await or cursor escapes it.
  const page = db.transaction(() => {
    const candidates = db.prepare<ListRow, (string | number)[]>(`
      SELECT s.id session_id, COALESCE(s.title, '') title, s.parent_id, s.project_id, s.agent,
        s.directory, s.time_created session_created
      FROM session_v2 s ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY s.time_updated DESC, s.id DESC ${scope ? '' : 'LIMIT ?'}`);
    let rows: ListRow[] = [];
    try {
      if (!scope) rows = candidates.all(...values);
      else {
        const own = new Set(scope.ownIds);
        for (const row of candidates.iterate(...values)) {
          if (!own.has(row.session_id) && scope.ownership.attribute(row.directory, row.session_created).kind !== 'own') continue;
          rows.push(row);
          if (rows.length === limit) break;
        }
      }
    } finally { candidates.finalize(); }
    if (!rows.length) return [];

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
    origin: parent_id === null ? 'direct' : 'delegated', ...(parent_id === null ? {} : { parent_id }) }));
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
  return {
    list: params => !validListLimit(params.limit ?? 50) ? { error: LIST_LIMIT_ERROR } : guarded(() => {
      const db = getDatabase(), current = { ...meta(), projectPath: context.location.directory };
      const federation = state.federationReadDb ?? state.federationDb;
      const resolved = resolveProjectFilter(params.project, current, federation, null);
      if ('error' in resolved) throw new Error(resolved.error);
      // With federation the labeler owns project attribution; without it there is no name map.
      if (resolved.scope === 'all') return listSessions(db, params, null, new Map(),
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
      const progress=project?indexProgress(state.readDb!):null;
      return { session_id: session.id, title: session.title ?? '', message_count: projected.length,
        date_range: { first: projected[0]?.timestamp ?? '', last: projected.at(-1)?.timestamp ?? '' }, agents_used: [...agents],
        ...todoStatus(rows, session), project_name: project?.projectName ?? '', project_path: session.location.directory,
        sams_project_uuid: project?.samsProjectUuid ?? '', opencode_project_id: session.projectID,
        origin: session.parentID === undefined ? 'direct' : 'delegated', parent_id: session.parentID,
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
        const session = await context.session.get({ sessionID });
        return `Session home: ${session.location.directory}.`;
      } catch (error) { return `Session home unavailable: ${sourceFailure(error)}`; }
    },
  };
}
